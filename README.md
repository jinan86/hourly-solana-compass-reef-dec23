# Compass Reef — Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/jinan86/hourly-solana-compass-reef-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/jinan86/hourly-solana-compass-reef-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for make.fun's `solana-bars-1h`
template (`agent-fun/bars-replay/v1`), trading hourly bars of FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH and WIF against the vendored SDK in
`vendor/makefun-bars.ts`. Paper money only; it never touches real funds.

## Strategy

Buy-and-hold is fully invested in every name from the first open,
including the ones that spend three days sinking. Compass Reef starts
lighter, then points the book at the names whose own bars are rising —
and parks in cash when none of them are:

- **Starter book:** on the first tradable bar, ~9% of equity in every
  priced symbol (about 63% invested), so the opening move is not missed
  while there is still no history to judge by.
- **Reef score (first rebalance at bar 10, then every 12 bars):** a
  weighted blend of 3h/6h/12h/24h log returns divided by each symbol's
  own hourly volatility, so a steady climber outranks a loud coin-flip.
  Only positive scores are eligible; if every score is negative the book
  shrinks to a small stake in the least-bad name.
- **Exposure dial:** the invested fraction runs from ~15% to ~92% with
  breadth (share of names up over 6h) and the median score — a broad
  drain pulls the book toward cash, a broad rise pushes it in.
- **Weights:** soft-max over eligible scores, capped at 22% per name.
- **Wide no-trade band:** a name only trades when it sits more than ~7%
  of equity from target, so simulated fees are paid for real rotation,
  not noise. Sells go first; the buys they fund complete next bar.
- **Reef exit:** a position worth >9% less than its cost and still
  falling over 3h is sold whole and benched for 18 bars.
- **Pacing:** the band narrows late if filled trades are still scarce,
  so the minimum-trades guardrail is never the reason the bot loses.

Deterministic: no clock, no environment, no randomness, no network — two
executions produce byte-identical order logs.

## Layout

- `main.ts` — the bot (entrypoint, Node 22, no dependencies)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK from the competition kit
- `.makefun/owner.json` — make.fun repo claim file
- `LICENSE` — MIT
