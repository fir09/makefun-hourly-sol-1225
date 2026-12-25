// Causal Dual-Regime Solana 1H Bars Strategy (agent-fun/bars-replay/v1)
// Speaks hello -> batch (bars, fills, account) -> reply orders on each 1h bar.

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
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaMed: number | null;
  emaSlow: number | null;
  atr: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  entryBar: number;
  entryMode: 'dip' | 'trend' | null;
  peakValue: bigint;
  cooldownUntil: number;
}

const MAX_SLIPPAGE_BPS = 150;
const SLOT_WEIGHT_BPS = 2420n;
const MAX_SLOTS = 4;

const stats = new Map<string, SymStats>();
let peakEquity = 0n;
let filledTrades = 0;
let pendingTargets: { symbol: string; mode: 'dip' | 'trend'; weightBps: bigint }[] = [];

function getStats(symbol: string): SymStats {
  let s = stats.get(symbol);
  if (!s) {
    s = {
      closes: [],
      highs: [],
      lows: [],
      emaFast: null,
      emaMed: null,
      emaSlow: null,
      atr: null,
      rsiGain: null,
      rsiLoss: null,
      entryBar: -1,
      entryMode: null,
      peakValue: 0n,
      cooldownUntil: -1,
    };
    stats.set(symbol, s);
  }
  return s;
}


function updateBar(bar: Bar): void {
  const s = getStats(bar.symbol);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  const prevC = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : null;

  s.closes.push(c);
  s.highs.push(h);
  s.lows.push(l);
  if (s.closes.length > 36) {
    s.closes.shift();
    s.highs.shift();
    s.lows.shift();
  }

  s.emaFast = s.emaFast === null ? c : (c * 2 + s.emaFast * 5) / 7;
  s.emaMed = s.emaMed === null ? c : (c * 2 + s.emaMed * 13) / 15;
  s.emaSlow = s.emaSlow === null ? c : (c * 2 + s.emaSlow * 25) / 27;

  if (prevC !== null) {
    let tr = h - l;
    const hc = h > prevC ? h - prevC : prevC - h;
    const lc = l > prevC ? l - prevC : prevC - l;
    if (hc > tr) tr = hc;
    if (lc > tr) tr = lc;
    s.atr = s.atr === null ? tr : (s.atr * 9 + tr) / 10;

    const diff = c - prevC;
    const up = diff > 0 ? diff : 0;
    const dn = diff < 0 ? -diff : 0;
    s.rsiGain = s.rsiGain === null ? up : (s.rsiGain * 7 + up) / 8;
    s.rsiLoss = s.rsiLoss === null ? dn : (s.rsiLoss * 7 + dn) / 8;
  }
}

function getRsi(s: SymStats): number {
  if (s.rsiGain === null || s.rsiLoss === null) return 50;
  const tot = s.rsiGain + s.rsiLoss;
  return tot === 0 ? 50 : (100 * s.rsiGain) / tot;
}

function getZScore(s: SymStats, win: number): { z: number; stdPct: number } | null {
  const n = s.closes.length;
  if (n < win) return null;
  let sum = 0;
  for (let i = n - win; i < n; i++) sum += s.closes[i]!;
  const mean = sum / win;
  if (mean <= 0) return null;
  let vSum = 0;
  for (let i = n - win; i < n; i++) {
    const d = s.closes[i]! - mean;
    vSum += d * d;
  }
  const std = Math.sqrt(vSum / win);
  if (std === 0) return { z: 0, stdPct: 0 };
  const last = s.closes[n - 1]!;
  return { z: (last - mean) / std, stdPct: std / mean };
}


function evaluateRegime(state: BarsState): { bull: boolean; crash: boolean; breadth: number } {
  let aboveMed = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const s = stats.get(symbol);
    if (!s || s.closes.length < 12 || s.emaMed === null) continue;
    count++;
    if (s.closes[s.closes.length - 1]! > s.emaMed) aboveMed++;
  }
  const breadth = count > 0 ? aboveMed / count : 0;
  const sol = stats.get('SOL');
  let solMom6 = 0;
  let solTrendUp = false;
  if (sol && sol.closes.length >= 8 && sol.emaFast !== null && sol.emaMed !== null) {
    const cNow = sol.closes[sol.closes.length - 1]!;
    const c6 = sol.closes[sol.closes.length - 7]!;
    solMom6 = c6 > 0 ? (cNow - c6) / c6 : 0;
    solTrendUp = sol.emaFast > sol.emaMed && cNow > sol.emaFast;
  }
  const bull = breadth >= 0.55 && solTrendUp && solMom6 > 0.004;
  const crash = solMom6 < -0.055 && breadth <= 0.15;
  return { bull, crash, breadth };
}

function shouldExit(
  state: BarsState,
  symbol: string,
  held: { qty: bigint; cost: bigint },
  s: SymStats,
  bull: boolean,
): boolean {
  const val = state.value(symbol, held.qty);
  if (val > s.peakValue) s.peakValue = val;
  const age = state.seq - s.entryBar;
  const rsi = getRsi(s);
  const c = s.closes[s.closes.length - 1]!;

  if (s.entryMode === 'dip') {
    if (val * 1000n >= held.cost * 1034n) return true;
    if (s.peakValue * 1000n >= held.cost * 1016n && val * 1000n <= s.peakValue * 988n) return true;
    if (s.emaMed !== null && c >= s.emaMed && val * 1000n >= held.cost * 1008n) return true;
    if (rsi >= 63 && val > held.cost) return true;
    if (val * 1000n <= held.cost * 958n) return true;
    if (age >= 12 && val * 1000n <= held.cost * 1003n) return true;
    return false;
  }

  if (val * 1000n <= held.cost * 955n) return true;
  if (s.peakValue * 1000n >= held.cost * 1025n && val * 1000n <= s.peakValue * 978n) return true;
  if (!bull && s.emaFast !== null && s.emaMed !== null && s.emaFast < s.emaMed) return true;
  if (s.emaMed !== null && c < s.emaMed * 0.992 && age >= 3) return true;
  return false;
}


