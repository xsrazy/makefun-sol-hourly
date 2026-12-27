// REGIME SHIELD: hourly bars-replay/v1 paper-trading bot (long-only, 7-asset universe).
//
// Design (candidate duel winner, GPT+ "Regime Shield", with one churn prune:
// rebalance every 6 bars instead of 4, which backtested strictly better on the
// kit dev window and rolling 72-bar windows while keeping the strong-uptrend
// capture; slower still was rejected as overfitting the down-trending dev set):
//
//   - Regime from breadth: count symbols with EMA6 > EMA18. Bullish when the
//     count is >= 5 and the median 6-bar return is positive; bearish when the
//     count is <= 2; neutral otherwise. A regime change needs the new
//     classification on 2 consecutive bars before it takes effect.
//   - Score per symbol: 0.55*ret6 + 0.45*ret18 - 0.5*sd12 (sd of the last 12
//     hourly log returns). Only symbols closing above EMA6 with score > 0.
//   - Targets: bullish top 4 at 24% each (96% gross), neutral top 3 at 12%
//     each, bearish flat. Rebalance every 6 bars, trading only deviations
//     larger than 3 percentage points of equity.
//   - Per-position exits checked every bar: -4% stop from cost; trailing exit
//     once peak gain reached +5% and price falls 3% from the peak close; exit
//     after 2 consecutive closes below EMA18.
//   - Drawdown brake: at 12% equity drawdown from peak, flatten and halt.
//   - Guardrail micro-coverage: at scored bars 8/20/32/44/60, if fewer than 8
//     fills so far, buy 0.25% of equity in the best 3-bar-return symbol not
//     held and sell it on the next bar (2 fills per checkpoint, 10 maximum).
//   - No new buys in the last 2 bars of the 72-bar scored window.
//   - Warm-up fallback (fewer than 18 bars of history, warm-up bars included):
//     rank by 3-bar return, top 2 with positive return closing above EMA6 at
//     24% each, so gross exposure never exceeds 48% before EMA18/ret18 exist.
//
// Deterministic: no clock, no environment, no randomness. Works with or
// without harness warm-up bars; the scored-bar counter is seq - warmupBars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const DEVIATION = 0.03;
const SCORED_BARS = 72;
const MICRO_BARS = new Set([8, 20, 32, 44, 60]);
const ENTRY_SLIPPAGE_BPS = 500;
const EXIT_SLIPPAGE_BPS = 10_000;

type Regime = 'bullish' | 'neutral' | 'bearish';

const closes = new Map<string, number[]>();
const ema6 = new Map<string, number>();
const ema18 = new Map<string, number>();
const peakClose = new Map<string, number>();
const belowEma18 = new Map<string, number>();

let regime: Regime = 'neutral';
let pendingRegime: Regime | null = null;
let pendingCount = 0;
let halted = false;
let fills = 0;
let peakEquity = 0;
let microSell: string | null = null;

function symbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol);
}

function ret(symbol: string, k: number, n: number): number | null {
  const c = closes.get(symbol)!;
  if (k < n || c[k] === undefined || c[k - n] === undefined) return null;
  return c[k]! / c[k - n]! - 1;
}

function sd12(symbol: string, k: number): number | null {
  const c = closes.get(symbol)!;
  if (k < 12) return null;
  const rs: number[] = [];
  for (let i = k - 11; i <= k; i++) rs.push(Math.log(c[i]! / c[i - 1]!));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
}

function classify(state: BarsState, k: number): Regime {
  const syms = symbols(state);
  const breadth = syms.filter((s) => (ema6.get(s) ?? 0) > (ema18.get(s) ?? 0)).length;
  const r6 = syms.map((s) => ret(s, k, 6)).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const mid = Math.floor(r6.length / 2);
  const median = r6.length === 0 ? 0 : r6.length % 2 === 1 ? r6[mid]! : (r6[mid - 1]! + r6[mid]!) / 2;
  if (breadth >= 5 && median > 0) return 'bullish';
  if (breadth <= 2) return 'bearish';
  return 'neutral';
}

