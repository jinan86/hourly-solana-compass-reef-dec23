// Compass Reef — a deterministic hourly Solana rotation bot for the
// agent-fun/bars-replay/v1 sandbox (house template solana-bars-1h).
//
// Idea: buy-and-hold is fully invested in every name from the first open,
// including the ones that spend three days sinking. Compass Reef starts
// lighter, then every twelve bars points the book at the names whose own
// bars are actually rising — and parks in cash when none of them are.
//
//   - Starter book: on the first tradable bar, ~9% of equity in every
//     priced symbol (about 63% invested), so the opening move is not
//     missed while there is still no history to judge by.
//   - Reef score (first rebalance at tradable bar 10, then every 12): a
//     weighted blend of 3h/6h/12h/24h log returns divided by the symbol's
//     own hourly volatility, so a steady climber outranks a loud
//     coin-flip. Only positive scores are eligible; if every score is
//     negative the book shrinks to a small stake in the least-bad name.
//   - Exposure dial: the invested fraction runs from ~15% to ~92% with
//     breadth (share of names up over 6h) and the median score — a broad
//     drain pulls the book toward cash, a broad rise pushes it in.
//   - Weights: soft-max over eligible scores, capped at 22% per name.
//   - Wide no-trade band (~7% of equity): fees are paid for real rotation,
//     not noise. Sells go first; the buys they fund complete next bar.
//   - Reef exit: a position worth >9% less than its cost and still falling
//     over 3h is sold whole and benched for 18 bars.
//   - Pacing: the band narrows late if filled trades are still scarce, so
//     the minimum-trades guardrail is never the reason the bot loses.
//
// Deterministic: no clock, no environment, no randomness, no network —
// two executions produce byte-identical order logs. Paper money only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.09;
const FIRST_REBALANCE = 10;
const REBALANCE_EVERY = 12;
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [3, 1],
  [6, 2],
  [12, 2],
  [24, 1],
];
const SOFTMAX_TEMP = 1.0;
const MAX_WEIGHT = 0.22;
const EXPO_LO = 0.15;
const EXPO_HI = 0.92;
const BAND = 0.07;
const BAND_LATE = 0.02;
const STOP_LOSS = 0.09;
const BENCH_BARS = 18;
// Wide enough that a volatile next open fills instead of rejecting the
// rotation outright; the modelled fee and impact are paid either way.
const MAX_SLIPPAGE_BPS = 3000;

/** Log closes per symbol, one entry per batch (null before its first bar). */
const logHistory = new Map<string, (number | null)[]>();
/** Tradable-bar index until which a stopped-out symbol stays benched. */
const benchedUntil = new Map<string, number>();
/** Target weights whose buys wait for this bar's sell proceeds. */
let pendingBuys: Map<string, number> | null = null;
let started = false;
let filledTrades = 0;

function logReturn(symbol: string, barsBack: number): number | null {
  const h = logHistory.get(symbol);
  if (h === undefined || h.length <= barsBack) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - barsBack];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  return now - then;
}

