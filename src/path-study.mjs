import { audit,model,enroll,evaluatePolicy,reviewPaths } from './path-review.mjs';
import { causalPassages,reportedEffect } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { statementPanel } from '@red-cup-engineering/issuer-research-media-service/filing-history';
import { factsUrl } from '@red-cup-engineering/issuer-research-media-service/economic-drivers';
import { createBeliefRecord,reviseBeliefRecord } from '@red-cup-engineering/trading-belief-service';
import { digest } from './experiment.mjs';
import { relationships } from './mechanisms.mjs';
import { mean } from './economic-research.mjs';

const day=86400000;
const select=[9,10,11];
const series=fn=>Array.from({length:18},(_,i)=>fn(i));
const loss=(a,b)=>(a-b)**2;
function skill(indices,target,forecast,control) {
  const err=f=>mean(indices.map(i=>loss(target[i],f(i))));
  const reference=Math.min(err(control),err(()=>0));
  return reference>1e-12?1-err(forecast)/reference:-1;
}

// Anchor the search in the issuer's own measurements. Include other
// recurring concepts even when the original disclosure screen ignored them.
function candidates(q,fields,hits) {
  const terms=new Set(q.rivals.flatMap(r=>[r.tag,r.partner]).filter(Boolean));
  const relevant=fields.filter(f=>!/(?:AccumulatedOtherComprehensive|Noncontrolling|FutureMinimum|Year(?:One|Two|Three|Four|Five)|MinorityInterest|TreasuryStock|PerShare|PrepaidTax|DeferredIncomeTax|DeferredTax|RetainedEarnings|StockholdersEquity|DiscontinuedOperation|Redeemable|Authorized|CommonStock|TaxBenefit|DerivativeFairValue|GoodwillImpairment)/iu.test(f.tag) &&
    !['Liabilities','LiabilitiesCurrent','ProfitLoss','NetIncomeLoss','OtherAssetsNoncurrent'].includes(f.tag));
  const choices=relevant.map(f=>({f:{...f,link:hits.get(f.tag)},score:(hits.get(f.tag)?.score??0)*10+Number(terms.has(f.tag))}))
    .sort((a,b)=>b.score-a.score||a.f.tag.length-b.f.tag.length||a.f.tag.localeCompare(b.f.tag));
  const seen=new Set(),out=[];
  for(const {f} of choices) {
    const key=f.values.slice(0,9).map(v=>Math.abs(v).toPrecision(6)).join('/');
    if(seen.has(key)) continue;
    seen.add(key);
    out.push(f);
    if(out.length===20) break;
  }
  return out;
}

const describe=({tag,kind,label})=>({tag,kind,label});
const pp=x=>x.toFixed(4)+' pp';
const gain=(a,b)=>(a-b)/(a+b+1e-12);
const key=(x,m)=>x.tag+'/'+m.tag;
function memory(lab,k) {
  const row=lab.learning.find(r=>r.key===k);
  return row?row.sum/(row.n+8):0;
}

