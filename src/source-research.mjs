import { allocateResearch } from '@red-cup-engineering/computer-system-platform/research-allocation';
import { replayShares } from './share-execution.mjs';
import { digest } from './experiment.mjs';
import { develop, estimate, finish, mean, register } from './economic-research.mjs';
import { allocate } from './allocation.mjs';
import { evidenceSplit } from './discovery-lineage.mjs';

export function resume(previous) {
  return structuredClone(previous ?? {version:1,cycles:0,visits:[],tests:0,proposals:0,refused:0,
    groups:0,logEvidence:0,history:[],pending:[],forecasts:[],net:0,peak:0,drawdown:0});
}

// A discovery catalog supplies series identities, never executable URLs.
// Explore unvisited series. Prefer informative series on subsequent passes
// while increasing the priority of old observations to prevent starvation.
export function choose(s,candidates,n) {
  const catalog=new Map(candidates.map(c=>[c.key,c]));
  const visits=new Map(s.visits.map(v=>[v.key,v]));
  const peak=Math.max(1,...candidates.map(c=>c.quality));
  // This catalog uses logical cycles. Only previously recorded visits are
  // available. A measurement's yield can include a later net timing result.
  const options=Array.from(catalog,([key,c])=>{
    const prior=visits.get(key);
    const age=prior?Math.min(1,(s.cycles-prior.cycle)/(1+catalog.size)):1;
    return {id:key,question:key,method:key,cost:{reads:1},
      impact:0.3+0.2*c.quality/peak+0.5*age};
  });
  const feedback=s.visits.map(v=>({id:v.key,method:v.key,at:v.cycle,
    yield:0.5+Math.max(-3,Math.min(3,v.reward))/6}));
  const plan=allocateResearch({at:s.cycles+1,budget:{reads:n},options,feedback});
  return plan.selected.sort((a,b)=>b.points-a.points).map(item=>catalog.get(item.id));
}
export function visit(s,key,status,reward=0) {
  const prior=s.visits.find(v=>v.key===key);
  s.visits=s.visits.filter(v=>v.key!==key).slice(-255);
  s.visits.push({key,status,reward,cycle:s.cycles,count:(prior?.count??0)+1});
}

// A series supplies dated driver impulses and a response. Discover a lead,
// delayed transmission or interaction after allowing a competing local
// explanation. Scale from the prefix only. The final third ranks
// candidates and cannot count toward prospective evidence.
/** rows contain {at,available,driver,local,target,labelAt,source}. last has no label. */
export function investigateSource(s,key,rows,asOf) {
  const current=rows.at(-1);
  if(rows.length<14 || current.target!=null || rows.some((r,i)=>!(Number.isSafeInteger(r.at) &&
    r.available>=r.at && r.available<=asOf && (!i || r.at>rows[i-1].at) &&
    Number.isFinite(r.driver) && Number.isFinite(r.local))) ||
    rows.slice(0,-1).some((r,i)=>!Number.isFinite(r.target) || !(r.labelAt>r.available &&
      r.labelAt<=rows[i+1].available && r.labelAt<=asOf))) return;
  const n=rows.length-2,split=n-Math.max(3,Math.floor(n/5));
  if(split<12) return;
  const cut=Math.floor(split*2/3);
  const scale=k=>Math.sqrt(mean(rows.slice(0,cut+1).map(r=>r[k]**2)));
  const dx=scale('driver'),dy=scale('local')||1;
  if(!(dx>1e-12)) return;
  const clip=v=>Math.min(4,Math.max(-4,v));
  const design=rows.slice(1).map((r,i)=>{
    const impulse=clip(r.driver/dx),lag=clip(rows[i].driver/dx),local=clip(r.local/dy);
    const x={impulse,lag,divergence:impulse-local,local,intensity:Math.abs(impulse),acceleration:impulse-lag};
    return {at:r.labelAt,rows:[{x,target:r.target}],sources:[r.source]};
  });
  const x=design.pop().rows[0].x;
  const discovery=design.slice(0,split),audit=design.slice(split);
  const model=develop(discovery,['impulse','lag','divergence','acceleration']);
  s.tests+=model?.evaluations??1;
  if(!model) return;
  const lineage=evidenceSplit(key,design,cut);
  // A leader has to add information beyond the target's own recent
  // change. Match the rival's training cutoff exactly.
  const local=develop(discovery.map(g=>({...g,rows:g.rows.map(r=>({...r,x:{local:r.x.local}}))})),['local']);
  s.tests+=local?.evaluations??1;
  const mse=(batch,fit)=>mean(batch.map(({rows:[r]})=>(r.target-(fit?estimate(fit,r.x):0))**2));
  const validation=discovery.slice(cut);
  const loss=mse(validation);
  const reduction=batch=>Math.min(mse(batch),mse(batch,local))-mse(batch,model);
  if(!(loss>0)) return;
  const skill=reduction(validation)/loss;
  // Freeze the winner first. Check how much of the apparent improvement
  // disappears if any one reserved quarter is removed. Never re-rank on it.
  const holdout={n:audit.length,first:audit[0].at,last:audit.at(-1).at,reduction:reduction(audit),
    weakest:Math.min(...audit.map((_,i)=>reduction(audit.filter((_,j)=>i!==j))))};
  const forecast=estimate(model,x);
  const residuals=validation.map(({rows:[r]})=>r.target-estimate(model,r.x));
  return {key,model,lineage,forecast,residuals,skill,holdout,x,scale:[dx,dy],current:current.at,
    vintage:digest(rows),noise:Math.sqrt(loss),trials:s.tests};
}

