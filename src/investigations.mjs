import { investigateNetwork,resolveNetwork,networkReport } from './issuer-network.mjs';
import { investigateTransfers,finishTransfer,transferReport } from './issuer-transfer.mjs';
export { observePolicies } from './issuer-transfer.mjs';
import { valueReport } from './path-value.mjs';
export { testValue } from './path-value.mjs';
import { followPaths,pathReport } from './path-study.mjs';
import { investigateDisclosure,disclosureReport,resolveExposure } from './disclosure-study.mjs';
export { catalogOrigin,treasury,labor,philadelphia } from '@red-cup-engineering/economic-engine/statistical-catalog';
import { registerTopic } from './topic-study.mjs';
import { followTopic as resolveTopic } from './topic-study.mjs';
import { digest,unit } from './experiment.mjs';
import { contest,relationships } from './mechanisms.mjs';
import { investigatePublishers,providers } from './publisher-research.mjs';
import { createBeliefRecord,reviseBeliefRecord } from '@red-cup-engineering/trading-belief-service';
export { indexOrigin,publisher } from '@red-cup-engineering/newswire-engine/sources/publisher-index';

const day=86400000;
const iso=ms=>new Date(ms).toISOString();
export function resumeInquiries(previous,at) {
  const state=structuredClone(previous??{version:2,cycles:0,tests:0,started:0,methods:[],providers:[],pending:[],
    closed:[],delays:[],missed:0,failures:0,topics:[],seen:[]});
  if(state.version===1) {
    // Keep the frozen numerical forecasts. Archive the earlier unqualified
    // source associations in the immutable journal, without learning them.
    state.version=2;
    state.providers=[];
    state.topics=[];
    for(const q of state.pending) {
      q.retiredGraph=q.graph.id;
      q.market.ticker=q.asset.match(/^KX([A-Z]{1,5})REV-/u)?.[1]??q.asset;
      q.revisit=0;
      q.publishers=0;
      q.topics=[];
      q.queries=[];
      delete q.topic;
      for(const h of q.rivals) {h.leads=[];h.confirmation=0;}
      q.graph=relationships(q);
    }
  }
  if(at && state.liquidity) state.liquidity=state.liquidity.filter(d=>at-d.at<7*day);
  state.cycles++;
  return state;
}

// Separate observed quote revisions from historical price proxies.
export function observeLiquidity(s,changes) {
  const rows=new Map();
  for(const d of [...(s.liquidity??[]),...changes]) {
    if(!Number.isFinite(d.bps) || !d.source) continue;
    const key=d.key?JSON.stringify([d.session,d.key,d.at]):rows.size;
    rows.set(key,d);
  }
  s.liquidity=[...rows.values()].slice(-1024);
}

// Later leads get their own clock. Never rewrite the evidence behind
// an earlier decision or transfer subsequent results to its publishers.
export async function followTopic(s,at,read,archive) {
  if(archive && read.infer) await investigateNetwork(s,at,read,archive);
  if(archive) await investigateTransfers(s,at,read,archive);
  if(archive) await followPaths(s,at,read,archive);
  await resolveTopic(s,at,read);
  await investigateDisclosure(s,at,read);
  const q=s.pending.filter(p=>p.revisit<=at && at<p.market.close && !p.topic)
    .sort((a,b)=>a.revisit-b.revisit)[0];
  if(!q) return;
  const observation={...q,at,rivals:q.rivals.map(h=>({...h,leads:[]}))};
  await investigatePublishers(s,observation,read);
  q.revisit=at+7*day;
  const {topics,publishers,queries}=observation;
  q.followUp={at:observation.at,topics,publishers,queries,graph:relationships(observation),
    leads:observation.rivals.map(h=>h.leads)};
  registerTopic(s,observation);
  if(observation.topic) q.topic=observation.topic;
}

