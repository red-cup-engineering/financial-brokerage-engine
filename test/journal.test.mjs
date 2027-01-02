import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journal, readBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { archiveObservation } from '../src/account-archive.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'journal-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}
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
