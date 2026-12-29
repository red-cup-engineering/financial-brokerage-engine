import { digest, fit, protocol, unit } from './experiment.mjs';
import { openBooks, transition, reservedCash } from './order-book.mjs';

const minute = 60000;
const valid = q => typeof q.symbol === 'string' && /^[A-Z0-9.-]{1,96}$/u.test(q.symbol) &&
  q.group && q.rule && [q.bid,q.ask,q.time,q.fee].every(Number.isSafeInteger) && q.ask > q.bid &&
  q.bid > 0 && q.fee >= 0 && q.buySize >= 1 && q.sellSize >= 1 &&
  Number.isFinite(q.buySize + q.sellSize) && Number.isFinite(q.signal);
const mean = a => a.reduce((s,v) => s + v, 0) / a.length;
export const model = Object.freeze({ version: 1, training: 24, validation: 24, holdout: 24,
  horizon: 60 * minute, delay: 12 * minute, maxPositions: 5, maxAge: 90000,
  features: ['constant','size imbalance','spread','prior move','issuer or event signal'] });

function performance(waves) {
  return { waves: waves.length, trades: waves.reduce((n,w) => n + w.fills, 0),
    missed: waves.reduce((n,w) => n + w.missed, 0),
    net: waves.reduce((n,w) => n + w.net, 0) / unit,
    stress: waves.reduce((n,w) => n + w.stress, 0) / unit,
    uniform: waves.reduce((n,w) => n + w.uniform, 0) / unit,
    missing: waves.reduce((n,w) => n + w.missing, 0) };
}

