import {fitPlatt,calibrateProbability,scoreObservations,poolProbabilities}
  from '@red-cup-engineering/information-forecasting-computer-systems-engineering-services-section/probability-calibration';
import {pairedEvidence} from './validation.mjs';
import {digest,unit} from './experiment.mjs';

const day=86400000;
const average=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const probability=(errors,growth,threshold)=>
  (1+errors.filter(e=>growth+e>threshold).length)/(errors.length+2);
const scored=rows=>scoreObservations(rows).brier;

// Each question has its own outcome. Repricing a contract does not reveal
// its payout, and a stock return does not reveal sales growth.
export function calibration(rows,at) {
  const byCompany=new Map();
  for(const r of rows) {
    if(!(r.received<at && r.issued<r.received && r.probability>0 && r.probability<1 &&
        [0,1].includes(r.outcome) && r.cik>0)) continue;
    if(!byCompany.has(r.cik) || r.received>byCompany.get(r.cik).received) byCompany.set(r.cik,r);
  }
  const data=[...byCompany.values()].sort((a,b)=>a.issued-b.issued || a.cik-b.cik);
  const held=data.slice(-Math.max(10,Math.ceil(data.length/4)));
  const train=data.filter(x=>x.received<held[0].issued);
  const platt=fitPlatt(train);
  const raw=scored(held);
  const benchmark=scored(held.map(x=>({...x,probability:x.benchmark})));
  const fitted=platt?scored(held.map(x=>({...x,probability:calibrateProbability(x.probability,{platt})}))):null;
  const accepted=!!platt && platt.a>0 && fitted<raw && fitted<benchmark;
  return {count:data.length,train:train.length,held:held.length,raw,benchmark,fitted,
    accepted,platt,through:data.reduce((v,x)=>Math.max(v,x.received),0),evidence:digest(data)};
}

export function learnProbabilities(items,at) {
  const outcomes=[],history=[];
  for(const x of items) {
    const m=x.model,t=x.trial,r=x.result;
    if(!m || m.verified>=at) continue;
    const tests=m.tests;
    // Assign one historical question per issuer. The earlier cohort's
    // second outcome is known by its third origin. Reserve the fourth
    // outcome at other issuers, purging overlapping publication dates.
    if(tests.length===4) {
      const i=x.cik%4===0?3:1;
      const last=tests[i],errors=tests.slice(0,i).map(v=>v.actual-v.predicted);
      history.push({cik:x.cik,issued:last.known+day,received:tests[i+1]?tests[i+1].known+day:m.verified,
        probability:probability(errors,last.predicted,last.carry),benchmark:.5,outcome:Number(last.actual>last.carry)});
    }
    if(t?.view && r && !r.invalid && r.received<at) {
      const threshold=x.binary?x.strike/x.base-1:x.baseline;
      outcomes.push({cik:x.cik,issued:t.at,received:r.received,
        probability:x.binary?t.view.value:probability(m.errors,m.growth,threshold),
        benchmark:x.binary?t.view.mid:.5,outcome:x.binary?r.actual:Number(r.actual>threshold)});
    }
  }
  return {acceleration:calibration(history,at),resolved:calibration(outcomes,at)};
}

const horizons=[5,20,60];
const methods=['operating','persistence','peers','pooled'];
export const nextHold=t=>t.version===2?horizons[t.marks.length]:60;

// Challenge persistence of margins and recent growth. The peer arm
// replaces the subject's growth with contemporaneous peer growth. For
// stocks the persistence arm values sales without margin normalization.
export function rivalViews(q,m,v,learning) {
  const raw=probability(m.errors,m.growth,q.baseline);
  const exact=learning.resolved;
  const fit=!q.binary && exact.accepted?exact:learning.acceleration;
  const acceleration=fit.accepted?calibrateProbability(raw,{platt:fit.platt}):raw;
  const rivals={operating:v.value};
  if(q.binary) {
    const hurdle=q.strike/q.base-1;
    const carry=m.tests.map(r=>r.actual-r.carry);
    rivals.persistence=probability(carry,q.baseline,hurdle);
    if(v.control!=null) rivals.peers=probability(carry,v.control,hurdle);
    const adjusted=exact.accepted?calibrateProbability(v.value,{platt:exact.platt}):v.value;
    // Use the market as a competing forecast until actual settlement
    // evidence supports changing the slope of the operating forecast.
    rivals.pooled=poolProbabilities([adjusted,rivals.persistence,rivals.peers,v.mid]);
  } else {
    const scale=m.ttm/m.shares;
    rivals.persistence=v.salesMultiple*scale*(1+q.baseline);
    rivals.peers=v.multiple*scale*(1+v.control);
    const conditional=m.growth>q.baseline?acceleration:1-acceleration;
    rivals.pooled=conditional*v.value+(1-conditional)*average([rivals.persistence,rivals.peers,v.mid]);
  }
  return {rivals,acceleration};
}

