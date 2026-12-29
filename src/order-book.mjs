// Long-only, cash-funded order journal. Amounts are integer millionths
// of USD and quantities are whole units. An unresolved order keeps its
// reservation even if the caller or process times out.
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => natural(n) && n > 0;
export function openBooks(cash) {
  check(positive(cash), 'invalid-capital');
  return { cash, contributions: cash, fees: 0, pnl: 0, orders: {}, holdings: {}, movements: {}, halted: null };
}
const pending = order => ['reserved','open','partial','unknown','cancel-requested'].includes(order.status);
export function reservedCash(book) {
  return Object.values(book.orders).filter(o => o.side === 'buy' && pending(o))
    .reduce((sum, o) => sum + o.remaining * o.limit + o.feeLeft, 0);
}
const identifier = id => typeof id === 'string' && /^[A-Za-z0-9.:-]{1,128}$/u.test(id) && !Object.hasOwn(Object.prototype, id);
export function transition(previous, event, policy) {
  const { id, type, at, symbol, side, quantity, limit, fee = 0, price } = event;
  check(identifier(id) && natural(at), 'invalid-movement');
  const body = JSON.stringify(event);
  if (Object.hasOwn(previous.movements, id)) {
    check(previous.movements[id] === body, 'movement-conflict');
    return previous;
  }
  const book = structuredClone(previous);
  book.movements[id] = body;
  if (type === 'halt') book.halted = 'operator-halt';
  else if (type === 'transfer') {
    check(Number.isSafeInteger(event.amount), 'invalid-transfer');
    book.cash += event.amount;
    book.contributions += event.amount;
  } else if (type === 'fee-correction') {
    // Replace one assessed fee by reference, without replaying a trade.
    const fill = JSON.parse(book.movements[event.fillId] ?? 'null');
    check(fill?.type === 'fill' && at >= fill.at && natural(fee),'unbound-correction');
    const source = book.orders[fill.orderId];
    const prior = book.corrections?.[event.fillId] ?? { id:fill.id, fee:fill.fee ?? 0 };
    check(event.previous === prior.id && !book.holdings[source.symbol], 'unresolved-correction');
    const delta = fee - prior.fee;
    book.cash -= delta;
    book.pnl -= delta;
    book.fees += delta;
    (book.corrections ??= {})[event.fillId] = { id,fee };
  } else if (type === 'reserve') {
    check(!book.halted && policy?.enabled && policy.version === event.authority &&
      policy.account === event.account && identifier(event.account) && at < policy.expiresAt &&
      natural(event.quoteAt) && event.quoteAt <= at && at - event.quoteAt <= policy.maxAgeMs,
    'authority-or-quote-refused');
    check(identifier(symbol) && ['buy','sell'].includes(side) && positive(quantity) &&
      positive(limit) && natural(fee) && !book.orders[id], 'invalid-order');
    const active = Object.values(book.orders).filter(pending);
    check(!active.some(o => o.symbol === symbol), 'outstanding-order');
    const gross = quantity * limit + fee;
    check(positive(gross) && gross <= policy.orderLimit, 'order-limit');
    if (side === 'buy') {
      const invested = Object.values(book.holdings).reduce((sum, h) => sum + h.cost, 0);
      check(book.cash - reservedCash(book) >= gross && invested + reservedCash(book) + gross <= policy.exposureLimit
        && (book.holdings[symbol]?.cost ?? 0) + gross <= policy.instrumentLimit
        && book.pnl > -policy.lossLimit, 'insufficient-risk-capacity');
    } else check(book.holdings[symbol]?.quantity >= quantity, 'shorting-disabled');
    book.orders[id] = { symbol, side, limit, remaining: quantity, feeLeft: fee, at, status: 'reserved' };
  } else if (type === 'settlement') {
    const held = book.holdings[symbol];
    check(identifier(symbol) && held && natural(price) && price <= 1000000 && natural(fee)
      && !Object.values(book.orders).some(o => o.symbol === symbol && pending(o)), 'invalid-settlement');
    const payout = price * held.quantity - fee;
    book.cash += payout;
    book.pnl += payout - held.cost;
    book.fees += fee;
    delete book.holdings[symbol];
  } else if (type === 'reconcile') {
    const actual = Object.fromEntries(Object.entries(book.holdings).map(([s, h]) => [s, h.quantity]));
    if (book.cash !== event.cash || !event.positions ||
        Object.keys(actual).length !== Object.keys(event.positions).length ||
        Object.entries(actual).some(([s,q]) => event.positions[s] !== q)) book.halted = 'statement-mismatch';
  } else {
    const order = book.orders[event.orderId];
    check(identifier(event.orderId) && order && at >= order.at, 'unbound-order');
    if (type === 'fill') {
      check(positive(quantity) && quantity <= order.remaining && natural(price) && natural(fee), 'invalid-fill');
      const { symbol, side } = order;
      const held = book.holdings[symbol] ?? { quantity: 0, cost: 0 };
      // A surprising real fill is still a liability. Book it and latch the halt.
      if (!pending(order) || fee > order.feeLeft || (side === 'buy' ? price > order.limit : price < order.limit))
        book.halted = 'unexpected-fill';
      const amount = event.gross ?? price * quantity;
      check(natural(amount) && (side === 'buy' ? Math.ceil(amount/quantity) : Math.floor(amount/quantity)) === price,
        'amount-overflow');
      if (side === 'buy') {
        held.cost += amount + fee;
        held.quantity += quantity;
        book.cash -= amount + fee;
      } else {
        check(quantity <= held.quantity, 'inventory-break');
        const basis = Number(BigInt(held.cost) * BigInt(quantity) / BigInt(held.quantity));
        held.cost -= basis;
        held.quantity -= quantity;
        book.cash += amount - fee;
        book.pnl += amount - fee - basis;
      }
      if (held.quantity) book.holdings[symbol] = held;
      else delete book.holdings[symbol];
      book.fees += fee;
      order.remaining -= quantity;
      order.feeLeft = Math.max(0, order.feeLeft - fee);
      order.status = !order.remaining ? 'filled' : pending(order) ? 'partial' : 'cancelled';
    } else {
      check(pending(order) && ['unknown','open','cancel-requested','cancelled','rejected'].includes(type), 'invalid-transition');
      order.status = type;
    }
  }
  const assets = Object.values(book.holdings).reduce((sum, h) => sum + h.cost, book.cash);
  check([book.cash, assets, book.pnl, book.contributions, book.fees].every(Number.isSafeInteger)
    && assets === book.contributions + book.pnl, 'unbalanced-book');
  if (book.cash < reservedCash(book)) book.halted = 'unfunded-order';
  return book;
}
