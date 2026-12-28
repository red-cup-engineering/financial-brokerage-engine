import { DatabaseSync } from 'node:sqlite';
import { digest, protocol, unit } from './experiment.mjs';

const guard = (ok, reason) => { if (!ok) throw new Error(reason); };
const allowed = new Set(['alpaca:paper', 'kalshi:demo']);
const clockLimit = 90000;
const priceOk = n => Number.isSafeInteger(n) && n > 0;
const finished = ['closed', 'cancelled', 'rejected', 'settled'];

function open(file) {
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
  `);
  return db;
}
function load(db, scope) {
  return db.prepare('SELECT body FROM sandbox_orders WHERE scope=? ORDER BY rowid').all(scope)
    .map(row => JSON.parse(row.body));
}
function persist(db, scope, old, order) {
  const body = JSON.stringify(order);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!old) {
      guard(load(db, scope).every(o => finished.includes(o.status)), 'pending-exposure');
      db.prepare('INSERT INTO sandbox_orders VALUES(?,?,?)').run(scope, order.client, body);
    } else {
      const result = db.prepare('UPDATE sandbox_orders SET body=? WHERE scope=? AND client=? AND body=?')
        .run(body, scope, old.client, JSON.stringify(old));
      guard(result.changes === 1, 'concurrent-transition');
    }
    db.prepare('INSERT INTO sandbox_log(client,revision,body) VALUES(?,?,?)').run(order.client, digest(order), body);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return order;
}
function totals(orders) {
  const last = orders.at(-1);
  return { count: orders.length, realized: orders.reduce((sum, row) => sum + (row.pnl ?? 0), 0) / unit,
    symbol: last?.symbol ?? null, status: last?.status ?? 'idle', updated: last?.updated ?? null };
}
export function sandboxReport({ file, scope }) {
  const db = open(file);
  try { return totals(load(db, scope)); } finally { db.close(); }
}

// The GUI supplies a revocable opt-in, never a symbol, side, size, host
// or price. Only the worker can pass the latest replayed experiment here.
// A crash at any point after reserving leaves an unknown order to look up.
export async function runSandbox({ file, scope, venue, environment, clock, current, ticket, port }) {
  guard(allowed.has(venue + ':' + environment) && port.environment === environment, 'sandbox-only');
  await current();
  const db = open(file);
  try {
    const orders = load(db, scope);
    let currentOrder = orders.at(-1);
    const update = patch => {
      currentOrder = persist(db, scope, currentOrder, { ...currentOrder, ...patch, updated: clock() });
    };
    async function resolveAttempt() {
      const selling = currentOrder.status === 'exit-unknown';
      await current();
      const receipt = await port.lookup(currentOrder);
      if (!receipt) return;
      guard(receipt.client === currentOrder.request && receipt.symbol === currentOrder.symbol &&
        receipt.side === (selling ? 'sell' : 'buy'), 'mismatched-order');
      if (receipt.status === 'pending') return;
      if (receipt.status === 'cancelled' || receipt.status === 'rejected') {
        guard(receipt.quantity === 0, 'nonempty-cancellation');
        update({ status: selling ? 'held' : receipt.status, receipt });
        return;
      }
      guard(receipt.status === 'filled' && receipt.quantity === 1 && priceOk(receipt.price)
        && Number.isSafeInteger(receipt.fee) && receipt.fee >= 0 &&
        (selling ? receipt.price >= currentOrder.limit : receipt.price <= currentOrder.limit), 'unexpected-fill');
      if (selling) update({ status: 'closed', exit: receipt, pnl: receipt.price - receipt.fee - currentOrder.cost });
      else update({ status: 'held', entry: receipt, cost: receipt.price + receipt.fee });
    }
    async function submitOnce() {
      await current();
      guard(clock() >= currentOrder.updated && clock() - currentOrder.updated < 15000, 'expired-intent');
      // Never retry POST. The persisted request is the only recovery key.
      try { await port.submit(currentOrder); } catch { return; }
      await resolveAttempt();
    }
    if (currentOrder && !finished.includes(currentOrder.status)) {
      if (currentOrder.status !== 'held') await resolveAttempt();
      if (currentOrder.status === 'held' && clock() >= currentOrder.exitAt) {
        await current();
        if (venue === 'kalshi') {
          const result = await port.settlement(currentOrder);
          if (result != null) {
            guard(result === 0 || result === unit, 'invalid-settlement');
            update({ status: 'settled', payout: result, pnl: result - currentOrder.cost });
          }
        } else {
          const exit = await port.preflight(currentOrder, 'sell');
          if (!exit) return totals(load(db, scope));
          guard(priceOk(exit.price) && exit.at <= clock() && clock() - exit.at < clockLimit, 'stale-exit');
          const attempt = currentOrder.attempt + 1;
          await current();
          update({ status: 'exit-unknown', limit: exit.price, attempt,
            request: digest([currentOrder.client, attempt]).slice(0, 40) });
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
        && clock() - entry.at < clockLimit && entry.cash >= ticket.limit + ticket.fee, 'unfunded-or-stale');
      await current();
      guard(fresh(), 'expired-decision');
      const client = digest([scope, ticket.id]).slice(0, 40);
      currentOrder = persist(db, scope, null, { client, ticket: ticket.id, request: client,
        status: 'entry-unknown', attempt: 0, symbol: ticket.symbol, limit: ticket.limit,
        exitAt: ticket.exitAt, rule: ticket.rule, updated: clock() });
      await submitOnce();
    }
    return totals(load(db, scope));
  } finally { db.close(); }
}