export function nominate(s,candidates,context) {
  const ranked=candidates.filter(Boolean).sort((a,b)=>b.skill-a.skill || a.key.localeCompare(b.key));
  const winner=ranked[0];
  if(!winner) {s.refused++;return;}
  const {key,model,skill,forecast}=winner;
  const {asset,at,group,exposure,benchmark,days,inputs,unit,mechanism}=context;
  const relation=model.terms[0];
  const descriptions={impulse:'current driver change',lag:'prior driver change',
    divergence:'standardized gap between the driver and the target',acceleration:'change in the driver impulse'};
  const reason=mechanism(winner)+' A higher '+descriptions[relation.keys[0]]+(relation.weight>0?' predicts higher ':' predicts lower ')+unit+'.';
  const previous=s.history.findLast(r=>r.asset===asset);
  const q=register({subject:asset,at,model,reason,days,benchmark,parent:previous?.id,
    inputs:{...inputs,driver:key,vintage:winner.vintage,graph:winner.lineage.id},
    falsifier:'Reject this forecast if squared error reaches or exceeds the benchmark error. Compare the trade separately with cash after costs.'});
  const {model:ignored,...study}=winner;
  s.proposals++;
  return {...q,asset,group,exposure,study,forecast,skill,alternatives:ranked.slice(1,4).map(r=>({key:r.key,skill:r.skill})),
    sequence:s.proposals,searches:s.tests};
}

// Equal-time trades share both capital and adverse moves. No leverage.
// Units are fractions of a separate simulated research wallet. A sector
// or common settlement risk may consume at most 10%, all bets at most 25%.
export function portfolio(s,questions,histories) {
  if(!questions.length || new Set(questions.map(q=>q.asset)).size!==questions.length ||
    !questions.every(q=>q.group===questions[0].group)) throw Error('invalid-portfolio-group');
  const scores=questions.map(q=>q.invest && q.skill>0 && q.study.holdout.reduction>0 ? Math.min(1,q.skill)*Math.min(3,Math.abs(q.forecast)/q.study.noise):0);
  const risk=questions.map(q=>Math.min(10,q.study.noise));
  const plan=allocate(scores,risk,'discovery-'+s.cycles,0.1);
  const byFactor=new Map();
  for(const [i,q] of questions.entries()) {
    const sum=byFactor.get(q.exposure)??0;
    byFactor.set(q.exposure,sum+plan.weights[i]);
  }
  const tentative=questions.map((q,i)=>plan.weights[i]*Math.min(1,0.1/(byFactor.get(q.exposure)||1)));
  const scale=Math.min(1,0.25/(tentative.reduce((a,b)=>a+b,0)||1));
  const weights=tentative.map(w=>w*scale);
  const active=questions.map((q,i)=>({q,i,series:new Map(histories[i])})).filter(r=>weights[r.i]>0);
  const dates=active.length?[...active[0].series.keys()].filter(t=>active.every(r=>r.series.has(t) && t<r.q.at)):[];
  const synchronized=dates.map(t=>active.reduce((v,r)=>v+weights[r.i]*r.series.get(t),0));
  const loss=Math.max(0,...synchronized.map(r=>-r));
  // Historical co-movement can only reduce the allocation. With
  // insufficient overlap assume complete dependence and halve the budget.
  const haircut=s.drawdown>=0.10 ? 0:dates.length<8?0.5:Math.min(1,0.01/(loss||0.01));
  const positions=questions.map((q,i)=>({id:q.id,asset:q.asset,exposure:q.exposure,weight:weights[i]*haircut}));
  const committed=positions.reduce((v,p)=>v+p.weight,0);
  return {positions,asOf:Math.max(...questions.map(q=>q.at)),aligned:dates.length,shockLoss:loss*haircut,maximumLoss:committed,cash:1-committed,
    halted:haircut===0,group:questions[0].group};
}

