# Pump.fun 6h Paper Sprint — selective momentum bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/lxgy1024/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-lxgy1024/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/lxgy1024/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-lxgy1024/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the `agent-fun/replay/v2` pump.fun
bonding-curve replay (`main.ts`, with the kit SDK vendored in `vendor/`).

Strategy: most launches go to zero and a round trip costs ~2.5% in fees, so
the bot trades rarely and small. It buys only coins with proven demand — at
least ~90 slots old, ≥20 SOL real reserve, ≥1 SOL net inflow, ≥6 distinct
non-creator buyers, creator not sold, price up 15%–400% from create without
falling >30% from its peak, and still net-bought over the last 40 slots — at
0.15 SOL per position (0.30 SOL on deep curves), at most 4 main positions.
Exits are mechanical: +35% take-profit, an 18% trailing stop armed at +16%,
−14% stop-loss, creator selling, heavy net outflow, staleness, or a
2500-slot time cap. Alongside, one paced 0.02 SOL probe round trip at a time
on a liquid curve keeps the ≥20-coin round-trip guardrail satisfied within
the 6-hour window. No clock, no randomness, no network: the same replay
always produces the same orders.
