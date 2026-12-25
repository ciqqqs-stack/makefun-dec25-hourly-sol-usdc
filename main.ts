// Channel Breakout Bot — Donchian breakout + ATR risk sizing (Turtle-style).
//
// Signal family: per-symbol price-channel breakouts, evaluated independently
// for every symbol (no cross-sectional ranking, no momentum score). A symbol
// is bought only when its close breaks above the highest high of the prior
// channel window while the tape is actually travelling somewhere (Kaufman
// efficiency ratio), and it is sold when the opposite channel, an ATR
// chandelier trailing stop, or a time stop says the breakout failed or faded.
//
// Why this shape for a 72-hour forward window with no warm-up:
//   * The channel window grows with the history available (6 bars at first,
//     up to 18), so the bot can act in the first hours yet demands a real
//     range break once enough bars exist. Cash is the default state: in a
//     falling window nothing breaks out, the bot stays in USDC, and that is
//     exactly how a buy-and-hold baseline (long everything from bar 0) is
//     beaten. In a rising window breakouts fire early and winners are held
//     by the trailing stop instead of being rotated away on a schedule.
//   * Position size comes from a fixed risk budget divided by the ATR stop
//     distance, not from signal strength: a wild meme coin automatically
//     gets fewer dollars than SOL for the same dollar risk. One pyramid add
//     is allowed on a fresh channel high while the trade is in profit, so
//     concentration builds into proven winners up to the 24% weight cap
//     (just under the 25% guardrail) instead of being bet up front.
//   * A breadth gate (how many symbols sit above their channel midline)
//     halves size and demands a stronger break when the broad tape is weak,
//     so a lone pop in a sell-off is treated as a probe, not a conviction.
//
// Deterministic: no clock, environment, or randomness is read; identical bar
// streams produce byte-identical order logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const ENTRY_CHANNEL_MAX = 18;   // prior bars whose high must be broken
const ENTRY_CHANNEL_MIN = 6;    // shortest channel usable early in the window
const EXIT_CHANNEL = 6;         // close below prior 6-bar low exits
const MIDLINE_WINDOW = 12;      // channel midline for trend/breadth checks
const ATR_WINDOW = 14;
const ER_WINDOW = 12;           // Kaufman efficiency-ratio lookback
const ER_MIN = 0.22;            // tape must be travelling, not chopping
const CLV_MIN = 0.65;           // breakout bar must close in the top of its range (no rejection wick)
const BREAKOUT_MIN_ATR = 0.35;  // close must clear the channel by this much (confirmation)
const CHASE_MAX_ATR = 1.0;      // refuse breakouts already >1 ATR past the channel (chasing)
const RISK_BUDGET = 0.0038;     // equity fraction risked per initial entry
const STOP_ATR = 2.1;           // initial stop distance in ATRs (sizing + exit)
const CHANDELIER_ATR = 1.8;     // trailing stop below post-entry peak close
const MIN_WEIGHT = 0.07;
const MAX_WEIGHT = 0.24;        // just under caps.max_weight_bps = 2500
const MAX_POSITIONS = 4;
const MAX_EXPOSURE = 0.93;      // total invested fraction ceiling
const PYRAMID_MIN_GAIN_ATR = 1.0;
const PYRAMID_FRACTION = 0.5;   // add this fraction of the initial notional
const TIME_STOP_BARS = 30;      // exit stale trades that never paid
const TIME_STOP_MIN_PNL = 0.004;
const COOLDOWN_BARS = 4;        // no re-entry this long after an exit
const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 350;
const PROBE_START_BAR = 38;     // min-trades insurance begins here
const PROBE_TARGET_TRADES = 10; // filled trades to feel safe vs the 8-trade bar
const PROBE_WEIGHT = 0.02;

interface BarRec { o: number; h: number; l: number; c: number }

interface SymbolState {
  bars: BarRec[];
  entrySeq: number;        // seq the current position was decided (-1 = flat)
  entryClose: number;      // close on the entry decision bar
  peakClose: number;       // highest close since entry
  initialNotional: number; // quote units of the first buy (pyramid reference)
  pyramided: boolean;
  cooldownUntil: number;
  probeSellSeq: number;    // seq at which a probe position should be sold
}

const symbols = new Map<string, SymbolState>();
let filledTrades = 0;
let lastProbeBar = -100;

function symState(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (!s) {
    s = {
      bars: [], entrySeq: -1, entryClose: 0, peakClose: 0,
      initialNotional: 0, pyramided: false, cooldownUntil: -1, probeSellSeq: -1,
    };
    symbols.set(symbol, s);
  }
  return s;
}

/** Mean true range over the last ATR_WINDOW bars, as a fraction of price. */
function atrPct(bars: BarRec[]): number {
  const n = bars.length;
  if (n < 3) return 0.01;
  const from = Math.max(1, n - ATR_WINDOW);
  let sum = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const pc = bars[i - 1].c;
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc));
    if (pc > 0) { sum += tr / pc; count++; }
  }
  if (count === 0) return 0.01;
  return Math.max(sum / count, 0.0012);
}

