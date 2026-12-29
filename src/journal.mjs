import { createHash } from 'node:crypto';
import { openSync, closeSync, fsyncSync, mkdirSync, lstatSync, readFileSync, constants } from 'node:fs';
import { writeFileBytesSync, writeFileTextSync } from '@red-cup-engineering/computer-file-engineering-services-section/write-file';
import { dirname, join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { get, put, withFailClosedFileLock } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/store';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 32 * 1024 * 1024;
const required = (value, reason) => { if (!value) throw Error(reason); };

function syncDir(path) {
  const fd = openSync(path,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function directory(path) {
  const first = mkdirSync(path,{ recursive:true,mode:0o700 });
  required(lstatSync(path).isDirectory(),'invalid-journal-root');
  if (first) {
    for (let p=path;p!==dirname(first);p=dirname(p)) syncDir(p);
    syncDir(dirname(first));
  }
}

function blobPath(root,id) {
  required(typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id),'invalid-blob-id');
  return join(root,'blobs',id.slice(0,2),id+'.gz');
}
export function readBlob(root,id) {
  const bytes = gunzipSync(readFileSync(blobPath(root,id),{ flag:constants.O_RDONLY | constants.O_NOFOLLOW }),
    { maxOutputLength:limit });
  required(hash(bytes) === id,'corrupt-blob');
  return bytes;
}
export function saveBlob(root,bytes) {
  required(bytes.length <= limit,'oversize-blob');
  const id = hash(bytes), path = blobPath(resolve(root),id);
  directory(dirname(path));
  if (lstatSync(path,{throwIfNoEntry:false})) readBlob(root,id);
  else writeFileBytesSync(path,gzipSync(bytes,{ level:3 }),{ durableRoot:resolve(root),mode:0o600 });
  return id;
}

// Each stream has one replaceable pointer to immutable SEAVT records.
// Hash the scope so provider and account identifiers cannot become paths.
// Readers hold a snapshot. Only publishing the new pointer requires a lock.
export function journal(file,type,scope='') {
  const root = resolve(file);
  directory(root);
  const stream = hash(JSON.stringify([type,scope]));
  const path = join(root,stream+'.head');
  const store = join(root,stream);
  // The upstream store scans the record file by entity. Bound that scan.
  const shard = seq => join(store,String(Math.floor((seq-1)/128)));
  const lock = work => withFailClosedFileLock(path+'.lock',work,{ waitMs:3000 });
  const empty = { stream,seq:0,id:null };
  const current = () => {
    const pointer = JSON.parse(readFileSync(path,{ flag:constants.O_RDONLY | constants.O_NOFOLLOW }));
    required(pointer.stream === stream && Number.isSafeInteger(pointer.seq) && pointer.seq >= 0 &&
      (pointer.seq ? typeof pointer.id === 'string' && pointer.id : pointer.id === null),'corrupt-head');
    return pointer;
  };
  if (!lstatSync(path,{ throwIfNoEntry:false })) lock(() => {
    if (lstatSync(path,{ throwIfNoEntry:false })) return;
    required(!lstatSync(store,{ throwIfNoEntry:false }),'missing-journal-head');
    writeFileTextSync(path,JSON.stringify(empty),{ durableRoot:root,mode:0o600,flag:'wx' });
  });
  function read(pointer) {
    const row = get(shard(pointer.seq),type,pointer.id);
    required(row && row.stream === stream && row.seq === pointer.seq &&
      (row.seq === 1 ? row.previous === null : typeof row.previous === 'string' && row.previous),'corrupt-journal');
    return row;
  }
  function* newest(pointer=current(),count=Infinity) {
    while (pointer.seq && count-- > 0) {
      const row = read(pointer);
      yield row;
      pointer = { seq:row.seq-1,id:row.previous };
    }
  }
  function* chronological(pointer=current()) {
    // Retain addresses only. A long replay need not hold all evidence in RAM.
    const ids = [];
    while (pointer.seq) {
      ids.push(pointer);
      pointer = { seq:pointer.seq-1,id:read(pointer).previous };
    }
    while (ids.length) yield read(ids.pop());
  }
  function append(before,fields,conflict='competing-writer') {
    return lock(() => {
      const head = current();
      required(before.stream === stream && before.seq === head.seq && before.id === head.id,conflict);
      if (head.seq) read(head);
      const seq = head.seq+1;
      const id = put(shard(seq),type,{ ...fields,stream,seq,previous:head.id },{ durableRoot:root });
      const next = { stream,seq,id };
      read(next);
      writeFileTextSync(path,JSON.stringify(next),{ durableRoot:root,mode:0o600 });
      return next;
    });
  }
  return { root,current,newest,chronological,append };
}
