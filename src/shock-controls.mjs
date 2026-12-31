import { fit } from './experiment.mjs';
import { pairedEvidence } from './validation.mjs';

const day=86400000;
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
const release=r=>r.available+day;
function moves(history) {
  return history.slice(1).flatMap((r,i)=>{
    const prior=history[i];
    if(!Number.isFinite(r.growth)||!Number.isFinite(prior.growth)||
       !(r.available>prior.available) || Math.abs((r.at-prior.at)/day-91)>18) return [];
    return [{end:r.at,available:release(r),filing:r.id,delta:r.growth-prior.growth}];
  });
}

// Build an exposure-matched basket without looking at the current shock.
// Match the source's earlier changes on reporting dates, then use only the
// current changes of its nearest peers. Sparse histories use the broad median.
function match(source,x,basket,others,cutoff,common) {
  const prior=source.filter(r=>r.end<x.end && r.available<=cutoff).slice(-6);
  const peers=basket.flatMap(b=>{
    const history=others.get(b.cik);
    const pairs=prior.flatMap(r=>{
      const p=history.findLast(o=>o.end<b.end && o.available<=cutoff && Math.abs(o.end-r.end)<=24*day);
      return p?[{source:r.filing,control:p.filing,error:(p.delta-r.delta)**2}]:[];
    });
    return pairs.length>=4?[{cik:b.cik,pairs,distance:mean(pairs.map(p=>p.error)),delta:b.delta}]:[];
  }).sort((a,b)=>a.distance-b.distance||a.cik-b.cik).slice(0,3);
  return {peers,matched:peers.length===3?mean(peers.map(r=>r.delta)):common};
}

// No backfill from later issuers. Use the same calendar vintage for
// the source and controls, allowing a few weeks of fiscal misalignment.
function design(target,peer,controls,at) {
  if(peer.cik===target.cik) return [];
  const source=moves(peer.history),others=new Map();
  for(const c of controls) if(c.cik!==target.cik && c.cik!==peer.cik) others.set(c.cik,moves(c.history));
  return target.history.slice(-22).flatMap((r,i,rows)=>{
    const next=rows[i+1];
    const cutoff=next?release(r):at;
    if(release(r)>cutoff || cutoff>at || next && (release(next)>at || release(next)<=cutoff ||
        Math.abs((next.at-r.at)/day-91)>18)) return [];
    const x=source.findLast(v=>v.available<=cutoff && v.end<=r.at+21*day && r.at-v.end<=120*day);
    if(!x) return [];
    const aligned=[];
    for(const [cik,series] of others) {
      const v=series.findLast(v=>v.available<=cutoff && Math.abs(v.end-x.end)<=24*day);
      if(v) aligned.push({cik,...v});
    }
    if(aligned.length<4) return [];
    const [placebo,...basket]=aligned;
    const sorted=basket.map(b=>b.delta).sort((a,b)=>a-b);
    const common=(sorted[Math.floor(sorted.length/2)]+sorted[Math.floor((sorted.length-1)/2)])/2;
    const {matched,peers}=match(source,x,basket,others,cutoff,common);
    const prior=rows[i-1];
    const trend=prior && prior.available<r.available && Math.abs((r.at-prior.at)/day-91)<=18?r.growth-prior.growth:0;
    return [{cutoff,matched,peers,trend,origin:r.id,source:x,placebo,basket,common,local:r.growth,
      response:next?next.growth-r.growth:undefined,known:next?release(next):undefined}];
  });
}

