import { digest } from './experiment.mjs';
import { journal, readBlob, saveBlob } from './journal.mjs';

// Resolve fill identities within a single account. The journal entry binds
// a sealed reading to its deduplication index in one atomic publication.
// Update only the index buckets touched by this reading.
export function archiveObservation({ file,scope,revision,at,sealed,fills }) {
  const log = journal(file,'account-observation',scope);
  const pointer = log.current();
  const prior = log.newest(pointer,1).next().value;
  const index = prior ? JSON.parse(readBlob(file,prior.index)) : {};
  const touched = new Map();
  function remember(key,value,conflict) {
    const bucket = key.slice(0,2);
    if (!touched.has(bucket)) {
      touched.set(bucket,index[bucket] ? JSON.parse(readBlob(file,index[bucket])) : {});
    }
    const entries = touched.get(bucket);
    if (Object.hasOwn(entries,key) && (conflict === 'duplicate-revision' || entries[key] !== value))
      throw Error(conflict);
    entries[key] = value;
  }
  remember(digest(['revision',scope,revision]),true,'duplicate-revision');
  for (const fill of fills) remember(digest(['fill',scope,fill.id]),digest(fill),'conflicting-broker-fill');
  for (const [bucket,entries] of touched) index[bucket] = saveBlob(file,Buffer.from(JSON.stringify(entries)));
  log.append(pointer,{ revision,at,body:saveBlob(file,Buffer.from(sealed)),
    index:saveBlob(file,Buffer.from(JSON.stringify(index))) });
}