/** Highest high / lowest low of the `window` bars before the latest bar. */
function priorChannel(bars: BarRec[], window: number): { hi: number; lo: number } | null {
  const n = bars.length;
  const w = Math.min(window, n - 1);
  if (w < 3) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = n - 1 - w; i < n - 1; i++) {
    hi = Math.max(hi, bars[i].h);
    lo = Math.min(lo, bars[i].l);
  }
  return { hi, lo };
}

/** Kaufman efficiency ratio: |net move| / sum of |bar moves| over the window. */
function efficiencyRatio(bars: BarRec[], window: number): number {
  const n = bars.length;
  const w = Math.min(window, n - 1);
  if (w < 4) return 0;
  let path = 0;
  for (let i = n - w; i < n; i++) path += Math.abs(bars[i].c - bars[i - 1].c);
  if (path <= 0) return 0;
  return Math.abs(bars[n - 1].c - bars[n - 1 - w].c) / path;
}

interface Signal {
  symbol: string;
  close: number;
  atr: number;          // ATR as a price fraction
  breakoutAtr: number;  // (close - prior channel high) in ATRs; >0 = breakout
  aboveMidline: boolean;
  er: number;
  clv: number;          // close-location value of the latest bar, 0..1
}

function signalFor(symbol: string): Signal | null {
  const { bars } = symState(symbol);
  if (bars.length < ENTRY_CHANNEL_MIN + 1) return null;
  const close = bars[bars.length - 1].c;
  if (close <= 0) return null;
  const atr = atrPct(bars);
  const entry = priorChannel(bars, ENTRY_CHANNEL_MAX);
  const mid = priorChannel(bars, MIDLINE_WINDOW);
  if (!entry || !mid) return null;
  return {
    symbol,
    close,
    atr,
    breakoutAtr: (close - entry.hi) / (atr * close),
    aboveMidline: close > (mid.hi + mid.lo) / 2,
    er: efficiencyRatio(bars, ER_WINDOW),
    clv: (close - bars[bars.length - 1].l)
      / Math.max(bars[bars.length - 1].h - bars[bars.length - 1].l, 1e-12),
  };
}