// X at t predicts a change in M at t+1. The later change in sales
// growth at t+2 must also be predictable through M. Separate the windows
// by one origin so no outcome falls beyond the next decision date.
export function discoverPaths(lab,q,page,at,document) {
  const panel=statementPanel(page,q.cik,q.filing);
  if(!panel || panel.events.length!==18 || page.at>at || q.at>=at || at>=q.market.close) return;
  const {fields,events}=panel;
  if(!document || document.id!==q.document?.source || !(document.at<=at)) return;
  const hits=causalPassages(document,fields);
  const pool=candidates(q,fields,hits);
  const g=events.map(r=>100*r.growth),sales=g.slice(2).map((v,i)=>v-g[i]);
  const local=model([g],sales);
  const priorFailures=new Map();
  for(const r of lab.challenges??[]) if(r.at<at)
    priorFailures.set(r.key,(priorFailures.get(r.key)??0)+1);
  let best,tests=0;
  for(const m of pool) {
    const target=m.values.slice(1);
    const own=model([m.values],target);
    const bridge=model([g,target],sales);
    const paths=[];
    for(const x of pool) {
      if(x===m || !x.link) continue;
      const eq=model([m.values,x.values],target);
      const estimate=series(eq.at);
      const outcome=series(i=>bridge.predict([g[i],estimate[i]]));
      const first=skill(select,target,i=>estimate[i],own.at);
      const second=skill(select,sales,i=>outcome[i],local.at);
      const prior=memory(lab,key(x,m));
      const effect=reportedEffect(x.link,m);
      const conflicts=effect.denied || effect.accounting || effect.sign===-Math.sign(eq.beta[2]);
      const grounded=effect.linked && !conflicts;
      const failures=priorFailures.get(key(x,m))??0;
      const rank=Math.min(first,second)+prior+Number(grounded)-Number(conflicts)-Math.log1p(failures);
      if(Number.isFinite(rank) && Math.abs(eq.beta[2])>1e-7)
        paths.push({x,eq,estimate,outcome,first,second,rank,failures,grounded});
    }
    const error=mean(select.map(i=>loss(target[i],own.at(i))));
    if(error<1e-12) continue;
    for(const [i,a] of paths.entries()) for(const b of paths.slice(i+1)) {
      if(a.x.link.offset===b.x.link.offset || a.x.link.common.some(w=>b.x.link.common.includes(w))) continue;
      tests++;
      const separation=mean(select.map(j=>loss(a.estimate[j],b.estimate[j])))/error;
      if(separation<0.01 || Math.abs(bridge.beta[2])<1e-7) continue;
      // Cap the reward for disagreement. Wild predictions should lose
      // on error. The reserved outcomes never enter ranking.
      const rank=(a.rank+b.rank)/2+0.25*Math.min(1,separation);
      if(!best || rank>best.rank) best={m,a,b,rank,own,bridge,target,separation};
    }
  }
  lab.tests+=tests;
  if(!best) return;
  const {a,b,m,own,bridge,target,separation}=best;
  const midpoint=(a.estimate[17]+b.estimate[17])/2;
  if(Math.abs(a.estimate[17]-b.estimate[17])<0.0001) return;
  const branches=[a,b].map(p=>{
    const {x,eq,estimate,outcome}=p;
    const movement=eq.beta[2]>0?'a larger':'a smaller';
    const transfer=bridge.beta[2]>0?'higher':'lower';
    const claim='A higher '+x.label+' share change predicts '+movement+' '+m.label+
      ' share change next quarter. A larger change in '+m.label+' predicts '+transfer+' sales growth two quarters out.';
    const forecast=estimate[17],salesChange=outcome[17];
    const falsifier='Reject if '+m.label+' changes by '+(forecast>midpoint?'at most ':'at least ')+pp(midpoint)+
      ' or if two-quarter sales growth error reaches the unchanged-growth error.';
    const id=digest([q.id,at,x.tag,m.tag,forecast,salesChange]);
    const belief=createBeliefRecord({id,proposition:claim,affectedEntities:[{kind:'issuer',identifier:String(q.cik)}],
      direction:salesChange>=0?'increase':'decrease',magnitude:Math.abs(salesChange)/100,confidence:0,
      horizon:{amount:6,unit:'months'},falsifier,heldDate:new Date(at).toISOString(),supportingObservations:[page.id,document.id]});
    return {id,key:key(x,m),priorFailures:p.failures,grounded:p.grounded,driver:describe(x),passage:x.link,input:x.values[17],forecast,salesChange,claim,falsifier,belief,
      equation:{beta:eq.beta,units:eq.units},selection:[p.first,p.second],
      audit:[skill(audit,target,i=>estimate[i],own.at),skill(audit,sales,i=>outcome[i],local.at)]};
  });
  const id=digest(branches.map(b=>b.id));
  const graph=relationships(q,branches.flatMap(b=>[
    ['CIK/'+q.cik,'reports','Concept/'+b.driver.tag,page.id],
    ['Model/'+b.id,'tests','Concept/'+b.driver.tag,page.id],
    ['Filing/'+q.filing,'mentions','Concept/'+b.driver.tag,document.id],
    ['Model/'+b.id,'investigates','Concept/'+m.tag,page.id],
    ['Model/'+b.id,'challenges','Model/'+q.rivals[0].id,page.id]
  ]));
  return {id,asset:q.asset,cik:q.cik,filing:q.filing,at,end:q.end,source:page.id,graph,fields:fields.length,
    searched:pool.length,tests,separation,measure:describe(m),midpoint,branches,baseline:g[17],control:own.at(17),
    bridge:{beta:bridge.beta,units:bridge.units},periods:events.map(r=>r.id),split:[events[9].id,events[13].id,events[17].id],
    due:Math.max(at+day,q.end+100*day),stage:'Awaiting next filing'};
}

