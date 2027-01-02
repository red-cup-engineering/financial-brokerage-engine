import {sample} from './edge.mjs';
import {pairedEvidence} from './validation.mjs';

const day=86400000,states=['quiet','active','lower','higher'];
const median=values=>{
  const a=values.slice().sort((x,y)=>x-y);
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
};

// Activity is local to this exposure, not a label for the entire market.
// Use the same last exit for all samples, including the cash controls.
// A decision cannot classify itself using its own later price path.
export function marketCondition(history,signal,target) {
  const prior=history.filter(r=>r.link?.key===target.link.key);
  const xs=sample(prior,signal,target.exits).slice(-48);
  const moves=xs.map(r=>{
    const sides=r.horizons.at(-1).sides,q=sides.buy??sides.yes;
    return Number.isFinite(q?.before) && Number.isFinite(q.remaining)?Math.abs(q.before+q.remaining):null;
  });
  const earlier=moves.slice(0,-3).filter(Number.isFinite);
  const cost=signal.values.stressHurdleBp;
  if(earlier.length<9 || moves.slice(-3).some(x=>x===null) || !Number.isFinite(cost))
    return {version:1,windows:xs.length};
  const recent=moves.slice(-3).reduce((s,x)=>s+x,0)/3;
  const usual=median(earlier);
  const normalCost=median(xs.map(r=>r.values.stressHurdleBp));
  return {version:1,windows:xs.length,recent,usual,cost,normalCost,
    activity:recent>usual?'active':'quiet',friction:cost>normalCost?'higher':'lower'};
}

// The three differences share one unit (basis points of simulated capital).
// Charge a price-only win even when the policy chose to keep cash.
export function addTiming(list,row) {
  const date=Math.floor(row.received/day);
  const r=row.sides[row.side],control=row.edge.benchmark?row.sides[row.edge.control]:null;
  const previous=list.find(d=>d.date===date)??{date,n:0,net:0,stress:0,lead:0,increment:0,late:0,missing:0};
  const absent=row.side && (!r.filled || r.reason || r.waitMissing) || row.edge.benchmark && (!control?.filled || control.reason);
  const updated={date,n:previous.n+Number(!!row.side),net:previous.net+(r?.net??0),stress:previous.stress+(r?.stress??0),
    lead:previous.lead+(r?r.net-r.wait:0),increment:previous.increment+(r?.stress??0)-(control?.stress??0),
    late:previous.late+Number(!!row.side && row.entry>500),missing:previous.missing+Number(!!absent)};
  return [...list.filter(d=>d.date!==date),updated].sort((a,b)=>a.date-b.date).slice(-64);
}

export function periodTest(period,tests) {
  const scores=['stress','lead','increment'].map(k=>pairedEvidence(period.map(d=>d[k]/Math.max(1,d.n)),2));
  const floor=Math.min(...scores.map(s=>s.bootstrap.lower));
  const adjusted=Math.min(1,Math.max(...scores.map(s=>s.signTail))*tests);
  return {floor,adjusted,dates:period.length,passed:floor>0 && adjusted<=.05};
}

export const exposureId=(feed,key)=>JSON.stringify([feed,key]);

export function addCondition(archive,row) {
  const {activity,friction}=row.link.condition;
  const id=exposureId(row.feed,row.link.key);
  const item=archive.find(r=>r.id===id)??{id};
  // Only one vote per non-overlapping decision window for this exposure.
  if(row.received<item.until) return archive;
  const next={...item,until:row.received+row.horizons.at(-1).hold+7500};
  for(const state of ['all',activity,friction]) next[state]=addTiming(item[state]??[],row);
  return [...archive.filter(r=>r.id!==id),next].slice(-64);
}

function testCondition(item,date,tests) {
  const completed=k=>(item[k]??[]).filter(d=>d.date<date);
  const dates=completed('all'),cut=Math.floor(dates.length/2);
  const result={id:item.id,dates:dates.length,passed:false};
  let missing=false;
  for(const [k,rows] of [['first',dates.slice(0,cut)],['later',dates.slice(cut)],...states.map(s=>[s,completed(s)])]) {
    const n=rows.filter(r=>r.n>0).length;
    const required=states.includes(k)?16:18;
    if(rows.some(r=>r.missing)) missing=true;
    result[k]=n>=required?periodTest(rows,tests):{dates:rows.length,needed:required-n};
  }
  const parts=[result.first,result.later,...states.map(k=>result[k])];
  if(missing) return {...result,status:'Incomplete books'};
  if(parts.some(p=>p.passed===false)) return {...result,status:'Failed a comparison'};
  if(parts.some(p=>p.needed)) return {...result,status:'Collecting other conditions'};
  return {...result,status:'Repeated in simulation',passed:true,
    floor:Math.min(...parts.map(p=>p.floor)),adjusted:Math.max(...parts.map(p=>p.adjusted))};
}

// Reuse the completed-date screen until either the journal or date changes.
// The stream and retained exposure counts adjust the sign tests. Requiring
// every segment to pass is an intersection test, not six chances to win.
const cache=new WeakMap();
export function conditionScreens(days,now,streams) {
  const items=days?.conditions;
  if(!items?.length) return new Map();
  const date=Math.floor(now/day),last=cache.get(items);
  if(last?.date===date && last.streams===streams) return last.result;
  const result=new Map(items.map(r=>[r.id,testCondition(r,date,streams*items.length)]));
  cache.set(items,{date,streams,result});
  return result;
}
