import test from 'node:test';
import assert from 'node:assert/strict';
import { closeGroup, startSearch, searchReport, estimate, propose } from '../src/strategy-search.mjs';

const rows = Array.from({ length:16 },(_,i) => {
  const a = i/8-1;
  return [[1,a,0.001*(1+i%5),Math.sin(i)/50,Math.cos(i)],0.03*a];
});
function close(s,changes={},data=rows) {
  const at = 100000 + s.total;
  closeGroup(s,{ at,count:data.length,missing:0,fills:2,missed:0,net:5000,stress:3000,uniform:500,
    ...changes },data,{ seq:at,previous:'source' });
}
function ready(stream='crypto') {
  const s = startSearch(stream);
  for (let i=0;i<8;i++) close(s);
  return s;
}
test('reproducible discovery uses only the appropriate signal vocabulary and freezes later predictions', () => {
  const s = ready();
  assert.deepEqual(s,ready());
  assert.equal(s.active.board.filter(r=>r.rule.form==='regime').length,6);
  assert.equal(s.active.board.length,20);
  assert.equal(ready('contracts').active.board.length,34);
  assert.notEqual(ready('stocks').active.id,ready('contracts').active.id);
  assert.ok(!JSON.stringify(s.active).includes('margin forecast'));
  assert.ok(!propose('crypto',s.groups.map(g => ({ ...g,rows:rows.map(() => rows[0]) })),[],'initial'));
  const model = structuredClone(s.active.model);
  assert.ok(Number.isFinite(estimate(model,rows[0][0])));
  for (let i=0;i<24;i++) close(s);
  assert.equal(s.active.phase,'holdout');
  assert.deepEqual(s.active.model,model);
  const original = structuredClone(s.groups);
  close(s,{},rows.map(([x]) => [x,999]));
  assert.deepEqual(s.groups,original);
  assert.deepEqual(searchReport(s).active.holdout,{ groups:1 });
  assert.throws(() => closeGroup(s,{ at:s.active.at },[],{}),/non-forward/);
});
test('failures drive different successors, with a finite budget before fresh discovery', () => {
  const s = ready();
  for (const [trigger,change] of [['costs',{stress:-1}],['idle',{fills:0}],['benchmark',{uniform:6000}],['unstable',{}]]) {
    const parent = s.active;
    for (let i=0;i<24;i++) close(s,trigger === 'unstable' && i<12 ? {stress:-1} : change);
    assert.equal(s.trigger,trigger);
    assert.equal(s.history.at(-1).outcome,'rejected');
    if (s.active) {
      assert.equal(s.active.parent,parent.id);
      assert.notEqual(s.active.model.rule.name,parent.model.rule.name);
      assert.equal(s.active.validation.length,0);
      if (trigger === 'costs') assert.match(s.active.model.rule.name,/spread/);
      if (trigger === 'idle') assert.match(s.active.model.rule.form,/interaction|curve/);
    }
  }
  assert.equal(s.active,null);
  for (let i=0;i<8;i++) close(s);
  assert.equal(s.active,null);
  assert.ok(s.resumeAt > s.total + 100000);
});
test('feed failures trigger recovery, a failed holdout is retired and a survivor must replicate and shadow before eligibility', () => {
  for (const failure of [{ missing:20 },{selectedGap:true}]) {
    const s = ready();
    close(s,failure);
    assert.equal(s.history[0].outcome,'inconclusive');
    assert.equal(s.groups.length,0);
  }
  for (const pass of [true,false]) {
    const s = ready();
    for (let i=0;i<24;i++) close(s);
    for (let i=0;i<48;i++) close(s,pass ? {} : {stress:-1});
    if (pass) {
      assert.equal(s.active.phase,'replication');
      for (let i=0;i<24;i++) close(s);
      assert.equal(s.active.phase,'shadow');
      for (let i=0;i<24;i++) close(s);
      assert.equal(s.active.phase,'eligible');
      for (let i=0;i<24;i++) close(s,{ stress:-1 });
    }
    assert.equal(s.active,null);
    assert.equal(s.history[0].outcome,'rejected');
    assert.equal(s.groups.length,0);
    for (let i=0;i<8;i++) close(s);
    assert.equal(s.active.parent,s.history[0].id);
  }
});

for (const stream of ['stocks','contracts']) test(stream+' selects a synthesized rule without learning the screen outcomes',()=>{
  const groups=Array.from({length:9},(_,at)=>({at:at+1,rows:Array.from({length:20},(_,i)=>
    [[1,i/20,0.001,0,0.5],i>=2 && i<6 ? 0.12 : -0.02])}));
  const trial=propose(stream,groups,[],'initial');
  assert.equal(trial.synthesis.selected,true);
  assert.equal(trial.model.program.through,6);
  assert.ok(estimate(trial.model,groups[0].rows[2][0])>0.11);
  assert.ok(estimate(trial.model,groups[0].rows[1][0])<0);
  for (const g of groups.slice(6)) for (const row of g.rows) row[1]*=-1;
  const inverted=propose(stream,groups,[],'initial');
  assert.equal(inverted.synthesis.call,trial.synthesis.call);
  assert.equal(inverted.synthesis.program,trial.synthesis.program);
  assert.equal(inverted.synthesis.selected,false);
  assert.ok(inverted.synthesis.score<0);
});
