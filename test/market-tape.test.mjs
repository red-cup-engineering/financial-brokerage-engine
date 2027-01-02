import test from 'node:test';
import assert from 'node:assert/strict';
import { journal, saveBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMarket, verifyTape } from '../src/market-tape.mjs';
import { observe, portfolioReport } from '../src/portfolio.mjs';

test('independent source tape replays original time, retains last good catalog on outage and detects corruption', async t => {
  const dir = mkdtempSync(join(tmpdir(),'public-study-'));
  t.after(() => rmSync(dir,{ force:true,recursive:true }));
  const file = join(dir,'market.seavt');
  let now = 1000, down = false;
  const adapter = {
    id: 'study', origins: ['https://public.example'], refresh: 1000,
    async discover({ read }) { return (await read('https://public.example/catalog')).data; },
    async sample({ catalog, read }) { return { value: catalog.n + (await read('https://public.example/trades')).data.n }; },
    report: ({ state }) => state,
  };
  const args = { adapter, file, clock: () => now, access:{ feeds:{} },
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect,'error');
      assert.equal(opts.method,'GET');
      assert.doesNotMatch(JSON.stringify(opts.headers), /never|sent/);
      if (down && url.pathname === '/catalog') return new Response('', { status: 403 });
      return Response.json({ n: now });
    } };
  assert.equal((await runMarket(args)).value,2000);
  down = true;
  now += 300000;
  const next = await runMarket(args);
  assert.equal(next.errors[0].reason,'http-403');
  assert.equal(next.value,302000);
  assert.equal((await verifyTape(args)).pages,3);
  const id = journal(file,'market-event').newest().next().value.record;
  writeFileSync(join(file,'blobs',id.slice(0,2),id+'.gz'),gzipSync('{}'));
  await assert.rejects(verifyTape(args), /corrupt-blob/);
});

test('a sealed checkpoint supplies the catalog for the current method and remains verifiable', async t => {
  const file=mkdtempSync(join(tmpdir(),'checkpoint-'));
  t.after(()=>rmSync(file,{recursive:true,force:true}));
  const tape=journal(file,'market-event');
  const save=value=>saveBlob(file,Buffer.from(JSON.stringify(value)));
  const source=save({value:7});
  const record=save({version:10,venue:'study',seq:1,previous:null,at:1,time:2,discovery:2,
    catalog:save({n:7}),job:'discover',pages:[{id:source,sent:1,at:2}]});
  tape.append(tape.current(),{record});
  const adapter={id:'study',origins:['https://public.example'],refresh:10000,
    async sample({catalog,read}) { return {value:catalog.n+(await read('https://public.example/data')).data}; },
    report:({state})=>state};
  const args={file,adapter,clock:()=>10,fetchImpl:async()=>Response.json(5)};
  assert.equal((await runMarket(args)).value,12);
  const result=await verifyTape(args);
  assert.equal(result.seq,2);
  assert.equal(result.archived,1);
  assert.equal(result.pages,1);
  await assert.rejects(verifyTape({file,adapter:{...adapter,id:'other'}}),/wrong-stream/);
  writeFileSync(join(file,'blobs',source.slice(0,2),source+'.gz'),gzipSync('{}'));
  await assert.rejects(verifyTape(args),/corrupt-blob/);
});

function panel(time, bid = 1000000) {
  return Array.from({ length: 8 }, (_,i) => ({
    symbol: 'X' + i, group: 'G' + Math.min(i,6), sector: 'S' + i % 3, rule: 'v1', time,
    bid, ask: bid + 10000, buySize: 5, sellSize: 5, signal: 0, fee: 1000,
  }));
}
test('multi-instrument cohorts train only after close, enforce group and portfolio limits and retain unpriced holdings', () => {
  let state, now = 1;
  const ctx = { stream:'stocks',seq:1 };
  const tick = (at,quotes=panel(at)) => state = observe(state,
    quotes.map((q,i) => ({ ...q,buySize:1+i })),at,true,ctx);
  for (let i=0; i<9; i++,now+=4000000) {
    tick(now);
    assert.equal(state.pending.rows.length,7);
    tick(now+300000);
    assert.equal(state.search.total,i);
    tick(now+3600001,panel(now+3600001,1200000));
  }
  tick(now);
  assert.equal(portfolioReport(state).orders.length,5);
  assert.equal(portfolioReport(state).exposure,5.055);
  const quotes = panel(now+300000);
  quotes[0].ask += 1;
  tick(now+300000,quotes);
  assert.equal(portfolioReport(state).positions,4);
  const later = panel(now+3600001,1200000);
  later[1].rule = 'changed';
  tick(now+3600001,later);
  assert.equal(portfolioReport(state).positions,1);
  assert.match(state.reason,/Awaiting fresh exit/);
  tick(now+4000000,panel(now+4000000,1200000));
  assert.equal(portfolioReport(state).positions,0);
  assert.equal(portfolioReport(state).pnl,0.752);
  assert.equal(state.search.active.validation.at(-1).missing,0);
  assert.equal(state.search.active.validation.at(-1).missed,1);
  assert.throws(() => tick(now),/clock/);
});

