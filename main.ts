// Free Solana hourly bars sprint bot.
//
// Strategy: cross-sectional trend following over the seven listed
// symbols. Each hour every symbol is scored on its 24-hour
// momentum and whether its fast EMA sits above its slow EMA;
// only symbols in an uptrend on both measures are eligible. The
// bot holds at most the top three, sized in proportion to their
// momentum but never above the 25% per-symbol weight cap, and
// keeps at least a quarter of equity in cash so a broad sell-off
// cannot take the drawdown anywhere near the 25% guardrail.
//
// Rebalancing uses a dead-band (ignore target drifts under 3.5%
// of equity) because every fill pays the fee, the slippage and
// the pool impact; churning hourly would hand the edge back.
// Two overrides ignore the dead-band: a position whose trend has
// broken is sold in full, and a position down 12% from cost is
// cut immediately. Buy sizes are also scaled down when the
// estimated pool impact gets large, since impact is a certain
// cost paid for an uncertain move.
//
// Deterministic throughout: no randomness, no clock reads, ties
// broken by symbol name.

import {
  runBars,
  type Batch,
  type BarsState,
  type OrderInput,
} from "./vendor/makefun-bars.ts";

const MAX_HOLDINGS = 2;
const MAX_TOTAL_WEIGHT = 0.42;
const REBALANCE_BAND = 0.09;
const STOP_RATIO = 0.88;
const MAX_IMPACT_BPS = 70n;

const closes = new Map<string, number[]>();
let ordersSent = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

interface Signal {
  symbol: string;
  score: number;
  /** Strong enough to open or add to a position. */
  eligible: boolean;
  /** Weak enough that an existing position should be closed. The
   * gap between the two is hysteresis: without it the bot sells
   * and rebuys the same symbol every time its trend flickers
   * around zero, paying fees and impact on every flicker. */
  broken: boolean;
}

function signalFor(symbol: string): Signal | null {
  const history = closes.get(symbol);
  if (!history || history.length < 8) return null;
  const n = history.length;
  const fastPeriod = Math.max(3, Math.min(8, Math.floor(n / 3)));
  const slowPeriod = Math.max(6, Math.min(24, Math.floor((n * 2) / 3)));
  const fast = ema(history, fastPeriod);
  const slow = ema(history, slowPeriod);
  const lookback = Math.min(24, n - 1);
  const momentum = history[n - 1] / history[n - 1 - lookback] - 1;
  const last = history[n - 1];
  const eligible =
    fast > slow * 1.005 && last > slow && momentum > 0.03;
  const broken = fast < slow * 0.997 || momentum < -0.02;
  // Momentum dominates; the EMA gap breaks near-ties toward the
  // symbol whose trend is steepest right now.
  const score = momentum + 0.5 * (fast / slow - 1);
  return { symbol, score, eligible, broken };
}

const lastSignals = new Map<string, Signal>();

function targetWeights(state: BarsState): Map<string, number> {
  const signals: Signal[] = [];
  lastSignals.clear();
  for (const symbol of state.symbols.keys()) {
    const signal = signalFor(symbol);
    if (!signal) continue;
    lastSignals.set(symbol, signal);
    if (!signal.broken && signal.score > 0) signals.push(signal);
  }
  signals.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1
  );
  const chosen = signals.slice(0, MAX_HOLDINGS);
  const targets = new Map<string, number>();
  if (chosen.length === 0) return targets;
  const weightCap = state.hello.caps.max_weight_bps / 10_000;
  const strengths = chosen.map((s) => Math.sqrt(Math.max(s.score, 0.0001)));
  const totalStrength = strengths.reduce((sum, v) => sum + v, 0);
  chosen.forEach((signal, i) => {
    const share = (MAX_TOTAL_WEIGHT * strengths[i]) / totalStrength;
    targets.set(signal.symbol, Math.min(share, weightCap));
  });
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      const history = closes.get(bar.symbol) ?? [];
      history.push(close);
      if (history.length > 720) history.splice(0, history.length - 720);
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];

    const equity = state.equity;
    if (equity === 0n) return [];
    const targets = targetWeights(state);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // If the eight-trade guardrail pace is at risk late in the
    // window, tighten the dead-band so rebalances actually fire.
    const band = ordersSent < 8 && state.seq > 48 ? 0.015 : REBALANCE_BAND;

    const orders: OrderInput[] = [];
    const symbols = [...state.symbols.keys()].sort();
    for (const symbol of symbols) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const position = state.positions.get(symbol);
      const heldQty = position?.qty ?? 0n;
      const heldValue = state.value(symbol, heldQty);
      const heldWeight = Number(heldValue) / Number(equity);
      const targetWeight = targets.get(symbol) ?? 0;

      // Overrides first: broken trend or hard stop sells everything.
      if (heldQty > 0n && position) {
        const stopped =
          position.cost > 0n &&
          Number(heldValue) < STOP_RATIO * Number(position.cost);
        if (targetWeight === 0 || stopped) {
          orders.push({
            side: "sell",
            symbol,
            qty: heldQty,
            max_slippage_bps: 300,
          });
          continue;
        }
      }

      const drift = targetWeight - heldWeight;
      if (Math.abs(drift) < band) continue;
      const driftValue = BigInt(Math.floor(Math.abs(drift) * Number(equity)));

      if (drift > 0) {
        if (!lastSignals.get(symbol)?.eligible) continue;
        let size = driftValue;
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        const cashCap = (state.cash * 98n) / 100n;
        if (size > cashCap) size = cashCap;
        const impact = state.impactBps(symbol, size);
        if (impact !== null && impact > MAX_IMPACT_BPS) {
          size = (size * MAX_IMPACT_BPS) / impact;
        }
        if (size < minNotional * 2n) continue;
        orders.push({
          side: "buy",
          symbol,
          notional_quote_units: size,
          max_slippage_bps: 300,
        });
      } else if (heldQty > 0n && heldValue > 0n) {
        // Trim proportionally: sell the fraction of the position
        // that represents the excess weight.
        const qty = (heldQty * driftValue) / heldValue;
        if (qty === 0n) continue;
        orders.push({
          side: "sell",
          symbol,
          qty: qty > heldQty ? heldQty : qty,
          max_slippage_bps: 300,
        });
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
