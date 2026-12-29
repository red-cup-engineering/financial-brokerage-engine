import { successor } from './campaign.mjs';
import { createHash } from 'node:crypto';
import { openBooks, transition } from './order-book.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const unit = 1_000_000;
export const protocol = Object.freeze({
  version: 1, campaign:2, training: 30, validation: 30, holdout: 30, ridge: 1,
  maxFillDelay: 12 * 60000, minFillDelay: 60000, maxQuoteAge: 90000,
  // Virtual USD only. No connection, external account or order grant.
  account: 'simulation', enabled: true, orderLimit: 2000 * unit, exposureLimit: 2000 * unit,
  instrumentLimit: 2000 * unit, lossLimit: 250 * unit, maxAgeMs: 90000,
});
const check = (ok, reason) => { if (!ok) throw new TypeError(reason); };
const mean = a => a.reduce((sum, v) => sum + v, 0) / a.length;
function dot(a, b) { return a.reduce((sum, v, i) => sum + v * b[i], 0); }

// Ridge regression on residuals from the declared prior. Once trained, the
// fit stays frozen for validation and holdout. Outcomes enter only on close.
export function fit(rows, width) {
  const matrix = Array.from({ length: width }, (_, i) => Array.from({ length: width + 1 }, (_, j) =>
    rows.reduce((sum, row) => sum + row.x[i] * (j === width ? row.target - row.prior : row.x[j]),
      i === j ? protocol.ridge : 0)));
  for (let i = 0; i < width; i++) {
    const pivot = matrix[i][i];
    for (let j = i; j <= width; j++) matrix[i][j] /= pivot;
    for (let k = 0; k < width; k++) if (k !== i) {
      const factor = matrix[k][i];
      for (let j = i; j <= width; j++) matrix[k][j] -= factor * matrix[i][j];
    }
  }
  return matrix.map(row => row[width]);
}

// Precommit one unit on every opportunity. Missed limits earn zero.
export function attribution(rows) {
  const eligible = rows.filter(r => r.entry.ask <= r.limit && r.entry.fee <= r.fee);
  const net = r => r.proceeds - r.exitFee - r.entry.ask - r.entry.fee;
  let cash = 0, peak = 0, drawdown = 0, underwater = 0, duration = 0;
  for (const r of rows) {
    if (r.trade) cash += net(r);
    peak = Math.max(peak, cash);
    drawdown = Math.max(drawdown, peak - cash);
    underwater = cash < peak ? underwater + 1 : 0;
    duration = Math.max(duration, underwater);
  }
  const control = eligible.reduce((sum, row) => sum + net(row), 0);
  return { realized: cash / unit, uniform: control / unit, incremental: (cash - control) / unit,
    worstDrawdown: drawdown / unit, underwater: duration, fillable: eligible.length,
    missed: rows.filter(r => r.missedLimit).length };
}

function performance(rows) {
  if (!rows.length) return null;
  const returns = rows.map(row => row.trade ? row.active : 0);
  const stressed = rows.map(row => row.trade ? row.active - row.friction : 0);
  // Report consecutive five-opportunity block means, including abstentions.
  // These diagnostics have no authority to promote a model to live trading.
  const blocks = [];
  for (let i = 0; i + 5 <= rows.length; i += 5) blocks.push(mean(stressed.slice(i, i + 5)));
  return { ...attribution(rows), positiveBlocks: blocks.filter(v => v > 0).length, blocks: blocks.length,
    count: rows.length, trades: rows.filter(row => row.trade).length,
    meanActive: mean(returns), stressed: mean(stressed),
    worstBlock: blocks.length ? Math.min(...blocks) : null,
    priorMse: mean(rows.map(r => (r.prior - r.target) ** 2)),
    modelMse: mean(rows.map(r => (r.prediction - r.target) ** 2)) };
}

function validate(q, at) {
  check(q && typeof q.symbol === 'string' && /^[A-Z0-9.-]{1,90}$/u.test(q.symbol)
    && Number.isSafeInteger(q.time) && q.time <= at && at - q.time <= protocol.maxQuoteAge
    && Number.isSafeInteger(q.bid) && Number.isSafeInteger(q.ask) && q.ask > q.bid && q.bid > 0
    && Number.isSafeInteger(q.fee) && q.fee >= 0 && q.bidSize >= 1 && q.askSize >= 1,
  'stale-or-invalid-book');
}
function validQuote(frame, at, binary) {
  validate(frame.quote, at);
  if (!binary) {
    validate(frame.benchmark, at);
    check(frame.benchmark.symbol === 'SPY', 'benchmark-scope');
  } else check(frame.quote.ask < unit, 'invalid-contract-price');
}

