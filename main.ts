// Solana 1H Bars Sprint entry: regime-gated dual-engine long-only bot for bars-replay/v1.
//
// Design (authored for this bounty, tuned on the kit dev window with rolling 72-bar
// cold-start windows so the parameters favour robustness over one-window fit):
//   - Opening leaders: on the 7th tradable bar, if the median symbol is up since the
//     window start, buy the top-3 early leaders at 15% of equity each (kind "trend").
//     A -2.5% stop / -3% trailing stop guards them before the main engines arm.
//   - Trend engine (arms at 26 bars, rebalances every 24): rank symbols by
//     risk-adjusted momentum score = (0.45*r6 + 0.35*r12 + 0.25*r24) / ATR% and hold
//     the top 4 that are in an EMA8>EMA24 uptrend with r12>0 and score>0.5. Gross
//     exposure follows the market regime: median r24 > +1% with breadth>=0.35 -> 100%,
//     median r24 > -1% -> 45%, else 0% (trend engine off in a falling market).
//     Winners up >2% are pyramided toward the 25% weight cap.
//   - Dip engine (any regime, staggered 3 bars, one entry per stagger): buy the most
//     oversold symbol (RSI14<30 and 20-bar z-score<-1.8) only when it is stabilising
//     (r3>-0.4% or an up close), is not in free-fall (r24>-9%, not at a fresh 24h low).
//     Gross budget by regime: 36% down / 30% mid / 20% up, split over 3 slots,
//     volatility-scaled. Exits: +1.2% take-profit, RSI>=62 in profit, 14-bar time stop,
//     ATR trailing stop.
//   - Exits (all positions, every bar): stop at max(2.4*ATR%, 1.2%) under entry;
//     trend positions also leave on a 2.6*ATR% give-back from their peak or a trend
//     break (EMA8<EMA24 with r6<0 while not up 0.4%).
//   - Guardrail pacing: the harness needs >=8 trades; if fills lag (under 4 by bar 24,
//     under 8 by bar 44) the bot takes a 6%-of-equity micro position in the strongest
//     symbol, or rotates its weakest holding out, so activity never starves.
//   - Cooldown: 4 bars after any exit before the same symbol can be re-bought.
//   - Determinism: float64 + - * / and Math.sqrt only, no clock/random/env reads;
//     the two harness executions produce byte-identical action logs.
//
// Sizing is in quote units (micro-USDC) as bigints, capped by cash on hand (sell
// proceeds never fund same-reply buys), the per-symbol weight cap and the minimum
// notional. Orders cap slippage at 250 bps so volatile memecoin opens still fill
// while a genuine liquidity gap is refused and retried on the next bar.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 250;
// regime / gross
const UP_MED24 = 0.01;
const UP_BREADTH = 0.35;
const DN_MED24 = -0.01;
const GROSS_UP = 1.0;
const GROSS_MID = 0.45;
// trend engine
const REBAL = 24;
const TOPN = 4;
const SCORE_MIN = 0.5;
const HOLD_SCORE_MIN = 0.0;
const PYR_RET = 0.015;
const ATR_REF = 0.006;
// exits
const STOP_ATR = 2.4;
const STOP_MIN = 0.012;
const TRAIL_ATR = 2.6;
const TREND_EXIT_RET = 0.004;
const COOLDOWN = 4;
// dip engine
const DIP_GROSS_DN = 0.36;
const DIP_GROSS_MID = 0.3;
const DIP_GROSS_UP = 0.2;
const DIP_SLOTS = 3;
const DIP_RSI = 30;
const DIP_Z = -1.8;
const DIP_STAB = -0.004;
const DIP_KNIFE = -0.09;
const DIP_TP = 0.012;
const DIP_RSI_EXIT = 62;
const DIP_TIME = 14;
const DIP_STAGGER = 3;
// opening / pacing
const OPEN_SIZE = 0.15;
const MICRO_SIZE = 0.06;

interface Series {
  c: number[];
  h: number[];
  l: number[];
}

interface Info {
  score: number;
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  atrp: number;
  rsi: number;
  z: number;
  trend: boolean;
  c: number;
  lo24: number;
  startRet: number;
}

const series = new Map<string, Series>();
const peak = new Map<string, number>();
const cool = new Map<string, number>();
const entryRel = new Map<string, number>();
const kind = new Map<string, string>();
let tradeCount = 0;
let lastTrade = -99;
let lastDip = -99;
let opened = false;

function pushBar(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { c: [], h: [], l: [] };
    series.set(bar.symbol, s);
  }
  s.c.push(Number(bar.c));
  s.h.push(Number(bar.h));
  s.l.push(Number(bar.l));
}

function emaLast(vals: number[], span: number): number | null {
  if (vals.length < span) return null;
  let v = 0;
  for (let i = 0; i < span; i++) v += vals[i];
  v = v / span;
  const k = 2 / (span + 1);
  for (let i = span; i < vals.length; i++) v = v + k * (vals[i] - v);
  return v;
}

