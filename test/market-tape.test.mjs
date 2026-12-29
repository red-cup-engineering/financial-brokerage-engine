import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMarket, verifyTape } from '../src/market-tape.mjs';
import { observe, portfolioReport } from '../src/portfolio.mjs';

test('independent source tape replays original time, retains last good catalog on outage and detects corruption', async t => {
  const dir = mkdtempSync(join(tmpdir(),'public-study-'));
  t.after(() => rmSync(dir,{ force:true,recursive:true }));
  const file = join(dir,'market.db');
  let now = 1000, down = false;
  const adapter = {
    id: 'study', origins: ['https://public.example'], refresh: 1000,
    async discover({ read }) { return (await read('https://public.example/catalog')).data; },
    async sample({ catalog, read }) { return { value: catalog.n + (await read('https://public.example/trades')).data.n }; },
    report: ({ state }) => state,
  };
  const args = { adapter, file, clock: () => now, dataKey: 'never', dataSecret: 'sent',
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
  const db = new DatabaseSync(file);
  db.exec("UPDATE tape SET record = '{}' WHERE seq=2");
  db.close();
  await assert.rejects(verifyTape(args), /corrupt-record/);
});

function panel(time, bid = 1000000) {
  return Array.from({ length: 8 }, (_,i) => ({
    symbol: 'X' + i, group: 'G' + Math.min(i,6), sector: 'S' + i % 3, rule: 'v1', time,
    bid, ask: bid + 10000, buySize: 5, sellSize: 5, signal: 0, fee: 1000,
  }));
}
test('multi-instrument cohorts train only after close, enforce group and portfolio limits and retain unpriced holdings', () => {
  let state, now = 1;
  for (let i = 0; i < 24; i++,now += 4000000) {
    state = observe(state,panel(now),now);
    assert.equal(state.weights,null);
    assert.equal(state.pending.rows.length,7);
    state = observe(state,panel(now+300000),now+300000);
    assert.equal(state.waves.length,i);
    state = observe(state,panel(now+3600001,1200000),now+3600001);
  }
  state = observe(state,panel(now),now);
  assert.equal(portfolioReport(state).orders.length,5);
  assert.equal(portfolioReport(state).exposure,5.055);
  const quotes = panel(now+300000);
  quotes[0].ask += 1;
  state = observe(state,quotes,now+300000);
  assert.equal(portfolioReport(state).positions,4);
  const later = panel(now+3600001,1200000);
  later[1].rule = 'changed';
  state = observe(state,later,now+3600001);
  assert.equal(portfolioReport(state).positions,1);
  assert.match(state.reason,/Unpriced/);
  state = observe(state,panel(now+4000000,1200000),now+4000000);
  assert.equal(portfolioReport(state).positions,0);
  assert.equal(portfolioReport(state).pnl,0.752);
  assert.equal(state.waves.at(-1).missing,1);
  assert.equal(state.waves.at(-1).missed,1);
  assert.throws(() => observe(state,panel(now),now),/clock/);
});
