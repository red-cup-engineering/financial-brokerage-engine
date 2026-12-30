import { journal, readBlob, saveBlob } from './journal.mjs';
import { renameSync, statfsSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const encode = value => Buffer.from(JSON.stringify(value));
const check = (ok, error) => { if (!ok) throw new Error(error); };
const MiB = 1048576;

function load(tape,id) { return JSON.parse(readBlob(tape.root,id)); }
function save(tape,bytes) { return saveBlob(tape.root,bytes); }
function parse(tape,row,venue) {
  const r = load(tape,row.record);
  check(r.seq === row.seq && r.venue === venue && [1,2,3,4,5,6,7,8,9,10].includes(r.version), 'wrong-stream');
  return r;
}
function head(tape,venue,pointer=tape.current()) {
  const row = tape.newest(pointer,1).next().value;
  if (!row) return { seq:0,id:null,time:0 };
  return { ...parse(tape,row,venue), id:row.record };
}
// A new study can learn from already-sealed captures. Anchor at the
// parent record, never the current tape head, including during replay.
function* earlierSamples(tape,prev,disclosures=false) {
  const samples=[];
  let r=prev;
  const limit=disclosures ? 512 : 140;
  for (let i=0;i<limit && r.id && r.version>=(disclosures ? 7 : 3) && samples.length<(disclosures ? 512 : 120);i++) {
    if (r.job==='sample' && (!disclosures || r.pages.some(p=>p.format==='bytes' && !p.failed))) samples.push(r);
    if (!r.previous) break;
    const prior=load(tape,r.previous);
    check(prior.seq===r.seq-1 && prior.venue===r.venue,'invalid-study-parent');
    r={ ...prior,id:r.previous };
  }
  for (const { id,pages,time } of samples.reverse()) yield {
    id,time,pages,decode:page=>page.format==='bytes' ? readBlob(tape.root,page.id) : load(tape,page.id)
  };
}
function inputs(tape, prev, at, read, version = 10) {
  return { at, read, earlierSamples:disclosures=>earlierSamples(tape,prev,disclosures), research:version >= 2 ? { seq:prev.seq+1, previous:prev.id, version } : undefined, catalog: prev.catalog ? load(tape, prev.catalog) : null,
    state: prev.state ? load(tape, prev.state) : null };
}
function resource(adapter, value) {
  const url = new URL(value);
  check(adapter.origins.includes(url.origin) && url.protocol === 'https:' && !url.username && !url.password &&
    !url.hash && ![...url.searchParams.keys()].some(k => /secret|token|key|signature/i.test(k)), 'source-refused');
  return url;
}
function capture(adapter, ctx, pages, clock, tape, fetchImpl) {
  let total = 0, last = 0;
  return async function read(value, format) {
    const url = resource(adapter, value);
    check(pages.length < 320 && total < 650 * MiB, 'capture-budget');
    const delay = last + (url.hostname.endsWith('sec.gov') ? 240 : url.pathname.endsWith('/events') ? 1200 : 350) - Date.now();
    if (delay > 0 && fetchImpl === fetch) await wait(delay);
    last = Date.now();
    const headers = { Accept: format === 'bytes' ? '*/*' : 'application/json', 'User-Agent': url.hostname.endsWith('.sec.gov') ? '561 Group ASSIST ops@561.group' : 'ASSIST-Research/1.0' };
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
    const id = save(tape, bytes);
    pages.push({ url: url.href, sent, at, id, format });
    return { data: format === 'bytes' ? bytes : JSON.parse(bytes), at, id };
  };
}

async function step(tape, adapter, job, ctx) {
  const { clock, fetchImpl } = ctx, pointer = tape.current(), prev = head(tape, adapter.id, pointer);
  const at = clock(), pages = [];
  check(at >= prev.time, 'clock-regressed');
  if (job === 'discover' && prev.catalog && at - prev.discovery < adapter.refresh &&
      !adapter.needsDiscovery?.(load(tape,prev.catalog))) return;
  if (job === 'sample' && prev.state && at - prev.sample < 240000) return;
  const request = capture(adapter, ctx, pages, clock, tape, fetchImpl);
  async function read(value, format) {
    const url = resource(adapter, value);
    const sent = clock(), n = pages.length;
    try { return await request(url,format); }
    catch (error) {
      // Optional leads may be rejected without losing the remaining panel.
      // Persist the failed read so offline verification cannot consume a
      // different successful response in its place.
      if (pages.length === n) pages.push({ url: url.href, sent, at: clock(), failed: true, format });
      throw error;
    }
  }
  try {
    const params = inputs(tape, prev, at, read);
    const feeds = { equities: Boolean(ctx.dataKey && ctx.dataSecret) };
    const result = await adapter[job]({ ...params, feeds });
    check(result && pages.length, 'empty-publication');
    const time = clock();
    check(time >= at && pages.every(p => p.sent >= at && p.at <= time), 'invalid-receipt-time');
    const output = encode(result);
    const id = save(tape,output);
    const record = encode({ version: 10, venue: adapter.id, job, seq: prev.seq + 1, previous: prev.id,
      at, time, feeds, pages, discovery: job === 'discover' ? time : prev.discovery,
      sample: job === 'sample' ? time : prev.sample, catalog: job === 'discover' ? id : prev.catalog,
      state: job === 'sample' ? id : prev.state });
    tape.append(pointer,{ record:save(tape,record) });
  } catch (error) {
    const reason = /^[a-z0-9-]{1,75}$/u.test(error.message) ? error.message : 'acquisition-error';
    const failures = journal(tape.root,'market-failure');
    failures.append(failures.current(),{ at:clock(),job,reason,pages:save(tape,encode(pages)) });
    throw new Error(reason, { cause: error });
  }
}

// Re-run collection and decisions from bytes, including the exact point in
// time each response became available. Never allow a missing read to hit HTTP.
export async function verifyTape({ file, adapter }) {
  const tape = journal(file,'market-event');
  let prev = { id: null, seq: 0, time: 0 }, count = 0, archived = 0;
  for (const row of tape.chronological()) {
    const r = parse(tape,row,adapter.id);
    check(r.version >= (prev.version ?? 1) && r.previous === prev.id && r.seq === prev.seq + 1 && r.at >= prev.time && r.time >= r.at, 'chain-break');
    // Previous releases are immutable checkpoints. Their own binaries
    // reproduce those decisions. Verify every referenced object here too.
    if (r.version < 3) {
      for (const page of r.pages) if (!page.failed) readBlob(tape.root,page.id);
      for (const id of [r.catalog,r.state]) if (id) readBlob(tape.root,id);
      archived++;
      prev = { ...r,id:row.record };
      continue;
    }
    let i = 0, last = r.at, bad = false;
    const read = async (value,format) => {
      const p = r.pages[i++];
      if (!p || format !== p.format || resource(adapter, value).href !== p.url || p.sent < last || p.at < p.sent || p.at > r.time) {
        bad = true;
        throw Error('source-mismatch');
      }
      last = p.at;
      if (p.failed) throw Error('provider-failure');
      try { return { data: format === 'bytes' ? readBlob(tape.root,p.id) : load(tape,p.id), at: p.at, id: p.id }; }
      catch (err) { bad = true; throw err; }
    };
    const result = await adapter[r.job]({ ...inputs(tape, prev, r.at, read, r.version), feeds: r.feeds });
    const scan = r.job === 'discover', output = scan ? r.catalog : r.state;
    check(!bad && i === r.pages.length && encode(result).equals(readBlob(tape.root,output)) &&
      (scan ? r.state === prev.state && r.discovery === r.time && r.sample === prev.sample :
        r.catalog === prev.catalog && r.sample === r.time && r.discovery === prev.discovery), 'replay-disagrees');
    prev = { ...r, id: row.record };
    count += i;
  }
  return { seq: prev.seq, archived, pages: count, id: prev.id };
}

export async function runMarket({ file, adapter, clock = Date.now, fetchImpl = fetch, dataKey, dataSecret }) {
  const tape = journal(file,'market-event'), errors = [];
  const fs = statfsSync(file);
  // Leave room for the host and private account records even if retention
  // monitoring fails. Never silently drop evidence to make space.
  if (fs.bavail * fs.bsize < Math.min(3072 * MiB, fs.blocks * fs.bsize / 4)) errors.push({ job: 'storage', reason: 'insufficient-free-space' });
  else for (const job of ['discover', 'sample']) {
    try { await step(tape, adapter, job, { clock, fetchImpl, dataKey, dataSecret }); }
    catch (err) { errors.push({ job, reason: err.message }); }
  }
  const h = head(tape, adapter.id);
  const report = adapter.report(inputs(tape, h, clock(), null));
  return { venue: adapter.id, health:{ version:10, lowSpace:errors.some(e => e.job === 'storage'),
    nextDue: (h.sample ?? clock()) + 300000, sourceErrors:errors.length }, seq: h.seq, id: h.id, discovery: h.discovery, sample: h.sample, errors, ...report };
}

export async function marketMain(adapter, argv = process.argv.slice(2)) {
  const [mode, file, output] = argv;
  if (mode === 'verify' && file) return console.log(JSON.stringify(await verifyTape({ file, adapter })));
  check(mode === 'run' && file && output, 'expected-run-directory-and-report');
  const report = await runMarket({ file, adapter, dataKey: process.env.ALPACA_DATA_KEY_ID,
    dataSecret: process.env.ALPACA_DATA_SECRET_KEY });
  const tmp = output + '.' + process.pid;
  writeFileSync(tmp, encode(report), { mode: 0o640, flush: true });
  renameSync(tmp, output);
  console.log(JSON.stringify({ venue: report.venue, seq: report.seq, coverage: report.coverage, errors: report.errors }));
  if (report.errors.length) process.exitCode = 1;
}
