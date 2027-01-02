import { journal, readBlob, saveBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { openBooks, transition } from './order-book.mjs';
import { digest, protocol, unit } from './experiment.mjs';

const guard = (ok, reason) => { if (!ok) throw new Error(reason); };
const allowed = new Set(['alpaca:paper', 'kalshi:demo']);
const clockLimit = 90000;
const priceOk = n => Number.isSafeInteger(n) && n > 0;
const finished = ['closed', 'cancelled', 'rejected', 'settled'];

// The latest revision per client is a projection of the sealed journal.
// Compare the exact head observed before any broker I/O when publishing.
// A basket shares one book. Each sealed update carries the complete book
// and one changed order. Replay distributes that book to all sibling legs.
function indexOrder(orders,order) {
  if (order.batch) for (const [id,other] of orders) {
    if (order.batch===other.batch && id!==order.client)
      orders.set(id,{...other,book:order.book,verified:order.verified});
  }
  orders.set(order.client,order);
}
function open(file,scope,codec) {
  const log = journal(file,'sandbox-order',scope);
  const pointer = log.current(), orders = new Map();
  try {
    // Bound normal recovery by one checkpoint interval. Older completed
    // requests need only identity and realized balances for duplicate checks.
    const tail = [];
    for (const row of log.newest(pointer)) {
      tail.push(row);
      if (!row.checkpoint) continue;
      const compact = JSON.parse(codec.open(readBlob(file,row.checkpoint).toString(), row.client + ':checkpoint'));
      guard(compact.seq === row.seq && compact.previous === row.previous,'checkpoint-mismatch');
      for (const prior of compact.orders) orders.set(prior.client,prior);
      break;
    }
    for (const row of tail.reverse()) {
      const body = readBlob(file,row.body).toString();
      const order = JSON.parse(codec.open(body,row.client));
      guard(order.client === row.client && order.book,'unbound-journal');
      indexOrder(orders,order);
    }
  } catch (cause) { throw Error('order-journal-mismatch',{ cause }); }
  return { log,pointer,codec,orders };
}
function load(store) { return [...store.orders.values()]; }
function persist(store,old,order) {
  const previous = load(store).at(-1);
  if (!old) {
    guard(!store.orders.has(order.client),'duplicate-order');
    const extending=order.batch && previous?.batch===order.batch && previous.status==='held';
    guard(!previous || extending || (previous.verified && !previous.book.halted &&
      previous.book.cash === order.book.contributions),'pending-exposure');
  } else guard(store.orders.get(old.client)===old && old.client===order.client,'concurrent-transition');
  const body = store.codec.seal(JSON.stringify(order),order.client);
  const fields = { client:order.client,body:saveBlob(store.log.root,Buffer.from(body)) };
  if ((store.pointer.seq + 1) % 64 === 0) {
    const orders = load(store).filter(o => o.client !== order.client).map(o => {
      if (order.batch && order.batch===o.batch) return o;
      guard(o.verified && !o.book.halted,'unresolved-checkpoint');
      return {client:o.client,ticket:o.ticket,batch:o.batch,verified:true,book:{pnl:o.book.pnl,cash:o.book.cash}};
    });
    const body = JSON.stringify({ seq:store.pointer.seq+1, previous:store.pointer.id, orders });
    fields.checkpoint = saveBlob(store.log.root,Buffer.from(store.codec.seal(body,order.client + ':checkpoint')));
  }
  store.pointer = store.log.append(store.pointer,fields,'concurrent-transition');
  indexOrder(store.orders,order);
  return order;
}
function reserve(book, scope, symbol, id, side, limit, fee, quoteAt, at, quantity) {
  const policy = { ...protocol, account: scope, expiresAt: at + 1 };
  // A higher exit price cannot increase a cash-funded long position.
  if (side === 'sell') policy.orderLimit = Number.MAX_SAFE_INTEGER;
  return transition(book, { type: 'reserve', id, account: scope, authority: policy.version, symbol,
    at, quoteAt, side, quantity, limit, fee }, policy);
}
function totals(orders) {
  const active=orders.filter(o=>!o.verified && !finished.includes(o.status));
  const last=active.find(o=>o.status.endsWith('unknown')) ?? active[0] ?? orders.at(-1);
  const books=new Map(orders.map(o=>[o.batch ?? o.client,o.book]));
  return { count:orders.length,realized:[...books.values()].reduce((sum,b)=>sum+b.pnl,0)/unit,
    positions:active.map(o=>({symbol:o.symbol,status:o.status,quantity:o.book.holdings[o.symbol]?.quantity ?? 0,
      client:o.client,exitAt:o.exitAt})),
    halted: last?.book.halted ?? null,
    reconciliation: !last ? 'No orders' : last.book.halted ? 'Halted' : last.verified ? 'Matched' :
      finished.includes(last.status) ? 'Awaiting broker balance' : 'Outstanding',
    unresolved:Boolean(last && (!last.verified || last.book.halted)),
    request:last?.request ?? null, quantity:last?.book.holdings[last.symbol]?.quantity ?? 0, partial:last?.partial ?? null, decision:last?.decision ?? null,
    reserved:last?.status.endsWith('unknown') ? last.book.orders[last.request]?.remaining ?? 0 : 0,
    reviewAt:last?.reviewAt ?? (last ? last.updated + 1800000 : null), nextLookup:last?.nextLookup ?? null,
    symbol: last?.symbol ?? null, status: last?.status ?? 'idle', updated: last?.updated ?? null };
}
export function sandboxReport({ file, scope, codec }) {
  const store = open(file,scope,codec);
  return totals(load(store));
}

// The GUI supplies a revocable opt-in, never a symbol, side, size, host
// or price. Only the worker can pass the latest replayed experiment here.
// A crash at any point after reserving leaves an unknown order to look up.
export async function runSandbox({ file, scope, venue, environment, clock, current, ticket, port, codec, statement, allowExit = true, scheduled = false }) {
  guard(allowed.has(venue + ':' + environment) && port.environment === environment, 'sandbox-only');
  await current();
  const store = open(file,scope,codec);
  const orders = load(store);
  const pending=orders.filter(o=>!o.verified && !finished.includes(o.status));
  const unknown=pending.find(o=>o.status.endsWith('unknown'));
  let currentOrder=unknown ?? pending.sort((a,b)=>a.exitAt-b.exitAt)[0] ?? orders.at(-1);
  const extending=Boolean(ticket?.batch && pending.length && !unknown &&
    pending.every(o=>o.status==='held' && o.batch===ticket.batch && o.mandate===ticket.mandate &&
      o.decision===ticket.decision && o.exitAt>clock() && o.symbol!==ticket.symbol));
  if (ticket?.batch) {
    guard(ticket.batch===ticket.decision && Number.isSafeInteger(ticket.leg) && ticket.leg>=0 &&
      ticket.leg<5 && ticket.leg===pending.length && (!pending.length || extending),'invalid-basket-sequence');
  }
  const inventory=()=>Object.fromEntries(Object.entries(currentOrder?.book.holdings ?? {})
    .map(([symbol,h])=>[symbol,h.quantity]));
  const preflight=(order,side)=>port.preflight(order,side,inventory());
  const update = patch => {
    currentOrder = persist(store, currentOrder, { ...currentOrder, ...patch, updated: clock() });
  };
  async function resolveAttempt() {
    const selling = currentOrder.status === 'exit-unknown';
    await current();
    if (scheduled && currentOrder.nextLookup > clock()) return;
    if (scheduled) {
      const misses = (currentOrder.misses ?? 0) + 1;
      update({ misses, reviewAt:currentOrder.reviewAt ?? currentOrder.updated + 1800000,
        nextLookup:clock() + Math.min(900000, 30000 * 2 ** Math.min(5,misses)) });
    }
    const receipt = await port.lookup(currentOrder);
    if (!receipt) return;
    guard(receipt.client === currentOrder.request && receipt.symbol === currentOrder.symbol &&
      receipt.side === (selling ? 'sell' : 'buy'), 'mismatched-order');
    const expected = currentOrder.quantity ?? 1;
    guard(Number.isSafeInteger(receipt.quantity) && receipt.quantity >= 0 && receipt.quantity <= expected,'invalid-receipt-size');
    // Order views are cumulative. Post only the increment, even if a
    // receipt repeats a partial fill after a restart.
    const prior = currentOrder.cumulative ?? { quantity:0,gross:0,fee:0 };
    const gross = receipt.gross ?? (receipt.quantity ? receipt.price * receipt.quantity : 0);
    const fee = receipt.fee ?? (receipt.quantity ? null : 0);
    const delta = receipt.quantity-prior.quantity;
    guard(['pending','cancelled','rejected','filled'].includes(receipt.status) && delta >= 0 &&
      Number.isSafeInteger(gross) && Number.isSafeInteger(fee) && fee >= prior.fee &&
      (receipt.status !== 'rejected' || !receipt.quantity) &&
      (receipt.status !== 'filled' || receipt.quantity === expected),'invalid-cumulative-fill');
    let book = currentOrder.book;
    if (delta) {
      const amount = gross-prior.gross;
      guard(priceOk(amount),'invalid-cost');
      book = transition(book,{ type:'fill', at:clock(), orderId:currentOrder.request,
        id:currentOrder.request+':fill:'+receipt.quantity, quantity:delta,
        price:selling ? Math.floor(amount/delta) : Math.ceil(amount/delta),
        gross:amount,fee:fee-prior.fee });
    } else guard(prior.gross === gross && prior.fee === fee,'changed-receipt');
    if (receipt.status === 'pending') {
      if (delta) update({ partial:receipt.quantity, receipt, book,
        cumulative:{ quantity:receipt.quantity,gross,fee } });
      return;
    }
    if (receipt.quantity < expected) book = transition(book,{ type:receipt.status === 'rejected' ? 'rejected' : 'cancelled',
      at:clock(),id:currentOrder.request+':remainder', orderId:currentOrder.request });
    if (!receipt.quantity) {
      update({ status:selling ? 'held' : receipt.status,receipt,book,cumulative:null });
      return;
    }
    const quantity = selling ? expected-receipt.quantity : receipt.quantity;
    update({ status:selling && !quantity ? 'closed' : 'held', quantity, partial:null, cumulative:null, nextLookup:null,
      [selling ? 'exit' : 'entry']:receipt, book });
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
      if (!statement || orders.some(o=>!o.verified && o.updated>=statement.at) || statement.at > clock() ||
          clock() - statement.at > 600000 || statement.partial) return totals(orders);
      guard(Number.isSafeInteger(statement.cash) && typeof statement.flat === 'boolean', 'invalid-statement');
      const book = transition(currentOrder.book, { type: 'reconcile', id: currentOrder.client + ':statement',
        at: statement.at, cash: statement.cash, positions: statement.flat ? {} : null });
      await current();
      update({ book, verified: !book.halted, statement });
      if (book.halted) return totals(load(store));
    }
  }
  if (!extending && currentOrder && !finished.includes(currentOrder.status)) {
    if (currentOrder.status !== 'held') await resolveAttempt();
    if (currentOrder.status === 'held' && !currentOrder.book.halted && clock() >= currentOrder.exitAt) {
      await current();
      if (venue === 'kalshi' && (currentOrder.horizon !== 'contracts' || await port.finalized(currentOrder))) {
        const result = await port.settlement(currentOrder);
        if (result != null) {
          guard(result === 0 || result === unit, 'invalid-settlement');
          update({ status: 'settled', payout: result, book: transition(currentOrder.book, {
            type: 'settlement', id: currentOrder.client + ':settled', symbol: currentOrder.symbol,
            price: result, at: clock() }) });
        }
      } else {
        if (!allowExit) return totals(load(store));
        const exit = await preflight(currentOrder, 'sell');
        if (!exit) return totals(load(store));
        guard(priceOk(exit.price) && exit.at <= clock() && clock() - exit.at < clockLimit, 'stale-exit');
        const attempt = currentOrder.attempt + 1;
        await current();
        const request = digest([currentOrder.client, attempt]).slice(0, 40);
        const book = reserve(currentOrder.book, scope, currentOrder.symbol, request, 'sell', exit.price, exit.fee ?? 0, exit.at, clock(),currentOrder.quantity ?? 1);
        update({ status: 'exit-unknown', misses:0, nextLookup:null, reviewAt:clock()+1800000, limit: exit.price, attempt, request, book });
        await submitOnce();
      }
    }
  } else if (ticket?.decision && ticket.mandate && !orders.some(o => o.ticket === ticket.id)) {
    const quantity = ticket.quantity;
    const fullCost = (ticket.limit + ticket.fee) * quantity;
    guard(priceOk(quantity) && quantity <= 100 && priceOk(fullCost),'invalid-size');
    const fresh = () => clock() >= ticket.at && clock() - ticket.at < clockLimit && clock() < ticket.exitAt;
    guard(fresh() && priceOk(ticket.limit) && fullCost <= protocol.orderLimit &&
      ticket.edge > 0 && totals(orders).realized * unit > -protocol.lossLimit, 'risk-refused');
    await current();
    const entry = await preflight(ticket, 'buy');
    if (!entry) return totals(orders);
    guard(priceOk(entry.price) && entry.price <= ticket.limit && entry.at <= clock()
      && clock() - entry.at < clockLimit && entry.cash >= fullCost &&
      (entry.available ?? entry.cash) >= fullCost, 'unfunded-or-stale');
    await current();
    guard(fresh(), 'expired-decision');
    const client = digest([scope, ticket.id]).slice(0, 40);
    if (extending && currentOrder.book.cash!==entry.cash) return totals(load(store));
    if (currentOrder && currentOrder.book.cash !== entry.cash) {
      update({ book: transition(currentOrder.book, { type: 'reconcile', id: client + ':opening',
        at: clock(), cash: entry.cash, positions: {} }), verified: false });
      return totals(load(store));
    }
    const balance=extending ? currentOrder.book : openBooks(entry.cash);
    if (ticket.batch) {
      const holdings=Object.values(balance.holdings);
      guard(holdings.reduce((s,h)=>s+h.cost,fullCost)<=ticket.budget &&
        holdings.reduce((s,h)=>s+h.quantity,quantity)<=ticket.units,'basket-limits');
    }
    const book = reserve(balance, scope, ticket.symbol, client, 'buy',
      ticket.limit, ticket.fee*quantity, entry.at, clock(),quantity);
    currentOrder = persist(store, null, { book, client, ...(ticket.batch && {batch:ticket.batch}),ticket:ticket.id, request:client,
      decision:ticket.decision, mandate:ticket.mandate, source:ticket.source, trial:ticket.trial,
      security:ticket.security, horizon:ticket.horizon, quantity,
      status: 'entry-unknown', attempt: 0, symbol: ticket.symbol, limit: ticket.limit,
      exitAt: ticket.exitAt, rule: ticket.rule, updated: clock() });
    await submitOnce();
  }
  return totals(load(store));
}
