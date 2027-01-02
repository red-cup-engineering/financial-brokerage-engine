import { allocateResearch } from '@red-cup-engineering/computer-system-platform/research-allocation';
import { decisionGap,tryTransfer } from './issuer-transfer.mjs';
import { investigatePublishers } from './publisher-research.mjs';
import { registerTopic } from './topic-study.mjs';
import { relationships } from './mechanisms.mjs';
import { digest } from './experiment.mjs';

const day=86400000;
const clamp=x=>Math.max(0,Math.min(1,x));

// An original quote is a decision benchmark, never a current executable price.
// Without one, the disagreement is in sales growth and receives no price bonus.
function relevance(q,at) {
  const gap=q.market.quoted && q.budget ? decisionGap(q) : null;
  const spread=gap ? gap.potential/10000 : Math.abs(q.rivals[0].sales-q.rivals[1].sales)/q.base;
  const age=clamp((at-(q.followUp?.at??q.at))/(7*day));
  const urgent=clamp(1-(q.market.close-at)/(30*day));
  const crossing=Boolean(gap?.opposite);
  const impact=0.12+0.25*clamp(spread/0.1)+0.25*Number(crossing)+0.23*age+0.15*urgent;
  return {impact:clamp(impact),reason:crossing?'Different decisions after costs':
    urgent>0.5?'Approaching resolution':gap?'Competing valuations':'Competing sales estimates'};
}

function opportunities(s,pairs,at) {
  const jobs=[];
  for(const q of s.pending) {
    if(q.topic || q.researchSignal || !(q.at<at && at<q.market.close) || q.rivals?.length!==2) continue;
    const ready=q.followUp ? q.revisit : Math.min(q.revisit??Infinity,q.at+day);
    if(ready>at) continue;
    const {impact,reason}=relevance(q,at);
    if(!Number.isFinite(impact)) continue;
    for(const method of ['Survey','Focused']) {
      const broad=method==='Survey';
      jobs.push({q,reason,option:{id:method+'/'+q.id,question:q.id,method,
        impact:broad?impact:impact*0.8,expense:broad?0.025:0.012,
        cost:{analyses:1,requests:broad?4:2},until:q.market.close}});
    }
  }
  for(const pair of pairs) {
    const {q,key,value}=pair;
    jobs.push({q,pair,reason:'Test shared exposure with '+pair.from,
      option:{id:'Transfer/'+key,question:q.id,method:'Transfer',until:q.market.close,
        impact:clamp(0.25+value.score/1000),expense:0.06,cost:{analyses:1,inference:1}}});
  }
  return jobs;
}

async function survey(s,q,at,read,method,id) {
  const observation={...q,at,rivals:q.rivals.map(h=>({...h,leads:[]}))};
  const since=q.followUp?.through??q.at;
  const search={cycles:s.cycles,providers:structuredClone(s.providers)};
  await investigatePublishers(search,observation,read,{focused:method==='Focused',since});
  const {topics,publishers,queries}=observation;
  const complete=queries.length>0 && queries.every(r=>!r.failed && r.at>=at && r.at<q.market.close);
  const leads=observation.rivals.map(h=>h.leads);
  q.followUp={at:observation.at,through:complete?at:since,topics,publishers,queries,leads,graph:relationships(observation)};
  q.revisit=observation.at+(complete?day:3600000);
  if(!complete) return {status:'Incomplete survey',yield:0};
  s.providers=search.providers;
  registerTopic(s,observation);
  if(observation.topic) q.topic=observation.topic;
  // A broad search can register a new persistence test. Independently,
  // freeze a single lead-based prediction only with corroboration by
  // distinct publishers and no matching lead for the opposing mechanism.
  const index=leads.findIndex((rows,i)=>rows.length>=2 && !leads[1-i].length);
  if(index>=0) {
    q.researchSignal={id,method,at:observation.at,index,sources:leads[index]};
    return {status:'Prediction registered',yield:1};
  }
  if(q.topic) return {status:'Topic registered',yield:0.7};
  return leads.some(rows=>rows.length) ? {status:'New leads',yield:0.25} : {status:'No new leads',yield:0};
}

// A completed search is evidence about retrieval. Only later independent
// labels teach the separate forecast-quality prior. Never rewrite an entry.
export function scoreResearch(s,q,outcome,results) {
  const signal=q.researchSignal;
  if(!signal || outcome.invalid || !(signal.at<outcome.published && outcome.published<=outcome.at)) return;
  const a=results[signal.index].loss,b=results[1-signal.index].loss;
  const gain=(b-a)/(a+b+1e-12);
  const row={id:signal.id,method:signal.method,gain,at:outcome.at,source:outcome.source};
  s.agenda.scores=[...s.agenda.scores,row].slice(-128);
  return row;
}

export async function commission(s,pairs,at,read,archive) {
  const state=s.agenda??={version:1,receipts:[],scores:[],runs:0};
  if(state.version!==1) throw Error('unsupported-research-agenda');
  if(state.latest?.at===at) return;
  if(state.latest?.at>at) throw Error('research-clock-regressed');
  const jobs=opportunities(s,pairs,at);
  const byId=new Map(jobs.map(j=>[j.option.id,j]));
  // Reserve capacity for the remaining venue collectors. The cap counts
  // journaled source calls, including failures, not transport-level retries.
  const available=read.remaining?.()??320;
  const budget={analyses:2,requests:Math.min(6,Math.max(0,available-33)),
    inference:Number(Boolean(read.infer)&&available>32)};
  const options=jobs.map(({option})=>{
    const scores=state.scores.filter(r=>r.at<at && r.method===option.method);
    const skill=scores.reduce((v,r)=>v+r.gain,0)/(scores.length+4);
    return {...option,impact:clamp(option.impact*(1+skill))};
  });
  const plan=allocateResearch({at,options,budget,feedback:state.receipts.filter(r=>at-r.at<3*day)});
  const used={analyses:0,requests:0,inference:0},results=[];
  for(const pick of plan.selected) {
    const {q,reason,pair}=byId.get(pick.id);
    const id=digest(['research-v1',pick.id,at]);
    const spent={requests:0,inference:0},sources=[];
    const remaining=read.remaining?.();
    const meter=(key,invoke)=>async(...args)=>{
      if(spent[key]>=(pick.cost[key]??0)) throw Error('research-budget');
      spent[key]++;used[key]++;
      const response=await invoke(...args);
      sources.push(response.id);
      return response;
    };
    used.analyses++;
    let result;
    if(pair) {
      const status=await tryTransfer(s.transfers,pair,at,meter('inference',read.infer),archive);
      result={status,yield:Number(status==='Registered')};
    } else result=await survey(s,q,at,meter('requests',read),pick.method,id);
    if(remaining!==undefined && remaining-read.remaining()!==spent.requests+spent.inference)
      throw Error('research-receipt-count');
    const received=pair?(spent.inference?s.transfers.last.received:at):q.followUp.at;
    const row={id,at:received,method:pick.method,yield:result.yield};
    state.receipts=[...state.receipts,row].slice(-96);
    state.runs++;
    results.push({...row,asset:q.asset,question:q.question,subject:q.id,reason,spent,
      status:result.status,points:pick.points,priorAttempts:pick.n,sources,reservation:pick.cost});
  }
  const next=plan.deferred.find(d=>!plan.selected.some(p=>p.question===d.question));
  state.latest={at,budget,reserved:plan.reserved,used,eligible:plan.eligible,results,
    deferred:next && {asset:byId.get(next.id).q.asset,method:next.method,points:next.points}};
  if(results.length) state.lastWork=state.latest;
}
