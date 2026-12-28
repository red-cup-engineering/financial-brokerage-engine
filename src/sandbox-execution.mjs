import { DatabaseSync } from 'node:sqlite';
import { openBooks, transition } from './order-book.mjs';
import { digest, protocol, unit } from './experiment.mjs';

const guard = (ok, reason) => { if (!ok) throw new Error(reason); };
const allowed = new Set(['alpaca:paper', 'kalshi:demo']);
const clockLimit = 90000;
const priceOk = n => Number.isSafeInteger(n) && n > 0;
const finished = ['closed', 'cancelled', 'rejected', 'settled'];

function open(file, codec) {
  const db = new DatabaseSync(file, { timeout: 3000 });
  db.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS sandbox_orders (
      scope TEXT, client TEXT PRIMARY KEY, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_account ON sandbox_orders(scope);
    CREATE TABLE IF NOT EXISTS sandbox_log (
      seq INTEGER PRIMARY KEY, client TEXT, revision TEXT, body TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_order ON sandbox_log(client,seq);
  `);
  return { db, codec };
}
function load({ db, codec }, scope) {
  const rows = db.prepare(`SELECT o.client,o.body,l.revision,l.body AS logged FROM sandbox_orders o
    LEFT JOIN sandbox_log l ON l.seq=(SELECT MAX(seq) FROM sandbox_log WHERE client=o.client)
    WHERE o.scope=? ORDER BY o.rowid`).all(scope);
  return rows.map(row => {
      guard(row.logged === row.body && digest(row.body) === row.revision, 'order-journal-mismatch');
      const order = JSON.parse(codec.open(row.body, row.client));
      guard(order.client === row.client && order.book, 'unbound-journal');
      return order;
    });
}
function persist(store, scope, old, order) {
  const { db, codec } = store;
  const body = codec.seal(JSON.stringify(order), order.client);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!old) {
      const previous = load(store, scope).at(-1);
      guard(!previous || (previous.verified && !previous.book.halted &&
        previous.book.cash === order.book.contributions), 'pending-exposure');
      db.prepare('INSERT INTO sandbox_orders VALUES(?,?,?)').run(scope, order.client, body);
    } else {
      const prior = load(store, scope).at(-1);
      guard(prior && JSON.stringify(prior) === JSON.stringify(old), 'concurrent-transition');
      db.prepare('UPDATE sandbox_orders SET body=? WHERE scope=? AND client=?').run(body, scope, old.client);
    }
    db.prepare('INSERT INTO sandbox_log(client,revision,body) VALUES(?,?,?)').run(order.client, digest(body), body);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return order;
}
function reserve(book, scope, symbol, id, side, limit, fee, quoteAt, at) {
  const policy = { ...protocol, account: scope, expiresAt: at + 1 };
  // A higher exit price cannot increase a cash-funded long position.
  if (side === 'sell') policy.orderLimit = Number.MAX_SAFE_INTEGER;
  return transition(book, { type: 'reserve', id, account: scope, authority: policy.version, symbol,
    at, quoteAt, side, quantity: 1, limit, fee }, policy);
}
function totals(orders) {
  const last = orders.at(-1);
  return { count: orders.length, realized: orders.reduce((sum, row) => sum + row.book.pnl, 0) / unit,
    halted: last?.book.halted ?? null,
    reconciliation: !last ? 'No orders' : last.book.halted ? 'Halted' : last.verified ? 'Matched' :
      finished.includes(last.status) ? 'Awaiting broker balance' : 'Outstanding',
    symbol: last?.symbol ?? null, status: last?.status ?? 'idle', updated: last?.updated ?? null };
}
export function sandboxReport({ file, scope, codec }) {
  const store = open(file, codec);
  try { return totals(load(store, scope)); } finally { store.db.close(); }
}

// The GUI supplies a revocable opt-in, never a symbol, side, size, host
// or price. Only the worker can pass the latest replayed experiment here.
// A crash at any point after reserving leaves an unknown order to look up.
export async function runSandbox({ file, scope, venue, environment, clock, current, ticket, port, codec, statement }) {
  guard(allowed.has(venue + ':' + environment) && port.environment === environment, 'sandbox-only');
  await current();
  const store = open(file, codec);
  try {
    const orders = load(store, scope);
    let currentOrder = orders.at(-1);
    const update = patch => {
      currentOrder = persist(store, scope, currentOrder, { ...currentOrder, ...patch, updated: clock() });
    };
    async function resolveAttempt() {
      const selling = currentOrder.status === 'exit-unknown';
      await current();
      const receipt = await port.lookup(currentOrder);
      if (!receipt) return;
      guard(receipt.client === currentOrder.request && receipt.symbol === currentOrder.symbol &&
        receipt.side === (selling ? 'sell' : 'buy'), 'mismatched-order');
      if (receipt.status === 'pending') return;
      const record = (type, fields = {}) => transition(currentOrder.book, { type, at: clock(),
        id: currentOrder.request + ':result', orderId: currentOrder.request, ...fields });
      if (receipt.status === 'cancelled' || receipt.status === 'rejected') {
        guard(receipt.quantity === 0, 'nonempty-cancellation');
        update({ status: selling ? 'held' : receipt.status, receipt, book: record(receipt.status) });
        return;
      }
      guard(receipt.status === 'filled' && receipt.quantity === 1 && priceOk(receipt.price)
        && Number.isSafeInteger(receipt.fee) && receipt.fee >= 0 &&
        (selling ? receipt.price >= currentOrder.limit : receipt.price <= currentOrder.limit), 'unexpected-fill');
      const book = record('fill', { price: receipt.price, fee: receipt.fee, quantity: receipt.quantity });
      if (selling) update({ status: 'closed', exit: receipt, book });
      else update({ status: 'held', entry: receipt, book });
    }
    async function submitOnce() {
      await current();
      guard(clock() >= currentOrder.updated && clock() - currentOrder.updated < 15000, 'expired-intent');
      // Never retry POST. The persisted request is the only recovery key.
      try { await port.submit(currentOrder); } catch { return; }
      await resolveAttempt();
    }
    // Wait for a separate account check after the terminal fill or cancellation.
    // Cash differences (including manual transfers), open orders or inventory
    // in a dedicated account require investigation before further entries.
    if (currentOrder && finished.includes(currentOrder.status)) {
      if (currentOrder.book.halted) return totals(orders);
      if (!currentOrder.verified) {
        if (!statement || statement.at <= currentOrder.updated || statement.at > clock() ||
            clock() - statement.at > 600000 || statement.partial) return totals(orders);
        guard(Number.isSafeInteger(statement.cash) && typeof statement.flat === 'boolean', 'invalid-statement');
        const book = transition(currentOrder.book, { type: 'reconcile', id: currentOrder.client + ':statement',
          at: statement.at, cash: statement.cash, positions: statement.flat ? {} : null });
        await current();
        update({ book, verified: !book.halted, statement });
        if (book.halted) return totals(load(store, scope));
      }
    }
    if (currentOrder && !finished.includes(currentOrder.status)) {
      if (currentOrder.status !== 'held') await resolveAttempt();
      if (currentOrder.status === 'held' && clock() >= currentOrder.exitAt) {
        await current();
        if (venue === 'kalshi') {
          const result = await port.settlement(currentOrder);
          if (result != null) {
            guard(result === 0 || result === unit, 'invalid-settlement');
            update({ status: 'settled', payout: result, book: transition(currentOrder.book, {
              type: 'settlement', id: currentOrder.client + ':settled', symbol: currentOrder.symbol,
              price: result, at: clock() }) });
          }
        } else {
          const exit = await port.preflight(currentOrder, 'sell');
          if (!exit) return totals(load(store, scope));
          guard(priceOk(exit.price) && exit.at <= clock() && clock() - exit.at < clockLimit, 'stale-exit');
          const attempt = currentOrder.attempt + 1;
          await current();
          const request = digest([currentOrder.client, attempt]).slice(0, 40);
          const book = reserve(currentOrder.book, scope, currentOrder.symbol, request, 'sell', exit.price, 0, exit.at, clock());
          update({ status: 'exit-unknown', limit: exit.price, attempt, request, book });
          await submitOnce();
        }
      }
    } else if (ticket?.trade && !ticket.entry && ticket.coefficients && !orders.some(o => o.ticket === ticket.id)) {
      const fresh = () => clock() >= ticket.at && clock() - ticket.at < clockLimit && clock() < ticket.exitAt;
      guard(fresh() && priceOk(ticket.limit) && ticket.limit + ticket.fee <= protocol.orderLimit &&
        ticket.edge > 0 && totals(orders).realized * unit > -protocol.lossLimit, 'risk-refused');
      await current();
      const entry = await port.preflight(ticket, 'buy');
      if (!entry) return totals(orders);
      guard(priceOk(entry.price) && entry.price <= ticket.limit && entry.at <= clock()
        && clock() - entry.at < clockLimit && entry.cash >= ticket.limit + ticket.fee &&
        (entry.available ?? entry.cash) >= ticket.limit + ticket.fee, 'unfunded-or-stale');
      await current();
      guard(fresh(), 'expired-decision');
      const client = digest([scope, ticket.id]).slice(0, 40);
      if (currentOrder && currentOrder.book.cash !== entry.cash) {
        update({ book: transition(currentOrder.book, { type: 'reconcile', id: client + ':opening',
          at: clock(), cash: entry.cash, positions: {} }), verified: false });
        return totals(load(store, scope));
      }
      const book = reserve(openBooks(entry.cash), scope, ticket.symbol, client, 'buy',
        ticket.limit, ticket.fee, entry.at, clock());
      currentOrder = persist(store, scope, null, { book, client, ticket: ticket.id, request: client,
        status: 'entry-unknown', attempt: 0, symbol: ticket.symbol, limit: ticket.limit,
        exitAt: ticket.exitAt, rule: ticket.rule, updated: clock() });
      await submitOnce();
    }
    return totals(load(store, scope));
  } finally { store.db.close(); }
}
