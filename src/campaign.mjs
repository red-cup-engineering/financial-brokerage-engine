// Both cross-sectional panels and individual event studies use disjoint,
// prospective stages. Eligibility enables a portfolio decision only.
export const phases = ['validation','holdout','replication','shadow','eligible'];
export function successor(phase, verdict, attempt, at) {
  const i = phases.indexOf(phase);
  if (i < 0 || !Number.isSafeInteger(at)) throw Error('unknown-phase');
  if (verdict === 'pass') {
    const next = phases[Math.min(i+1,phases.length-1)];
    return { phase:next, action:{
      holdout:'Test frozen coefficients on untouched outcomes',
      replication:'Replicate on a later independent time window',
      shadow:'Measure executable shadow results',
      eligible:'Publish expiring forecasts and monitor degradation',
    }[next] };
  }
  if (verdict === 'coverage') return { phase:'repair', action:'Collect a clean replacement window' };
  if (attempt % 4 === 0) return { phase:'retired', action:'Wait for a new research budget and fresh evidence',
    resumeAt:at + 7 * 86400000 };
  return { phase:'discovery',action:verdict === 'costs' ? 'Test a more selective entry rule' :
    verdict === 'forecast' ? 'Test nonlinear forecast errors' : 'Test a distinct feature set' };
}

export function validatedForecast({ trial, source, symbol, rule, at, expires, exitAt, edge,
  uncertainty, limit, fee, capacity, group, security, horizon, audience }) {
  if (!(trial && source && rule && symbol && group && Number.isSafeInteger(at) &&
        Number.isSafeInteger(expires) && expires > at && expires < exitAt && Number.isSafeInteger(exitAt) &&
        Number.isFinite(edge) && Number.isFinite(uncertainty) && uncertainty >= 0 &&
        Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(fee) && fee >= 0 &&
        Number.isSafeInteger(capacity) && capacity >= 1)) return null;
  return { version:1, trial, source, symbol, rule, at, expires, exitAt, edge, uncertainty,
    limit,fee,capacity,group,security:security ?? null,horizon,audience };
}