export function friction(s,session,offer=unit) {
  const data=s.delays.filter(d=>d.session===session);
  // One-sided reserve. A price improvement cannot lower it. Avoid
  // transferring premarket liquidity estimates to regular trading.
  const costs=data.map(d=>Math.max(0,d.moveBps));
  const proxy=(s.liquidity??[]).filter(r=>r.session===session).map(r=>Math.abs(r.bps));
  const p90=values=>values.length<8?0:values.sort((a,b)=>a-b)[Math.ceil(0.9*values.length)-1];
  const bps=Math.max(p90(costs),p90(proxy));
  return {n:costs.length,proxy:proxy.length,bps,reserve:Math.ceil(bps*offer/10000)};
}

// Market prices are integer millionths of one dollar per unit.
// A reply to the next observation cannot change the original proposal.
export function calibrate(s,q,later,at) {
  if(q.execution || at<=q.at) return;
  const m=q.market;
  if(!m.quoted) {q.execution={status:'No original quote'};return;}
  if(!later || later.at<=q.at || later.at>=m.close || later.at-q.at>600000 || later.rule!==m.rule ||
      later.session!==m.session || !later.quoted || m.traded && !(later.traded>m.traded)) {
    s.missed++;
    q.execution={status:'No comparable later quote',at};
    return;
  }
  const yes=q.side==='yes';
  const ask=yes?later.ask:unit-later.bid,original=yes?m.ask:unit-m.bid;
  const size=yes?later.sellSize:later.buySize;
  const d={session:m.session,source:later.source,at:later.at,delay:later.at-q.at,original,ask,
    spread:later.ask-later.bid,size,moveBps:10000*(ask-original)/original};
  s.delays=[...s.delays,d].slice(-256);
  const entered=q.test && ask<=q.limit && size>=1;
  q.execution={...d,entered,status:!q.test?'Abstained':entered?'One unit simulated':'Outside limit or size'};
}

function memory(list,name,gain) {
  let record=list.find(p=>p.name===name);
  if(!record) {record={name,n:0,sum:0};list.push(record);}
  record.n++;record.sum+=gain;
}

export async function propose(s,e,market,read) {
  if(!e || !market || !market.subject?.trim() || !market.source || !Number.isSafeInteger(market.at) || market.period!==e.period || s.pending.length>=128 ||
      s.seen.includes(market.key)) return;
  const selection=contest(s,e);
  if(!selection) return;
  const {latest,source,period,base,baseId,cik}=e;
  const q={...selection,issuer:e.issuer,asset:market.asset,subject:market.subject,market,base,baseId,baseline:latest.growth,
    source,cik,period,history:e.history,filing:latest.id,end:latest.at,at:Math.max(e.received,market.at),
    directory:market.directory,settlement:market.settlement};
  await investigatePublishers(s,q,read);
  if(q.at>=market.close || q.at-market.at>90000 || !(1+q.baseline>0)) return;
  q.graph=relationships(q);
  const binary=market.strike!=null;
  for(const h of q.rivals) {
    // The hit rate of a publisher is a retrieval measure. Only forward
    // forecast errors update its association with prediction quality.
    const topic=q.topics.map(t=>s.topics.find(m=>m.name===h.name+' / '+t.phrase)).find(Boolean);
    h.context=topic?topic.sum/(topic.n+8):0;
    h.confirmation=h.leads.length;
    h.adjustment=h.leads.reduce((v,l)=>{
      const p=providers(s,l.host);
      return v+p.skill/(p.outcomes+10);
    },0)/Math.max(1,h.leads.length);
    h.score=h.skill+0.2*h.prior+0.1*(h.adjustment+h.context);
    if(binary) {
      const hits=h.residuals.filter(err=>h.sales+base*err>market.strike).length;
      h.probability=(1+hits)/(2+h.residuals.length);
      h.hits=hits;
    }
    if(binary) h.falsifier='Reject the crossing estimate if its squared error reaches or exceeds that of the original market midpoint at official settlement.';
    h.belief=createBeliefRecord({id:digest([market.key,h.id,q.at]),proposition:h.claim,
      affectedEntities:[{kind:'issuer',identifier:String(cik)}],direction:h.forecast>=0?'increase':'decrease',
      magnitude:Math.abs(h.forecast),confidence:0,horizon:{amount:Math.max(1,(market.close-q.at)/day),unit:'days'},
      falsifier:h.falsifier,heldDate:iso(q.at),supportingObservations:[source]});
  }
  q.rivals.sort((a,b)=>b.score-a.score);
  const [winner,other]=q.rivals;
  q.id=digest(['issuer-contest-v1',market,q.graph.id,q.at,q.rivals.map(h=>h.id)]);
  q.side=binary && winner.probability<market.mid?'no':'yes';
  const cost=binary?30000:Math.ceil(market.ask*0.0025);
  q.cost=cost;
  const offer=q.side==='yes'?market.ask:unit-market.bid;
  q.budget=friction(s,market.session,offer);
  const fair=binary?Math.floor(unit*(q.side==='yes'?winner.probability:1-winner.probability)):
    Math.floor(market.reference*unit*(1+winner.forecast/(1+q.baseline)));
  q.limit=Math.max(0,Math.min(offer,fair-cost-q.budget.reserve));
  q.test=market.quoted && winner.skill>0 && winner.audit.reduction>0 && q.limit>=offer &&
    (binary || market.session==='regular');
  q.question='Which better predicts the next filing, '+winner.name+' or '+other.name+'?';
  registerTopic(s,q);
  q.revisit=q.at+7*day;
  q.next=q.at+7*day;
  s.started++;
  s.seen=[...s.seen,market.key].slice(-2048);
  s.pending.push(q);
  return q;
}

