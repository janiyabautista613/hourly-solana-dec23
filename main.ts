// SPDX-License-Identifier: MIT
// Hourly Solana selective-momentum bot for the agent-fun/bars-replay/v1 protocol.
//
// The harness sends a hello line, then one batch per hourly bar; this bot answers
// every batch with a reply line holding its orders. Orders decided on a bar fill
// at the next bar's open, so every signal below uses only bars already seen.
//
// Edge idea: buy-and-hold owns all seven tokens equally for the whole window.
// In a falling or choppy tape that is a guaranteed full-weight loss; in a strong
// tape cash is the drag. So exposure is regime-gated:
//   - score each token by 12h/48h log momentum (48h double-weighted), with a
//     penalty for trading below its 24h EMA;
//   - strong broad uptrend  -> top 4 at ~96% exposure (compete with the baseline);
//   - mild uptrend / bounce -> top 3 at 60-72%;
//   - anything else         -> only the top 2 that clear a positive score bar,
//     at most 48% exposure, the rest in cash (beat the baseline by losing less).
// Rebalances run every 8 bars with a no-trade band, so the 10bp fee + 5bp
// slippage is paid on genuine rotation, not hourly noise. A drawdown brake and
// a volatility brake cut exposure when the tape turns hostile. Everything is
// deterministic: fixed constants, symbol-name tie-breaks, no clock, no random.

import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
export interface Hello {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
export interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
export interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  account: { cash_quote_units: string; equity_quote_units: string;
    positions: { symbol: string; qty: string; cost_quote_units: string }[] };
}
export type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const REBALANCE_EVERY = 8;      // bars between target-weight decisions
const FIRST_DECISION_BAR = 2;   // tradable bars waited before the first probe
const MAX_PER_SYMBOL = 0.24;    // under the 25% weight cap, with drift room
const SLIPPAGE_BPS = 250;       // wide enough to fill through an hourly jump
const EMA_SPAN = 24;

export function logMomentum(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(lookback, n - 1);
  return Math.log(closes[n - 1] / closes[n - 1 - back]);
}

export function hourlyVol(closes: number[], lookback = 24): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return 0.006;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface Regime { name: string; picks: number; exposure: number; minScore: number }

export function pickRegime(med12: number, med48: number, breadth: number): Regime {
  if (med48 > 0.025 && med12 > 0 && breadth >= 5 / 7) {
    return { name: 'strong-up', picks: 4, exposure: 0.96, minScore: -Infinity };
  }
  if (med48 > 0.005 && breadth >= 0.5) {
    return { name: 'mild-up', picks: 3, exposure: 0.72, minScore: -0.002 };
  }
  if (med12 > 0.012 && med48 > -0.04) {
    return { name: 'bounce', picks: 3, exposure: 0.6, minScore: 0 };
  }
  return { name: 'defensive', picks: 2, exposure: 0.48, minScore: 0.004 };
}

export class Strategy {
  private hello: Hello | null = null;
  private closes = new Map<string, number[]>();
  private ema = new Map<string, number>();
  private latestRaw = new Map<string, bigint>();
  private tradableBars = 0;
  private ordersSent = 0;
  private orderSeq = 0;
  private peakEquity = 0;
  lastRegime = 'none';

  onHello(hello: Hello): void {
    this.hello = hello;
    for (const s of hello.symbols) this.closes.set(s.symbol, []);
  }

  private score(symbol: string): number {
    const closes = this.closes.get(symbol) ?? [];
    const m12 = logMomentum(closes, 12) / Math.sqrt(Math.min(12, Math.max(1, closes.length - 1)));
    const m48 = logMomentum(closes, 48) / Math.sqrt(Math.min(48, Math.max(1, closes.length - 1)));
    let score = (m12 + 2 * m48) / 3;
    const ema = this.ema.get(symbol);
    if (ema !== undefined && closes.length > 0 && closes[closes.length - 1] < ema) score -= 0.004;
    return score;
  }

  private positionValue(symbol: string, qty: bigint): bigint {
    const info = this.hello?.symbols.find((s) => s.symbol === symbol);
    const raw = this.latestRaw.get(symbol);
    if (!info || !this.hello || raw === undefined || qty === 0n) return 0n;
    const num = qty * raw * 10n ** BigInt(this.hello.capital.quote_scale);
    const den = 10n ** BigInt(info.qty_scale + info.price_scale);
    return num / den;
  }