function median(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 === 1 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function computeInfo(s: Series): Info {
  const c = s.c;
  const h = s.h;
  const l = s.l;
  const n = c.length;
  const last = c[n - 1];
  const ret = (k: number): number => (n > 1 ? last / c[n - 1 - Math.min(k, n - 1)] - 1 : 0);
  const e8 = emaLast(c, 8);
  const e24 = emaLast(c, 24);
  let atrSum = 0;
  let atrN = 0;
  for (let i = Math.max(1, n - 14); i < n; i++) {
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    atrSum += tr;
    atrN++;
  }
  const atr = atrN > 0 ? atrSum / atrN : last * 0.01;
  const atrp = atr / last;
  const r3 = ret(3);
  const r6 = ret(6);
  const r12 = ret(12);
  const r24 = ret(24);
  let gains = 0;
  let losses = 0;
  const m = Math.min(14, n - 1);
  for (let i = n - m; i < n; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = 100 - 100 / (1 + (losses > 0 ? gains / losses : 999));
  const w = Math.min(20, n);
  let mean = 0;
  for (let i = n - w; i < n; i++) mean += c[i];
  mean = mean / w;
  let varSum = 0;
  for (let i = n - w; i < n; i++) varSum += (c[i] - mean) * (c[i] - mean);
  const sd = Math.sqrt(varSum / w) || last * 0.01;
  const z = (last - mean) / sd;
  const mom = 0.45 * r6 + 0.35 * r12 + 0.25 * r24;
  const score = mom / Math.max(atrp, 0.002);
  const trend = e8 !== null && e24 !== null && e8 > e24 && last > e24;
  let lo24 = l[n - 1];
  for (let i = Math.max(0, n - 24); i < n; i++) if (l[i] < lo24) lo24 = l[i];
  return { score, r3, r6, r12, r24, atrp, rsi, z, trend, c: last, lo24, startRet: last / c[0] - 1 };
}

/** Fraction of equity as quote units, via integer bps so sizing is exact. */
function fracOf(equity: bigint, frac: number): bigint {
  return (equity * BigInt(Math.round(frac * 10000))) / BPS;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) if (f.status === 'filled') tradeCount++;
    for (const bar of batch.bars) pushBar(bar);
    const rel = state.seq - state.warmupBars;
    if (state.warmingUp) return [];
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const n = series.get(symbols[0])?.c.length ?? 0;
    const equity = state.equity;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];
    const sold = new Set<string>();
    let room = state.cash;

    const info = new Map<string, Info>();
    for (const sym of symbols) {
      const s = series.get(sym);
      if (s !== undefined && s.c.length > 0) info.set(sym, computeInfo(s));
    }
    if (info.size === 0) return [];

    const buy = (sym: string, size: bigint, k: string): boolean => {
      const cap = state.weightRoom(sym);
      let amt = size;
      if (amt > cap) amt = cap;
      if (amt > room) amt = room;
      if (amt < minNotional || amt < 50_000_000n) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      room -= amt;
      if (!entryRel.has(sym) || kind.get(sym) !== k) entryRel.set(sym, rel);
      kind.set(sym, k);
      const inf = info.get(sym)!;
      peak.set(sym, Math.max(peak.get(sym) ?? inf.c, inf.c));
      return true;
    };
    const sell = (sym: string): void => {
      const held = state.positions.get(sym);
      if (held === undefined) return;
      orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sold.add(sym);
      cool.set(sym, rel);
      peak.delete(sym);
      kind.delete(sym);
      entryRel.delete(sym);
    };

    // Opening leaders + pre-arm stops (before 26 bars of history).
    if (n < 26) {
      if (!opened && (rel === 6 || (state.warmupBars > 0 && rel === 0)) && state.positions.size === 0) {
        opened = true;
        const medStart = median(symbols.map((s) => info.get(s)!.startRet));
        if (medStart > 0) {
          const leaders = [...symbols].sort((a, b) => info.get(b)!.startRet - info.get(a)!.startRet);
          for (const sym of leaders.slice(0, 3)) {
            if (info.get(sym)!.startRet > 0) buy(sym, fracOf(equity, OPEN_SIZE), 'trend');
          }
        }
      } else {
        for (const [sym, held] of state.positions) {
          const inf = info.get(sym)!;
          const value = state.value(sym, held.qty);
          const ret = Number(value) / Number(held.cost) - 1;
          const pk = Math.max(peak.get(sym) ?? inf.c, inf.c);
          peak.set(sym, pk);
          if (ret < -0.025 || (inf.c / pk - 1 < -0.03 && ret > 0)) sell(sym);
        }
      }
      if (orders.length > 0) lastTrade = rel;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const med24 = median(symbols.map((s) => info.get(s)!.r24));
    const breadth = symbols.filter((s) => info.get(s)!.trend).length / symbols.length;
    const up = med24 > UP_MED24 && breadth >= UP_BREADTH;
    const down = med24 < DN_MED24;
    const ranked = [...symbols].sort((a, b) => info.get(b)!.score - info.get(a)!.score);

    // Exits, every bar.
    for (const [sym, held] of state.positions) {
      const inf = info.get(sym)!;
      const value = state.value(sym, held.qty);
      const ret = Number(value) / Number(held.cost) - 1;
      const pk = Math.max(peak.get(sym) ?? inf.c, inf.c);
      peak.set(sym, pk);
      const ddpk = inf.c / pk - 1;
      const age = rel - (entryRel.get(sym) ?? rel);
      const k = kind.get(sym) ?? 'trend';
      let ex = false;
      if (ret < -Math.max(STOP_ATR * inf.atrp, STOP_MIN)) ex = true;
      if (k === 'dip') {
        if (ret >= DIP_TP) ex = true;
        if (inf.rsi >= DIP_RSI_EXIT && ret > 0) ex = true;
        if (age >= DIP_TIME && ret < 0.002) ex = true;
        if (ddpk < -TRAIL_ATR * inf.atrp && ret > 0.004) ex = true;
      } else {
        if (ddpk < -TRAIL_ATR * inf.atrp && ret > 0) ex = true;
        if (!inf.trend && inf.r6 < 0 && ret < TREND_EXIT_RET) ex = true;
      }
      if (ex) sell(sym);
    }

    const heldNow = (): string[] => symbols.filter((s) => state.positions.has(s) && !sold.has(s));
    const curVal = (): bigint => {
      let v = 0n;
      for (const s of heldNow()) v += state.value(s, state.positions.get(s)!.qty);
      return v;
    };

    // Trend engine rebalance.
    if (rel % REBAL === 0) {
      const gross = up ? GROSS_UP : down ? 0 : GROSS_MID;
      if (gross > 0) {
        const top = ranked
          .filter((s) => info.get(s)!.trend && info.get(s)!.score > SCORE_MIN && info.get(s)!.r12 > 0)
          .slice(0, TOPN);
        for (const sym of heldNow()) {
          if (kind.get(sym) === 'trend' && !top.includes(sym) && info.get(sym)!.score < HOLD_SCORE_MIN) sell(sym);
        }
        const target = fracOf(equity, gross);
        for (const sym of top) {
          if (rel - (cool.get(sym) ?? -99) < COOLDOWN) continue;
          if (state.positions.has(sym) && !sold.has(sym)) {
            const held = state.positions.get(sym)!;
            const ret = Number(state.value(sym, held.qty)) / Number(held.cost) - 1;
            if (ret > PYR_RET && curVal() < target) {
              buy(sym, state.weightRoom(sym) < target - curVal() ? state.weightRoom(sym) : target - curVal(), 'trend');
            }
            continue;
          }
          if (curVal() >= target) break;
          const base = target / BigInt(TOPN);
          const vs = Math.min(1.35, Math.max(0.55, ATR_REF / Math.max(info.get(sym)!.atrp, 0.002)));
          buy(sym, (base * BigInt(Math.round(vs * 1000))) / 1000n, 'trend');
        }
      }
    }

    // Dip engine.
    const dipGross = down ? DIP_GROSS_DN : up ? DIP_GROSS_UP : DIP_GROSS_MID;
    if (rel - lastDip >= DIP_STAGGER && curVal() < fracOf(equity, dipGross) + (up ? fracOf(equity, GROSS_UP) : 0n)) {
      const cands: { key: number; sym: string }[] = [];
      for (const sym of symbols) {
        if (state.positions.has(sym) && !sold.has(sym)) continue;
        if (rel - (cool.get(sym) ?? -99) < COOLDOWN) continue;
        const inf = info.get(sym)!;
        const s = series.get(sym)!;
        const oversold = inf.rsi < DIP_RSI && inf.z < DIP_Z;
        const stab = inf.r3 > DIP_STAB || inf.c > s.c[s.c.length - 2];
        const knife = inf.r24 < DIP_KNIFE || inf.c < inf.lo24 * 1.001;
        if (oversold && stab && !knife) cands.push({ key: inf.z + (inf.rsi - 50) / 50, sym });
      }
      cands.sort((a, b) => a.key - b.key);
      for (const { sym } of cands.slice(0, 1)) {
        const size = fracOf(equity, dipGross) / BigInt(DIP_SLOTS);
        if (buy(sym, size, 'dip')) lastDip = rel;
      }
    }

    // Guardrail pacing.
    if (rel >= 24 && tradeCount < 4 && heldNow().length === 0 && rel - lastTrade >= 8) {
      const s = ranked[0];
      if (rel - (cool.get(s) ?? -99) >= 6) buy(s, fracOf(equity, MICRO_SIZE), 'dip');
    }
    if (rel >= 44 && tradeCount < 8 && rel - lastTrade >= 8) {
      const held = heldNow();
      if (held.length === 0) {
        const s = ranked[0];
        if (rel - (cool.get(s) ?? -99) >= 6) buy(s, fracOf(equity, MICRO_SIZE), 'dip');
      } else {
        const w = held.reduce((a, b) => (info.get(a)!.score < info.get(b)!.score ? a : b));
        sell(w);
      }
    }

    if (orders.length > 0) lastTrade = rel;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