export function settle(s,q,outcome) {
  if(!s.pending.includes(q) || !outcome || outcome.at<=q.at) return;
  const binary=q.market.strike!=null;
  const {at,source,invalid,sales,yes}=outcome;
  if(!invalid && !(binary?[0,1].includes(yes):Number.isFinite(sales)&&sales>0)) throw Error('bad-resolution');
  if(!invalid && !source) throw Error('missing-witness');
  const observed=binary?yes:sales/q.base-1;
  const benchmark=binary?q.market.mid:q.baseline;
  const control=(observed-benchmark)**2;
  const results=q.rivals.map(h=>{
    if(invalid) return {name:h.name,incomplete:true};
    const loss=(observed-(binary?h.probability:h.sales/q.base-1))**2;
    const gain=(control-loss)/(control+loss+1e-12);
    memory(s.methods,h.name,gain);
    for(const t of q.topics) memory(s.topics,h.name+' / '+t.phrase,gain);
    for(const lead of h.leads) {
      const p=providers(s,lead.host);
      p.outcomes++;p.skill+=gain;
    }
    const changed=reviseBeliefRecord({...h.belief,[gain>0?'supportingObservations':'contraryObservations']:[source]},
      {at:iso(at),note:gain>0?'Improved on benchmark':'Did not improve on benchmark'});
    return {name:h.name,gain,loss,belief:changed};
  });
  let topicResult;
  if(!invalid && q.topic?.prediction && q.topic.decided<at && outcome.published>q.topic.decided) {
    const i=q.rivals.findIndex(h=>h.id===q.topic.prediction);
    const gain=results[i].gain-results[1-i].gain;
    topicResult={phrase:q.topic.phrase,verdict:q.topic.verdict,gain};
    memory(s.methods,'Topic '+q.topic.verdict,gain);
  }
  const netMicros=binary && q.execution?.entered ? (invalid?0:Number((q.side==='yes')===Boolean(yes))*unit)-q.execution.ask-q.cost:undefined;
  const t=q.external;
  if(binary && t?.execution?.entered) t.exit={at,source,incomplete:Boolean(invalid),
    netMicros:(invalid?0:Number(t.plan.yes===Boolean(yes))*unit)-t.execution.ask-q.cost};
  s.topics=s.topics.slice(-512);
  s.closed=[...s.closed,{id:q.id,asset:q.asset,external:resolveExposure(s.lab,q,outcome),outcome,results,topicResult,netMicros,execution:q.execution,exit:q.exit}].slice(-32);
  resolveNetwork(s.network,q,outcome);
  finishTransfer(s,q,outcome);
  s.pending.splice(s.pending.indexOf(q),1);
}

