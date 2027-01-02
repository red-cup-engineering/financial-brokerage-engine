import {researchMemory,readResearchMemory} from '@red-cup-engineering/computer-system-platform/research-allocation';
import {markDecision,registerDecision} from './method-book.mjs';

const day=86400000,minute=60000;
// One-unit shadow policies. Returns in basis points of the SAME reserved
// capital. Research charges are explicit scenario costs, not provider bills.
const terms={protocol:'issuer-30min-v1-bps-0.1-request-0.5-inference',scale:25};
export function sharedMemory(data,project,at) {
  return readResearchMemory(data,{...terms,project,at,ttl:3*day});
}
export function learnReturns(state,project,at) {
  return researchMemory({...terms,project,at,observations:state.outcomes??[],window:512});
}

function record(state,assignment,at,status,trial) {
  const {id,method,decided,cost}=assignment;
  const block=new Date(decided).toISOString().slice(0,10);
  const result={id,method,decided,cost,at,block,status};
  if(status==='measured') {
    const {rows,capital}=trial;
    result.value=10000*rows.researched.net/capital;
    result.control=10000*rows.original.net/capital;
    result.stressed=10000*(rows.researched.stress-rows.original.stress)/capital-cost;
  }
  state.outcomes=[...(state.outcomes??[]),result].slice(-512);
  state.recent=[...(state.recent??[]),{...assignment,result,trial}].slice(-16);
}

// Freeze the unmodified winner and the research update before requesting a
// book. The same entry checks, spread and fee reserves apply to both arms.
export function registerResearch(s,q,row,decision,weight,transfer) {
  const a=s.agenda;
  const {method,spent,id,at}=row;
  const cost=spent.requests/10+spent.inference/2;
  const assignment={method,id,asset:q.asset,decided:decision,cost,received:at};
  const binary=q.market.strike!=null;
  const [original,other]=q.rivals.map(h=>binary?h.probability:q.baseline+h.forecast);
  let researched=original;
  if(transfer && !transfer.test.reasons.length) {
    const growth=transfer.test.future.a.y;
    researched=binary?Number((1+q.baseline+growth)*q.base>q.market.strike):q.baseline+growth;
  } else if(weight) researched=original+weight*(other-original);
  if(researched===original) {
    // Both arms use the same decision rule on every possible later book.
    // The payoff difference is known at receipt, never book it as a trade.
    if(at>decision) record(a,assignment,at,'unchanged');
    return;
  }
  const trial=registerDecision(q,{key:id,family:method,at:decision,forecasts:{original,researched}},at);
  if(!trial || (a.open??[]).length>=24) {
    if(at>decision) record(a,assignment,at,'missing');
    return;
  }
  // Allow the next regular session after a weekend. Do not accept stale
  // evidence indefinitely or extend the exit window after a failed quote.
  if(!binary) trial.deadline=Math.min(trial.close-50*minute,at+4*day);
  trial.selected='researched';
  if(!binary) trial.volatility={p90:Math.max(0,q.budget?.bps??0)*10};
  (a.open??=[]).push({...assignment,trial});
}

// Observe at most two two-source books per sample, prioritizing exits.
// A restart restores the frozen alternatives and their original deadlines.
export async function observeResearch(s,at,read,quote,open) {
  const a=s.agenda;
  if(!a?.open?.length) return;
  let capacity=2;
  const pending=new Map(s.pending.map(q=>[q.id,q]));
  const queue=[...a.open].sort((x,y)=>Number(!!y.trial.entry)-Number(!!x.trial.entry)||
    x.trial.deadline-y.trial.deadline||(x.trial.checked??0)-(y.trial.checked??0));
  for(const item of queue) {
    const p=item.trial,q=pending.get(p.question);
    if(at<=p.at || at<p.due || p.checked>=at) continue;
    if(!q || at>=p.deadline) Object.assign(p,{done:at,incomplete:true,status:'Missing later market'});
    else if(open && capacity && (read.remaining?.()??320)>=35) {
      capacity--;
      p.checked=at;
      let book;
      try {book=await quote(q);} catch {p.status='Book unavailable';}
      if(book) markDecision(p,book,at);
    }
    if(!p.done) continue;
    const {trial,...assignment}=item;
    record(a,assignment,p.done,p.incomplete?'missing':'measured',trial);
    a.open.splice(a.open.indexOf(item),1);
  }
}