  onBatch(batch: Batch): Order[] {
    if (!this.hello) return [];
    for (const bar of batch.bars) {
      const info = this.hello.symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const closes = this.closes.get(bar.symbol) ?? [];
      closes.push(price);
      if (closes.length > 200) closes.shift();
      this.closes.set(bar.symbol, closes);
      const prev = this.ema.get(bar.symbol);
      const alpha = 2 / (EMA_SPAN + 1);
      this.ema.set(bar.symbol, prev === undefined ? price : alpha * price + (1 - alpha) * prev);
      this.latestRaw.set(bar.symbol, BigInt(bar.c));
    }

    const warmup = this.hello.warmup_bars ?? 0;
    if (batch.seq < warmup) return []; // orders in warm-up are rejected, never retried
    this.tradableBars++;

    const equity = Number(BigInt(batch.account.equity_quote_units));
    if (equity > this.peakEquity) this.peakEquity = equity;

    const sinceFirst = this.tradableBars - 1 - FIRST_DECISION_BAR;
    const due = sinceFirst === 0 || (sinceFirst > 0 && sinceFirst % REBALANCE_EVERY === 0);
    if (!due || equity <= 0) return [];

    const symbols = this.hello.symbols.map((s) => s.symbol)
      .filter((s) => (this.closes.get(s)?.length ?? 0) >= 2);
    if (symbols.length === 0) return [];

    const scores = new Map(symbols.map((s) => [s, this.score(s)]));
    const ranked = [...symbols].sort((a, b) =>
      (scores.get(b)! - scores.get(a)!) || (a < b ? -1 : 1));
    const med12 = median(symbols.map((s) => logMomentum(this.closes.get(s)!, 12)));
    const med48 = median(symbols.map((s) => logMomentum(this.closes.get(s)!, 48)));
    const breadth = symbols.filter((s) => {
      const c = this.closes.get(s)!;
      return c[c.length - 1] > (this.ema.get(s) ?? Infinity);
    }).length / symbols.length;

    const regime = pickRegime(med12, med48, breadth);
    this.lastRegime = regime.name;
    let exposure = regime.exposure;
    // First probe with no warm-up history is half size; scale up at the next
    // rebalance once 10+ bars of tape exist.
    if (warmup === 0 && this.tradableBars <= FIRST_DECISION_BAR + 1) exposure *= 0.5;
    // Drawdown brake: protect the guardrail and stop feeding a losing tape.
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;
    if (drawdown > 0.1) exposure *= 0.35;
    else if (drawdown > 0.06) exposure *= 0.6;
    // Volatility brake: hourly vol above ~1.2% median is a liquidation tape.
    if (median(symbols.map((s) => hourlyVol(this.closes.get(s)!))) > 0.012) exposure *= 0.75;

    let picks = ranked.slice(0, regime.picks).filter((s) => scores.get(s)! > regime.minScore);
    if (picks.length === 0) picks = ranked.slice(0, 1); // never sit fully out: keep a probe
    const perPick = Math.min(MAX_PER_SYMBOL, exposure / picks.length);
    const target = new Map<string, number>(symbols.map((s) => [s, 0]));
    for (const s of picks) target.set(s, perPick);

    const held = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
    const minNotional = BigInt(this.hello.fees.min_notional_quote_units);
    // Late in the window, tighten the band if too few orders have gone out:
    // the guardrail wants at least 8 trades, and genuine trims are cheap.
    const band = this.tradableBars >= 40 && this.ordersSent < 10 ? 0.012 : 0.04;
    const orders: Order[] = [];
    let cash = BigInt(batch.account.cash_quote_units);

    // Sells first: exits and trims free the cash the buys below will spend.
    for (const symbol of symbols) {
      const qty = held.get(symbol) ?? 0n;
      if (qty === 0n) continue;
      const value = this.positionValue(symbol, qty);
      const targetValue = BigInt(Math.floor((target.get(symbol) ?? 0) * equity));
      const excess = value - targetValue;
      if (excess <= 0n) continue;
      const isExit = (target.get(symbol) ?? 0) === 0;
      if (!isExit && Number(excess) < band * equity) continue;
      if (isExit && Number(value) < 0.01 * equity) continue;
      const sellQty = isExit || value === 0n ? qty : (qty * excess) / value;
      if (sellQty === 0n) continue;
      orders.push({ side: 'sell', client_id: `o${++this.orderSeq}`, symbol,
        qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      cash += excess; // expected proceeds; buys stay inside cash + this estimate
    }

    for (const symbol of picks) {
      const qty = held.get(symbol) ?? 0n;
      const value = this.positionValue(symbol, qty);
      const targetValue = BigInt(Math.floor((target.get(symbol) ?? 0) * equity));
      const deficit = targetValue - value;
      if (deficit <= 0n || Number(deficit) < band * equity) continue;
      const weightCap = BigInt(Math.floor(
        (this.hello.caps.max_weight_bps / 10000) * equity)) - value;
      let spend = deficit < weightCap ? deficit : weightCap;
      if (spend > cash) spend = cash;
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', client_id: `o${++this.orderSeq}`, symbol,
        notional_quote_units: spend.toString(), max_slippage_bps: SLIPPAGE_BPS });
      cash -= spend;
    }

    const capped = orders.slice(0, this.hello.caps.max_orders_per_bar);
    this.ordersSent += capped.length;
    return capped;
  }

  summary(): Record<string, unknown> {
    return { orders_sent: this.ordersSent, tradable_bars: this.tradableBars, last_regime: this.lastRegime };
  }
}

async function main(): Promise<void> {
  const strategy = new Strategy();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as { type: string; seq?: number };
    if (msg.type === 'hello') {
      strategy.onHello(msg as unknown as Hello);
    } else if (msg.type === 'batch') {
      const orders = strategy.onBatch(msg as unknown as Batch);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      const outDir = process.env.MAKEFUN_OUTPUT_DIR;
      if (outDir) {
        try {
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, 'summary.json'), JSON.stringify(strategy.summary(), null, 2) + '\n');
        } catch { /* the summary is a courtesy, never a reason to fail the run */ }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