export function comparison(q,m,action,book,learning,policy) {
  const {view:v}=action;
  const {rivals,acceleration}=rivalViews(q,m,v,learning);
  const arms={};
  for(const [key,value] of Object.entries(rivals)) {
    const side=q.binary?(value>v.mid?'yes':'no'):'buy';
    const offer=book.sides[side];
    const reserve=offer.entryFee+offer.exitFee+Math.ceil((offer.ask-offer.bid)/2)+10000;
    const limit=Math.floor((side==='no'?1-value:value)*unit)-reserve;
    const eligible=key==='operating'?action.buy:offer.worst<=limit && (q.binary || value/v.mid<2);
    arms[key]={value,side,limit:key==='operating'?action.limit:limit,fee:offer.entryFee,eligible};
  }
  const same=Object.values(arms).filter(a=>a.eligible && a.side===action.side).length;
  return {version:2,arms,acceleration,learning,policy,same,marks:[]};
}

// Charge the entry and exit observed at each actual book, even when
// another policy would have bought the opposite side. Cash earns zero.
export function mark(t,book,minutes,at) {
  if(!book) return {minutes,at,missing:true};
  const side=t.binary?'yes':'buy';
  const base=t.entry.book.sides[side],exit=book.sides[side];
  const control=exit.bid-exit.exitFee-base.worst-base.entryFee;
  const results={};
  for(const [name,a] of Object.entries(t.arms)) {
    const open=t.entry.book.sides[a.side],close=book.sides[a.side];
    const traded=a.eligible && open.worst<=a.limit && open.entryFee<=a.fee;
    results[name]={traded,net:traded?close.bid-close.exitFee-open.worst-open.entryFee:0};
  }
  return {minutes,at,control,results,book};
}

// A day contributes once regardless of how many companies announced.
// Reject incomplete clocks and require a positive lower bound versus
// both cash and the always-buy control before selecting a future rule.
export function recordRound(previous,t) {
  const stamp=Math.floor((t.entry?.at??t.at)/day);
  const state=structuredClone(previous);
  let bucket=state.find(d=>d.stamp===stamp);
  if(!bucket) {
    bucket={stamp,groups:{},selected:0,chosen:0,missing:0};
    state.push(bucket);
  }
  const capital=t.binary?unit:t.entry?.control;
  for(const s of t.marks) {
    const g=bucket.groups[s.minutes]??={missing:0,n:0,control:0,arms:{}};
    const chosen=s.minutes===t.policy.minutes;
    if(s.missing) {
      g.missing++;
      if(chosen) bucket.missing++;
      continue;
    }
    if(chosen) {
      bucket.selected+=s.results[t.policy.method].net;
      bucket.chosen+=Number(s.results[t.policy.method].traded);
    }
    const scale=10000/capital;
    g.n++;g.control+=scale*s.control;
    for(const [name,r] of Object.entries(s.results)) {
      const a=g.arms[name]??={net:0,stress:0,trades:0};
      a.net+=r.net;
      a.stress+=scale*(r.net-(r.traded?20000:0));
      a.trades+=Number(r.traded);
    }
  }
  return state.sort((a,b)=>a.stamp-b.stamp).slice(-128);
}

export function rankHolds(samples,at) {
  const rows=[];
  for(const minutes of horizons) {
    const groups=samples.map(s=>s.groups[minutes]).filter(Boolean);
    if(!groups.length) continue;
    for(const method of methods) {
      const days=samples.filter(s=>s.stamp<Math.floor(at/day)).map(s=>s.groups[minutes])
        .filter(g=>g?.n && g.arms[method]);
      const floor=f=>days.length>=16?pairedEvidence(days.map(g=>f(g,g.arms[method])/g.n)).bootstrap.lower:null;
      const cash=floor((g,a)=>a.stress),excess=floor((g,a)=>a.stress-g.control);
      const past=samples.filter(s=>s.stamp<Math.floor(at/day)).map(s=>s.groups[minutes]).filter(Boolean);
      const eligible=days.reduce((n,g)=>n+g.arms[method].trades,0)>=16 && cash>0 && excess>0 &&
        past.every(g=>!g.missing && g.arms[method]);
      const total=f=>groups.reduce((s,g)=>s+f(g,g.arms[method]),0);
      rows.push({minutes,method,days:days.length,trades:total((g,a)=>a?.trades??0),net:total((g,a)=>a?.net??0),
        missing:total(g=>g.missing),cash,excess,eligible});
    }
  }
  const winner=rows.filter(r=>r.eligible).sort((a,b)=>Math.min(b.cash,b.excess)-Math.min(a.cash,a.excess))[0];
  const sum=k=>samples.reduce((n,s)=>n+s[k],0);
  return {rows,policy:winner?{method:winner.method,minutes:winner.minutes}:{method:'cash'},
    selected:sum('selected'),chosen:sum('chosen'),missing:sum('missing')};
}
