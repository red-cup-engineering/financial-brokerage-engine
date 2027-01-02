import { assignPair,assignmentEffect,discoverProviders,inventMethod,selectDiscovery } from '@red-cup-engineering/computer-system-platform/research-program';
import { reports,statementPanel } from '@red-cup-engineering/issuer-research-media-service/filing-history';
import { seededStream } from '@red-cup-engineering/signcraft/randomization/stream';
import { proposeMeasurement } from './issuer-inference.mjs';
import { panel } from './issuer-transfer.mjs';
import { issuerSurvey } from './publisher-research.mjs';
import { digest } from './experiment.mjs';

const day=86400000;
const name='Filing experiment';
const token=s=>s.toLowerCase().match(/[a-z]{4,}/gu)??[];

// Eligibility and the coin flip are sealed in the preceding sample. Do not
// replace a missing issuer with the next winner after seeing its outcome.
export function enroll(s,at,archive,project) {
  if(!archive||!project) return;
  const log=s.agenda.study??={version:1,excluded:[],blocks:[],providers:[],count:0};
  // Two books per sample, with four regular attempts in a 25-minute
  // entry window. Keep the historical review running when slots are full.
  const open=s.agenda.open??[];
  if(log.next || open.length>22 || open.filter(x=>x.blockId).length>=8) return;
  const busy=new Set((s.agenda.open??[]).map(x=>x.trial.question));
  const pool=s.pending.filter(q=>q.at<at && q.market.close>at+2*3600000 && q.market.quoted &&
    !q.withdrawn && !busy.has(q.id) && !log.excluded.includes(q.id) && q.rivals?.length===2 &&
    !s.agenda.latest.results.some(r=>r.subject===q.id));
  const rank=q=>digest([project,'program-pool',q.id]);
  pool.sort((a,b)=>rank(a).localeCompare(rank(b)));
  const subjects=[];
  for(const q of pool.slice(0,6)) {
    if(subjects.some(r=>r.cik===q.cik)) continue;
    const data=panel(q,archive);
    if(!data || data.fields.length<2 || data.events.at(-1).available+day>=at) {
      log.excluded.push(q.id);continue;
    }
    subjects.push(q);
    if(subjects.length===2) break;
  }
  log.excluded=log.excluded.slice(-512);
  if(subjects.length!==2) return;
  const ids=subjects.map(q=>q.id),id=digest(['filing-pair-v1',project,ids,at]);
  const draw=seededStream('filing-pair-v1',id).int(0,1);
  log.next=assignPair({id,at,subjects:ids,draw});
}

export function programJob(s,at,read) {
  const log=s.agenda.study,a=log?.next;
  if(!a||at<=a.at||!read.infer) return;
  const [q,control]=[a.treated,a.control].map(id=>s.pending.find(q=>q.id===id));
  if(![q,control].every(r=>r&&r.market.close>at+75*60000)) {
    log.expired=(log.expired??0)+1;
    delete log.next;
    return;
  }
  // Penalize research that loses to an available simpler policy.
  // Give new experiments a chance until all alternatives were priced.
  const comparisons=log.blocks.filter(b=>b.actions?.excess!=null && b.arms.every(r=>r.at<at));
  const advantage=comparisons.reduce((v,b)=>v+Math.tanh(b.actions.excess/25),0)/(4+comparisons.length);
  return {q,control,assignment:a,reason:'Randomized filing experiment',option:{
    id:name+'/'+a.id,question:q.id,method:name,impact:Math.max(.1,1+advantage),prior:.85,expense:.03,
    cost:{analyses:1,requests:3,inference:1},until:Math.min(q.market.close,control.market.close)}};
}

// The model and search see the same vocabulary. Field choice depends on
// original filing labels and earlier programs, never held-out outcomes.
function design(q,data,log) {
  const used=log.blocks.flatMap(b=>b.method?[b.method.left,b.method.right]:[]);
  const frequency=f=>used.filter(k=>k===f.tag).length;
  const fields=data.fields.slice().sort((a,b)=>frequency(a)-frequency(b)||
    digest([q.id,a.tag]).localeCompare(digest([q.id,b.tag]))).slice(0,10);
  return measurements(data,fields);
}

function measurements(data,fields) {
  const catalog=fields.map(f=>({name:f.tag,label:f.label.slice(0,80)}));
  const rows=data.events.map((event,i,events)=>{
    const next=events[i+1];
    return {at:event.available+day,values:Object.fromEntries(fields.map(f=>[f.tag,f.values[i]])),
      ...(next?{target:next.growth-event.growth,labelAt:next.available+day}:{})};
  });
  return {catalog,rows};
}

// Reconstruct one filing catalog per cutoff. The answer must be outside
// training AND outside the four observations used by the inner screen.
export async function reviewFiling(q,data,lag,series=reports({data,at:q.at},q.cik)) {
  const subject=String(Number(q.cik)),end=series.findIndex(r=>r.id===q.filing);
  if(end<21+lag) return;
  const cutoff=series[end-lag],at=cutoff.available+day+1;
  const original=statementPanel({data,at:cutoff.available},q.cik,cutoff.id);
  if(!original||original.fields.length<2||original.events.length!==18) return;
  const key=f=>digest([Number(q.cik),cutoff.id,f.tag]);
  const fields=original.fields.sort((a,b)=>key(a).localeCompare(key(b))).slice(0,10);
  const input=measurements(original,fields);
  const forecasts={};
  for(const rule of ['pooled','stable']) {
    const method=await inventMethod({...input,at,rule,propose:async()=>undefined});
    forecasts[rule]=method.accepted?method.prediction:null;
  }
  const next=series[end-lag+1],labelAt=next.available+day;
  const available=labelAt>at && labelAt<=q.at && Math.abs((next.at-cutoff.at)/day-91)<=18;
  return {id:digest([subject,cutoff.id]),subject,at,labelAt,...forecasts,
    actual:available?next.growth-cutoff.growth:null};
}

