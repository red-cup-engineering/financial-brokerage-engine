import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBooks, reservedCash, transition } from '../src/order-book.mjs';
import { initialState, advance, protocol, summary, unit } from '../src/experiment.mjs';
import { researchTick, verifyResearch, researchReport } from '../src/research.mjs';

const policy = { ...protocol, expiresAt: 2000 };
const reserve = { id: 'buy', account: 'simulation', authority: 1, type: 'reserve', side: 'buy',
  symbol: 'A', quantity: 2, limit: 100, fee: 10, at: 10, quoteAt: 9 };

test('unknown orders keep their cash, partial fills deduplicate and an unexpected late fill freezes risk', () => {
  const first = transition(openBooks(500), reserve, policy);
  const uncertain = transition(first, { id: 'timeout', type: 'unknown', orderId: 'buy', at: 11 });
  assert.equal(reservedCash(uncertain), 210);
  assert.throws(() => transition(uncertain, { ...reserve, id: 'again' }, policy), /outstanding/);
  const fill = { id: 'fill', orderId: 'buy', type: 'fill', quantity: 1, price: 95, fee: 3, at: 12 };
  const partial = transition(uncertain, fill);
  assert.equal(reservedCash(partial), 107);
  assert.equal(partial.cash, 402);
  assert.equal(transition(partial, fill), partial);
  assert.throws(() => transition(partial, { ...fill, price: 98 }), /conflict/);
  const cancelling = transition(partial, { id: 'c', type: 'cancel-requested', orderId: 'buy', at: 13 });
  assert.equal(reservedCash(cancelling), 107);
  const cancelled = transition(cancelling, { id: 'cancelled', type: 'cancelled', orderId: 'buy', at: 14 });
  assert.equal(reservedCash(cancelled), 0);
  const late = transition(cancelled, { ...fill, id: 'late', at: 15 });
  assert.equal(late.cash, 304);
  assert.equal(late.halted, 'unexpected-fill');
  assert.equal(late.holdings.A.quantity, 2);
});

test('admission requires budget, scope, time and statement agreement', () => {
  const book = openBooks(500);
  for (const change of [{ quantity: 5 }, { at: 2001 }, { authority: 2 }, { quoteAt: 11 }, { account: 'other' }])
    assert.throws(() => transition(book, { ...reserve, ...change }, policy));
  const funded = transition(book, { type: 'transfer', id: 'deposit', at: 1, amount: 1000 });
  assert.equal(funded.pnl, 0);
  const halted = transition(funded, { type: 'reconcile', id: 'statement', at: 2, cash: 500, positions: {} });
  assert.throws(() => transition(halted, reserve, policy), /refused/);
});

const spec = { title: 'test', kind: 'binary', features: ['intercept'], minimumEdge: 0.01 };
const quote = time => ({ time, symbol: 'X', ask: 500000, bid: 490000, askSize: 1, bidSize: 1, fee: 20000 });
const frame = time => ({ quote: quote(time), group: 'test-' + time, rule: 'v1', x: [1], prior: 0.495, exitAt: time + 600000 });
test('forecast is frozen before the holdout, uses subsequent fills, and accounts for fees and losing settlements', () => {
  let state = initialState(spec);
  let frozen;
  for (let i = 0; i < 90; i++) {
    const start = 1000000 * i + 1;
    state = advance(state, spec, frame(start), start);
    assert.equal(state.pending.trade, i >= 30);
    if (i === 30) frozen = state.pending.coefficients;
    if (i > 30) assert.deepEqual(state.pending.coefficients, frozen);
    const same = advance(state, spec, frame(start), start);
    assert.equal(same.pending.entry, undefined);
    state = advance(same, spec, frame(start + 300000), start + 300000);
    assert.ok(state.pending.entry);
    assert.throws(() => advance(state, spec, { result: { symbol: 'X', payout: unit }, rule: 'v2' }, start + 600000));
    state = advance(state, spec, { result: { symbol: 'X', payout: i < 60 ? unit : 0 }, rule: 'v1' }, start + 600000);
    if (i < 89) assert.equal(summary(state, spec).holdout, null);
  }
  const result = summary(state, spec);
  assert.equal(result.holdout.trades, 30);
  assert.ok(result.holdout.stressed < 0);
  assert.equal(result.liveApproved, false);
  assert.equal(state.book.cash, (10000 * unit) - 60 * 20000);
  assert.deepEqual(state.book.holdings, {});
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'study-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = { spec, origins: { 'https://fixture.example': null },
    collect: async ({ read }) => (await read('https://fixture.example/quote')).value };
  return { file: join(root, 'journal.db'), scope: 'a', adapter, clock: () => 123,
    fetchImpl: async () => Response.json(frame(123)) };
}
test('two workers publish once and original bytes replay after restart, with tampering detected', async t => {
  const args = fixture(t);
  const outcomes = await Promise.allSettled([researchTick(args), researchTick(args)]);
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(researchReport(args).seq, 1);
  assert.equal(researchReport({ ...args, scope: 'b' }).seq, 0);
  const verified = await verifyResearch(args);
  assert.equal(verified.id, researchReport(args).id);
  const db = new DatabaseSync(args.file);
  db.exec("UPDATE events SET record = '{}'");
  db.close();
  await assert.rejects(verifyResearch(args), /chain-break/);
  assert.throws(() => researchReport(args), /head-mismatch/);
});
test('revocation during collection blocks publication and secrets never follow redirects', async t => {
  const args = fixture(t);
  let revoked = false;
  await assert.rejects(researchTick({ ...args, current: async () => { if (revoked) throw Error('revoked'); },
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error');
      revoked = true;
      return Response.json(frame(123));
    } }), /revoked/);
  assert.equal(researchReport(args).seq, 0);
});
test('invalid clocks and stale quotes cannot reserve a position', () => {
  const base = initialState(spec);
  assert.throws(() => advance(base, spec, frame(2), 1), /invalid-book/);
  assert.throws(() => advance(base, spec, frame(2), 120000), /invalid-book/);
  const state = advance(base, spec, frame(2), 2);
  const expired = advance(state, spec, { skip: 'outage' }, 800000);
  assert.equal(expired.gaps, 1);
  assert.equal(expired.pending, null);
});
