// Causal Capitulation-Washout & Confirmed-Uptrend Solana 1H Bot (agent-fun/bars-replay/v1)
// Speaks hello -> batch -> reply orders on each 1h bar.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

interface SymStats {
  opens: number[];
  highs: number[];
  lows: number[];
  closes: number[];
  ema6: number | null;
  ema18: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  entryBar: number;
  mode: 'washout' | 'trend' | null;
  peakVal: bigint;
  cooldownUntil: number;
}

const MAX_SLIPPAGE_BPS = 150;
const SLOT_WEIGHT_BPS = 2420n;
const stats = new Map<string, SymStats>();
let filledTrades = 0;

function getStats(sym: string): SymStats {
  let s = stats.get(sym);
  if (!s) {
    s = {
      opens: [],
      highs: [],
      lows: [],
      closes: [],
      ema6: null,
      ema18: null,
      rsiGain: null,
      rsiLoss: null,
      entryBar: -1,
      mode: null,
      peakVal: 0n,
      cooldownUntil: -1,
    };
    stats.set(sym, s);
  }
  return s;
}

function updateBar(bar: Bar): void {
  const s = getStats(bar.symbol);
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : null;
  s.opens.push(o);
  s.highs.push(h);
  s.lows.push(l);
  s.closes.push(c);
  if (s.closes.length > 48) {
    s.opens.shift();
    s.highs.shift();
    s.lows.shift();
    s.closes.shift();
  }
  s.ema6 = s.ema6 === null ? c : (c * 2 + s.ema6 * 5) / 7;
  s.ema18 = s.ema18 === null ? c : (c * 2 + s.ema18 * 17) / 19;
  if (prev !== null) {
    const d = c - prev;
    const up = d > 0 ? d : 0;
    const dn = d < 0 ? -d : 0;
    s.rsiGain = s.rsiGain === null ? up : (s.rsiGain * 13 + up) / 14;
    s.rsiLoss = s.rsiLoss === null ? dn : (s.rsiLoss * 13 + dn) / 14;
  }
}


function getRsi(s: SymStats): number {
  if (s.rsiGain === null || s.rsiLoss === null) return 50;
  const tot = s.rsiGain + s.rsiLoss;
  return tot === 0 ? 50 : (100 * s.rsiGain) / tot;
}

function z20(s: SymStats): number | null {
  const n = s.closes.length;
  if (n < 20) return null;
  let sum = 0;
  for (let i = n - 20; i < n; i++) sum += s.closes[i]!;
  const mean = sum / 20;
  let v = 0;
  for (let i = n - 20; i < n; i++) {
    const d = s.closes[i]! - mean;
    v += d * d;
  }
  const std = Math.sqrt(v / 20);
  return std > 0 ? (s.closes[n - 1]! - mean) / std : 0;
}

function isStrongBull(state: BarsState): boolean {
  let up = 0;
  let tot = 0;
  for (const { symbol } of state.hello.symbols) {
    const s = stats.get(symbol);
    if (!s || s.closes.length < 24 || s.ema6 === null || s.ema18 === null) continue;
    tot++;
    const c = s.closes[s.closes.length - 1]!;
    const c18 = s.closes[s.closes.length - 19]!;
    if (c > s.ema6 && s.ema6 > s.ema18 && c > c18 * 1.012) up++;
  }
  const sol = stats.get('SOL');
  if (!sol || sol.closes.length < 20 || sol.ema6 === null || sol.ema18 === null) return false;
  const sc = sol.closes[sol.closes.length - 1]!;
  const sc18 = sol.closes[sol.closes.length - 19]!;
  return tot >= 5 && up / tot >= 0.7 && sc > sol.ema6 && sol.ema6 > sol.ema18 && sc > sc18 * 1.015;
}