export function initialState(spec) {
  return { protocolId:digest({ spec,protocol }), experiment:digest({ spec,protocol }), attempt:1, phase:'training', history:[],
    results:{}, completed:0, action:'Collect training outcomes', rows: [], pending: null, lastGroup: null, gaps: 0,
    book: openBooks(10000 * unit), at: 0, decision: 'Waiting for first observation' };
}

// Freeze the transform and fit before the first validation decision.
function features(x, attempt) {
  switch ((attempt-1)%4) {
    case 1: return [...x,...x.slice(1).map(v => v*v)];
    case 2: return x.map((v,i) => i ? Math.sign(v)*Math.sqrt(Math.abs(v)) : v);
    case 3: return [1,...x.slice(1).map((v,i) => v*x[(i+2)%x.length])];
    default: return x;
  }
}
function failure(result) {
  if (result.trades < 5) return 'idle';
  if (result.stressed <= 0 || result.realized <= 0) return 'costs';
  if (result.modelMse >= result.priorMse) return 'forecast';
  if (result.incremental <= 0) return 'benchmark';
  if (result.worstBlock <= 0) return 'unstable';
  return 'pass';
}
function replace(state, verdict) {
  const next = successor(state.phase,verdict,state.attempt,state.at);
  state.history.push({ id:state.experiment, at:state.at, phase:state.phase, verdict,
    results:state.results, next:next.action });
  state.history = state.history.slice(-8);
  if (verdict !== 'coverage') state.attempt++;
  state.experiment = digest([state.experiment,state.at,verdict,state.attempt]);
  state.action = next.action;
  state.resumeAt = next.resumeAt ?? null;
  state.phase = 'training';
  state.rows = [];
  state.results = {};
  state.coefficients = null;
  state.pending = null;
}
function score(state) {
  state.completed++;
  if (state.rows.length < protocol.training) return;
  if (state.phase === 'training') {
    const training = state.rows.map(r => ({ ...r,x:features(r.x,state.attempt) }));
    state.coefficients = fit(training,training[0].x.length);
    state.phase = 'validation';
    state.action = 'Validate the frozen forecast against the prior and uniform entry';
  } else {
    const result = performance(state.rows);
    state.results[state.phase] = result;
    const verdict = failure(result);
    if (verdict !== 'pass') return replace(state,verdict);
    const next = successor(state.phase,verdict,state.attempt,state.at);
    state.phase = next.phase;
    state.action = next.action;
    state.uncertainty = Math.sqrt(result.modelMse);
  }
  state.rows = [];
  state.book.movements = {};
  state.book.orders = {};
}
function post(state, event) {
  state.book = transition(state.book, { at: state.at, ...event }, {
    ...protocol, expiresAt: state.at + 1,
  });
}

