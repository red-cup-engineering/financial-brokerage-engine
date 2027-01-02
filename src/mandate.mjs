import { requireFinancialAccountAuthority } from '@red-cup-engineering/financial-engine';
import { sizeTargets, basketRisk } from './allocation.mjs';
import { digest, protocol, unit } from './experiment.mjs';
import { journal, saveBlob, readBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';

const programs = { 'kalshi:demo':['binary','contracts'], 'alpaca:paper':['equity','stocks'] };
const positive = n => Number.isSafeInteger(n) && n > 0;
const money = value => {
  if (!/^\d+(?:\.\d{1,6})?$/u.test(String(value))) return null;
  const [whole,fraction=''] = String(value).split('.');
  const n = Number(whole + fraction.padEnd(6,'0'));
  return Number.isSafeInteger(n) ? n : null;
};

export function mandate({ scope, principal=scope, venue, environment, at, revision, input }) {
  const programsHere = programs[venue+':'+environment];
  const capital = money(input.capital), loss = money(input.loss);
  const positions=Number(input.positions ?? 1);
  const days = Number(input.days), units = Number(input.units);
  if (!scope || !revision || !programsHere || !positive(capital) || !positive(loss) ||
      !positive(positions) || positions>5 || !positive(days) || days > 365 || !positive(units) || units > 100 ||
      capital > protocol.orderLimit || loss > Math.min(capital,protocol.lossLimit) ||
      !['study','all'].includes(input.universe) || !['net','conservative'].includes(input.goal))
    throw Error('invalid-mandate');
  const record = { version:1, scope, principal, venue, environment, at, revision, capital, loss, units, positions,
    expires:at+days*86400000, horizons:input.universe === 'all' ? programsHere : programsHere.slice(0,1),
    goal:input.goal, actions:['enter','close'], benchmark:'cash and unchanged holdings' };
  return { ...record,id:digest(record) };
}
export function authorized(grant, scope, venue, environment, now, principal=scope) {
  if (grant?.version !== 1) return false;
  const { id,...body } = grant;
  try {
    requireFinancialAccountAuthority({principal,accountReference:scope},
      {principal:grant.principal,accountReference:grant.scope});
  } catch { return false; }
  return id === digest(body) && venue === grant.venue &&
    environment === grant.environment && Boolean(programs[venue+':'+environment]) &&
    now >= grant.at && now < grant.expires;
}

export function statement({ cash, positions, orders, at, partial }) {
  const n = money(cash);
  return n === null ? null : { cash:n, at, partial, flat:!positions.length && !orders.length };
}

// Only one basket at a time may enter a dedicated test account. Pending
// broker effects consume all entry capacity. Limit loss as if the entire
// purchase could be lost, including the estimated entry fee.
export function decidePortfolio({ scope, principal=scope, venue, snapshot, revision, grant, orders, forecasts, now, blocked }) {
  const base = { version:3, at:now, scope, venue, environment:snapshot.environment, revision,
    mandate:grant?.id ?? null, realized:orders.realized, next:now+300000, alternatives:[] };
  function finish(reason, target=null) {
    const record = { ...base,reason,target,targets:base.targets ?? (target ? [target] : []) };
    return { ...record,id:digest(record) };
  }
  if (!authorized(grant,scope,venue,snapshot.environment,now,principal)) return finish('No current test mandate');
  if (blocked || orders.halted || orders.unresolved) return finish('Reconcile outstanding exposure first');
  const reading = statement(snapshot);
  if (!reading || reading.partial || reading.at > now || now-reading.at > 600000) return finish('Account evidence incomplete or stale');
  if (!reading.flat) return finish('Keep current holdings · dedicated account already in use');
  const remaining = Math.max(0,grant.loss + Math.min(0,Math.round(orders.realized*unit)));
  const budget = Math.min(remaining,grant.capital,reading.cash);
  base.available = budget;
  const rows=[];
  for (const f of forecasts) {
    if (!f || !grant.horizons.includes(f.horizon) || ![scope,'public'].includes(f.audience) ||
        f.at < grant.at || f.at > now || now >= f.expires || f.expires > f.at + protocol.maxQuoteAge ||
        f.expires >= f.exitAt || !positive(f.capacity) || !positive(f.limit) ||
        !Number.isSafeInteger(f.fee) || f.fee < 0 || !(f.uncertainty >= 0) ||
        !positive(f.at) || !positive(f.expires) || !positive(f.exitAt) || !f.source || !f.trial || !f.rule || !f.group) continue;
    const cost = f.limit + f.fee;
    if (!positive(cost) || !Number.isFinite(f.edge) || !Number.isFinite(f.uncertainty)) continue;
    const margin = f.edge - (grant.goal === 'conservative' ? 2 : 1)*f.uncertainty;
    const scale=f.horizon==='binary' ? unit/cost : 1;
    if (!Number.isFinite(margin*scale) || !Number.isFinite(f.uncertainty*scale)) continue;
    rows.push({forecast:f,margin,cost,rate:margin*scale,risk:f.uncertainty*scale});
  }
  base.allocation='long-only-v2';
  base.alternatives=sizeTargets(rows,grant,Math.min(grant.capital,reading.cash),budget);
  if (grant.positions>1) {
    base.allocation='joint-scenarios-v1';
    const {targets,risk}=basketRisk(rows,grant,Math.min(grant.capital,reading.cash),budget,base.alternatives);
    base.targets=targets;
    base.risk=risk;
    return targets.length ? finish('Enter basket within mandate',targets[0]) :
      finish('Hold cash · '+(risk.reason ?? 'No affordable joint allocation'));
  }
  let best=null;
  for (const [i,target] of base.alternatives.entries()) {
    const {forecast,cost,rate}=rows[i];
    const {quantity}=target;
    const value=rate*quantity*cost;
    if (value>0 && Number.isFinite(value) && (!best || value>best.value))
      best={forecast,quantity,cost:quantity*cost,value};
  }
  return best ? finish('Enter within mandate',best) : finish(base.alternatives.length ?
    'Hold cash · risk or uncertainty exceeds advantage' : 'Hold cash · waiting for eligible evidence');
}

export function decisions({ file,scope,codec }) {
  const log = journal(file,'portfolio-decision',scope);
  function recent() {
    return [...log.newest(log.current(),8)].map(row => {
      const body = JSON.parse(codec.open(readBlob(file,row.body).toString(),'decision/'+row.key));
      if (body.scope !== scope || body.id !== row.key) throw Error('decision-scope');
      return body;
    });
  }
  function commit(decision) {
    const before = log.current();
    if (decision.scope !== scope) throw Error('decision-scope');
    const key = decision.id;
    if (log.newest(before,1).next().value?.key === key) return;
    const body = saveBlob(file,Buffer.from(codec.seal(JSON.stringify(decision),'decision/'+key)));
    log.append(before,{ key,body });
  }
  return { recent,commit };
}
