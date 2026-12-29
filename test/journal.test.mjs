import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journal, readBlob, saveBlob } from '../src/journal.mjs';
import { archiveObservation } from '../src/account-archive.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'journal-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('SEAVT readers retain the original snapshot across competing publications and shard boundaries',t => {
  const file = fixture(t);
  const a = journal(file,'market-event'), b = journal(file,'market-event');
  const empty = b.current();
  let snapshot = a.append(a.current(),{record:'first'});
  assert.throws(() => b.append(empty,{record:'stale'}),/competing-writer/);
  assert.deepEqual([...b.newest(empty)],[]);
  let head = snapshot;
  for (let n=2;n<=130;n++) head = a.append(head,{record:String(n)});
  assert.deepEqual([...b.newest(snapshot)].map(r=>r.record),['first']);
  assert.deepEqual([...b.chronological()].map(r=>r.seq),Array.from({length:130},(_,i)=>i+1));
  const files = readdirSync(file,{recursive:true}).filter(f => f.endsWith('records.jsonl'));
  assert.equal(files.length,2);
  writeFileSync(join(file,files[0]),'');
  assert.throws(() => [...a.chronological()]);
  unlinkSync(join(file,readdirSync(file).find(f => f.endsWith('.head'))));
  assert.throws(() => journal(file,'market-event'),/missing-journal-head/);
});
test('evidence is content addressed, scoped, and corruption blocks reuse',t => {
  const file = fixture(t), bytes = Buffer.from('evidence');
  const id = saveBlob(file,bytes);
  assert.equal(saveBlob(file,bytes),id);
  assert.deepEqual(readBlob(file,id),bytes);
  assert.throws(() => readBlob(file,'../outside'),/invalid-blob-id/);
  writeFileSync(join(file,'blobs',id.slice(0,2),id+'.gz'),'broken');
  assert.throws(() => saveBlob(file,bytes));
});
test('a changed fill or duplicate revision cannot partially publish an account reading',t => {
  const file = fixture(t), scope = 'customer/a';
  const observation = { file,scope,at:123,sealed:'sealed-snapshot',revision:'one',fills:[{id:'fill',qty:1}] };
  archiveObservation(observation);
  const log = journal(file,'account-observation',scope);
  const first = log.current();
  assert.throws(() => archiveObservation(observation),/duplicate-revision/);
  const changed = { ...observation,revision:'two',fills:[{id:'new',qty:3},{id:'fill',qty:2}] };
  assert.throws(() => archiveObservation(changed),/conflicting-broker-fill/);
  assert.deepEqual(first,log.current());
  archiveObservation({...changed,scope:'customer/b'});
  archiveObservation({...observation,revision:'two',fills:[{id:'new',qty:4},...observation.fills]});
  assert.equal(log.current().seq,2);
  assert.equal(readBlob(file,log.newest().next().value.body).toString(),'sealed-snapshot');
});
