import { journal, readEvidence, readBlob, saveBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { statfsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const encode = value => Buffer.from(JSON.stringify(value));
const check = (ok, error) => { if (!ok) throw new Error(error); };
const MiB = 1048576;
// Version 42 pins the peer research snapshot before allocating work. Prior recordings
// retain their sealed observations and original request order.
const format = 42;
const modelEndpoint='http://127.0.0.1:18174/v1/chat/completions';

// The only non-GET resource is a local, credential-free inference call.
// Keep the exact request and response in the same order as source reads.
async function completion(call,fetchImpl) {
  const {schema,name}=call.responseConstraint;
  const response=await fetchImpl(modelEndpoint,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),
    headers:{'content-type':'application/json'},body:JSON.stringify({
      model:call.model,messages:call.messages.map(({role,content})=>({role,content})),
      temperature:call.generation.temperature,max_tokens:call.generation.maxOutputTokens,seed:1,
      response_format:{type:'json_schema',json_schema:{name,schema,strict:true}}
    })
  });
  const chunks=[];
  let size=0;
  for await(const part of response.body) {
    size+=part.length;
    check(size<=16384,'response-budget');
    chunks.push(part);
  }
  return {status:response.status,body:Buffer.concat(chunks).toString()};
}

// Store only what the event role reads. Keeping this beside the snapshot
// avoids decoding the complete market history in the long-running process.
export function eventInputs(state) {
  const {daily,investigations:s}=state;
  const marks=p=>p?.study?.previous?{received:p.received,date:p.date,study:{previous:p.study.previous}}:undefined;
  const pending=s?.pending?.map(q=>{
    const {id,cik,asset,filing,end,at,base,baseId,source,period,baseline,industryCode,document:d,market}=q;
    return {id,cik,asset,filing,end,at,base,baseId,source,period,baseline,industryCode,market,
      document:d && {source:d.source,received:d.received,sic:d.sic,drivers:d.drivers}};
  });
  return {version:1,daily:daily && {...marks(daily),sectors:daily.sectors,issuers:marks(daily.issuers)},
    investigations:s && {pending,closed:s.closed?.map(({id,outcome})=>({id,outcome})),liquidity:s.liquidity,
      network:{directory:s.network?.directory,links:s.network?.links?.map(({source,quote,traced,owner,cik})=>
        ({source,quote,traced,owner,cik}))}}};
}