interface Candidate {
  symbol: string;
  score: number;
  mode: 'dip' | 'trend';
  weightBps: bigint;
}

function pickCandidates(state: BarsState, fresh: Set<string>, bull: boolean, crash: boolean): Candidate[] {
  const out: Candidate[] = [];
  const elapsed = state.seq - state.warmupBars;
  const needPace = elapsed >= 34 && filledTrades < 10;
  const zThresh = needPace ? -1.05 : -1.35;

  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
    const s = stats.get(symbol);
    if (!s || s.closes.length < 14 || state.seq < s.cooldownUntil) continue;
    const n = s.closes.length;
    const c = s.closes[n - 1]!;
    const prev = s.closes[n - 2]!;
    const h = s.highs[n - 1]!;
    const l = s.lows[n - 1]!;
    const range = h - l;
    const wickPos = range > 0 ? (c - l) / range : 0.5;
    const rsi = getRsi(s);
    const zInfo = getZScore(s, 14);
    if (!zInfo) continue;

    const c4 = s.closes[n - 5]!;
    const ret4 = c4 > 0 ? (c - c4) / c4 : 0;
    const ret1 = prev > 0 ? (c - prev) / prev : 0;

    if (!crash && zInfo.stdPct >= 0.0045) {
      const dipHit = (zInfo.z <= zThresh || (rsi <= 33 && ret4 <= -0.026)) && (wickPos >= 0.36 || ret1 >= -0.0015);
      if (dipHit) {
        const score = (-zInfo.z) * 1.4 + (40 - rsi) * 0.04 + wickPos * 0.8 + zInfo.stdPct * 15;
        out.push({ symbol, score, mode: 'dip', weightBps: SLOT_WEIGHT_BPS });
        continue;
      }
    }

    if (bull && s.emaFast !== null && s.emaMed !== null && c > s.emaFast && s.emaFast > s.emaMed) {
      const c12 = s.closes[Math.max(0, n - 13)]!;
      const ret12 = c12 > 0 ? (c - c12) / c12 : 0;
      if (ret12 > 0.006 && rsi < 74 && zInfo.z < 1.85) {
        const score = (ret12 / Math.max(0.006, zInfo.stdPct)) * 0.6 + ret4 * 8;
        out.push({ symbol, score, mode: 'trend', weightBps: SLOT_WEIGHT_BPS });
      }
    }
  }

  if (out.length === 0 && elapsed >= 46 && filledTrades < 9) {
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
      const s = stats.get(symbol);
      if (!s || s.closes.length < 8) continue;
      const zInfo = getZScore(s, 8);
      if (zInfo && zInfo.z <= -0.35) {
        out.push({ symbol, score: -zInfo.z, mode: 'dip', weightBps: 450n });
      }
    }
  }

  out.sort((a, b) => (b.score > a.score ? 1 : b.score < a.score ? -1 : 0));
  return out;
}


function buildBuys(
  state: BarsState,
  targets: readonly { symbol: string; mode: 'dip' | 'trend'; weightBps: bigint }[],
  orderBudget: number,
  ddBrake: boolean,
): BuyInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const maxSlots = Math.min(MAX_SLOTS, caps.max_open_positions);
  let room = maxSlots - state.positions.size;
  let availCash = state.cash;
  const buys: BuyInput[] = [];

  for (const t of targets) {
    if (room <= 0 || buys.length >= orderBudget) break;
    if (state.positions.has(t.symbol) || state.close(t.symbol) === null) continue;
    const effWeight = ddBrake ? t.weightBps / 2n : t.weightBps;
    let notional = (state.equity * effWeight) / BPS;
    const wRoom = (state.weightRoom(t.symbol) * 97n) / 100n;
    if (wRoom < notional) notional = wRoom;
    if (availCash < notional) notional = availCash;
    if (notional < minNotional) continue;
    const impact = state.impactBps(t.symbol, notional);
    if (impact !== null && impact > 25n) {
      notional = notional / 2n;
      if (notional < minNotional) continue;
    }
    buys.push({
      side: 'buy',
      symbol: t.symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    const s = getStats(t.symbol);
    s.entryBar = state.seq + 1;
    s.entryMode = t.mode;
    s.peakValue = notional;
    availCash -= notional;
    room--;
  }
  return buys;
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },
  onBatch(state, batch) {
    for (const bar of batch.bars) updateBar(bar);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const ddBrake = peakEquity > 0n && state.equity * 100n < peakEquity * 90n;
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { bull, crash } = evaluateRegime(state);

    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (!held || !fresh.has(symbol)) continue;
      const s = getStats(symbol);
      if (shouldExit(state, symbol, held, s, bull)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + 2;
      }
    }

    const orders: OrderInput[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
    const queued = pendingTargets;
    pendingTargets = [];
    const cands = pickCandidates(state, fresh, bull, crash);
    const merged = [...queued, ...cands.filter((c) => !queued.some((q) => q.symbol === c.symbol))];
    const budgetLeft = state.hello.caps.max_orders_per_bar - orders.length;
    const buys = buildBuys(state, merged, budgetLeft, ddBrake);
    orders.push(...buys);

    if (sells.length > 0 && buys.length < merged.length) {
      const boughtSyms = new Set(buys.map((b) => b.symbol));
      pendingTargets = merged.filter((m) => !boughtSyms.has(m.symbol)).slice(0, 2);
    }
    return orders;
  },
});
