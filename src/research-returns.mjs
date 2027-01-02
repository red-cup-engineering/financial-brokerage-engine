import {compareActions} from '@red-cup-engineering/computer-system-platform/research-program';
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
  // An unchanged rule has zero incremental payoff on every possible
  // book. Charge the work now while the randomized pair awaits prices.
  const pending=(state.open??[]).filter(x=>x.received<at && identicalTreatment(x,x.trial))
    .map(x=>({id:x.id,method:x.method,decided:x.decided,at:x.received,status:'unchanged',
      block:new Date(x.decided).toISOString().slice(0,10),cost:x.cost}));
  const observations=[...(state.outcomes??[]),...pending];
  return researchMemory({...terms,project,at,observations,window:512});
}

function identicalTreatment(x,trial) {
  return x.blockId && x.id!==x.blockId && x.received>x.decided &&
    trial?.fair.original===trial?.fair.researched && trial?.fair.original!==undefined;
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
  if(assignment.blockId) {
    const study=state.study;
    const pair=study.blocks.find(b=>b.assignment.id===assignment.blockId);
    const arm={id:assignment.arm,at};
    pair.arms.push(arm);
    if(status==='measured') arm.value=result.value-cost;
    if(arm.id===pair.assignment.control) return;
    if(status==='measured') {
      const {rows,capital}=trial;
      const waiting=rows.waiting && 10000*rows.waiting.net/capital;
      pair.actions=compareActions({immediate:result.control,research:result.value,cost,waiting});
      const source=pair.discovery.receipt;
      if(source?.usable && pair.accepted) {
        const observed=study.providers.find(r=>r.source===source.source && r.at===source.at);
        // Marginal effect against the filing-only policy, including the
        // extra request for this publisher, on the same quote path.
        const net=(result.value-10000*rows.numerical.net/capital-.1)/terms.scale;
        if(observed) Object.assign(observed,{net,scoredAt:at});
      }
    }
  }
  // An unpriced arm remains missing in the pair, even when the
  // incremental comparison against the same issuer is already known.
  const outcome=status==='missing' && identicalTreatment(assignment,trial)
    ? {...result,status:'unchanged',at:assignment.received}:result;
  state.outcomes=[...(state.outcomes??[]),outcome].slice(-512);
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
  const {experiment}=row;
  let researched=original,numerical=original;
  if(experiment) {
    assignment.blockId=experiment.assignment.id;
    assignment.arm=q.id;
    if(q.id===experiment.assignment.treated && experiment.accepted) {
      const growth=q.baseline+experiment.prediction;
      const errors=experiment.test.predictions.map(r=>r.actual-r.prediction);
      const value=binary?(1+errors.filter(err=>(1+growth+err)*q.base>q.market.strike).length)/(2+errors.length):growth;
      numerical=(original+value)/2;
      researched=experiment.discovery.receipt?.usable?(numerical+value)/2:numerical;
    }
  } else if(transfer && !transfer.test.reasons.length) {
    const growth=transfer.test.future.a.y;
    researched=binary?Number((1+q.baseline+growth)*q.base>q.market.strike):q.baseline+growth;
  } else if(weight) researched=original+weight*(other-original);
  if(!experiment && researched===original) {
    // Both arms use the same decision rule on every possible later book.
    // The payoff difference is known at receipt, never book it as a trade.
    if(at>decision) record(a,assignment,at,'unchanged');
    return;
  }
  const trial=registerDecision(q,{key:id,family:method,at:decision,forecasts:experiment?{original,numerical,researched}:{original,researched}},at);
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
    const delayed=p.wait && !p.wait.entry && at>=p.wait.due && at<p.wait.deadline;
    if(at<=p.at || (!delayed && at<p.due) || p.checked>=at) continue;
    if(!q || at>=p.deadline) Object.assign(p,{done:at,incomplete:true,status:'Missing later market'});
    else if(open && capacity && (read.remaining?.()??320)>=35) {
      capacity--;
      p.checked=at;
      let book;
      try {book=await quote(q);} catch {p.status='Book unavailable';}
      if(book && delayed) {
        if(p.binary || (book.source!==p.entry.source && book.traded>p.entry.traded))
          markDecision(p.wait,book,at);
      } else if(book) {
        const baseline=item.blockId&&!p.entry?{...p,fair:{original:p.fair.original}}:undefined;
        markDecision(p,book,at);
        if(baseline && p.entry) p.wait={...baseline,at:p.entry.at,due:p.entry.at+10*minute,
          deadline:p.entry.at+25*minute};
      }
    }
    if(!p.done) continue;
    const {trial,...assignment}=item;
    record(a,assignment,p.done,p.incomplete?'missing':'measured',trial);
    a.open.splice(a.open.indexOf(item),1);
  }
}
