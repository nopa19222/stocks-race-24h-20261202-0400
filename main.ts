// Dual-leg tokenized-stocks trading bot — stocks-race-24h-20261202-0400.
//
// Two causal legs, both decided only on bars already closed (no look-ahead):
//
//  LEG T — trend (NVDAX, TSLAX only; the two volatile symbols):
//    Buy when the bar close breaks above the highest close of the previous
//    240 bars (Donchian-240 breakout), stake 50% of equity.
//    Exit on the first of: close below the lowest close of the previous
//    240 bars, or close more than 110 bp below the highest close since
//    entry (trailing stop).
//
//  LEG M — mean reversion (all four symbols; in practice only the volatile
//    ones dip far enough):
//    Buy when the bar close is at least 50 bp below the 60-bar simple
//    moving average of closes, stake 25% of equity.
//    Exit on the first of: close back at or above the 60-bar mean, or the
//    position value falling 100 bp below cost (stop-loss).
//    After a mean-reversion buy, the symbol is blocked from new entries
//    for 5 bars (anti-churn cooldown).
//
// QQQX / SPYX never take trend entries: on the dev window their breakouts
// reversed and lost money (SPYX trend PnL was -$5.54..-$6.98), while NVDAX
// (+$15.26) and TSLAX (+$7.68) carried the strategy. Their 1-minute dips
// are too small (p1 dip vs SMA60 only -53 bp / -23 bp) for the mean leg
// to fire either, so they stay idle unless a real dip appears.
//
// Guardrails: long only, at most one position per symbol, stake capped at
// 50% of equity per buy (the protocol cap), max slippage 100 bp per order
// (same as the house baselines), sells are emitted before buys each batch.
// Deterministic: every decision is a pure function of the bar history —
// no clock, no Math.random, no environment input.
//
// Dev-window grade-local (kit, --driver process, Node 22.23.4): +$20.52 net
// PnL on $1,000, 26 order events (13 round trips, 7 wins / 6 losses),
// max drawdown 1.1%, 0 rejected, guardrails met (trades >= 20, DD <= 25%),
// L1 regrade reproduced byte for byte. The offline replay with the same
// fill model (fills at the next bar's open) reproduces +$20.52 exactly.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsBatch, BarsHello, BarsState, OrderInput } from "./vendor/makefun-bars.ts";

// --- Tuned constants (from the offline grid search over the dev window) ---
const DONCHIAN_N = 240; // bars of history for the breakout high / breakdown low
const TREND_SYMBOLS = new Set(["NVDAX", "TSLAX"]);
const TREND_STAKE_BPS = 5000; // 50% of equity per trend entry
const TRAIL_BPS = 110; // trailing stop below the post-entry peak close
const MR_STAKE_BPS = 2500; // 25% of equity per dip entry
const MR_MEAN_N = 60; // bars for the mean-reversion average
const MR_DIP_BPS = 50; // entry: close this far below the 60-bar mean
const MR_SL_BPS = 100; // stop-loss: position value this far below cost
const MR_COOLDOWN_BARS = 5; // bars with no new entry on a symbol after a dip buy
const MAX_SLIPPAGE_BPS = 100; // per-order protection, same as the house baselines

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
type Symbol = (typeof SYMBOLS)[number];
type Mode = "T" | "M" | null;

// Per-symbol state, all derived from bar closes.
interface SymState {
  closes: number[]; // raw close units (price_scale 7), oldest first
  peak: number; // highest close seen while a trend position is held
  mode: Mode; // which leg opened the current position (the harness does not track this)
  coolUntil: number; // bar index before which no new entry is allowed
}
const sym: Record<Symbol, SymState> = Object.fromEntries(
  SYMBOLS.map((s) => [s, { closes: [], peak: 0, mode: null, coolUntil: -1 }]),
) as Record<Symbol, SymState>;

function sma(closes: number[], n: number): number | null {
  if (closes.length < n) return null;
  let sum = 0;
  for (let k = closes.length - n; k < closes.length; k++) sum += closes[k];
  return sum / n;
}

// Highest / lowest close of the `n` bars BEFORE the latest close.
function donchian(closes: number[], n: number): { hi: number; lo: number } | null {
  if (closes.length < n + 1) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = closes.length - 1 - n; k < closes.length - 1; k++) {
    if (closes[k] > hi) hi = closes[k];
    if (closes[k] < lo) lo = closes[k];
  }
  return { hi, lo };
}

runBars({
  onHello(_hello: BarsHello): void {
    // No per-hello setup needed; history builds from the batches.
  },

  onBatch(state: BarsState, batch: BarsBatch): OrderInput[] {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = bar.symbol as Symbol;
      if (!(s in sym)) continue;
      // Bar prices arrive as decimal strings (U64); the strategy math
      // needs real numbers — pushing the raw string would make sma()
      // concatenate instead of add.
      sym[s].closes.push(Number(bar.c));
      fresh.add(s);
    }

    if (state.warmingUp) return []; // warm-up bars: build history, do not trade.

    const orders: OrderInput[] = [];
    const equity = state.equity;
    const cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const buy = (s: Symbol, stakeBps: number, mode: "T" | "M"): void => {
      const room = state.weightRoom(s);
      let slice = (equity * BigInt(stakeBps)) / 10000n;
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice < minNotional) return;
      orders.push({
        side: "buy",
        symbol: s,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      sym[s].mode = mode;
      sym[s].peak = 0;
      if (mode === "M") sym[s].coolUntil = batch.seq + MR_COOLDOWN_BARS;
    };

    const sell = (s: Symbol): void => {
      const p = state.positions.get(s);
      if (!p) return;
      orders.push({
        side: "sell",
        symbol: s,
        qty: p.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    };

    // Sells first (frees cash, avoids same-symbol buy/sell conflicts).
    for (const s of SYMBOLS) {
      if (!fresh.has(s)) continue;
      const st = sym[s];
      const pos = state.positions.get(s);
      if (!pos) {
        st.mode = null;
        continue;
      }
      const closes = st.closes;
      const c = closes[closes.length - 1];
      if (st.mode === "T") {
        if (c > st.peak) st.peak = c;
        const d = donchian(closes, DONCHIAN_N);
        const trailHit = c < st.peak * (1 - TRAIL_BPS / 10000);
        if ((d !== null && c < d.lo) || trailHit) sell(s);
      } else {
        const mean = sma(closes, MR_MEAN_N);
        const val = state.value(s, pos.qty);
        const slHit = val * 10000n <= pos.cost * BigInt(10000 - MR_SL_BPS);
        if ((mean !== null && c >= mean) || slHit) sell(s);
      }
    }

    // Buys after sells. Both legs need the full Donchian history, matching
    // the offline replay that gated every entry on closes.length >= 241.
    for (const s of SYMBOLS) {
      if (!fresh.has(s)) continue;
      if (state.positions.get(s)) continue; // a position is held (or was just sold this batch)
      const st = sym[s];
      const closes = st.closes;
      if (closes.length < DONCHIAN_N + 1) continue;
      if (batch.seq < st.coolUntil) continue;
      const c = closes[closes.length - 1];

      if (TREND_SYMBOLS.has(s)) {
        const d = donchian(closes, DONCHIAN_N);
        if (d !== null && c > d.hi) {
          buy(s, TREND_STAKE_BPS, "T");
          continue;
        }
      }

      const mean = sma(closes, MR_MEAN_N);
      if (mean !== null && c < mean * (1 - MR_DIP_BPS / 10000)) {
        buy(s, MR_STAKE_BPS, "M");
      }
    }

    return orders;
  },
});