function shouldExit(state: BarsState, sym: string, held: { qty: bigint; cost: bigint }, s: SymStats, bull: boolean): boolean {
  const val = state.value(sym, held.qty);
  if (val > s.peakVal) s.peakVal = val;
  const age = state.seq - s.entryBar;
  const c = s.closes[s.closes.length - 1]!;
  if (s.mode === 'washout') {
    if (val * 1000n >= held.cost * 1028n) return true;
    if (s.peakVal * 1000n >= held.cost * 1012n && val * 1000n <= s.peakVal * 991n) return true;
    if (s.ema6 !== null && c >= s.ema6 * 1.004 && val > held.cost) return true;
    if (val * 1000n <= held.cost * 972n) return true;
    if (age >= 6) return true;
    return false;
  }
  if (val * 1000n <= held.cost * 968n) return true;
  if (s.peakVal * 1000n >= held.cost * 1024n && val * 1000n <= s.peakVal * 982n) return true;
  if (!bull && s.ema6 !== null && s.ema18 !== null && s.ema6 < s.ema18) return true;
  return false;
}


function selectEntries(state: BarsState, fresh: Set<string>, bull: boolean) {
  const cands: { symbol: string; score: number; mode: 'washout' | 'trend'; weightBps: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
    const s = stats.get(symbol);
    if (!s || s.closes.length < 20 || state.seq < s.cooldownUntil) continue;
    const n = s.closes.length;
    const o = s.opens[n - 1]!;
    const h = s.highs[n - 1]!;
    const l = s.lows[n - 1]!;
    const c = s.closes[n - 1]!;
    const prevLow = s.lows[n - 2]!;
    const peak16 = Math.max(...s.highs.slice(n - 16));
    const dd16 = peak16 > 0 ? (c - peak16) / peak16 : 0;
    const z = z20(s);
    const rsi = getRsi(s);
    const rng = h - l;
    const bounce = c > o && rng > 0 && (c - l) / rng >= 0.52 && (l <= prevLow * 1.003);

    if (z !== null && ((z <= -1.95 && dd16 <= -0.042 && bounce) || (rsi <= 29 && dd16 <= -0.05 && c > o))) {
      cands.push({ symbol, score: -dd16 * 20 - z, mode: 'washout', weightBps: SLOT_WEIGHT_BPS });
      continue;
    }
    if (bull && s.ema6 !== null && s.ema18 !== null && c > s.ema6 && s.ema6 > s.ema18 && rsi < 72) {
      const c12 = s.closes[n - 13]!;
      const r12 = c12 > 0 ? (c - c12) / c12 : 0;
      if (r12 > 0.015) cands.push({ symbol, score: r12 * 10, mode: 'trend', weightBps: SLOT_WEIGHT_BPS });
    }
  }
  const elapsed = state.seq - state.warmupBars;
  if (cands.length === 0 && elapsed >= 44 && filledTrades < 9) {
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
      const s = stats.get(symbol);
      if (!s || s.closes.length < 20 || state.seq < s.cooldownUntil) continue;
      const n = s.closes.length;
      if (s.closes[n - 1]! > s.opens[n - 1]! && (z20(s) ?? 0) <= -0.8) {
        cands.push({ symbol, score: -(z20(s) ?? 0), mode: 'washout', weightBps: 150n });
        break;
      }
    }
  }
  cands.sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : 0));
  return cands;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) updateBar(bar);
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const bull = isStrongBull(state);
    const orders: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (!held || !fresh.has(symbol)) continue;
      const s = getStats(symbol);
      if (shouldExit(state, symbol, held, s, bull)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + 4;
      }
    }
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let room = Math.min(3, state.hello.caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const c of selectEntries(state, fresh, bull)) {
      if (room <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      let amt = (state.equity * c.weightBps) / BPS;
      const wr = (state.weightRoom(c.symbol) * 96n) / 100n;
      if (wr < amt) amt = wr;
      if (cash < amt) amt = cash;
      if (amt < minNotional) continue;
      orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
      const s = getStats(c.symbol);
      s.entryBar = state.seq + 1;
      s.mode = c.mode;
      s.peakVal = amt;
      cash -= amt;
      room--;
    }
    return orders;
  },
});