// Follow the issuer even when a threshold contract resolves first. Never
// count the same filing twice or replace a captured first-stage result.
export function observePath(lab,t,page) {
  if(!lab.pending.includes(t) || page.at<=t.at) return;
  const panel=statementPanel(page,t.cik,t.filing,[t.measure.tag]);
  const first=panel?.events[18],last=panel?.events[19],measure=panel?.fields[0];
  const invalid=!panel || panel.events.slice(0,18).some((r,i)=>r.id!==t.periods[i]) ||
    (first && (first.available<=t.at || !Number.isFinite(measure?.values[18]) ||
      measure.kind!==t.measure.kind || (t.first && (t.first.id!==first.id || t.first.value!==measure.values[18]))));
  if(!invalid && first && !t.first) {
    t.first={source:page.id,at:page.at,id:first.id,value:measure.values[18]};
    t.stage='Awaiting second filing';
    for(const [i,b] of t.branches.entries()) {
      const error=loss(t.first.value,b.forecast);
      const rival=loss(t.first.value,t.branches[1-i].forecast);
      b.contradicted=error>=rival;
      b.firstGain=gain(Math.min(loss(t.first.value,t.control),loss(t.first.value,0),rival),error);
      const evidence=b.contradicted?'contraryObservations':'supportingObservations';
      b.belief=reviseBeliefRecord({...b.belief,[evidence]:[page.id]},
        {at:new Date(page.at).toISOString(),note:b.contradicted?'Lost measurement comparison':'Closer measurement prediction'});
    }
  }
  if(!invalid && !last && page.at<t.end+300*day) {
    t.due=page.at+(t.first?7:3)*day;
    return;
  }
  const valid=!invalid && last && t.first;
  t.closed=page.at;
  t.receipt=page.id;
  if(valid) {
    t.stage='Scored';
    t.change=last.growth*100-t.baseline;
    for(const b of t.branches) {
      const err=loss(t.change,b.salesChange),base=t.change**2;
      b.rejected=b.contradicted || err>=base;
      const evidence=b.rejected?'contraryObservations':'supportingObservations';
      b.belief=reviseBeliefRecord({...b.belief,[evidence]:[...(b.belief[evidence]??[]),page.id]},
        {at:new Date(page.at).toISOString(),note:b.rejected?'Path rejected':'Both predictions survived'});
      const prior=lab.learning.find(v=>v.key===b.key)??{key:b.key,n:0,sum:0};
      prior.n++;
      prior.sum+=Math.min(b.firstGain,gain(base,err));
      lab.learning=[...lab.learning.filter(r=>r!==prior),prior].slice(-512);
    }
    lab.scored++;
  } else {t.stage='Missing or inconsistent filing';lab.missing++;}
  evaluatePolicy(lab,t);
  lab.pending=lab.pending.filter(p=>p!==t);
  lab.closed=[...lab.closed,t].slice(-12);
}

export async function followPaths(s,at,read,archive) {
  const lab=s.paths??={version:1,tests:0,registered:0,scored:0,missing:0,failures:0,pending:[],closed:[],learning:[]};
  const due=lab.pending.filter(t=>t.due<=at).sort((a,b)=>a.due-b.due)[0];
  if(due) {
    let page;
    try {page=await read(factsUrl(due.cik));}
    catch {lab.failures++;due.due=at+day;}
    if(page) observePath(lab,due,page);
  }
  await reviewPaths(s,at,read,archive);
  if(lab.pending.length>=192) return;
  const q=s.pending.filter(p=>!p.pathStudy && p.document?.received<=at && p.at<at && p.market.close>at &&
    !lab.pending.some(r=>r.cik===p.cik)).sort((a,b)=>a.at-b.at)[0];
  if(!q) return;
  const page={id:q.source,at:q.at,data:archive(q.source)};
  const document={id:q.document.source,at:q.document.received,data:archive(q.document.source,'bytes')};
  const trial=discoverPaths(lab,q,page,at,document);
  q.pathStudy={at,id:trial?.id,status:trial?'Registered':'Insufficient distinct evidence'};
  if(trial) {
    enroll(lab,trial);
    lab.registered++;
    lab.pending.push(trial);
  }
}

function summary(t) {
  const {id,asset,stage,source,measure,midpoint,baseline,tests,searched,fields,at,due,first,change}=t;
  return {id,asset,stage,source,measure,midpoint,baseline,tests,searched,fields,at,due,first,change,
    branches:t.branches.map(({driver,passage,claim,input,forecast,salesChange,falsifier,selection,audit,contradicted,rejected})=>
      ({driver,passage,claim,input,forecast,salesChange,falsifier,selection,audit,contradicted,rejected}))};
}
export function pathReport(lab) {
  if(!lab) return;
  const {tests,registered,scored,missing,failures}=lab;
  const reviews=[...lab.closed,...lab.pending].filter(t=>t.review).sort((a,b)=>
    (a.review.received.at(-1)?.at??a.review.at)-(b.review.received.at(-1)?.at??b.review.at))
    .slice(-6).map(t=>({asset:t.asset,measure:t.measure.label,status:t.review.status,question:t.review.request?.question,requestedFiling:t.review.request?.filing,disagreement:t.review.disagreement,
      checks:t.review.checks.map((c,i)=>({driver:t.branches[i].driver.label,verdict:c.verdict,reasons:c.reasons,
        incremental:c.incremental,weakest:c.weakest,placebo:c.placebo})),
      sources:t.review.received.map(r=>({filing:r.filing,source:r.source,hits:r.hits.map(h=>h?.passage.quote)}))}));
  return {tests,registered,scored,missing,failures,policy:lab.policy,reviews,challenges:lab.challenges?.length??0,recent:lab.pending.slice(-4).map(summary),
    closed:lab.closed.slice(-3).map(summary)};
}
