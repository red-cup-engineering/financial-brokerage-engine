import { createHash } from 'node:crypto';
import { openBooks, transition } from './order-book.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const unit = 1_000_000;
export const protocol = Object.freeze({
  version: 1, training: 30, validation: 30, holdout: 30, ridge: 1,
  maxFillDelay: 12 * 60000, minFillDelay: 60000, maxQuoteAge: 90000,
  // Virtual USD only. No connection, external account or order grant.
  account: 'simulation', enabled: true, orderLimit: 2000 * unit, exposureLimit: 2000 * unit,
  instrumentLimit: 2000 * unit, lossLimit: 250 * unit, maxAgeMs: 90000,
});
const minimum = protocol.training + protocol.validation;
const end = minimum + protocol.holdout;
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

// Dollar results use actual one-unit fills. The timing control allocates
// the same number of one-unit attempts uniformly over all fillable events.
// It is a retrospective diagnostic and never an input into the model.
export function attribution(rows) {
  const eligible = rows.filter(r => r.entry.ask <= r.limit && r.entry.fee <= r.fee);
  const trades = rows.filter(r => r.trade).length;
  const weight = eligible.length ? trades / eligible.length : 0;
  const net = r => r.proceeds - r.exitFee - r.entry.ask - r.entry.fee;
  let cash = 0, peak = 0, drawdown = 0, underwater = 0, duration = 0;
  for (const r of rows) {
    if (r.trade) cash += net(r);
    peak = Math.max(peak, cash);
    drawdown = Math.max(drawdown, peak - cash);
    underwater = cash < peak ? underwater + 1 : 0;
    duration = Math.max(duration, underwater);
  }
  const control = eligible.reduce((sum, row) => sum + net(row), 0) * weight;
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
  return { experiment: digest({ spec, protocol }), rows: [], pending: null, lastGroup: null, gaps: 0,
    book: openBooks(10000 * unit), at: 0, decision: 'Waiting for first observation' };
}

function post(state, event) {
  state.book = transition(state.book, { at: state.at, ...event }, {
    ...protocol, expiresAt: state.at + 1,
  });
}

export function advance(previous, spec, frame, at) {
  check(Number.isSafeInteger(at) && at >= previous.at && previous.experiment === digest({ spec, protocol }), 'experiment-clock');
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
    state.quarantine = { ticket:ticket.id ?? null, group:ticket.group, at, reason:frame.abandon ?? 'Outcome overdue' };
    state.gaps++;
    state.pending = null;
    return decide('Missing outcome quarantined');
  }
  if (ticket && !ticket.entry && at - ticket.at > protocol.maxFillDelay) {
    if (ticket.trade) post(state, { type: 'cancelled', id: ticket.id + ':cancel', orderId: ticket.id });
    state.pending = null;
    state.gaps++;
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
    state.rows.push({ ...ticket, target, benchmark, active, friction, closedAt: at, proceeds, exitFee });
    state.pending = null;
    return decide(ticket.trade ? 'Posted simulated result' : 'Scored control observation');
  }
  const n = state.rows.length;
  if (n >= end || state.book.halted) return decide('Experiment stopped');
  if (frame.group === state.lastGroup) return decide('Already sampled this event');
  validQuote(frame, at, binary);
  const { quote, x, prior, group, exitAt } = frame;
  check(typeof group === 'string' && group.length > 0 && Number.isSafeInteger(exitAt) && exitAt > at
    && Array.isArray(x) && x.length === spec.features.length && x.every(v => Number.isFinite(v) && Math.abs(v) <= 10)
    && Number.isFinite(prior), 'invalid-features');
  const coefficients = n >= protocol.training ? fit(state.rows.slice(0, protocol.training), x.length) : null;
  const forecast = prior + (coefficients ? dot(coefficients, x) : 0);
  const prediction = binary ? Math.min(1, Math.max(0, forecast)) : forecast;
  const edge = binary ? prediction - (quote.ask + quote.fee) / unit : prediction;
  const validation = performance(state.rows.slice(protocol.training, minimum));
  const failed = n >= minimum && (validation.stressed <= 0 || validation.modelMse >= validation.priorMse);
  if (failed) return decide('Rejected after validation');
  const trade = Boolean(coefficients) && edge > spec.minimumEdge && !state.gaps
    && state.book.pnl > -protocol.lossLimit && quote.ask + quote.fee <= protocol.orderLimit;
  const id = digest([state.experiment, group, quote.symbol, at]);
  const ticketData = { id, security:frame.security ?? null, symbol: quote.symbol, group, at, exitAt, prediction, prior, x, edge, coefficients,
    trade, limit: quote.ask, fee: quote.fee, rule: frame.rule ?? null };
  if (trade) post(state, { type: 'reserve', id, account: protocol.account, authority: protocol.version,
    quoteAt: quote.time, symbol: quote.symbol, quantity: 1, side: 'buy', limit: quote.ask, fee: quote.fee });
  state.pending = ticketData;
  state.lastGroup = group;
  return decide(trade ? 'Reserved simulated order' : coefficients ? 'Abstained · control only' : 'Training · control only');
}

export function summary(state, spec) {
  const count = state.rows.length;
  const last = state.pending ?? state.rows.at(-1);
  const validation = count >= minimum ? performance(state.rows.slice(protocol.training, minimum)) : null;
  const holdout = count === end ? performance(state.rows.slice(minimum)) : null;
  const rejected = validation && (validation.stressed <= 0 || validation.modelMse >= validation.priorMse);
  const withheld = count >= minimum && !rejected && !holdout;
  const deficiencies = [];
  if (state.gaps || state.book.halted) deficiencies.push('Coverage or ledger break');
  for (const [label, result] of [['Validation', validation], ['Holdout', holdout]]) {
    if (!result) continue;
    if (result.realized <= 0) deficiencies.push(label + ' failed to beat cash');
    if (result.incremental <= 0) deficiencies.push(label + ' failed to improve on uniform entry');
    if (result.stressed <= 0) deficiencies.push(label + ' lost its advantage after cost stress');
    if (result.priorMse <= result.modelMse) deficiencies.push(label + ' failed to improve forecast error');
    if (result.worstBlock <= 0) deficiencies.push(label + ' had a nonpositive five-event block');
  }
  return { experiment: state.experiment, title: spec.title, at: state.at, decision: state.decision,
    withheld, deficiencies, assessment: deficiencies.length ? 'Evidence insufficient' :
      holdout ? 'Needs independent replication' : 'Collecting evidence',
    stage: rejected ? 'Rejected' : count < protocol.training ? 'Training' : count < minimum ? 'Validation' : count < end ? 'Holdout' : 'Complete',
    symbol: last?.symbol ?? null, prediction: last?.prediction ?? null, forecastUnit: spec.forecastUnit,
    benchmark: spec.benchmark, count, training: protocol.training, gaps: state.gaps, halted: state.book.halted,
    validation, holdout,
    pnl: withheld ? null : state.book.pnl / unit, fees: withheld ? null : state.book.fees / unit,
    cash: withheld ? null : state.book.cash / unit,
    pending: last && state.pending ? (last.entry ? 'Awaiting outcome' : 'Awaiting fill check') : null,
    mode: 'simulation', orderEffect: false, liveApproved: false };
}