test('restart preserves the pending control, waits for future prices and replaces an idle rule autonomously', () => {
  let state, now = 1000;
  const sample = (at,research={ stream:'contracts',seq:1 }) => {
    const quotes = panel(at).map((q,i) => ({ ...q,buySize:1+i }));
    return observe(state,quotes,at,true,research);
  };
  // Build nine groups since one event per panel is duplicated.
  for (let i=0;i<9;i++,now+=4000000) {
    state = sample(now);
    state = sample(now+300000);
    if (i<8) state = sample(now+3600001);
  }
  const ctx = { stream:'contracts',seq:28,previous:'old' };
  const marked = sample(now-399999,ctx);
  assert.deepEqual(marked,sample(now-399999,ctx));
  state = marked;
  const first = state.search.active;
  assert.ok(first);
  assert.equal(state.search.total,9);
  assert.equal(state.pending,null);
  assert.equal(sample(first.at,ctx).pending,null);
  assert.throws(() => sample(now,{...ctx,stream:'stocks'}),/mismatch/);
  for (let i=0;i<24;i++,now+=4000000) {
    state = sample(now,ctx);
    state = sample(now+300000,ctx);
    state = sample(now+3600001,ctx);
    state = JSON.parse(JSON.stringify(state));
  }
  const report = portfolioReport(state);
  assert.equal(report.research.active.parent,first.id);
  assert.equal(report.research.history[0].verdict,'idle');
  assert.equal(report.research.active.number,2);
  assert.equal(report.cohorts,33);
  assert.equal(report.pnl,0);
  assert.deepEqual(report.orders,[]);
});

test('replayed market research survives restarts and duplicate timer invocations',async t => {
  const dir = mkdtempSync(join(tmpdir(),'cycle-'));
  t.after(() => rmSync(dir,{ force:true,recursive:true }));
  let now = 1;
  const url = 'https://public.example/quotes';
  const adapter = { id:'quote-test', origins:['https://public.example'], refresh:1e10,
    discover:async ({read}) => (await read(url)).data,
    sample:async ({state,read,research}) => {
      const { data,at } = await read(url);
      return observe(state,data,at,true,{...research,stream:'stocks'});
    }, report:({state}) => portfolioReport(state) };
  const args = { file:join(dir,'test.seavt'),clock:() => now,adapter,
    fetchImpl:async () => Response.json(panel(now).map((q,i) => ({ ...q,buySize:i+1 }))) };
  let last;
  for (let i=0;i<10;i++) for (const dt of [1,300001,3600002]) {
    now = i*4000000+dt;
    last = await runMarket(args);
    assert.deepEqual(last.errors,[]);
  }
  assert.equal(last.research.active.validation.groups,1);
  assert.deepEqual(await runMarket(args),last);
  assert.equal((await verifyTape(args)).id,last.id);
});

test('partial quotes can recover inside the deadline, and a restarted group closes once', () => {
  let state, now = 1000;
  const ctx = { stream:'crypto',seq:1 };
  const get = time => panel(time).map((q,i) => ({ ...q,buySize:i+1 }));
  for (let i=0;i<9;i++,now+=4000000) {
    for (const offset of [0,300000,3600001]) state = observe(state,get(now+offset),now+offset,true,ctx);
  }
  state = observe(state,get(now),now,true,ctx);
  state = JSON.parse(JSON.stringify(state));
  const tick = (ms,n) => state = observe(state,get(now+ms).slice(0,n),now+ms,true,ctx);
  tick(300000,2);
  const id = state.search.active.id;
  assert.equal(state.pending.entered,undefined);
  tick(600000);
  assert.ok(state.pending.entered);
  tick(3900000,2);
  assert.ok(state.pending);
  tick(4200000);
  assert.equal(state.pending,null);
  assert.equal(state.gaps,0);
  assert.equal(state.search.active.id,id);
  assert.equal(state.search.active.validation.length,1);
  assert.equal(state.search.total,10);
});

test('non-JSON publication bytes survive offline replay and cannot be substituted by JSON',async t=>{
  const file = mkdtempSync(join(tmpdir(),'publication-'));
  t.after(()=>rmSync(file,{recursive:true,force:true}));
  const url = 'https://public.example/data';
  const adapter = { id:'publication',origins:['https://public.example'],refresh:60000,
    discover:async ({read}) => ({ value:(await read(url,'bytes')).data.readUInt32LE(0) }),
    sample:async ({read}) => ({ value:(await read(url)).data.n }),report:({catalog})=>catalog };
  let n=0;
  const task = { adapter,file,fetchImpl:async()=>n++ ? Response.json({n:3}) : new Response(Buffer.from([255,0,0,1])) };
  assert.equal((await runMarket(task)).value,16777471);
  assert.equal((await verifyTape(task)).pages,2);
  adapter.discover = async ({read}) => (await read(url)).data;
  await assert.rejects(verifyTape(task),/source-mismatch/);
});

test('a replay uses the published peer prior from decision time',async t=>{
  const file=mkdtempSync(join(tmpdir(),'method-prior-'));
  t.after(()=>rmSync(file,{recursive:true,force:true}));
  const adapter={id:'west',origins:['https://public.example'],refresh:86400000,
    discover:async({read})=>(await read('https://public.example/catalog')).data,
    sample:async({read})=>({source:(await read('https://public.example/book')).id,
      project:read.project,prior:read.peer.methods[0].skill}),
    report:({state})=>state};
  const peer={project:'east',at:1,methods:[{method:'title',skill:.4}]};
  const args={file,adapter,access:{peer},clock:()=>1000,fetchImpl:async()=>Response.json({n:1})};
  const first=await runMarket(args);
  assert.equal(first.project,'west');
  assert.equal(first.prior,.4);
  peer.methods[0].skill=-.3;
  const second=await runMarket({...args,clock:()=>301000});
  assert.equal(second.prior,-.3);
  assert.equal((await verifyTape({file,adapter})).id,second.id);
});
