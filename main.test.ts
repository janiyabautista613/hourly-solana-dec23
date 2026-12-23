// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Strategy, logMomentum, median, pickRegime, type Batch, type Hello } from './main.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

function hello(warmup = 0): Hello {
  return {
    type: 'hello',
    symbols: SYMBOLS.map((symbol) => ({ symbol, mint: 'x', price_scale: 6, qty_scale: 6 })),
    capital: { quote_scale: 6, quote_units: '10000000000' },
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500 },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    warmup_bars: warmup,
  } as unknown as Hello;
}

function batch(seq: number, drift: (s: string, seq: number) => number,
  positions: Batch['account']['positions'] = [], cash = '10000000000'): Batch {
  return {
    type: 'batch', seq, t: seq * 3600000,
    bars: SYMBOLS.map((symbol) => {
      const c = String(Math.round(100_000_000 * drift(symbol, seq)));
      return { symbol, t: seq * 3600000, o: c, h: c, l: c, c };
    }),
    account: { cash_quote_units: cash, equity_quote_units: '10000000000', positions },
  };
}

test('logMomentum and median are exact on simple series', () => {
  assert.ok(Math.abs(logMomentum([100, 110], 12) - Math.log(1.1)) < 1e-12);
  assert.equal(logMomentum([100], 12), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('regime tiers: strong tape expands, weak tape defends', () => {
  assert.equal(pickRegime(0.01, 0.04, 6 / 7).name, 'strong-up');
  assert.equal(pickRegime(0.01, 0.04, 6 / 7).exposure, 0.96);
  assert.equal(pickRegime(0.002, 0.01, 0.6).name, 'mild-up');
  assert.equal(pickRegime(0.02, -0.01, 0.3).name, 'bounce');
  const defensive = pickRegime(-0.01, -0.05, 0.1);
  assert.equal(defensive.name, 'defensive');
  assert.ok(defensive.exposure <= 0.5 && defensive.picks === 2);
});

test('no orders during warm-up, probe buys after it', () => {
  const s = new Strategy();
  s.onHello(hello(5));
  for (let seq = 0; seq < 5; seq++) {
    assert.deepEqual(s.onBatch(batch(seq, (_s, i) => 1 + i * 0.01)), []);
  }
  // First tradable bars: decision lands on the 3rd, buying the strongest names.
  let orders: ReturnType<Strategy['onBatch']> = [];
  for (let seq = 5; seq < 10; seq++) {
    orders = s.onBatch(batch(seq, (sym, i) => 1 + i * (sym === 'SOL' ? 0.02 : 0.005)));
    if (orders.length) break;
  }
  assert.ok(orders.length >= 1 && orders.every((o) => o.side === 'buy'));
});

test('falling tape keeps most capital in cash', () => {
  const s = new Strategy();
  s.onHello(hello(0));
  let spent = 0n;
  for (let seq = 0; seq < 12; seq++) {
    const orders = s.onBatch(batch(seq, (_s, i) => Math.exp(-0.01 * i)));
    for (const o of orders) if (o.side === 'buy') spent += BigInt(o.notional_quote_units);
  }
  // Defensive tier caps exposure at 48% of the $10,000 stake.
  assert.ok(spent <= 4_800_000_000n, `spent ${spent}`);
});

test('deterministic: identical tape, identical orders', () => {
  const run = () => {
    const s = new Strategy();
    s.onHello(hello(0));
    const out: string[] = [];
    for (let seq = 0; seq < 30; seq++) {
      const orders = s.onBatch(batch(seq, (sym, i) =>
        Math.exp(0.004 * i + 0.01 * Math.sin(i / 3 + sym.length))));
      out.push(JSON.stringify(orders));
    }
    return out.join('\n');
  };
  assert.equal(run(), run());
});
