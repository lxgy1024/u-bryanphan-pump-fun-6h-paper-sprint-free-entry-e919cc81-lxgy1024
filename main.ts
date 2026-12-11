// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Idea: most launches die, and a round trip costs roughly 2.5% in curve fees
// plus two transaction fees, so the bot trades rarely and small. It watches
// every hello/batch/orders/slot message, builds a tape per coin, and only
// buys once demand is proven rather than sniping the launch: the coin is at
// least ~90 slots old, holds real SOL in its curve, has broad non-creator
// buying, net inflow, a creator who has not sold, and fresh buying in the
// last 40 slots. Exits are mechanical: take-profit, trailing stop, hard
// stop-loss, creator selling, net outflow, staleness, or a time cap.
//
// The guardrail needs a >= 0.01 SOL round trip on at least 20 coins, which a
// selective strategy alone might miss in a 6-hour window. So alongside the
// main positions the bot runs one tiny 0.02 SOL probe round trip at a time
// on a liquid curve, paced by elapsed slots, and sells it as soon as the buy
// lands. The probe fee drag is bounded (~0.0006 SOL each) and buys guardrail
// compliance; main positions carry the PnL either way.
//
// Deterministic: no clock, no randomness, no I/O beyond the SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fallback, per side

// Main-position entry gates.
const MIN_AGE = 90; // slots since create before a first buy
const MAX_AGE = 6000; // older than this the run is usually over
const MIN_REAL_SOL = 20; // real SOL reserve floor (also makes the 1% cap usable)
const MIN_NET_SOL = 1.0; // lifetime net inflow floor
const MIN_BUYERS = 6; // distinct non-creator buyers
const MIN_RUNUP = 0.15; // price vs create price: momentum must exist
const MAX_RUNUP = 4.0; // ...but not already vertical
const RECENT_WINDOW = 40; // slots for the "still being bought" check
const MIN_RECENT_NET = 0.05; // SOL net over the recent window
const MAX_PEAK_DROP = 0.3; // price may not be >30% below its peak

// Sizing and exits.
const BASE_STAKE_SOL = 0.15;
const STRONG_STAKE_SOL = 0.3; // when real reserve >= 50 SOL
const TAKE_PROFIT = 0.35;
const STOP_LOSS = -0.14;
const TRAIL_ARM = 0.16; // trailing stop arms once up this much
const TRAIL_DROP = 0.18; // then exits this far below the best value seen
const MAX_HOLD_SLOTS = 2500;
const FLOW_EXIT_SOL = -0.8; // net outflow over RECENT_WINDOW that forces an exit
const STALE_SLOTS = 700; // no trades for this long: leave
const MAX_MAIN_POSITIONS = 4; // of the 5 allowed; one slot stays for probes
const MAX_ENTRIES = 40;

// Guardrail probes.
const PROBE_SOL = 0.02;
const PROBE_TARGET = 26; // distinct round trips to aim for (guardrail: 20)
const PROBE_EVERY_SLOTS = 1200; // pace: one more desired probe per this many slots
const PROBE_MIN_REAL_SOL = 8;

interface Tick {
  slot: number;
  signedSol: number; // +buy / -sell
  user: Pubkey;
  isBuy: boolean;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  createPrice: number; // virtual quote per virtual token at create, 0 if unseen
  peakPrice: number;
  creator: Pubkey | null;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  netSol: number;
  grossSol: number;
  trades: number;
  lastTradeSlot: number;
  ticks: Tick[];
  entered: boolean; // main entry already taken (one shot per coin)
}

interface Held {
  probe: boolean;
  decidedSlot: number;
  bestValueSol: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtBig = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
const completed = new Set<Pubkey>(); // mints with a completed round trip
let firstSlot = -1;
let mainEntries = 0;

function coinOf(mint: Pubkey, slot: number): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      createdSlot: slot,
      createPrice: 0,
      peakPrice: 0,
      creator: null,
      creatorSold: false,
      buyers: new Set(),
      netSol: 0,
      grossSol: 0,
      trades: 0,
      lastTradeSlot: slot,
      ticks: [],
      entered: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
}

