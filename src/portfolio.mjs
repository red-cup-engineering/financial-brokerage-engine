import { validatedForecast } from './campaign.mjs';
import { digest, fit, protocol, unit } from './experiment.mjs';
import { openBooks, transition, reservedCash } from './order-book.mjs';

import { startSearch, importControls, register, closeGroup, estimate as predict, searchReport } from './strategy-search.mjs';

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
export function observe(prior, quotes, at, allowEntry = true, research) {
  const state = prior ? structuredClone(prior) : { book: openBooks(10000 * unit), waves: [], training: [],
    weights: null, pending: null, last: {}, reason: 'Waiting for a complete book', gaps: 0 };
  if (!Number.isSafeInteger(at) || at < (state.at ?? 0)) throw Error('portfolio-clock');
  state.at = at;
  state.forecasts = [];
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
  if (state.search && state.search.stream !== research?.stream) throw Error('research-stream-mismatch');
  if (research && state.search && !state.search.registryVersion) {
    // Validation recorded against the old retrospective comparator cannot
    // qualify a strategy under the prospective mandate protocol.
    const previous = state.search;
    state.search = { ...startSearch(research.stream),total:previous.total,labels:previous.labels,
      attempts:previous.attempts,screened:previous.screened,history:previous.history,
      retiredTrial:previous.active?.id ?? null };
    if (pending) pending.beforeTrial = true;
  }
  if (research && !state.search) {
    state.search = startSearch(research.stream);
    importControls(state.search,state.waves,state.training);
    state.waves = [];
    state.training = [];
    state.weights = null;
    register(state.search,at,research);
    if (state.search.active) {
      if (!pending) return decide('Registered a frozen hypothesis');
      // The pre-upgrade group was decided before registration. It cannot
      // count toward validation, even if its exit price is still unknown.
      pending.beforeTrial = true;
    }
  }
  const search = state.search;
  if (pending) {
    const entry = !pending.entered;
    const cutoff = entry ? pending.at : pending.exit;
    if (at < cutoff + (entry ? minute : 0)) return decide('Awaiting next eligible mark');
    for (const row of pending.rows) {
      if (row.done || (entry && row.entry)) continue;
      const q = fresh.get(row.symbol);
      const usable = q && q.group === row.group && q.rule === row.rule && q.time > cutoff;
      // An absent or stale quote may recover on the next timer. A real
      // adverse quote still cancels a limit on its first eligible check.
      if (search && !usable && at - cutoff < model.delay) continue;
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
    if (search && entry && pending.rows.some(r => !r.done && !r.entry)) return decide('Awaiting fresh entry prices');
    if (search && !entry && at - cutoff < model.delay && pending.rows.some(r => !r.done))
      return decide('Awaiting fresh exit prices');
    if (entry) { pending.entered = true; return decide('Entry check complete'); }
    if (pending.rows.some(r => !r.done)) return decide('Unpriced holding · new entries blocked');
    const rows = pending.rows.filter(r => !r.gap);
    const filled = pending.rows.filter(r => r.filled);
    const eligible = rows.filter(r => r.fillable && r.control);
    const missing = pending.rows.length - rows.length;
    state.gaps += missing;
    if (!search && !state.weights) {
      for (const r of rows) state.training.push({ x: r.x, prior: 0, target: r.net / r.entry });
    }
    const wave = { at, count: rows.length, missing, fills: filled.length,
      missed: pending.rows.filter(r => r.missed).length,
      net: filled.reduce((s,r) => s + r.net, 0), stress: filled.reduce((s,r) => s + r.stress, 0),
      uniform: eligible.reduce((sum,r) => sum + r.net,0),
      mse: rows.length ? mean(rows.map(r => ((r.estimate ?? 0)-r.net/r.entry)**2)) : null };
    state.pending = null;
    if (search) {
      wave.selectedGap = pending.rows.some(r => r.selected && r.gap);
      if (pending.beforeTrial) {
        search.total++;
        search.labels += wave.count;
        return decide('Closed the pre-registration control group');
      }
      const previous = search.active?.id;
      closeGroup(search,wave,rows.filter(r => r.fillable).map(r => [r.x,r.net/r.entry]),research);
      // All orders closed. Older movements are in immutable tape snapshots.
      // Keep cumulative cash, fees and P&L across every hypothesis.
      if (previous !== search.active?.id && !Object.keys(state.book.holdings).length && !reservedCash(state.book)) {
        state.book.movements = {};
        state.book.orders = {};
      }
      return decide(search.action);
    }
    state.waves.push(wave);
    return decide('Closed cohort and scored controls');
  }
  if (search) {
    if (state.book.halted || state.book.pnl <= -protocol.lossLimit) return decide('Virtual risk limit reached');
    if (search.active && at <= search.active.at) return decide('Awaiting post-registration quotes');
  } else {
    // Tape version 1 only. Historical replay must regenerate its exact decisions.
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
  }
  if (!allowEntry || fresh.size < 3) return decide('Waiting for eligible observations');
  const rows = [], groups = new Set(), marks = {};
  for (const q of fresh.values()) {
    if (search?.active && q.time <= search.active.at) continue;
    if (groups.has(q.group)) continue;
    groups.add(q.group);
    const mid = (q.ask + q.bid) / 2, priorMark = state.last[q.symbol];
    const move = priorMark && at - priorMark.at < 2 * model.horizon && priorMark.rule === q.rule ? mid / priorMark.mid - 1 : 0;
    const x = [1, (q.buySize - q.sellSize) / (q.buySize + q.sellSize), (q.ask - q.bid) / mid,
      Math.max(-1,Math.min(1,move)), Math.max(-1,Math.min(1,q.signal))];
    const estimate = search?.active ? predict(search.active.model,x) : state.weights?.reduce((sum,w,i) => sum + w * x[i], 0) ?? null;
    marks[q.symbol] = { at, mid, rule: q.rule };
    rows.push({ id: digest([q.symbol,q.rule,at]), symbol: q.symbol, rule: q.rule, group: q.group, sector: q.sector,
      x, estimate, limit: q.ask, fee: q.fee, time: q.time });
  }
  if (rows.length < 3) return decide('Insufficient distinct groups');
  state.last = marks;
  rows.sort((a,b) => b.estimate - a.estimate || a.symbol.localeCompare(b.symbol));
  // Precommit an investable reference portfolio before any fill is observed.
  const controls = new Map();
  let slots = 0, budget = Math.min(state.book.cash,protocol.exposureLimit);
  for (const r of [...rows].sort((a,b) => a.id.localeCompare(b.id))) {
    if (slots === model.maxPositions || (controls.get(r.sector) ?? 0) >= 2 || budget < r.limit + r.fee) continue;
    budget -= r.limit + r.fee;
    slots++;
    r.control = true;
    controls.set(r.sector,(controls.get(r.sector) ?? 0)+1);
  }
  const sectors = new Map();
  let count = 0;
  for (const r of rows) {
    const cost = r.limit + r.fee;
    if (r.estimate === null || r.estimate <= r.x[2] + 2 * r.fee / r.limit ||
        cost + reservedCash(state.book) > protocol.exposureLimit || state.book.pnl <= -protocol.lossLimit ||
        count >= model.maxPositions || (sectors.get(r.sector) ?? 0) >= 2) continue;
    emit({ type: 'reserve', id: r.id, account: protocol.account, authority: protocol.version, quoteAt: r.time,
      limit: r.limit, fee: r.fee, symbol: r.symbol, side: 'buy', quantity: 1 });
    sectors.set(r.sector,(sectors.get(r.sector) ?? 0) + 1);
    count++;
    r.selected = true;
    if (search?.active?.phase === 'eligible') {
      const q = fresh.get(r.symbol);
      const forecast = validatedForecast({ ...r, trial:search.active.id,source:research.previous,
        at, expires:q.time + model.maxAge, exitAt:at + model.horizon, edge:r.estimate,
        uncertainty:search.active.error, capacity:Math.floor(q.sellSize),horizon:search.stream,
        audience:'public' });
      if (forecast) state.forecasts.push(forecast);
    }
  }
  state.pending = { at, exit: at + model.horizon, rows };
  return decide(count ? 'Reserved virtual entries' : (state.weights || search?.active) ? 'No margin after stress' : 'Training on later quotes');
}

export function portfolioReport(state) {
  if (!state) return null;
  const { book, waves, pending, search } = state;
  return { at: state.at, decision: state.reason, available: state.available, cohorts: search?.total ?? waves.length,
    observations: search?.labels ?? waves.reduce((n,w) => n + w.count, 0), gaps: state.gaps,
    exposure: reservedCash(book) / unit, positions: Object.keys(book.holdings).length,
    cash: book.cash / unit, pnl: book.pnl / unit, fees: book.fees / unit, weights: state.weights,
    validation: search ? performance(search.active?.validation ?? []) :
      performance(waves.slice(model.training, model.training + model.validation)),
    forecasts:state.forecasts ?? [], research: search && searchReport(search),
    orders: pending?.rows.filter(r => r.selected).map(r => r.symbol) ?? [] };
}
