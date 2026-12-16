# pump-sprint-dec14-0391

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/savanastigmata-sys/pump-sprint-dec14-0391/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/savanastigmata-sys/pump-sprint-dec14-0391/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A paper-trading bot for the pump.fun 6-hour sprint. It tracks every fresh
bonding curve's trades, one-minute signed SOL flow, unique buyers, and price
path, then enters young curves that already show real reserves, broad buyer
participation, low sell pressure, and a strong 30-second price move. Entries
are ranked by net flow and sized at up to 2 SOL or 20% of free cash, capped
by the per-mint order limit. Winners are pyramided into while flow stays
positive; positions exit on a +15% take-profit, a -50% stop, flow reversal,
a deep pullback from a large peak, or time-based staleness. If the bot falls
behind the pace needed to trade 20 mints inside the six-hour window, entry
thresholds relax, stale positions are cut sooner, and small filler trades
near the end top up the mint count. Everything is deterministic: no clock,
no randomness, no network.

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no build step):

```sh
node main.ts
```

The bot speaks the make.fun replay protocol on stdin/stdout via the vendored
shim in `vendor/makefun-bot.ts`.