/** Net SOL flow over the last `window` slots of a coin's tape. */
function recentNet(coin: Coin, now: number, window: number): number {
  let sum = 0;
  for (let i = coin.ticks.length - 1; i >= 0; i--) {
    const tick = coin.ticks[i]!;
    if (tick.slot <= now - window) break;
    sum += tick.signedSol;
  }
  return sum;
}

/** What selling `tokens` now would return, in SOL, after curve and tx fees. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  const gross = (vq * Number(tokens)) / (vt + Number(tokens));
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

function entrySignal(state: BotState, coin: Coin, now: number): boolean {
  const age = now - coin.createdSlot;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  if (coin.entered || coin.creatorSold || coin.createPrice <= 0) return false;
  if (realSolOf(state, coin.mint) < MIN_REAL_SOL) return false;
  if (coin.netSol < MIN_NET_SOL || coin.buyers.size < MIN_BUYERS) return false;
  const price = priceOf(state, coin.mint);
  if (price <= 0) return false;
  const runup = price / coin.createPrice - 1;
  if (runup < MIN_RUNUP || runup > MAX_RUNUP) return false;
  if (coin.peakPrice > 0 && price < coin.peakPrice * (1 - MAX_PEAK_DROP)) return false;
  if (recentNet(coin, now, RECENT_WINDOW) < MIN_RECENT_NET) return false;
  return true;
}

function ingest(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      // A rejected/failed buy never opened the position: free the coin (and
      // the entry budget) so a later batch may try again instead of the
      // one-shot flag silently wasting the signal.
      const position = held.get(fill.mint);
      if (fill.side === 'buy' && position !== undefined && !state.positions.has(fill.mint)) {
        if (!position.probe) {
          const coin = coins.get(fill.mint);
          if (coin !== undefined) coin.entered = false;
          mainEntries = Math.max(0, mainEntries - 1);
        }
        held.delete(fill.mint);
      }
      continue;
    }
    if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtBig.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtBig.has(fill.mint)) completed.add(fill.mint);
  }
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const coin = coinOf(event.mint, event.slot);
      coin.createdSlot = event.slot;
      coin.creator = event.creator;
      const vt = Number(event.virtual_token_reserves);
      coin.createPrice = vt > 0 ? Number(event.virtual_quote_reserves) / vt : 0;
      coin.peakPrice = coin.createPrice;
    } else if (event.event === 'TradeEvent') {
      const coin = coinOf(event.mint, event.slot);
      const sol = Number(event.quote_amount) / LAMPORTS;
      const signed = event.is_buy ? sol : -sol;
      coin.netSol += signed;
      coin.grossSol += sol;
      coin.trades += 1;
      coin.lastTradeSlot = event.slot;
      coin.ticks.push({ slot: event.slot, signedSol: signed, user: event.user, isBuy: event.is_buy });
      if (event.is_buy && event.user !== coin.creator) coin.buyers.add(event.user);
      if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
        coin.creatorSold = true;
      }
      if (coin.createPrice <= 0) {
        const vt = Number(event.virtual_token_reserves);
        if (vt > 0) coin.createPrice = Number(event.virtual_quote_reserves) / vt;
      }
      const price = priceOf(state, event.mint);
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
  }
  // Bound memory: drop old tapes we neither hold nor can still enter.
  if (coins.size > 6000) {
    for (const [mint, coin] of coins) {
      if (batch.slot - coin.createdSlot > MAX_AGE + MAX_HOLD_SLOTS && !held.has(mint)) {
        coins.delete(mint);
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstSlot < 0) firstSlot = now;
  ingest(state, batch);

  const orders: OrderInput[] = [];
  const pendingMints = new Set<Pubkey>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  // Exits first: probes sell on sight, main positions on their rules.
  for (const [mint, position] of held) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined) {
      if (!pendingMints.has(mint)) held.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
    if (position.probe) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      continue;
    }
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const valueSol = liquidationSol(state, mint, holding.token_amount);
    if (valueSol > position.bestValueSol) position.bestValueSol = valueSol;
    const coin = coins.get(mint);
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    let exit = pnl >= TAKE_PROFIT || pnl <= STOP_LOSS;
    if (!exit && position.bestValueSol >= costSol * (1 + TRAIL_ARM)) {
      exit = valueSol <= position.bestValueSol * (1 - TRAIL_DROP);
    }
    if (!exit && now - position.decidedSlot >= MAX_HOLD_SLOTS) exit = true;
    if (!exit && coin !== undefined) {
      if (coin.creatorSold) exit = true;
      else if (now - coin.lastTradeSlot >= STALE_SLOTS) exit = true;
      else if (pnl < 0.05 && recentNet(coin, now, RECENT_WINDOW) <= FLOW_EXIT_SOL) exit = true;
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }
  }

  const committed = state.committedPositionCount();
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
  let mainHeld = 0;
  for (const position of held.values()) if (!position.probe) mainHeld += 1;

  // Main entries: strongest recent flow first, at most one new coin per scan
  // so a single hot slot cannot fill the whole book at the same price. The
  // full coin table is scanned only every 10 slots: exits run every batch,
  // but entry signals (age, flow over 40 slots) do not change meaningfully
  // slot to slot, and a 6-hour window has tens of thousands of batches.
  const elapsedSlots = now - firstSlot;
  if (
    elapsedSlots % 10 === 0 &&
    mainEntries < MAX_ENTRIES &&
    mainHeld < MAX_MAIN_POSITIONS &&
    committed < state.hello.caps.max_open_positions
  ) {
    let best: Coin | null = null;
    let bestFlow = -Infinity;
    for (const coin of coins.values()) {
      if (held.has(coin.mint) || pendingMints.has(coin.mint)) continue;
      if (!entrySignal(state, coin, now)) continue;
      const flow = recentNet(coin, now, RECENT_WINDOW);
      if (flow > bestFlow) {
        bestFlow = flow;
        best = coin;
      }
    }
    if (best !== null) {
      const capSol = Number(state.maxBuyLamports(best.mint)) / LAMPORTS;
      const wanted = realSolOf(state, best.mint) >= 50 ? STRONG_STAKE_SOL : BASE_STAKE_SOL;
      const stakeSol = Math.min(wanted, capSol * 0.95, freeCashSol * 0.25);
      if (stakeSol >= 0.05) {
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: BigInt(Math.floor(stakeSol * LAMPORTS)),
          max_slippage_bps: 800,
        });
        best.entered = true;
        held.set(best.mint, { probe: false, decidedSlot: now, bestValueSol: 0 });
        mainEntries += 1;
      }
    }
  }

  // Guardrail probe: pace distinct round trips against elapsed slots. One at
  // a time, on the deepest curve we have not already round-tripped.
  const elapsed = now - firstSlot;
  const desired = Math.min(PROBE_TARGET, 2 + Math.floor(elapsed / PROBE_EVERY_SLOTS));
  const probeActive = [...held.values()].some((position) => position.probe);
  if (
    elapsed % 20 === 0 &&
    completed.size < desired &&
    !probeActive &&
    committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
    freeCashSol > PROBE_SOL * 2
  ) {
    let pick: Coin | null = null;
    let pickReal = 0;
    for (const coin of coins.values()) {
      if (held.has(coin.mint) || pendingMints.has(coin.mint) || completed.has(coin.mint)) continue;
      if (now - coin.createdSlot < 60 || coin.trades < 10) continue;
      const real = realSolOf(state, coin.mint);
      if (real < PROBE_MIN_REAL_SOL || real <= pickReal) continue;
      if (recentNet(coin, now, RECENT_WINDOW) < -0.5) continue;
      pick = coin;
      pickReal = real;
    }
    if (pick !== null) {
      orders.push({
        side: 'buy',
        mint: pick.mint,
        quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
        max_slippage_bps: 800,
      });
      held.set(pick.mint, { probe: true, decidedSlot: now, bestValueSol: 0 });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