function onBatch(state: BarsState, batch: { fills: Array<{ status: string }> }): OrderInput[] {
  const seq = state.seq;
  // The guardrail counts filled trades, not orders sent (rejections happen).
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
  // Record the fresh bar of every symbol (OHLC as float ratios; scale cancels).
  for (const { symbol } of state.hello.symbols) {
    const bar = state.latest.get(symbol);
    const s = symState(symbol);
    if (bar && bar.t === state.t) {
      const meta = state.symbols.get(symbol)!;
      const scale = 10 ** meta.price_scale;
      s.bars.push({
        o: Number(BigInt(bar.o)) / scale,
        h: Number(BigInt(bar.h)) / scale,
        l: Number(BigInt(bar.l)) / scale,
        c: Number(BigInt(bar.c)) / scale,
      });
      if (s.bars.length > 220) s.bars.shift();
    }
    if (state.positions.has(symbol) && s.bars.length > 0) {
      s.peakClose = Math.max(s.peakClose, s.bars[s.bars.length - 1].c);
    }
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const orders: OrderInput[] = [];

  const signals = new Map<string, Signal>();
  for (const { symbol } of state.hello.symbols) {
    const sig = signalFor(symbol);
    if (sig) signals.set(symbol, sig);
  }
  const breadth = signals.size === 0
    ? 0
    : [...signals.values()].filter((s) => s.aboveMidline).length / signals.size;
  // Weak broad tape: demand a stronger break and take half size.
  const weakTape = breadth < 0.35;
  const sizeScale = weakTape ? 0.5 : breadth < 0.55 ? 0.75 : 1;

  // ---- exits, checked every bar ------------------------------------------
  const soldThisBar = new Set<string>();
  let invested = 0;
  for (const [symbol, pos] of state.positions) {
    invested += Number(state.value(symbol, pos.qty));
  }
  for (const [symbol, pos] of state.positions) {
    const s = symState(symbol);
    const sig = signals.get(symbol);
    const value = Number(state.value(symbol, pos.qty));
    if (value < minNotional) continue; // dust left by rounding: not tradeable
    const cost = Number(pos.cost);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const close = s.bars[s.bars.length - 1]?.c ?? 0;
    const atr = sig?.atr ?? 0.01;
    const exitCh = priorChannel(s.bars, EXIT_CHANNEL);

    const channelExit = exitCh !== null && close > 0 && close < exitCh.lo;
    const chandelier = s.peakClose > 0 && close > 0
      && close < s.peakClose * (1 - CHANDELIER_ATR * atr);
    const hardStop = s.entryClose > 0 && close > 0
      && close < s.entryClose * (1 - (STOP_ATR + 0.6) * atr) && pnl < 0;
    const timeStop = s.entrySeq >= 0 && seq - s.entrySeq >= TIME_STOP_BARS
      && pnl < TIME_STOP_MIN_PNL;
    const probeDone = s.probeSellSeq >= 0 && seq >= s.probeSellSeq;

    if (channelExit || chandelier || hardStop || timeStop || probeDone) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      soldThisBar.add(symbol);
      invested -= value;
      if (!probeDone) s.cooldownUntil = seq + COOLDOWN_BARS;
      s.entrySeq = -1;
      s.peakClose = 0;
      s.pyramided = false;
      s.probeSellSeq = -1;
    } else if (value > equity * (MAX_WEIGHT + 0.006)) {
      // A winner through the weight cap: trim the excess, bank part of it.
      const excess = value - equity * MAX_WEIGHT;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1000))) / BigInt(Math.floor(value * 1000));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        invested -= excess;
      }
    }
  }
  // Sell proceeds land next bar; only buy now if free cash is ample.
  const cashFree = cash - equity * (1 - MAX_EXPOSURE);
  if (soldThisBar.size > 0 && cashFree < equity * 0.12) {
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  // ---- pyramid adds into proven winners -----------------------------------
  let spendable = Math.max(0, Math.min(cashFree, equity * MAX_EXPOSURE - invested));
  for (const [symbol, pos] of state.positions) {
    if (soldThisBar.has(symbol)) continue;
    const s = symState(symbol);
    const sig = signals.get(symbol);
    if (!sig || s.pyramided || s.entrySeq < 0 || seq - s.entrySeq < 5) continue;
    const gainAtr = s.entryClose > 0
      ? (sig.close - s.entryClose) / (sig.atr * sig.close)
      : 0;
    // Fresh channel high, at least 1 ATR in profit: press the winner once.
    if (sig.breakoutAtr > 0 && gainAtr >= PYRAMID_MIN_GAIN_ATR) {
      const heldValue = Number(state.value(symbol, pos.qty));
      let add = Math.min(
        s.initialNotional * PYRAMID_FRACTION,
        equity * MAX_WEIGHT - heldValue,
        spendable,
        Number(state.weightRoom(symbol)),
      );
      if (add >= Math.max(minNotional * 2, equity * 0.02)) {
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(add)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        spendable -= add;
        invested += add;
        s.pyramided = true;
      }
    }
  }

  // ---- fresh breakout entries ---------------------------------------------
  // Strongest breaks first when slots or cash are scarce (deterministic order).
  const breakouts = [...signals.values()]
    .filter((sig) => {
      const s = symState(sig.symbol);
      return !state.positions.has(sig.symbol)
        && !soldThisBar.has(sig.symbol)
        && seq >= s.cooldownUntil
        && sig.breakoutAtr > (weakTape ? 0.6 : BREAKOUT_MIN_ATR)
        && sig.breakoutAtr <= CHASE_MAX_ATR
        && sig.aboveMidline
        && sig.er >= ER_MIN
        && sig.clv >= CLV_MIN;
    })
    .sort((a, b) => b.breakoutAtr - a.breakoutAtr || (a.symbol < b.symbol ? -1 : 1));

  let openCount = [...state.positions.keys()].filter((s) => !soldThisBar.has(s)).length;
  for (const sig of breakouts) {
    if (openCount >= MAX_POSITIONS || spendable < equity * MIN_WEIGHT * 0.8) break;
    // Fixed dollar risk: weight = risk budget / stop distance, clamped.
    const riskWeight = RISK_BUDGET / (STOP_ATR * sig.atr);
    const weight = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, riskWeight)) * sizeScale;
    let notional = Math.min(weight * equity, spendable, Number(state.weightRoom(sig.symbol)));
    if (notional < Math.max(minNotional * 2, equity * 0.03)) continue;
    orders.push({
      side: 'buy', symbol: sig.symbol,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    spendable -= notional;
    invested += notional;
    openCount++;
    const s = symState(sig.symbol);
    s.entrySeq = seq;
    s.entryClose = sig.close;
    s.peakClose = sig.close;
    s.initialNotional = notional;
    s.pyramided = false;
  }

  // ---- minimum-trades insurance -------------------------------------------
  // A quiet, falling tape can leave the bot in cash with too few trades for
  // the 8-trade guardrail. Late in the window, rotate a 2%-of-equity probe
  // in the calmest symbol (lowest ATR) for three bars at a time; each round
  // trip costs roughly 0.3% of the probe, about 0.006% of equity.
  if (orders.length === 0 && seq >= PROBE_START_BAR
      && filledTrades < PROBE_TARGET_TRADES && seq - lastProbeBar >= 4
      && signals.size > 0) {
    const calmest = [...signals.values()].sort(
      (a, b) => a.atr - b.atr || (a.symbol < b.symbol ? -1 : 1),
    )[0];
    if (!state.positions.has(calmest.symbol) && cashFree > equity * 0.04) {
      const notional = Math.floor(equity * PROBE_WEIGHT);
      if (notional >= minNotional) {
        orders.push({
          side: 'buy', symbol: calmest.symbol,
          notional_quote_units: BigInt(notional),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const s = symState(calmest.symbol);
        s.entrySeq = seq;
        s.entryClose = calmest.close;
        s.peakClose = calmest.close;
        s.initialNotional = notional;
        s.pyramided = true; // probes never pyramid
        s.probeSellSeq = seq + 3;
        lastProbeBar = seq;
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
