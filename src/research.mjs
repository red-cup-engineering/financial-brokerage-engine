import { classify, withEvidence } from './evidence.mjs';
import { validatedForecast } from './campaign.mjs';
import { journal, readEvidence, saveEvidence, saveBlob, readBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { createHash } from 'node:crypto';
import { advance, digest, initialState, protocol, summary } from './experiment.mjs';

const nextRead = new Map();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

function head(log,stream,spec,pointer) {
  const row = log.newest(pointer,1).next().value;
  if (!row) return { seq:0,id:null,state:initialState(spec) };
  const event = readEvidence(log.root,row.record);
  const state = readEvidence(log.root,row.state);
  check(event.seq === row.seq && event.stream === stream && event.after === digest(state),'research-head-mismatch');
  return { seq:row.seq,id:row.record,state,captureVersion:event.captureVersion ?? 1 };
}
const streamId = (scope, spec) => digest([scope, spec, protocol]);

// Only successful, allowlisted market reads enter the source archive. No
// request headers, credentials, account responses or chat data are stored.
async function capture(response, remaining) {
  check(response.ok && response.body, 'provider-refused');
  const chunks = [];
  let length = 0;
  for await (const bytes of response.body) {
    length += bytes.length;
    check(length <= remaining, 'market-source-budget');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function researchTick({ file, scope, adapter, secret, universe, clock = Date.now, current = async () => {},
  fetchImpl = fetch, cadence = 300000, inferenceModel }) {
  const { spec } = adapter;
  await current();
  const stream = streamId(scope,spec), log = journal(file,'research-event',stream);
  const pointer = log.current();
  const before = head(log,stream,spec,pointer);
  check(!before.seq || before.captureVersion <= (adapter.captureVersion ?? 1),'invalid-capture-version');
  const startedAt = clock();
  if (before.seq && startedAt - before.state.at < cadence) return summary(before.state, spec);
  const pages = [], bodies = new Map();
  let budget = Math.min(8000000, adapter.sourceBytes ?? 4000000);
  const signal = AbortSignal.timeout(45000);
  async function read(url) {
    const resource = new URL(url);
    const auth = adapter.origins[resource.origin];
    check(resource.protocol === 'https:' && !resource.username && !resource.password &&
      Object.hasOwn(adapter.origins, resource.origin) && pages.length < 18, 'market-source-refused');
    await current();
    const interval = adapter.intervals?.[resource.origin];
    if (interval) {
      const now = Date.now();
      const slot = Math.max(nextRead.get(resource.origin) ?? 0, now);
      nextRead.set(resource.origin, slot + interval);
      if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now));
      await current();
    }
    const headers = { Accept: 'application/json', 'User-Agent': '561 Group ASSIST/1.0 (ops@561.group)' };
    if (auth) Object.assign(headers, auth(secret));
    const sentAt = clock();
    const bytes = await capture(await fetchImpl(resource, { method: 'GET', signal, redirect: 'error', headers }), budget);
    await current();
    const receivedAt = clock();
    check(receivedAt >= sentAt && sentAt >= startedAt && !signal.aborted, 'source-clock');
    budget -= bytes.length;
    const id = sha(bytes);
    pages.push({ id, url: resource.href, sentAt, receivedAt, version:2,
      audience:adapter.public ? 'public' : 'owner', source:resource.origin });
    bodies.set(id, bytes);
    return { value: JSON.parse(bytes), receivedAt };
  }
  let frame, state, failure;
  try {
    frame = await adapter.collect({ read, startedAt, universe, pending: structuredClone(before.state.pending),
      lastGroup: before.state.lastGroup, environment: secret?.environment });
    frame = withEvidence(JSON.parse(JSON.stringify(frame)),await classify(frame.documents,{ model:inferenceModel }));
  } catch {
    failure = 'source';
    frame = { skip: 'Collection failed' };
  }
  await current();
  const at = clock();
  check(at >= startedAt && pages.every(p => p.receivedAt <= at), 'research-clock');
  try { state = advance(before.state, spec, frame, at); }
  catch {
    failure = 'validation';
    frame = { skip: 'Evidence rejected' };
    state = advance(before.state, spec, frame, at);
  }
  const record = JSON.stringify({ stream, seq: before.seq + 1, previous: before.id,
    startedAt, at, captureVersion:adapter.captureVersion, pages, universe, frame, failure, decision: state.decision, after: digest(state) });
  for (const bytes of bodies.values()) saveBlob(file,bytes);
  const id = saveBlob(file,Buffer.from(record));
  log.append(pointer,{ record:id,state:saveEvidence(file,state) },'superseded-research-run');
  return { ...summary(state, spec), id, sources: pages.length };
}

export function researchReport({ file, scope, adapter: { spec } }) {
  const stream = streamId(scope,spec), log = journal(file,'research-event',stream);
  const pointer = log.current();
  const { state, seq, id } = head(log,stream,spec,pointer);
  const recent = [...log.newest(pointer,8)];
  const ticks = recent.map(row => {
    const { at, frame, pages, failure, decision } = readEvidence(file,row.record);
    return { at, sources: pages.length, symbol: frame.quote?.symbol ?? frame.result?.symbol,
      bid: frame.quote?.bid, ask: frame.quote?.ask, reason: decision ?? frame.skip ?? failure ?? null };
  });
  return { ...summary(state, spec), seq, id, ticks };
}

// Re-run adapter parsing from original bytes without access to a network,
// then rebuild model, reservations and accounting and compare every state.
export async function verifyResearch({ file, scope, adapter, environment }) {
  const { spec } = adapter;
  const stream = streamId(scope,spec), log = journal(file,'research-event',stream);
  const pointer = log.current();

  const rows = log.chronological(pointer);
  let previous = null, state = initialState(spec), seq = 0, currentCapture = false;
  for (const row of rows) {
    const event = readEvidence(file,row.record);
    check(event.previous === previous && event.stream === stream &&
      event.seq === ++seq && row.seq === seq, 'research-chain-break');
    const responses = event.pages.map(p => {
      const bytes = readBlob(file,p.id);
      check(p.receivedAt <= event.at, 'source-mismatch');
      return { ...p, bytes };
    });
    // Older collectors sealed the frame under different admission rules.
    // Always verify their bytes and reproduce the decision from that frame.
    // After the first current capture, reject a downgrade.
    const version=event.captureVersion ?? 1;
    const current=adapter.captureVersion ?? 1;
    check(Number.isSafeInteger(version) && version>0 && version<=current &&
      (!currentCapture || version===current),'invalid-capture-version');
    currentCapture=version===current;
    if (!event.failure && currentCapture) {
      const frame = await adapter.collect({ startedAt: event.startedAt, universe: event.universe, pending: structuredClone(state.pending),
        environment, lastGroup: state.lastGroup, read: async url => {
          const p = responses.shift();
          check(p?.url === new URL(url).href, 'request-mismatch');
          return { value: JSON.parse(p.bytes), receivedAt: p.receivedAt };
        } });
      check(!responses.length && digest(withEvidence(frame,event.frame.annotation)) === digest(event.frame), 'replayed-frame-mismatch');
    }
    state = advance(state, spec, event.frame, event.at);
    check(row.state === event.after && readBlob(file,row.state).equals(Buffer.from(JSON.stringify(state))) && (event.decision == null || event.decision === state.decision), 'replayed-decision-mismatch');
    previous = row.record;
  }
  check(head(log,stream,spec,pointer).id === previous, 'research-head-mismatch');
  return { seq, id: previous, ...summary(state, spec) };
}

// A forecast carries evidence, never authority to send an order.
export function studyForecast({ file, scope, adapter:{ spec }, clock }) {
  const stream = streamId(scope,spec), log = journal(file,'research-event',stream);
  const { state,id } = head(log,stream,spec,log.current());
  const ticket = state.pending;
  if (state.phase !== 'eligible' || ticket?.phase !== state.phase || !ticket.trade ||
      ticket.entry || ticket.at !== state.at || state.book.halted || clock() < ticket.at ||
      clock()-ticket.at >= protocol.maxQuoteAge) return null;
  return validatedForecast({ ...ticket, source:id, trial:state.experiment,
    expires:ticket.quoteTime + protocol.maxQuoteAge, audience:scope, horizon:spec.kind });
}