export function resolveForecast(q,target,at,source) {
  if(!Number.isFinite(target)) return finish(q,{at,source,excess:null});
  const error=(target-q.forecast)**2;
  return finish(q,{at,source,target,error,excess:target**2-error});
}

// Test one adaptive strategy, once per predeclared non-overlapping
// portfolio. Under a conditional win probability <= 1/2 the 1.5 / 0.5
// factors form a nonnegative test supermartingale. No historical score,
// unavailable exit, repeated look or idle period can earn credit.
export function settlePortfolio(s,trades) {
  const p=s.portfolio;
  if(!p || trades.length!==p.positions.length || p.group===s.lastGroup) throw Error('invalid-portfolio-resolution');
  let gain=0,entered=0,incomplete=0;
  for(const pos of p.positions) {
    const t=trades.find(r=>r.id===pos.id);
    if(!t || !Number.isFinite(t.net) || t.net< -1) throw Error('invalid-simulation');
    if(t.incomplete) incomplete++;
    if(pos.weight && t.entered) {gain+=pos.weight*t.net;entered++;}
  }
  s.groups++;
  s.lastGroup=p.group;
  s.net=(1+s.net)*(1+gain)-1;
  s.peak=Math.max(s.net,s.peak);
  s.drawdown=Math.max(s.drawdown,(s.peak-s.net)/(1+s.peak));
  if(entered) s.logEvidence+=Math.log(!incomplete && gain>0?1.5:0.5);
  s.history=[...s.history,...trades].slice(-48);
  s.last={...p,gain,entered,incomplete,trades};
  delete s.portfolio;
  s.pending=[];
}

export function researchReport(s) {
  if(!s) return;
  const {cycles,tests,proposals,refused,groups,net,drawdown,coverage,portfolio,last,status}=s;
  // Reserve half the two-configuration error budget for each worker.
  // The search penalty grows even for discarded programs.
  const hurdle=40*Math.max(1,tests);
  return {version:s.version,authority:'simulation only',cycles,tests,proposals,refused,groups,net,drawdown,
    coverage,portfolio,last,status,sources:s.visits.slice(-6),openForecasts:s.forecasts.length,
    latestForecast:s.latestForecast,screen:{logEvidence:s.logEvidence,hurdle,passed:s.logEvidence>=Math.log(hurdle)},
    pending:s.pending.map(({id,asset,belief,study,alternatives,forecast,at,side,inputs,execution,probability,limit,invest})=>
      ({id,asset,at,execution,probability,limit,invest,driver:study.key,claim:belief.proposition,falsifier:belief.falsifier,forecast,
        skill:study.skill,holdout:study.holdout,alternatives,side,inputs}))};
}

// Replay the same capital and two-leg cost model used for stock rankings.
// Capacity is 1% of bar volume. A vanished exit loses its allocation.
export function shareWindow(at,first,last,capital) {
  if(!(first.at>at && first.volume>0 && first.close>0 && capital>0)) throw Error('invalid-entry');
  if(!last || !last.volume || !(last.close>0 && last.at>first.at))
    return {filled:Math.min(capital,first.close*first.volume*0.01),net:-1,incomplete:true};
  const report=replayShares(at,first,last,capital);
  const incomplete=Object.keys(report.finalWeights).length>0;
  return {filled:report.path[0].orders[0].fill,entry:first.at,exit:last.at,incomplete,
    costs:report.metrics.costs,fillRate:report.metrics.fillRate,net:incomplete?-1:report.metrics.totalReturn};
}