export function inquiryReport(s) {
  if(!s) return;
  const {cycles,started,tests,failures,status,missed}=s;
  return {cycles,started,tests,failures,status,missed,network:networkReport(s.network),transfers:transferReport(s.transfers),values:valueReport(s.values),paths:pathReport(s.paths),lab:disclosureReport(s.lab),experiments:s.pending.filter(q=>q.screen && q.external).slice(-12).map(q=>({
      asset:q.asset,at:q.external.at,status:!q.external.qualified?'Historical checks failed':q.external.execution?.status??(q.external.plan?'Awaiting later quote':q.quoteCheck?.status??'Awaiting market'),
      netMicros:q.external.exit?.netMicros,incomplete:q.external.exit?.incomplete})),authority:'simulation only',open:s.pending.length,
    providers:s.providers.length,selected:s.providers.filter(p=>p.pulls).sort((a,b)=>b.last-a.last).slice(0,6),
    methods:s.methods,topics:s.topics.length,closed:s.closed.slice(-3),proxies:s.liquidity?.length??0,
    calibration:[...new Set(s.liquidity?.map(r=>r.session))].map(session=>({session,...friction(s,session)})),samples:s.delays.length,last:s.delays.at(-1),
    pending:s.pending.slice(-3).map(q=>({...q,rivals:q.rivals.map(({model,belief,residuals,...h})=>
      ({...h,equation:model.equation,count:residuals.length}))}))};
}

// One unit in a separate simulated account. Freeze an offer and a limit
// after the experiment. Require a second quote before charging the fill.
export function observeExperiment(s,q,tick,book) {
  const t=q.external;
  if(!q.screen || !t || t.exit || tick<t.at) return;
  const binary=q.market.strike!=null;
  const valid=book?.quoted && book.rule===q.market.rule && book.at>t.at && book.at<q.market.close &&
    book.at>=tick && book.at-tick<240000 && (binary || book.session==='regular' && book.traded>t.at);
  const entry=t.execution;
  if(entry) {
    if(binary || !entry.entered || tick-entry.at<720000) return;
    t.exit=valid && book.at-entry.at<=1320000 && book.traded>entry.traded && book.buySize>=1?
      {source:book.source,at:book.at,netMicros:book.bid-entry.ask-2*q.cost}:
      {at:tick,incomplete:true,netMicros:-entry.ask-q.cost};
    return;
  }
  if(!t.qualified) {t.execution={entered:false,status:'Failed historical check'};return;}
  if(!t.plan) {
    if(tick-t.at>day || tick>=q.market.close) {t.execution={entered:false,status:'No fresh entry market'};return;}
    if(!valid) return;
    const yes=!binary || t.value>=book.mid;
    const ask=yes?book.ask:unit-book.bid;
    const fair=binary ? Math.floor(unit*(yes?t.value:1-t.value)):
      Math.floor((book.ask+book.bid)/2*(1+t.value)/(1+q.baseline));
    const reserve=friction(s,book.session,ask).reserve;
    t.plan={at:book.at,source:book.source,yes,ask,traded:book.traded,fair,reserve,
      limit:Math.min(ask,fair-reserve-q.cost*(binary?1:2))};
    if(t.plan.limit<ask) t.execution={entered:false,status:'Costs exceed estimated edge'};
    return;
  }
  const p=t.plan;
  if(!valid || book.at<=p.at || book.at-p.at>600000 || !binary && book.traded<=p.traded) {
    t.execution={entered:false,status:'No comparable later quote'};
    return;
  }
  const ask=p.yes?book.ask:unit-book.bid;
  const size=p.yes?book.sellSize:book.buySize;
  const entered=ask<=p.limit && size>=1;
  t.execution={at:book.at,source:book.source,traded:book.traded,ask,size,entered,status:entered?'Simulated one unit':'Price or size changed'};
}