export function advance(previous, spec, frame, at) {
  check(Number.isSafeInteger(at) && at >= previous.at && previous.protocolId === digest({ spec, protocol }), 'experiment-clock');
  const state = structuredClone(previous);
  state.at = at;
  const ticket = state.pending;
  if (frame.skip === 'Collection failed') state.failures = (state.failures ?? 0) + 1;
  const binary = spec.kind === 'binary';
  function decide(reason) {
    state.decision = reason;
    return state;
  }
  if (ticket && (frame.abandon || at > ticket.exitAt + (binary ? 7 * 86400000 : protocol.maxFillDelay))) {
    // Quarantine a missing outcome. Never invent proceeds or change a broker book.
    if (ticket.trade && !ticket.entry) post(state,{ type:'cancelled', id:ticket.id+':cancel', orderId:ticket.id });
    if (ticket.trade && ticket.entry) {
      // Reserve the entire missing lot as lost for simulation risk only.
      post(state,{ type:'settlement', id:ticket.id+':quarantine', symbol:ticket.symbol, price:0 });
    }
    if (state.phase !== 'training') replace(state,'coverage');
    state.quarantine = { ticket:ticket.id ?? null, group:ticket.group, at, reason:frame.abandon ?? 'Outcome overdue' };
    state.gaps++;
    state.pending = null;
    return decide('Missing outcome quarantined');
  }
  if (ticket && !ticket.entry && at - ticket.at > protocol.maxFillDelay) {
    if (ticket.trade) post(state, { type: 'cancelled', id: ticket.id + ':cancel', orderId: ticket.id });
    state.pending = null;
    state.gaps++;
    if (state.phase !== 'training') replace(state,'coverage');
    return decide('Expired before a later eligible quote');
  }
  if (frame.skip) return decide(frame.skip);
  if (ticket) {
    check(ticket.symbol === frame.quote?.symbol || ticket.symbol === frame.result?.symbol, 'pending-symbol');
    if (!ticket.entry) {
      validQuote(frame, at, binary);
      const q = frame.quote;
      if (at - ticket.at < protocol.minFillDelay || q.time <= ticket.at ||
          (!binary && frame.benchmark.time <= ticket.at)) return decide('Waiting for a later quote');
      if ((frame.rule ?? null) !== ticket.rule || at >= ticket.exitAt) {
        if (ticket.trade) post(state, { type: 'cancelled', id: ticket.id + ':cancel', orderId: ticket.id });
        state.pending = null;
        state.gaps++;
        return decide('Unfilled at the recorded limit');
      }
      if (ticket.trade && (q.ask > ticket.limit || q.fee > ticket.fee)) {
        post(state, { type: 'cancelled', id: ticket.id + ':cancel', orderId: ticket.id });
        ticket.trade = false;
        ticket.missedLimit = true;
      }
      if (ticket.trade) post(state, { type: 'fill', id: ticket.id + ':buy', orderId: ticket.id,
        price: q.ask, quantity: 1, fee: q.fee });
      ticket.entry = q;
      ticket.indexEntry = frame.benchmark ?? null;
      return decide(ticket.trade ? 'Simulated buy filled' : 'Tracking control outcome');
    }
    if (at < ticket.exitAt) return decide('Waiting for outcome');
    let proceeds, benchmark = 0, exitFee = 0;
    if (binary) {
      check(frame.result?.symbol === ticket.symbol && frame.rule === ticket.rule &&
        [0, unit].includes(frame.result.payout), 'settlement-evidence');
      proceeds = frame.result.payout;
      if (ticket.trade) post(state, { type: 'settlement', id: ticket.id + ':settle', symbol: ticket.symbol, price: proceeds });
    } else {
      validQuote(frame, at, false);
      check(frame.quote.time >= ticket.exitAt && frame.benchmark.time >= ticket.exitAt, 'premature-mark');
      proceeds = frame.quote.bid;
      exitFee = frame.quote.fee;
      benchmark = (frame.benchmark.bid - frame.benchmark.fee) /
        (ticket.indexEntry.ask + ticket.indexEntry.fee) - 1;
      if (at - ticket.exitAt > protocol.maxFillDelay) state.gaps++;
      if (ticket.trade) {
        const orderId = ticket.id + ':close';
        post(state, { type: 'reserve', id: orderId, side: 'sell', account: protocol.account,
          symbol: ticket.symbol, limit: proceeds, fee: exitFee, quantity: 1, quoteAt: frame.quote.time, authority: protocol.version });
        post(state, { type: 'fill', id: ticket.id + ':sell', orderId, price: proceeds, quantity: 1, fee: exitFee });
      }
    }
    const cost = ticket.entry.ask + ticket.entry.fee;
    const scale = binary ? unit : cost;
    const active = (proceeds - exitFee - cost) / scale - benchmark;
    const friction = (ticket.entry.ask - ticket.entry.bid + ticket.entry.fee + exitFee) / scale;
    const target = binary ? proceeds / unit : active;
    if (ticket.reference != null) {
      const c = state.reference;
      c.n++;
      c.square += (ticket.reference-target)**2;
      c.marketSquare += (ticket.prior-target)**2;
      if (ticket.referenceOrder) {
        if (ticket.entry.ask <= ticket.limit && ticket.entry.fee <= ticket.fee) {
          c.fills++;
          c.net += proceeds-cost;
        } else c.missed++;
      }
    }
    state.rows.push({ ...ticket, target, benchmark, active, friction, closedAt: at, proceeds, exitFee });
    state.pending = null;
    score(state);
    return decide(ticket.trade ? 'Posted simulated result' : 'Scored control observation');
  }
  if (state.book.halted) return decide('Ledger halted');
  if (state.resumeAt > at) return decide(state.action);
  if (frame.group === state.lastGroup) return decide('Already sampled this event');
  validQuote(frame, at, binary);
  const { quote, x, prior, group, exitAt } = frame;
  check(typeof group === 'string' && group.length > 0 && Number.isSafeInteger(exitAt) && exitAt > at
    && Array.isArray(x) && x.length === spec.features.length && x.every(v => Number.isFinite(v) && Math.abs(v) <= 10)
    && Number.isFinite(prior), 'invalid-features');
  const coefficients = state.coefficients ?? null;
  const forecast = prior + (coefficients ? dot(coefficients, features(x,state.attempt)) : 0);
  const prediction = binary ? Math.min(1, Math.max(0, forecast)) : forecast;
  const edge = binary ? prediction - (quote.ask + quote.fee) / unit : prediction;
  const trade = Boolean(coefficients) && edge > spec.minimumEdge
    && state.book.pnl > -protocol.lossLimit && quote.ask + quote.fee <= protocol.orderLimit;
  const id = digest([state.experiment, group, quote.symbol, at]);
  const ticketData = { id, phase:state.phase, uncertainty:state.uncertainty ?? null,
    quoteTime:quote.time,capacity:Math.floor(quote.askSize), security:frame.security ?? null, symbol: quote.symbol, group, at, exitAt, prediction, prior, x, edge, coefficients,
    trade, limit: quote.ask, fee: quote.fee, rule: frame.rule ?? null };
  if (binary && spec.reference) {
    check(Number.isFinite(frame.reference) && frame.reference >= 0 && frame.reference <= 1,'missing-reference');
    state.reference ??= { n:0,square:0,marketSquare:0,fills:0,missed:0,net:0 };
    ticketData.reference = frame.reference;
    ticketData.referenceOrder = frame.reference-(quote.ask+quote.fee)/unit > spec.minimumEdge &&
      state.reference.net > -protocol.lossLimit;
  }
  if (trade) post(state, { type: 'reserve', id, account: protocol.account, authority: protocol.version,
    quoteAt: quote.time, symbol: quote.symbol, quantity: 1, side: 'buy', limit: quote.ask, fee: quote.fee });
  state.pending = ticketData;
  state.lastGroup = group;
  return decide(trade ? 'Reserved simulated order' : coefficients ? 'Abstained · control only' : 'Training · control only');
}

