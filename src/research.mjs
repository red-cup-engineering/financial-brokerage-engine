import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { advance, digest, initialState, protocol, summary } from './experiment.mjs';

const nextRead = new Map();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

function open(file) {
  const db = new DatabaseSync(file, { timeout: 3000 });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY, body BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS events (
      stream TEXT, seq INTEGER, id TEXT UNIQUE, record TEXT NOT NULL,
      PRIMARY KEY(stream,seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS heads (
      stream TEXT PRIMARY KEY, seq INTEGER, id TEXT, state TEXT NOT NULL
    ) STRICT;
  `);
  return db;
}

function head(db, stream, spec) {
  const row = db.prepare('SELECT * FROM heads WHERE stream=?').get(stream);
  if (!row) return { seq: 0, id: null, state: initialState(spec) };
  const event = db.prepare('SELECT * FROM events WHERE stream=? AND seq=?').get(stream, row.seq);
  const state = JSON.parse(row.state);
  check(event?.id === row.id && sha(event.record) === row.id &&
    JSON.parse(event.record).after === digest(state), 'research-head-mismatch');
  return { seq: row.seq, id: row.id, state };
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

export async function researchTick({ file, scope, adapter, secret, clock = Date.now, current = async () => {},
  fetchImpl = fetch, cadence = 300000 }) {
  const { spec } = adapter;
  const stream = streamId(scope, spec);
  await current();
  const db = open(file);
  try {
    const before = head(db, stream, spec);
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
      pages.push({ id, url: resource.href, sentAt, receivedAt });
      bodies.set(id, bytes);
      return { value: JSON.parse(bytes), receivedAt };
    }
    let frame, state, failure;
    try {
      frame = await adapter.collect({ read, startedAt, pending: structuredClone(before.state.pending),
        lastGroup: before.state.lastGroup, environment: secret?.environment });
      frame = JSON.parse(JSON.stringify(frame));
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
      startedAt, at, pages, frame, failure, decision: state.decision, after: digest(state) });
    const id = sha(record);
    db.exec('BEGIN IMMEDIATE');
    try {
      // Compare-and-swap after I/O. A second worker cannot publish the
      // same decision even if both read identical market snapshots.
      check(head(db, stream, spec).id === before.id, 'superseded-research-run');
      const insert = db.prepare('INSERT OR IGNORE INTO evidence VALUES(?,?)');
      for (const [key, bytes] of bodies) insert.run(key, gzipSync(bytes));
      db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(stream, before.seq + 1, id, record);
      db.prepare('INSERT OR REPLACE INTO heads VALUES(?,?,?,?)').run(stream, before.seq + 1, id, JSON.stringify(state));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { ...summary(state, spec), id, sources: pages.length };
  } finally { db.close(); }
}

export function researchReport({ file, scope, adapter: { spec } }) {
  const db = open(file);
  try {
    const stream = streamId(scope, spec);
    const { state, seq, id } = head(db, stream, spec);
    const recent = db.prepare('SELECT record FROM events WHERE stream=? ORDER BY seq DESC LIMIT 8').all(stream);
    const ticks = recent.map(row => {
      const { at, frame, pages, failure, decision } = JSON.parse(row.record);
      return { at, sources: pages.length, symbol: frame.quote?.symbol ?? frame.result?.symbol,
        bid: frame.quote?.bid, ask: frame.quote?.ask, reason: decision ?? frame.skip ?? failure ?? null };
    });
    const latest = recent.length ? JSON.parse(recent[0].record).frame : null;
    return { ...summary(state, spec), seq, id, ticks, issuers: latest?.issuers };
  } finally { db.close(); }
}

// Re-run adapter parsing from original bytes without access to a network,
// then rebuild model, reservations and accounting and compare every state.
export async function verifyResearch({ file, scope, adapter, environment }) {
  const db = open(file);
  try {
    const { spec } = adapter, stream = streamId(scope, spec);
    const rows = db.prepare('SELECT * FROM events WHERE stream=? ORDER BY seq').iterate(stream);
    let previous = null, state = initialState(spec), seq = 0;
    for (const row of rows) {
      const event = JSON.parse(row.record);
      check(sha(row.record) === row.id && event.previous === previous && event.stream === stream &&
        event.seq === ++seq && row.seq === seq, 'research-chain-break');
      const responses = event.pages.map(p => {
        const bytes = gunzipSync(db.prepare('SELECT body FROM evidence WHERE id=?').get(p.id).body);
        check(sha(bytes) === p.id && p.receivedAt <= event.at, 'source-mismatch');
        return { ...p, bytes };
      });
      if (!event.failure) {
        const frame = await adapter.collect({ startedAt: event.startedAt, pending: structuredClone(state.pending),
          environment, lastGroup: state.lastGroup, read: async url => {
            const p = responses.shift();
            check(p?.url === new URL(url).href, 'request-mismatch');
            return { value: JSON.parse(p.bytes), receivedAt: p.receivedAt };
          } });
        check(!responses.length && digest(frame) === digest(event.frame), 'replayed-frame-mismatch');
      }
      state = advance(state, spec, event.frame, event.at);
      check(digest(state) === event.after && (event.decision == null || event.decision === state.decision), 'replayed-decision-mismatch');
      previous = row.id;
    }
    check(head(db, stream, spec).id === previous, 'research-head-mismatch');
    return { seq, id: previous, ...summary(state, spec) };
  } finally { db.close(); }
}

// The sandbox worker accepts only a freshly recorded proposal from the
// current experiment. No order inputs are taken from the dashboard or chat.
export function sandboxTicket({ file, scope, adapter: { spec }, clock }) {
  const db = open(file);
  try {
    const { state } = head(db, streamId(scope, spec), spec);
    const ticket = state.pending;
    if (!ticket?.trade || ticket.entry || ticket.at !== state.at || state.gaps || state.book.halted ||
        state.rows.length < protocol.training || clock() - state.at > protocol.maxQuoteAge) return null;
    return ticket;
  } finally { db.close(); }
}