// Independent of available trading hours and quote capacity. Reuse prior
// journal inputs and limit each cycle to one issuer and eight past decisions.
export async function reviewHistory(s,at,archive) {
  const log=s.agenda.study;
  if(!log||!archive) return;
  const history=log.history??=[];
  const q=s.pending.find(r=>r.market.quoted && !r.withdrawn && r.at<at && r.filing && r.cik &&
    !history.some(h=>h.subject===String(Number(r.cik)) && (h.filing===r.filing || h.observed>=r.at)));
  if(!q) return;
  const subject=String(Number(q.cik)),data=archive(q.source);
  const series=reports({data,at:q.at},q.cik);
  const rows=[];
  for(let lag=1;lag<=8;lag++) {
    const row=await reviewFiling(q,data,lag,series);
    if(row) rows.push(row);
  }
  const entry={subject,filing:q.filing,source:q.source,observed:q.at,at,rows};
  log.history=[...history.filter(h=>h.subject!==subject),entry].slice(-256);
}

function learning(log,at,before=at,exclude) {
  const observations=(log.history??[]).filter(h=>h.at<at).flatMap(h=>h.rows);
  const rows=observations.filter(r=>r.actual!==null);
  return {...selectDiscovery({rows,before,exclude}),missing:observations.length-rows.length};
}

async function discover(log,q,program,catalog,at,read) {
  const {queries,search}=issuerSurvey(q,read,3);
  const labels=catalog.filter(f=>[program?.left,program?.right].includes(f.name));
  const terms=[...new Set(labels.flatMap(f=>token(f.label)).filter(t=>
    !['current','total','other','value','from','with','including','excluding'].includes(t)))].slice(0,5);
  const broad=await search({terms:[q.market.ticker??q.asset]});
  const specific=terms.length?await search({terms:[terms[0]]}):{rows:[]};
  const fresh=r=>r.received>=at&&r.received<q.market.close&&r.reported<=r.received&&r.reported>at-7*day;
  const matches=r=>token(r.title).some(t=>terms.includes(t));
  const stories=[...broad.rows,...specific.rows].filter(fresh);
  const candidates=stories.map(r=>({provider:r.host,relevance:matches(r)?1:.5,cost:.1}));
  candidates.sort((a,b)=>b.relevance-a.relevance);
  const ranked=discoverProviders({candidates,at,observations:log.providers});
  const chosen=ranked[0];
  let receipt;
  if(chosen) {
    const {rows,receipt:r}=await search({site:chosen.provider,terms:terms.slice(1,2)});
    const known=new Set(stories.map(s=>s.title.toLowerCase()));
    const extra=rows.find(s=>s.host===chosen.provider&&fresh(s)&&matches(s)&&!known.has(s.title.toLowerCase()));
    receipt={...chosen,at:r.at??at,usable:Boolean(extra),source:r.source,
      ...(extra?{story:digest(extra.title),reported:extra.reported}:{})};
    log.providers=[...log.providers,receipt].slice(-256);
  }
  return {queries,terms,providers:ranked.length,receipt};
}

export async function runProgram(s,job,at,read,infer,archive) {
  const {q,control,assignment}=job,log=s.agenda.study;
  const data=panel(q,archive);
  const {catalog,rows}=design(q,data,log);
  let proposal;
  const selection=learning(log,at,rows.at(-5).at,String(Number(q.cik)));
  const result=await inventMethod({catalog,rows,at,rule:selection.rule,history:log.blocks.map(b=>b.signature),
    propose:async input=>{
      proposal=await proposeMeasurement(q,assignment.id,input,at,infer);
      return proposal.status==='Proposed'?proposal.choice:undefined;
    }});
  if(result.origin==='search' && result.accepted && !selection.supported) {
    result.accepted=false;
    result.status='Screen passed, search lacks support';
    delete result.prediction;
  }
  const discovery=await discover(log,q,result.method,catalog,at,read);
  const received=Math.max(at,proposal.received,...discovery.queries.map(r=>r.at??0));
  const block={assignment,arms:[],asset:q.asset,comparison:control.asset,source:q.source,filing:q.filing,
    at:received,proposal,discovery,selection,...result};
  log.blocks=[...log.blocks,block].slice(-128);
  log.excluded=[...log.excluded,q.id,control.id].slice(-512);
  log.count++;
  delete log.next;
  const method=block.method;
  const question=method?'Does '+method.transform+' of '+method.left+' '+method.combine+' '+method.right+
    ' predict '+method.direction+' growth?':q.question;
  return {block,received,status:result.status,question,yield:result.accepted?1:.25};
}

export function experimentReport(log,at) {
  if(!log) return;
  const summary=assignmentEffect(log.blocks.filter(b=>b.arms.length===2),at);
  const trials=log.blocks.slice(-5).map(b=>({asset:b.asset,control:b.comparison,at:b.at,
    proposal:b.proposal.status,origin:b.origin,selection:b.selection,method:b.method,status:b.status,accepted:b.accepted,
    error:b.test?.error,baseline:b.test?.baseline,provider:b.discovery.receipt?.provider,
    discovered:b.discovery.providers,usable:b.discovery.receipt?.usable,actions:b.actions}));
  return {learning:learning(log,at),count:log.count,assigned:Boolean(log.next),pending:log.blocks.filter(b=>b.arms.length<2).length,
    providers:new Set(log.providers.map(p=>p.provider)).size,expired:log.expired??0,summary,trials};
}
