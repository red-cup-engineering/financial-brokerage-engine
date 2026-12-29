import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { renameSync, statfsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
const check = (ok, error) => { if (!ok) throw new Error(error); };
const MiB = 1048576;

function open(file) {
  const db = new DatabaseSync(file, { timeout: 4000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA cache_size=-4096;
    CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS tape(seq INTEGER PRIMARY KEY, id TEXT UNIQUE, record TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS failures(at INTEGER, job TEXT, reason TEXT, pages TEXT) STRICT;
  `);
  return db;
}
function load(db, id) {
  const blob = db.prepare('SELECT bytes FROM blobs WHERE id=?').get(id);
  check(blob, 'missing-blob');
  const bytes = gunzipSync(blob.bytes, { maxOutputLength: 32 * MiB });
  check(hash(bytes) === id, 'corrupt-blob');
  return JSON.parse(bytes);
}
function save(db, bytes) {
  check(bytes.length <= 32 * MiB, 'oversize-blob');
  const id = hash(bytes);
  db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)').run(id, gzipSync(bytes, { level: 3 }));
  return id;
}
function parse(row, venue) {
  check(hash(row.record) === row.id, 'corrupt-record');
  const r = JSON.parse(row.record);
  check(r.seq === row.seq && r.venue === venue && [1,2].includes(r.version), 'wrong-stream');
  return r;
}
function head(db, venue) {
  const row = db.prepare('SELECT * FROM tape ORDER BY seq DESC LIMIT 1').get();
  if (!row) return { seq: 0, id: null, time: 0 };
  return { ...parse(row, venue), id: row.id };
}
function inputs(db, prev, at, read, version = 2) {
  return { at, read, research:version === 2 ? { seq:prev.seq+1, previous:prev.id } : undefined, catalog: prev.catalog ? load(db, prev.catalog) : null,
    state: prev.state ? load(db, prev.state) : null };
}
function resource(adapter, value) {
  const url = new URL(value);
  check(adapter.origins.includes(url.origin) && url.protocol === 'https:' && !url.username && !url.password &&
    !url.hash && ![...url.searchParams.keys()].some(k => /secret|token|key|signature/i.test(k)), 'source-refused');
  return url;
}
function capture(adapter, ctx, pages, clock, db, fetchImpl) {
  let total = 0, last = 0;
  return async function read(value) {
    const url = resource(adapter, value);
    check(pages.length < 320 && total < 650 * MiB, 'capture-budget');
    const delay = last + (url.hostname.endsWith('sec.gov') ? 240 : url.pathname.endsWith('/events') ? 1200 : 350) - Date.now();
    if (delay > 0 && fetchImpl === fetch) await wait(delay);
    last = Date.now();
    const headers = { Accept: 'application/json', 'User-Agent': '561 Group ASSIST ops@561.group' };
    if (url.origin === 'https://data.alpaca.markets' && url.pathname.startsWith('/v2/stocks/')) {
      check(ctx.dataKey && ctx.dataSecret, 'missing-deployment-feed');
      headers['APCA-API-KEY-ID'] = ctx.dataKey;
      headers['APCA-API-SECRET-KEY'] = ctx.dataSecret;
    }
    let response, sent;
    for (let attempt = 0; attempt < 5; attempt++) {
      sent = clock();
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (![429,502,503,504].includes(response.status) || attempt === 4) break;
      const retry = response.headers.get('retry-after');
      const delay = retry == null ? 0 : /^\d+$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      await response.body?.cancel();
      check(Number.isFinite(delay) && delay <= 60000, 'backoff-required');
      await wait(Math.max(delay, 1000 * 2 ** attempt));
    }
    check(response.ok && response.body, 'http-' + response.status);
    const chunks = [];
    let n = 0;
    for await (const chunk of response.body) {
      n += chunk.length;
      check(n <= 32 * MiB, 'page-budget');
      chunks.push(chunk);
    }
    const at = clock(), bytes = Buffer.concat(chunks);
    total += n;
    check(at >= sent, 'clock');
    const id = save(db, bytes);
    pages.push({ url: url.href, sent, at, id });
    return { data: JSON.parse(bytes), at, id };
  };
}

async function step(db, adapter, job, ctx) {
  const { clock, fetchImpl } = ctx, prev = head(db, adapter.id);
  const at = clock(), pages = [];
  check(at >= prev.time, 'clock-regressed');
  if (job === 'discover' && prev.catalog && at - prev.discovery < adapter.refresh &&
      !adapter.needsDiscovery?.(load(db,prev.catalog))) return;
  if (job === 'sample' && prev.state && at - prev.sample < 240000) return;
  const request = capture(adapter, ctx, pages, clock, db, fetchImpl);
  async function read(value) {
    const url = resource(adapter, value);
    const sent = clock(), n = pages.length;
    try { return await request(url); }
    catch (error) {
      // Optional leads may be rejected without losing the remaining panel.
      // Persist the failed read so offline verification cannot consume a
      // different successful response in its place.
      if (pages.length === n) pages.push({ url: url.href, sent, at: clock(), failed: true });
      throw error;
    }
  }
  try {
    const params = inputs(db, prev, at, read);
    const feeds = { equities: Boolean(ctx.dataKey && ctx.dataSecret) };
    const result = await adapter[job]({ ...params, feeds });
    check(result && pages.length, 'empty-publication');
    const time = clock();
    check(time >= at && pages.every(p => p.sent >= at && p.at <= time), 'invalid-receipt-time');
    const output = encode(result);
    db.exec('BEGIN IMMEDIATE');
    try {
      check(head(db, adapter.id).id === prev.id, 'competing-writer');
      const id = save(db, output);
      const record = JSON.stringify({ version: 2, venue: adapter.id, job, seq: prev.seq + 1, previous: prev.id,
        at, time, feeds, pages, discovery: job === 'discover' ? time : prev.discovery,
        sample: job === 'sample' ? time : prev.sample, catalog: job === 'discover' ? id : prev.catalog,
        state: job === 'sample' ? id : prev.state });
      db.prepare('INSERT INTO tape VALUES(?,?,?)').run(prev.seq + 1, hash(record), record);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } catch (error) {
    const reason = /^[a-z0-9-]{1,75}$/u.test(error.message) ? error.message : 'acquisition-error';
    db.prepare('INSERT INTO failures VALUES(?,?,?,?)').run(clock(), job, reason, JSON.stringify(pages));
    throw new Error(reason, { cause: error });
  }
}

// Re-run collection and decisions from bytes, including the exact point in
// time each response became available. Never allow a missing read to hit HTTP.
export async function verifyTape({ file, adapter }) {
  const db = open(file);
  let prev = { id: null, seq: 0, time: 0 }, count = 0;
  try {
    for (const row of db.prepare('SELECT * FROM tape ORDER BY seq').iterate()) {
      const r = parse(row, adapter.id);
      check(r.version >= (prev.version ?? 1) && r.previous === prev.id && r.seq === prev.seq + 1 && r.at >= prev.time && r.time >= r.at, 'chain-break');
      let i = 0, last = r.at, bad = false;
      const read = async value => {
        const p = r.pages[i++];
        if (!p || resource(adapter, value).href !== p.url || p.sent < last || p.at < p.sent || p.at > r.time) {
          bad = true;
          throw Error('source-mismatch');
        }
        last = p.at;
        if (p.failed) throw Error('provider-failure');
        try { return { data: load(db, p.id), at: p.at, id: p.id }; }
        catch (err) { bad = true; throw err; }
      };
      const result = await adapter[r.job]({ ...inputs(db, prev, r.at, read, r.version), feeds: r.feeds });
      const scan = r.job === 'discover', output = scan ? r.catalog : r.state;
      check(!bad && i === r.pages.length && hash(encode(result)) === output &&
        (scan ? r.state === prev.state && r.discovery === r.time && r.sample === prev.sample :
          r.catalog === prev.catalog && r.sample === r.time && r.discovery === prev.discovery), 'replay-disagrees');
      load(db, output);
      prev = { ...r, id: row.id };
      count += i;
    }
    return { seq: prev.seq, pages: count, id: prev.id };
  } finally { db.close(); }
}

export async function runMarket({ file, adapter, clock = Date.now, fetchImpl = fetch, dataKey, dataSecret }) {
  const db = open(file), errors = [];
  try {
    const fs = statfsSync(file);
    // Leave room for the host and account databases even if retention
    // monitoring fails. Never silently drop evidence to make space.
    if (fs.bavail * fs.bsize < Math.min(3072 * MiB, fs.blocks * fs.bsize / 4)) errors.push({ job: 'storage', reason: 'insufficient-free-space' });
    else for (const job of ['discover', 'sample']) {
      try { await step(db, adapter, job, { clock, fetchImpl, dataKey, dataSecret }); }
      catch (err) { errors.push({ job, reason: err.message }); }
    }
    const h = head(db, adapter.id);
    const report = adapter.report(inputs(db, h, clock(), null));
    return { venue: adapter.id, seq: h.seq, id: h.id, discovery: h.discovery, sample: h.sample, errors, ...report };
  } finally { db.close(); }
}

export async function marketMain(adapter, argv = process.argv.slice(2)) {
  const [mode, file, output] = argv;
  if (mode === 'verify' && file) return console.log(JSON.stringify(await verifyTape({ file, adapter })));
  check(mode === 'run' && file && output, 'expected-run-database-and-report');
  const report = await runMarket({ file, adapter, dataKey: process.env.ALPACA_DATA_KEY_ID,
    dataSecret: process.env.ALPACA_DATA_SECRET_KEY });
  const tmp = output + '.' + process.pid;
  writeFileSync(tmp, encode(report), { mode: 0o640, flush: true });
  renameSync(tmp, output);
  console.log(JSON.stringify({ venue: report.venue, seq: report.seq, coverage: report.coverage, errors: report.errors }));
  if (report.errors.length) process.exitCode = 1;
}
