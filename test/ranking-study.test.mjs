import test from 'node:test';
import assert from 'node:assert/strict';
import { rankFrame, rankingReport, startRanking } from '../src/ranking-study.mjs';

for (const stream of ['daily','books']) {
  const daily=stream==='daily',tick=daily ? 86400000 : 300000;
  const frame=i=>({ at:i*tick,received:i*tick+15,id:String(i),historical:i<8,
    rows:Array.from({ length:32 },(_,j)=>{
      const price=daily ? 3500+j*20+i*(j%6-3) : 200000+j*6500+i*100;
      return { symbol:'Q'+j,key:'v1/'+j,bid:price,ask:price+(daily ? 0 : 10000),
        feature:j/32,fee:daily ? 0 : 30000 };
    }) });
  test(stream+' freezes a rule, takes the later price and generates a distinct replacement after costs',()=>{
    let s=startRanking(stream),first;
    for(let i=1;i<=90 && !s.history.length;i++) {
      const f=frame(i);
      rankFrame(s,f);
      if (s.active && !first) first=structuredClone(s.active);
      if (s.active && !s.history.length) assert.deepEqual(s.active.model,first.model);
      const copy=JSON.stringify(s);
      s=JSON.parse(copy);
      rankFrame(s,f);
      assert.equal(JSON.stringify(s),copy);
    }
    assert.equal(s.history[0].verdict,'costs');
    assert.equal(s.history[0].score.groups,6);
    assert.equal(s.active.parent,first.id);
    assert.notEqual(s.active.model.rule.name,first.model.rule.name);
    assert.equal(s.last.entry-s.last.decision,(daily ? 2 : 1)*tick);
    assert.equal(s.last.at-s.last.entry,tick);
    assert.ok(s.screened>20);
    assert.equal(rankingReport(s).active.progress,0);
    assert.equal(rankingReport(s).forecasts,undefined);
  });
  test(stream+' quarantines a lost selection instead of profiting on survivors',()=>{
    const s=startRanking(stream);
    let i=0;
    while (!s.active && i<40) rankFrame(s,frame(++i));
    assert.ok(s.active);
    const original=structuredClone(s.active);
    const next=frame(++i);
    const pick=s.pending.picks[0];
    const changed=next.rows.find(q=>q.symbol===pick);
    if (daily) changed.bid=changed.ask*=2;
    else changed.key='changed terms';
    rankFrame(s,next);
    assert.deepEqual(s.active,original);
    while(!s.history.length && i<60) rankFrame(s,frame(++i));
    assert.equal(s.history[0].verdict,'coverage');
    assert.equal(s.active,null);
    assert.equal(s.history[0].score.net,null);
    assert.equal(s.training.length,0);
  });
}