export function summary(state, spec) {
  const last = state.pending ?? state.rows.at(-1);
  const { validation,holdout } = state.results;
  const withheld = state.phase === 'holdout';
  const prior = state.history.at(-1);
  return { experiment:state.experiment, protocol:state.protocolId, title:spec.title, at:state.at, decision:state.decision,
    attempt:state.attempt, history:state.history, action:state.action, resumeAt:state.resumeAt,
    progress:state.rows.length, eligible:state.phase === 'eligible', uncertainty:state.uncertainty ?? null,
    withheld, deficiencies:prior ? ['Previous trial · '+prior.verdict] : [],
    assessment:state.action, stage:state.phase[0].toUpperCase()+state.phase.slice(1),
    symbol: last?.symbol ?? null, prediction: last?.prediction ?? null, forecastUnit: spec.forecastUnit,
    reference:state.reference && !withheld ? {
      p:state.pending?.reference,midpoint:state.pending?.prior,n:state.reference.n,
      brier:state.reference.n ? state.reference.square/state.reference.n : null,
      marketBrier:state.reference.n ? state.reference.marketSquare/state.reference.n : null,
      net:state.reference.net/unit,fills:state.reference.fills,missed:state.reference.missed,
      action:!state.pending ? 'Awaiting next event' : !state.pending.referenceOrder ? 'Hold cash' :
        !state.pending.entry ? 'Check limit next tick' :
        state.pending.entry.ask <= state.pending.limit && state.pending.entry.fee <= state.pending.fee ?
          'Virtual position to settlement' : 'Limit missed'
    } : undefined,
    benchmark: spec.benchmark, count:state.completed, training: protocol.training, gaps: state.gaps, halted: state.book.halted,
    validation:validation ?? null, holdout:holdout ?? null,
    pnl: withheld ? null : state.book.pnl / unit, fees: withheld ? null : state.book.fees / unit,
    cash: withheld ? null : state.book.cash / unit,
    pending: last && state.pending ? (last.entry ? 'Awaiting outcome' : 'Awaiting fill check') : null,
    mode: 'simulation', orderEffect: false, liveApproved: false };
}