function load(tape,id) { return readEvidence(tape.root,id); }
function save(tape,bytes) { return saveBlob(tape.root,bytes); }
function parse(tape,row,venue) {
  const r = load(tape,row.record);
  check(r.seq === row.seq && r.venue === venue && Number.isSafeInteger(r.version) && r.version>0 && r.version<=format, 'wrong-stream');
  return r;
}
function head(tape,venue,pointer=tape.current()) {
  const row = tape.newest(pointer,1).next().value;
  if (!row) return { seq:0,id:null,time:0 };
  const record=parse(tape,row,venue);
  check(record.version>=10, 'unsupported-market-checkpoint');
  return { ...record, id:row.record,projection:row.projection };
}
// A new study can learn from already-sealed captures. Anchor at the
// parent record, never the current tape head, including during replay.
function* earlierSamples(tape,prev,scope=false) {
  const disclosures=scope===true,extended=scope==='stock-sweep'||scope==='search'||disclosures;
  const samples=[];
  let r=prev;
  const limit=extended ? 512 : 140;
  for (let i=0;i<limit && r.id && r.version>=(disclosures ? 7 : 3) && samples.length<(extended ? 512 : 120);i++) {
    if (r.job==='sample' && (!disclosures || r.pages.some(p=>p.format==='bytes' && !p.failed))) samples.push(r);
    if (!r.previous) break;
    const prior=load(tape,r.previous);
    check(prior.seq===r.seq-1 && prior.venue===r.venue,'invalid-study-parent');
    r={ ...prior,id:r.previous };
  }
  for (const { id,pages,time,state,catalog } of samples.reverse()) yield {
    id,time,pages,listing:()=>load(tape,catalog),snapshot:()=>load(tape,state),decode:page=>page.format==='bytes' ? readBlob(tape.root,page.id) : load(tape,page.id)
  };
}
function inputs(tape, prev, at, read) {
  return { at, read, archive:(id,format)=>format==='bytes'?readBlob(tape.root,id):load(tape,id), earlierSamples:disclosures=>earlierSamples(tape,prev,disclosures), research:{ seq:prev.seq+1, previous:prev.id }, catalog: prev.catalog ? load(tape, prev.catalog) : null,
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
    Object.assign(headers,ctx.access.headers?.(url));
    let response, sent;
    const timeout=adapter.timeout?.(url) ?? 30000;
    for (let attempt = 0; attempt < 5; attempt++) {
      sent = clock();
      response = await fetchImpl(url, { method:'GET',headers,redirect:adapter.redirect ? 'manual' : 'error',signal:AbortSignal.timeout(timeout) });
      if (adapter.redirect && [301,302,307,308].includes(response.status)) {
        const to=new URL(response.headers.get('location'),url);
        await response.body?.cancel();
        check(!to.username && !to.password && !to.hash && adapter.redirect(url,to),'redirect-refused');
        // No credentials or signed delivery URLs in the tape. The exchange
        // URL and the received bytes are sufficient to reproduce the read.
        response=await fetchImpl(to,{method:'GET',redirect:'error',signal:AbortSignal.timeout(30000)});
      }
      if (timeout<30000 || ![429,502,503,504].includes(response.status) || attempt === 4) break;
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
    let data;
    try {data=format==='bytes'?bytes:JSON.parse(bytes);}
    catch (error) {
      pages.push({url:url.href,sent,at,id,format,failed:true});
      throw error;
    }
    pages.push({ url: url.href, sent, at, id, format });
    return { data, at, id };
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
  read.project=adapter.id;
  read.peer=job==='sample'?ctx.access.peer:undefined;
  read.sent=()=>pages.at(-1)?.sent;
  read.remaining=()=>320-pages.length;
  read.infer=async call=>{
    check(!pages.some(p=>p.format==='inference') && encode(call).length<12000,'model-budget');
    const sent=clock(),request=save(tape,encode(call));
    let data;
    try {data=await completion(call,fetchImpl);} catch { data={status:0}; }
    const at=clock(),id=save(tape,encode(data));
    pages.push({url:modelEndpoint,format:'inference',sent,at,request,id});
    return {at,id,data};
  };
  try {
    const params = inputs(tape, prev, at, read);
    const feeds = ctx.access.feeds ?? {};
    const result = await adapter[job]({ ...params, feeds });
    check(result && pages.length, 'empty-publication');
    const time = clock();
    check(time >= at && pages.every(p => p.sent >= at && p.at <= time), 'invalid-receipt-time');
    const output = encode(result);
    const id = save(tape,output);
    const record = encode({ version: format, venue: adapter.id, job, seq: prev.seq + 1, previous: prev.id,
      at, time, feeds, peer:read.peer, pages, discovery: job === 'discover' ? time : prev.discovery,
      sample: job === 'sample' ? time : prev.sample, catalog: job === 'discover' ? id : prev.catalog,
      state: job === 'sample' ? id : prev.state });
    const projection=adapter.events && job==='sample'?save(tape,encode(eventInputs(result))):prev.projection;
    tape.append(pointer,{ record:save(tape,record),...(projection && {projection}) });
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
    if (r.version < format) {
      for (const page of r.pages) {
        if (page.id) readBlob(tape.root,page.id);
        if (page.request) readBlob(tape.root,page.request);
      }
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
      if (p.failed) {if(p.id) readBlob(tape.root,p.id);throw Error('provider-failure');}
      try { return { data: format === 'bytes' ? readBlob(tape.root,p.id) : load(tape,p.id), at: p.at, id: p.id }; }
      catch (err) { bad = true; throw err; }
    };
    read.project=adapter.id;
    read.peer=r.peer;
    read.sent=()=>r.pages[i-1]?.sent;
    read.remaining=()=>320-i;
    read.infer=async call=>{
      const p=r.pages[i++];
      check(p?.format==='inference' && p.url===modelEndpoint && p.sent>=last && p.at>=p.sent && p.at<=r.time &&
        encode(call).equals(readBlob(tape.root,p.request)),'inference-mismatch');
      last=p.at;
      return {at:p.at,id:p.id,data:load(tape,p.id)};
    };
    const result = await adapter[r.job]({ ...inputs(tape, prev, r.at, read), feeds: r.feeds });
    const scan = r.job === 'discover', output = scan ? r.catalog : r.state;
    if(row.projection) check(scan?row.projection===prev.projection:
      encode(eventInputs(result)).equals(readBlob(tape.root,row.projection)),'event-input-mismatch');
    check(!bad && i === r.pages.length && encode(result).equals(readBlob(tape.root,output)) &&
      (scan ? r.state === prev.state && r.discovery === r.time && r.sample === prev.sample :
        r.catalog === prev.catalog && r.sample === r.time && r.discovery === prev.discovery), 'replay-disagrees');
    prev = { ...r, id: row.record,projection:row.projection };
    count += i;
  }
  return { seq: prev.seq, archived, pages: count, id: prev.id };
}

export async function runMarket({ file, adapter, clock = Date.now, fetchImpl = fetch, access = {} }) {
  const tape = journal(file,'market-event'), errors = [];
  const fs = statfsSync(file);
  // Leave room for the host and private account records even if retention
  // monitoring fails. Never silently drop evidence to make space.
  if (fs.bavail * fs.bsize < Math.min(3072 * MiB, fs.blocks * fs.bsize / 4)) errors.push({ job: 'storage', reason: 'insufficient-free-space' });
  else for (const job of ['discover', 'sample']) {
    try { await step(tape, adapter, job, { clock, fetchImpl, access }); }
    catch (err) { errors.push({ job, reason: err.message }); }
  }
  const h = head(tape, adapter.id);
  const report = adapter.report(inputs(tape, h, clock(), null));
  return { venue: adapter.id, health:{ version:h.version ?? format, lowSpace:errors.some(e => e.job === 'storage'),
    nextDue: (h.sample ?? clock()) + 300000, sourceErrors:errors.length }, seq: h.seq, id: h.id, discovery: h.discovery, sample: h.sample, errors, ...report };
}