// One cohort per clock interval. Quotes from one event never create several
// independent positions. Realized cash, training labels and mark gaps differ.
export function observe(prior, quotes, at, allowEntry = true) {
  const state = prior ? structuredClone(prior) : { book: openBooks(10000 * unit), waves: [], training: [],
    weights: null, pending: null, last: {}, reason: 'Waiting for a complete book', gaps: 0 };
  if (!Number.isSafeInteger(at) || at < (state.at ?? 0)) throw Error('portfolio-clock');
  state.at = at;
  const fresh = new Map();
  for (const q of quotes) {
    if (!valid(q) || q.time > at || at - q.time > model.maxAge) continue;
    if (fresh.has(q.symbol)) throw Error('duplicate-book');
    fresh.set(q.symbol,q);
  }
  state.available = fresh.size;
  const emit = event => {
    state.book = transition(state.book, { at, ...event }, { ...protocol, expiresAt: at + 1,
      orderLimit: event.side === 'sell' ? Number.MAX_SAFE_INTEGER : protocol.orderLimit });
  };
  const decide = reason => { state.reason = reason; return state; };
  const pending = state.pending;
  if (pending) {
    const entry = !pending.entered;
    const cutoff = entry ? pending.at : pending.exit;
    if (at < cutoff + (entry ? minute : 0)) return decide('Awaiting next eligible mark');
    for (const row of pending.rows) {
      if (row.done || (entry && row.entry)) continue;
      const q = fresh.get(row.symbol);
      const usable = q && q.rule === row.rule && q.time > cutoff;
      if (entry) {
        const late = at - cutoff > model.delay;
        if (row.selected && (late || !usable || q.ask > row.limit || q.fee > row.fee)) {
          emit({ type: 'cancelled', id: row.id + ':cancel', orderId: row.id });
          row.missed = true;
        }
        if (late || !usable) { row.done = true; row.gap = true; continue; }
        row.fillable = q.ask <= row.limit && q.fee <= row.fee;
        row.entry = q.ask + q.fee;
        row.spread = q.ask - q.bid + q.fee;
        if (row.selected && !row.missed) {
          emit({ type: 'fill', id: row.id + ':in', orderId: row.id, quantity: 1, price: q.ask, fee: q.fee });
          row.filled = true;
        }
      } else {
        if (at - cutoff > model.delay) row.gap = true;
        if (!usable) {
          row.gap = true;
          if (!row.filled) row.done = true;
          continue;
        }
        if (row.filled) {
          const orderId = row.id + ':exit';
          emit({ type: 'reserve', id: orderId, account: protocol.account, authority: protocol.version,
            quoteAt: q.time, limit: q.bid, fee: q.fee, symbol: q.symbol, side: 'sell', quantity: 1 });
          emit({ type: 'fill', id: row.id + ':out', orderId, quantity: 1, price: q.bid, fee: q.fee });
        }
        row.net = q.bid - q.fee - row.entry;
        row.stress = row.net - row.spread - q.fee;
        row.done = true;
      }
    }
    if (entry) { pending.entered = true; return decide('Entry check complete'); }
    if (pending.rows.some(r => !r.done)) return decide('Unpriced holding · new entries blocked');
    const rows = pending.rows.filter(r => !r.gap);
    const filled = pending.rows.filter(r => r.filled);
    const eligible = rows.filter(r => r.fillable);
    const missing = pending.rows.length - rows.length;
    state.gaps += missing;
    if (!state.weights) {
      for (const r of rows) state.training.push({ x: r.x, prior: 0, target: r.net / r.entry });
    }
    state.waves.push({ at, count: rows.length, missing, fills: filled.length,
      missed: pending.rows.filter(r => r.missed).length,
      net: filled.reduce((s,r) => s + r.net, 0), stress: filled.reduce((s,r) => s + r.stress, 0),
      uniform: eligible.length ? mean(eligible.map(r => r.net)) * filled.length : 0 });
    state.pending = null;
    return decide('Closed cohort and scored controls');
  }
  const n = state.waves.length;
  if (n >= model.training + model.validation + model.holdout) return decide('Complete · replication required');
  if (n >= model.training + model.validation) {
    const p = performance(state.waves.slice(model.training, model.training + model.validation));
    if (p.stress <= 0 || p.net <= p.uniform || p.missing || !p.trades) return decide('Rejected after validation');
  }
  if (n >= model.training && !state.weights) {
    if (state.training.length < 120 || state.waves.some(w => w.count < 3))
      return decide('Insufficient training coverage');
    state.weights = fit(state.training, model.features.length);
    state.training = [];
  }
  if (!allowEntry || fresh.size < 3) return decide('Waiting for eligible observations');
  const rows = [], groups = new Set(), marks = {};
  for (const q of fresh.values()) {
    if (groups.has(q.group)) continue;
    groups.add(q.group);
    const mid = (q.ask + q.bid) / 2, priorMark = state.last[q.symbol];
    const move = priorMark && at - priorMark.at < 2 * model.horizon && priorMark.rule === q.rule ? mid / priorMark.mid - 1 : 0;
    const x = [1, (q.buySize - q.sellSize) / (q.buySize + q.sellSize), (q.ask - q.bid) / mid,
      Math.max(-1,Math.min(1,move)), Math.max(-1,Math.min(1,q.signal))];
    const estimate = state.weights?.reduce((sum,w,i) => sum + w * x[i], 0) ?? null;
    marks[q.symbol] = { at, mid, rule: q.rule };
    rows.push({ id: digest([q.symbol,q.rule,at]), symbol: q.symbol, rule: q.rule, group: q.group, sector: q.sector,
      x, estimate, limit: q.ask, fee: q.fee, time: q.time });
  }
  if (rows.length < 3) return decide('Insufficient distinct groups');
  state.last = marks;
  rows.sort((a,b) => b.estimate - a.estimate || a.symbol.localeCompare(b.symbol));
  const sectors = new Map();
  let count = 0;
  for (const r of rows) {
    const cost = r.limit + r.fee;
    if (!state.weights || r.estimate <= r.x[2] + 2 * r.fee / r.limit ||
        cost + reservedCash(state.book) > protocol.exposureLimit || state.book.pnl <= -protocol.lossLimit ||
        count >= model.maxPositions || (sectors.get(r.sector) ?? 0) >= 2) continue;
    emit({ type: 'reserve', id: r.id, account: protocol.account, authority: protocol.version, quoteAt: r.time,
      limit: r.limit, fee: r.fee, symbol: r.symbol, side: 'buy', quantity: 1 });
    sectors.set(r.sector,(sectors.get(r.sector) ?? 0) + 1);
    count++;
    r.selected = true;
  }
  state.pending = { at, exit: at + model.horizon, rows };
  return decide(count ? 'Reserved virtual entries' : state.weights ? 'No margin after stress' : 'Training on later quotes');
}

export function portfolioReport(state) {
  if (!state) return null;
  const { book, waves, pending } = state;
  return { at: state.at, decision: state.reason, available: state.available, cohorts: waves.length,
    observations: waves.reduce((n,w) => n + w.count, 0), gaps: state.gaps,
    exposure: reservedCash(book) / unit, positions: Object.keys(book.holdings).length,
    cash: book.cash / unit, pnl: book.pnl / unit, fees: book.fees / unit, weights: state.weights,
    validation: performance(waves.slice(model.training, model.training + model.validation)),
    orders: pending?.rows.filter(r => r.selected).map(r => r.symbol) ?? [] };
}
