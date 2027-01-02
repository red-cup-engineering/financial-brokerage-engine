import test from 'node:test';
import assert from 'node:assert/strict';
import { journal } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { writeFileSync, unlinkSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBooks, reservedCash, transition } from '../src/order-book.mjs';
import { attribution, initialState, advance, protocol, summary, unit } from '../src/experiment.mjs';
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
test('frozen rules that cannot beat uniform entry generate a fresh experiment', () => {
  let state = initialState(spec);
  const first = state.experiment;
  for (let i=0;i<60;i++) {
    const start = 1000000*i+1;
    state = advance(state,spec,frame(start),start);
    assert.equal(state.pending.trade,i>=30);
    state = advance(state,spec,frame(start+300000),start+300000);
    state = advance(state,spec,{ result:{ symbol:'X',payout:unit },rule:'v1' },start+600000);
  }
  assert.equal(state.history[0].verdict,'benchmark');
  assert.notEqual(state.experiment,first);
  assert.equal(state.phase,'training');
  assert.equal(state.book.pnl,14400000);
  assert.equal(summary(state,spec).eligible,false);
});

test('uniform control counts abstentions and excludes unfillable limits, irrespective of subsequent returns', () => {
  const base = { entry: { ask: unit, fee: 10000 }, limit: unit, fee: 10000, exitFee: 10000 };
  const rows = [{ ...base, trade: true, proceeds: 2 * unit },
    { ...base, trade: false, proceeds: unit },
    { ...base, trade: false, missedLimit: true, limit: unit - 1, proceeds: 100 * unit }];
  const stats = attribution(rows);
  assert.equal(stats.uniform, 0.96);
  assert.equal(stats.incremental, 0.02);
  assert.equal(stats.missed, 1);
  assert.equal(stats.fillable, 2);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'study-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = { spec, origins: { 'https://fixture.example': null },
    collect: async ({ read }) => (await read('https://fixture.example/quote')).value };
  return { file: join(root, 'journal.seavt'), scope: 'a', adapter, clock: () => 123,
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
  writeFileSync(join(args.file,'blobs',verified.id.slice(0,2),verified.id+'.gz'),gzipSync('{}'));
  await assert.rejects(verifyResearch(args), /corrupt-blob/);
  assert.throws(() => researchReport(args), /corrupt-blob/);
});
test('checkpoint decisions replay without an old collector and capture rules cannot regress',async t=>{
  const args={...fixture(t),cadence:0};
  await researchTick(args);
  let reads=0;
  const adapter={...args.adapter,captureVersion:2,async collect(input) {
    reads++;
    return args.adapter.collect(input);
  }};
  await researchTick({...args,adapter});
  assert.equal((await verifyResearch({...args,adapter})).seq,2);
  assert.equal(reads,2);
  await assert.rejects(verifyResearch(args),/invalid-capture-version/);
  await assert.rejects(researchTick(args),/invalid-capture-version/);
  assert.equal(researchReport(args).seq,2);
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

const testCodec = { seal: text => text, open: body => body };
import { runSandbox, sandboxReport } from '../src/sandbox-execution.mjs';
test('lost POST response survives restart, repeated lookups cannot duplicate entry, exit realizes actual cash', async t => {
  let now = 200, posts = 0, ack = null;
  const ticket = { id: 'trial', symbol: 'AMD', decision:'test',mandate:'test',quantity:1, at: now, exitAt: 500,
    coefficients: [1], limit: 100 * unit, fee: 0, edge: 0.01 };
  const args = { codec: testCodec, file: fixture(t).file, scope: 'tenant', venue: 'alpaca', environment: 'paper', ticket,
    clock: () => now, current: async () => {}, port: {
      environment: 'paper',
      preflight: async (_, side) => ({ price: (side === 'buy' ? 100 : 105) * unit, at: now, cash: 200 * unit }),
      submit: async order => {
        posts++;
        if (posts === 1) throw new Error('response lost');
        ack = { side: 'sell', price: 105 * unit, client: order.request };
      },
      lookup: async order => ack && ({ quantity: 1, status: 'filled', fee: 0, symbol: 'AMD', client: order.request, ...ack }),
    } };
  await assert.rejects(runSandbox({ ...args, environment: 'live' }), /sandbox-only/);
  assert.equal((await runSandbox(args)).status, 'entry-unknown');
  assert.equal((await runSandbox(args)).status, 'entry-unknown');
  assert.equal(posts, 1);
  ack = { side: 'buy', price: 99 * unit };
  assert.equal((await runSandbox(args)).status, 'held');
  now = 501;
  assert.equal((await runSandbox(args)).status, 'closed');
  assert.equal((await runSandbox(args)).count, 1);
  assert.equal(posts, 2);
  assert.equal(sandboxReport(args).realized, 6);
  assert.equal(sandboxReport(args).reconciliation, 'Awaiting broker balance');
  const statement = { at: now, flat: true, cash: 206 * unit };
  const next = { ...args, statement, ticket: { ...ticket, id: 'next', at: now, exitAt: 900 } };
  assert.equal((await runSandbox(next)).reconciliation, 'Awaiting broker balance');
  statement.at = ++now;
  statement.partial = true;
  assert.equal((await runSandbox(next)).reconciliation, 'Awaiting broker balance');
  statement.partial = false;
  statement.cash--;
  assert.equal((await runSandbox(next)).halted, 'statement-mismatch');
  statement.cash++;
  assert.equal((await runSandbox(next)).halted, 'statement-mismatch');
  assert.equal(posts, 2);
  const id = journal(args.file,'sandbox-order',args.scope).newest().next().value.body;
  unlinkSync(join(args.file,'blobs',id.slice(0,2),id+'.gz'));
  await assert.rejects(runSandbox(next), /order-journal-mismatch/);
  assert.equal(posts, 2);
});
test('demo authorization can be revoked at the dispatch boundary and never permits production', async t => {
  let valid = true, writes = 0;
  const args = { codec: testCodec, file: fixture(t).file, scope: 'test', venue: 'kalshi', environment: 'demo',
    clock: () => 100, current: async () => { if (!valid) throw Error('revoked'); },
    ticket: { id: 'test', symbol: 'event', decision:'test',mandate:'test',quantity:1, limit: 500000, fee: 20000, edge: 0.1, at: 99, exitAt: 200 },
    port: { environment: 'demo', preflight: async () => {
      valid = false;
      return { cash: unit, at: 100, price: 500000 };
    }, submit: async () => { writes++; } } };
  await assert.rejects(runSandbox({ ...args, environment: 'production' }), /sandbox-only/);
  await assert.rejects(runSandbox(args), /revoked/);
  assert.equal(writes, 0);
  assert.equal(sandboxReport(args).count, 0);
});

test('four of ten filled, cancelled remainder and corrected receipt settle once', () => {
  const initial = transition(openBooks(2000),{ ...reserve, quantity:10 },policy);
  const fill = { type:'fill', id:'receipt', orderId:'buy', at:11, quantity:4, price:95, fee:5 };
  const partial = transition(initial,fill);
  assert.equal(transition(partial,fill).orders.buy.remaining,6);
  const closed = transition(transition(partial,{ type:'cancelled', orderId:'buy', id:'cancel', at:12 }),
    { type:'settlement', id:'paid', at:13, symbol:'A', price:100 });
  const correction = { type:'fee-correction', id:'revision', fillId:'receipt', previous:'receipt', at:14, fee:3 };
  const corrected = transition(closed,correction);
  assert.equal(transition(corrected,correction).cash,2017);
  assert.equal(corrected.fees,3);
  assert.throws(() => transition(corrected,{ ...correction,id:'late' }),/unresolved/);
});

import { mandate, decidePortfolio, authorized } from '../src/mandate.mjs';
for (const [venue,environment,horizon] of [['kalshi','demo','contracts'],['alpaca','paper','stocks']]) {
  test(venue+' public forecast is sized separately for two owners and excluded on withdrawal', () => {
    const forecast = { at:20,expires:100,exitAt:500,audience:'public',horizon,trial:'t',source:'s',rule:'r',
      group:'g',symbol:'ABC',limit:500000,fee:10000,capacity:10,uncertainty:0.02,edge:0.03 };
    const grantFor = (scope,goal) => mandate({ scope,venue,environment,revision:'a',at:10,
      input:{ capital:'20',loss:'3',units:'10',days:'2',goal,universe:'all' } });
    const grant = grantFor('one','net');
    const data = { scope:'one',venue,snapshot:{ environment,at:20,cash:'10',positions:[],orders:[] },
      revision:'r',grant,orders:{ realized:-1 },forecasts:[forecast],now:30 };
    assert.equal(decidePortfolio(data).target.quantity,3);
    assert.equal(decidePortfolio({ ...data,scope:'two',grant:grantFor('two','conservative') }).target,null);
    assert.equal(authorized({ ...grant,loss:999 },'one',venue,environment,30),false);
    for (const change of [{ scope:'two' },{ now:100 },{ grant:null },{ blocked:true },
        { snapshot:{ ...data.snapshot,positions:[{}] } }, { forecasts:[{ ...forecast,audience:'two' }] },
        { orders:{ realized:1, unresolved:true } }])
      assert.equal(decidePortfolio({ ...data,...change }).target,null);
  });
}

import { classify,withEvidence } from '../src/evidence.mjs';
test('inference has a fixed budget, requires an exact citation and replays without inference',async () => {
  const documents = ['The April results were amended today.'];
  const invoke = excerpt => classify(documents,{ model:'local-v1',send:async (url,{body}) => {
    assert.equal(new URL(url).hostname,'127.0.0.1');
    assert.equal(JSON.parse(body).options.num_predict,128);
    return Response.json({ done:true,response:JSON.stringify({ document:0,revised:true,excerpt }) });
  } });
  assert.equal((await invoke('Invented evidence')).abstained,true);
  const result = await invoke('results were amended');
  assert.deepEqual(withEvidence({ documents,x:[1,0] },result).x,[1,1]);
  assert.throws(() => withEvidence({ documents:['Other'],x:[1,0] },result),/source-changed/);
});

test('cumulative broker partials are posted once through restart and remainder cancellation', async t => {
  const now = 100;
  let status = 'pending', posts = 0;
  const args = { codec:testCodec, file:fixture(t).file,scope:'paper',venue:'alpaca',environment:'paper',
    clock:() => now,current:async () => {}, ticket:{ decision:'d', mandate:'m',quantity:10,id:'abc',symbol:'X',at:now,
      exitAt:500,limit:unit,fee:0,edge:0.1 },port:{ environment:'paper',
      preflight:async () => ({ at:now,price:unit,cash:20*unit }), submit:async () => { posts++; },
      lookup:async row => ({ symbol:'X',side:'buy',client:row.request,quantity:4,gross:3900001,fee:0,status }) } };
  assert.equal((await runSandbox(args)).quantity,4);
  assert.equal((await runSandbox(args)).reserved,6);
  status = 'cancelled';
  const held = await runSandbox(args);
  assert.equal(held.status,'held');
  assert.equal(held.quantity,4);
  assert.equal(posts,1);
});
