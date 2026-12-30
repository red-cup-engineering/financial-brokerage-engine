import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedEvidence } from '../src/validation.mjs';
import { compareSearch } from '../src/strategy-search.mjs';

test('paired evidence counts intervals and preserves serial dependence',()=>{
  const runs=[1,1,1,1,-1,-1,-1,-1];
  assert.ok(pairedEvidence(runs).se>pairedEvidence(runs,1).se);
  assert.equal(pairedEvidence(runs).signTail,0.75);
  assert.equal(pairedEvidence(runs.slice(1)).lower,null);
  assert.throws(()=>pairedEvidence([NaN]));
  assert.deepEqual(pairedEvidence([...runs,...runs]).bootstrap,pairedEvidence([...runs,...runs]).bootstrap);
  assert.deepEqual(pairedEvidence(Array(16).fill(2)).bootstrap,{draws:512,lower:2,upper:2});
});
for (const stream of ['daily','intraday','books']) {
  test(stream+' selects before seeing later outcomes and purges the intervening group',()=>{
    const groups=Array.from({length:12},(_,j)=>({at:1700000000000+j*60000,
      rows:Array.from({length:20},(_,i)=>[[1,i/20,.001,0,.4],i>=2 && i<6 ? .04 : -.01,.001])}));
    const policy={limit:5,multiple:1,stress:x=>x[2]};
    const before=compareSearch(stream,groups,policy);
    for(const row of groups.at(-1).rows) row[1]*=-1;
    const after=compareSearch(stream,groups,policy);
    assert.equal(after.purge,1);
    assert.equal(after.last.trainEnd,after.last.outcome-2);
    assert.equal(after.selected,before.selected);
    assert.deepEqual(after.candidates.map(c=>c.validation),before.candidates.map(c=>c.validation));
    assert.notDeepEqual(after.candidates[1].holdout,before.candidates[1].holdout);
    assert.equal(after.holdout,after.evidence.n);
  });
}