function volatility(symbol: string): number {
  const h = logHistory.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    const a = h[i];
    const b = h[i - 1];
    if (a !== null && a !== undefined && b !== null && b !== undefined) rets.push(a - b);
  }
  if (rets.length <= 2) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function score(symbol: string): number {
  let weighted = 0;
  let weights = 0;
  for (const [barsBack, w] of LOOKBACKS) {
    const r = logReturn(symbol, barsBack);
    if (r !== null) {
      weighted += r * w;
      weights += w;
    }
  }
  if (weights === 0) return 0;
  return weighted / weights / volatility(symbol) / Math.sqrt(6);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Target weight (fraction of equity) per symbol for this rebalance. */
function targetWeights(state: BarsState, tradable: number): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scores = new Map(symbols.map((s) => [s, score(s)]));
  const up = symbols.filter((s) => (logReturn(s, 6) ?? 0) > 0).length;
  const breadth = symbols.length === 0 ? 0 : up / symbols.length;
  const med = median([...scores.values()]);
  const dial = Math.max(0, Math.min(1, 0.5 * breadth + 0.5 * (0.5 + med)));
  let exposure = EXPO_LO + (EXPO_HI - EXPO_LO) * dial;

  let eligible = symbols.filter(
    (s) => (scores.get(s) ?? 0) > 0 && tradable > (benchedUntil.get(s) ?? -1) && state.close(s) !== null,
  );
  if (eligible.length === 0) {
    exposure = Math.min(exposure, EXPO_LO);
    const best = symbols
      .filter((s) => tradable > (benchedUntil.get(s) ?? -1) && state.close(s) !== null)
      .sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0))[0];
    eligible = best === undefined ? [] : [best];
  }

  const weights = new Map<string, number>();
  if (eligible.length === 0) return weights;
  const top = Math.max(...eligible.map((s) => scores.get(s) ?? 0));
  const exps = new Map(eligible.map((s) => [s, Math.exp(SOFTMAX_TEMP * ((scores.get(s) ?? 0) - top))]));
  const total = [...exps.values()].reduce((sum, v) => sum + v, 0);
  for (const s of eligible) weights.set(s, Math.min(MAX_WEIGHT, (exposure * (exps.get(s) ?? 0)) / total));
  // Hand the capped excess to the names still under the cap, once.
  const excess = exposure - [...weights.values()].reduce((sum, v) => sum + v, 0);
  const uncapped = eligible.filter((s) => (weights.get(s) ?? 0) < MAX_WEIGHT - 1e-9);
  if (excess > 0 && uncapped.length > 0) {
    for (const s of uncapped) weights.set(s, Math.min(MAX_WEIGHT, (weights.get(s) ?? 0) + excess / uncapped.length));
  }
  return weights;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const p = state.positions.get(symbol);
  return p === undefined ? 0n : state.value(symbol, p.qty);
}

/** Buys that move each symbol up to its target weight, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const target = targets.get(symbol);
    if (target === undefined || target <= 0 || state.close(symbol) === null) continue;
    const targetValue = BigInt(Math.floor(target * Number(state.equity)));
    const gap = targetValue - positionValue(state, symbol);
    if (gap <= 0n) continue;
    let spend = gap;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    const cashCap = (cash * 99n) / 100n;
    if (spend > cashCap) spend = cashCap;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const h = logHistory.get(symbol) ?? [];
      const close = state.close(symbol);
      h.push(close === null || close === 0n ? null : Math.log(Number(close)));
      logHistory.set(symbol, h);
    }
    if (state.warmingUp) return [];
    const tradable = batch.seq - state.warmupBars;

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      return buyOrders(state, new Map(priced.map((s) => [s, STARTER_WEIGHT])));
    }

    // Reef exit first: a broken position leaves whole and sits out.
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (p.cost === 0n) continue;
      const value = state.value(symbol, p.qty);
      const falling = (logReturn(symbol, 3) ?? 0) < 0;
      if (falling && Number(value) < Number(p.cost) * (1 - STOP_LOSS)) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        benchedUntil.set(symbol, tradable + BENCH_BARS);
      }
    }
    if (exits.length > 0) {
      pendingBuys = null;
      return exits;
    }

    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    if (tradable < FIRST_REBALANCE || (tradable - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const targets = targetWeights(state, tradable);
    const band = tradable >= 48 && filledTrades < 10 ? BAND_LATE : BAND;
    const bandValue = band * Number(state.equity);
    const sells: OrderInput[] = [];
    const buys = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const current = Number(positionValue(state, symbol));
      const target = (targets.get(symbol) ?? 0) * Number(state.equity);
      if (current - target > bandValue) {
        const p = state.positions.get(symbol);
        if (p === undefined || p.qty === 0n) continue;
        const qty =
          target <= 0 ? p.qty : (p.qty * BigInt(Math.floor(current - target))) / BigInt(Math.floor(current));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (target - current > bandValue) {
        buys.set(symbol, targets.get(symbol) ?? 0);
      }
    }
    if (sells.length > 0) {
      pendingBuys = buys.size > 0 ? buys : null;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
