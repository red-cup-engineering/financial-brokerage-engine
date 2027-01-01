import { assayCausalPanel } from '@red-cup-engineering/causal-market-panel-assay-service';
import { measureReturnRiskFeatures } from '@red-cup-engineering/return-risk-feature-measurement-service';
import { rankFrame, startRanking, refreshChallenger } from './ranking-study.mjs';
import { digest, unit } from './experiment.mjs';

const iso=t=>new Date(t).toISOString();
const mean=a=>a.reduce((s,v)=>s+v,0)/a.length;
const step=300000;

// Use the opening price as a reference, and equal-weight returns of
// constituents with consecutive prints as the moving benchmark. Features
// at t depend only on bars closing through t. Receipt belongs to replay.
export function sessionFrames(panel,id) {
  const byTime=new Map(),keys=new Set();
  let receipt=0;
  for(const {key,symbol,received,bars} of panel) {
    if (!key || keys.has(key)) throw Error('duplicate-listing');
    keys.add(key);
    receipt=Math.max(receipt,received);
    const series=bars.map(({at,close,open,volume,slot,high,low})=>({
      at:iso(at),availableAt:iso(received),value:close,auxiliary:{volume,open,slot,high,low}}));
    const audit=assayCausalPanel({seriesByEntity:{[key]:series},asOf:iso(received),minimumEntities:1,minimumObservations:1});
    for(const mark of audit.panel) {
      const at=Date.parse(mark.at);
      if(!byTime.has(at)) byTime.set(at,new Map());
      const {value,auxiliary}=mark.values[key];
      byTime.get(at).set(key,{key,symbol,...auxiliary,close:value});
    }
  }
  const history=new Map(),benchmark=[],frames=[];
  let prior;
  for(const at of [...byTime.keys()].sort((a,b)=>a-b)) {
    const current=byTime.get(at),changes=[];
    if(at-prior!==step) history.clear();
    for(const row of current.values()) {
      const h=history.get(row.key);
      const consecutive=h && h.at===at-step && h.slot===row.slot-1;
      if (!consecutive) history.set(row.key,{prices:[],volumes:[],references:[]});
      else changes.push(row.close/h.prices.at(-1));
      const series=history.get(row.key);
      series.at=at;
      series.slot=row.slot;
      series.prices.push(row.close);
      series.volumes.push(row.volume);
      series.references.push(row.open);
    }
    prior=at;
    benchmark.push((benchmark.at(-1) ?? 1)*(changes.length?mean(changes):1));
    const rows=[];
    for(const r of current.values()) {
      const h=history.get(r.key),n=h.prices.length;
      if (n<61) continue;
      const {features:f}=measureReturnRiskFeatures({entityValues:h.prices,volumes:h.volumes,
        referenceValues:h.references,benchmarkValues:benchmark.slice(-n),index:n-1});
      const mark=Math.round(r.close*unit);
      rows.push({symbol:r.symbol,key:r.key,ask:mark,bid:mark,fee:0,volume:r.volume,
        feature:f.volumeShock20,vector:[1,f.volumeShock20,(r.high-r.low)/r.close,f.return5,
          f.relativeReturn20,f.return60,f.drawdown60,f.volatility20Annualized/Math.sqrt(252),f.referenceGap]});
    }
    if (rows.length || frames.length)
      frames.push({id:digest([id,at]),at,received:receipt,rows,historical:true});
  }
  return frames;
}

export function replaySession(panel,id,prior) {
  const study=prior ? structuredClone(prior) : startRanking('us');
  const frames=sessionFrames(panel,id);
  if (study.at && frames[0]?.at<=study.at) throw Error('repeated-us-session');
  for(const frame of frames) rankFrame(study,frame);
  // The final decision cannot enter or exit after the end of a captured
  // session. Keep the trial and closed groups, never fabricate a fill.
  if (study.pending) {
    study.censored=(study.censored ?? 0)+1;
    study.pending=null;
  }
  study.previous=[];
  refreshChallenger(study,Math.max(...panel.map(p=>p.received)));
  return study;
}

export { chartOrigin,chartWindow,parseBars,minuteWindow,supplementBars } from './us-session.mjs';
