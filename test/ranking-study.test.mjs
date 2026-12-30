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
  test(stream+' freezes a rule, takes the later price and generates a distinct replacement after inactivity',()=>{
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
    assert.equal(s.history[0].verdict,'idle');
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

for (const stream of ['daily','books','issuers']) {
  const daily=stream!=='books',tick=daily ? 86400000 : 300000;
  const frame=i=>({ at:i*tick,received:i*tick+1,id:String(i),
    rows:Array.from({length:20},(_,j)=>{
      const price=daily ? 10000 : 400000;
      return { symbol:'S'+j,key:'key'+j,feature:j<2 ? 1 : -1,
        bid:price,ask:price+(daily ? 0 : 10000),fee:daily ? 0 : 30000 };
    }) });
  function frozen() {
    const s=startRanking(stream);
    rankFrame(s,frame(1));
    s.active={ id:'hand',phase:'validation',number:1,multiple:1,results:[],
      model:{ rule:{ name:'test',i:1,form:'linear' },center:[0],scale:[1],weights:[0,0.05] } };
    rankFrame(s,frame(2));
    return s;
  }
  test(stream+' keeps rejected slots in cash and scores the whole basket at delayed prices',()=>{
    let s=frozen();
    assert.equal(rankingReport(s).pending.selected,2);
    const slots=structuredClone(s.pending.slots);
    assert.deepEqual(slots.map(r=>r.invest),[true,true,false,false]);
    assert.equal(slots[0].hurdle,daily ? 0.002 : 10000/440000);
    const end=daily ? 5 : 4;
    for (let i=3;i<=end;i++) {
      const f=frame(i);
      if (i===end) for (const q of f.rows.slice(0,2)) q.bid=q.ask=daily ? 11000 : 510000;
      s=JSON.parse(JSON.stringify(s));
      assert.deepEqual(s.pending.slots,slots);
      rankFrame(s,f);
    }
    const pair=s.last.pair;
    assert.ok(s.last.forward);
    const traded=daily ? 0.098 : 40000/440000;
    const rejected=daily ? -0.002 : -70000/440000;
    assert.ok(Math.abs(s.last.net-traded/2)<1e-10);
    assert.ok(Math.abs(pair.forcedNet-(traded+rejected)/2)<1e-10);
    assert.ok(Math.abs(s.last.stress-(traded-slots[0].hurdle)/2)<1e-10);
    assert.equal(pair.invested,2);
    assert.equal(pair.slots,4);
  });
  test(stream+' missing a rejected name invalidates the comparison',()=>{
    const s=frozen(),f=frame(3);
    const rejected=s.pending.slots.find(r=>!r.invest);
    f.rows=f.rows.filter(q=>q.symbol!==rejected.symbol);
    rankFrame(s,f);
    for(let i=4;i<=(daily ? 5 : 4);i++) rankFrame(s,frame(i));
    assert.equal(s.last.pair.forcedStress,null);
    assert.equal(s.last.pair.stress,null);
    assert.equal(s.last.forward,false);
    assert.equal(s.history[0].verdict,'coverage');
  });
  test(stream+' replaces idle strategies and changes horizon after two idle trials',()=>{
    const s=startRanking(stream);
    for(let i=1;i<100 && s.history.length<2;i++) {
      const f=frame(i);
      f.rows.forEach((q,j)=>{q.bid+=100*j;q.ask+=100*j;});
      rankFrame(s,f);
    }
    assert.deepEqual(s.history.map(h=>h.verdict),['idle','idle']);
    assert.notEqual(s.history[0].name,s.history[1].name);
    assert.equal(s.history[0].score.stress,0);
    assert.ok(s.history[0].score.forcedStress<0);
    assert.equal(s.hold,3);
    assert.equal(s.training.length,0);
  });
  if (stream!=='issuers') test(stream+' resumes a checkpoint with an outstanding mandatory basket',()=>{
    const s=startRanking(stream);
    let i=0;
    while(!s.active && i<40) rankFrame(s,frame(++i));
    // Values saved before cash comparisons were registered.
    delete s.active.multiple;
    delete s.pending.slots;
    const trial=structuredClone(s.active), picks=s.pending.picks;
    assert.ok(picks.length);
    while(!s.last && i<50) rankFrame(s,frame(++i));
    assert.deepEqual(s.last.symbols,picks);
    assert.equal(s.last.pair,undefined);
    assert.deepEqual(s.active.model,trial.model);
    while(!s.last.pair && i<60) rankFrame(s,frame(++i));
    assert.equal(s.last.net,s.last.pair.forcedNet);
    assert.equal(s.last.pair.net,0);
  });
}
test('a projected YES profit must fit under the payout at the observed ask',()=>{
  const frame=i=>({at:i*300000,received:i*300000+1,id:String(i),
    rows:Array.from({length:25},(_,j)=>{
      const ask=[950000,940000,930000,920000,910000][j%5];
      return {key:String(j).padStart(2,'0'),symbol:'Q'+j,feature:0,ask,bid:ask-10000,fee:30000};
    })});
  for (const multiple of [1,2]) {
    const s=startRanking('books');
    rankFrame(s,frame(1));
    s.active={ id:'bounded',number:1,bounded:true,multiple,phase:'validation',results:[],
      model:{rule:{i:1,form:'linear'},weights:[0.06,0],center:[0],scale:[1]} };
    rankFrame(s,frame(2));
    const {slots}=s.pending;
    assert.deepEqual(slots.map(r=>r.invest),[false,false,false,multiple===1,true]);
    assert.equal(slots[1].ceiling,0);
    assert.equal(slots[2].ceiling,10000/960000);
    const restart=JSON.parse(JSON.stringify(s));
    rankFrame(restart,frame(3));
    assert.deepEqual(restart.pending.slots,slots);
    rankFrame(restart,frame(4));
    assert.equal(restart.last.pair.invested,3-multiple);
    assert.ok(restart.last.stress<0);
  }
});