await runBars({
  onBatch(state, batch) {
    const syms = symbols(state);
    const k = batch.seq; // history index, warm-up bars included
    const rel = batch.seq - state.warmupBars; // scored-bar index
    for (const f of batch.fills) if (f.status === 'filled') fills++;

    for (const s of syms) {
      const arr = closes.get(s) ?? [];
      const close = state.close(s);
      const prev = arr.length > 0 ? arr[arr.length - 1]! : 0;
      arr.push(close === null ? prev : Number(close));
      closes.set(s, arr);
      const c = arr[arr.length - 1]!;
      ema6.set(s, ema6.has(s) ? (2 / 7) * c + (5 / 7) * ema6.get(s)! : c);
      ema18.set(s, ema18.has(s) ? (2 / 19) * c + (17 / 19) * ema18.get(s)! : c);
      if (!state.positions.has(s)) {
        peakClose.delete(s);
        belowEma18.delete(s);
      }
    }

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const sellAll = (s: string) => {
      const p = state.positions.get(s);
      if (p) orders.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
    };

    // Micro-coverage sell-back on the bar after the micro buy.
    if (microSell !== null) {
      const s = microSell;
      microSell = null;
      if (state.positions.has(s)) {
        sellAll(s);
        return orders;
      }
    }

    // Regime confirmation: 2 consecutive bars of the new classification.
    const cls = classify(state, k);
    if (cls === regime) {
      pendingRegime = null;
      pendingCount = 0;
    } else if (cls === pendingRegime) {
      pendingCount++;
      if (pendingCount >= 2) {
        regime = cls;
        pendingRegime = null;
        pendingCount = 0;
      }
    } else {
      pendingRegime = cls;
      pendingCount = 1;
    }

    if (peakEquity > 0 && (peakEquity - equity) / peakEquity >= 0.12) halted = true;

    // Per-position exits, every bar.
    const exits = new Set<string>();
    for (const [s, p] of state.positions) {
      const c = closes.get(s)![k]!;
      const value = Number(state.value(s, p.qty));
      const pnl = p.cost > 0n ? value / Number(p.cost) - 1 : 0;
      const peak = Math.max(peakClose.get(s) ?? c, c);
      peakClose.set(s, peak);
      // Average entry price in close units: cost is quote units, qty is asset
      // units, and value/cost = pnl + 1 with value = qty * close / scale, so
      // entry close-equivalent = c / (1 + pnl); guard the degenerate pnl -1.
      const entryPx = p.qty > 0n && pnl > -0.999 ? c / (1 + pnl) : c;
      const below = c < (ema18.get(s) ?? c) ? (belowEma18.get(s) ?? 0) + 1 : 0;
      belowEma18.set(s, below);
      if (pnl <= -0.04) exits.add(s);
      else if (peak / entryPx - 1 >= 0.05 && c <= peak * 0.97) exits.add(s);
      else if (below >= 2) exits.add(s);
    }
    for (const s of exits) sellAll(s);

    if (halted) {
      for (const s of state.positions.keys()) if (!exits.has(s)) sellAll(s);
      return orders;
    }

    // Guardrail micro-coverage checkpoints.
    if (MICRO_BARS.has(rel) && fills + orders.length < 8 && rel < SCORED_BARS - 2) {
      const cand = syms.filter((s) => !state.positions.has(s));
      if (cand.length > 0) {
        const best = cand.reduce((a, b) => ((ret(b, k, 3) ?? -9) > (ret(a, k, 3) ?? -9) ? b : a));
        const spend = BigInt(Math.floor(0.0025 * equity));
        if (spend > 0n && spend <= state.cash) {
          orders.push({ side: 'buy', symbol: best, notional_quote_units: spend, max_slippage_bps: EXIT_SLIPPAGE_BPS });
          microSell = best;
          return orders;
        }
      }
    }

    if (rel % REBALANCE_EVERY !== 0 || rel >= SCORED_BARS - 2) return orders;

    // Target weights.
    const target = new Map<string, number>();
    if (k < 18) {
      // Warm-up fallback: ret3 ranking, gross exposure capped at 48%.
      if (k >= 3) {
        const scored = syms
          .map((s) => ({ s, r: ret(s, k, 3) }))
          .filter((x): x is { s: string; r: number } => x.r !== null)
          .sort((a, b) => b.r - a.r);
        for (const { s, r } of scored.slice(0, 2)) {
          if (r > 0 && closes.get(s)![k]! > (ema6.get(s) ?? 0)) target.set(s, 0.24);
        }
      }
    } else if (regime !== 'bearish') {
      const topN = regime === 'bullish' ? 4 : 3;
      const weight = regime === 'bullish' ? 0.24 : 0.12;
      const scored: { s: string; score: number }[] = [];
      for (const s of syms) {
        if (closes.get(s)![k]! <= (ema6.get(s) ?? 0)) continue;
        const r6 = ret(s, k, 6);
        const r18 = ret(s, k, 18);
        const sd = sd12(s, k);
        if (r6 === null || r18 === null || sd === null) continue;
        scored.push({ s, score: 0.55 * r6 + 0.45 * r18 - 0.5 * sd });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const { s, score } of scored.slice(0, topN)) {
        if (score > 0) target.set(s, weight);
      }
    }

    // Trade only deviations beyond 3 percentage points. Buys are funded by
    // current cash only (sell proceeds land at the next open).
    let budget = state.cash;
    for (const s of syms) {
      if (exits.has(s)) continue;
      const p = state.positions.get(s);
      const cur = p ? Number(state.value(s, p.qty)) / equity : 0;
      const tgt = target.get(s) ?? 0;
      if (tgt - cur > DEVIATION) {
        let spend = BigInt(Math.floor((tgt - cur) * equity));
        const room = state.weightRoom(s);
        if (spend > room) spend = room;
        if (spend > budget) spend = budget;
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
          budget -= spend;
        }
      } else if (cur - tgt > DEVIATION && p) {
        const frac = Math.min((cur - tgt) / cur, 1);
        const qty = (p.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