const inputs={
  local:r=>[r.local],
  common:r=>[r.local,r.common],
  matched:r=>[r.local,r.trend,r.common,r.matched-r.common],
  linked:r=>[r.local,r.trend,r.common,r.matched-r.common,r.source.delta-r.matched],
  placebo:r=>[r.local,r.trend,r.common,r.matched-r.common,r.placebo.delta-r.matched]
};
function forecast(rows,row) {
  const train=rows.filter(r=>r.known<row.cutoff);
  if(train.length<7) return;
  const result={};
  for(const [key,fn] of Object.entries(inputs)) {
    const cols=train.map(fn);
    const scale=fn(row).map((_,i)=>Math.sqrt(mean(cols.map(x=>x[i]**2)))||1);
    const normalize=x=>[1,...x.map((v,i)=>v/scale[i])];
    const beta=fit(train.map((r,i)=>({x:normalize(cols[i]),target:r.response,prior:0})),scale.length+1);
    result[key]=normalize(fn(row)).reduce((s,x,i)=>s+x*beta[i],0);
  }
  return {...row,n:train.length,predictions:result};
}

export function transmission(target,peer,controls,at) {
  const rows=design(target,peer,controls,at);
  const last=rows.at(-1);
  if(!last || last.origin!==target.history.at(-1).id || last.known) return;
  const future=forecast(rows,last);
  if(!future) return;
  const audit=rows.slice(-6,-1).map(r=>forecast(rows,r));
  if(audit.length!==5 || audit.some(r=>!r)) return;
  const losses={flat:mean(audit.map(r=>r.response**2))};
  const err=(r,k)=>(r.response-r.predictions[k])**2;
  for(const name of Object.keys(inputs)) losses[name]=mean(audit.map(r=>err(r,name)));
  const best=Math.min(losses.matched,losses.flat,losses.local,losses.common,losses.placebo);
  const stable=future.peers.length===3 && audit.every(r=>r.peers.length===3) && audit.every((_,i)=>{
    const rest=audit.filter((_,j)=>j!==i);
    return ['local','common','matched','placebo'].every(k=>mean(rest.map(r=>err(r,k)-err(r,'linked')))>0);
  });
  const verdict=losses.linked<best && stable?'Incremental signal awaiting future test':
    losses.common<Math.min(losses.linked,losses.local,losses.flat)?'Common shock fits better':'No reliable incremental signal';
  return {audit,future,losses,stable,verdict};
}

// Compare on identical events, always keeping the originally registered
// model label. Members of a calendar quarter contribute a single score.
// Descriptive diagnostics only. Never grant order authority.
export function recordMethods(net,trial,q,outcome) {
  if(trial.resolution) return;
  const {published,at,source}=outcome;
  if(outcome.invalid || !source || !(trial.at<published && published<=at)) {
    trial.resolution={incomplete:true};net.missing++;return;
  }
  const binary=q.market.strike!=null;
  const actual=binary?outcome.yes:outcome.sales/q.base-1;
  const loss=x=>(x-actual)**2;
  const reference=loss(binary?q.market.mid:q.baseline);
  const date=new Date(published),period=date.getUTCFullYear()*4+Math.floor(date.getUTCMonth()/3);
  const scores={};
  for(const [name,y] of Object.entries(trial.forecasts)) {
    const error=loss(y);
    const gain=(reference-error)/(reference+error+1e-12);
    const arm=net.methods[trial.test && !trial.test.losses.matched?'Earlier / '+name:name]??={quarters:[],n:0};
    let group=arm.quarters.find(g=>g.period===period);
    if(!group) {
      group={period,n:0,sum:0};
      arm.quarters.push(group);
      arm.quarters.sort((a,b)=>a.period-b.period);
    }
    group.sum+=gain;group.n++;arm.n++;
    scores[name]={error,gain};
  }
  trial.resolution={source,published,at,actual,reference,scores};
  net.scored++;
}

export function methodReport(net) {
  return Object.entries(net.methods).map(([name,arm])=>{
    const values=arm.quarters.map(g=>g.sum/g.n);
    const evidence=pairedEvidence(values,4);
    const status=evidence.blocks<4?'Collecting forward outcomes':
      evidence.bootstrap.lower>0?'Positive diagnostic':evidence.bootstrap.upper<0?'Negative diagnostic':'Unresolved';
    return {name,n:arm.n,evidence,status};
  });
}
