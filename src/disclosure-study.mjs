import { acquireReport,supportsExposure } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { directory,datasets,observations } from '@red-cup-engineering/economic-engine/statistical-catalog';
import { relationships } from './mechanisms.mjs';
import { digest } from './experiment.mjs';

const day=86400000;
const families=7;
// Freeze one primary comparison per exposure before the outcome. Extra
// issuers during an open comparison supply descriptive results only.
// Under conditional mean gain <= 0, 1+gain/2 has expectation <= 1.
// Allocate 5% across both configurations and all seven exposure rules.
const boundary=2*families/0.05;
const benchmark=q=>q.market.strike!=null?q.market.mid:q.baseline;
const estimate=(q,h)=>q.market.strike!=null?h.probability:h.sales/q.base-1;

export function registerExposure(lab,q,driver,series,at) {
  if(!(at>=series.at && at>=q.document.received && at>q.at && at<q.market.close)) return;
  const [high,low]=q.rivals.slice().sort((a,b)=>b.sales-a.sales);
  const delta=series.points[3].value-series.points[2].value;
  if(!delta || high.sales===low.sales) return;
  const choice=delta*driver.sign>0?high:low,other=choice===high?low:high;
  const value=estimate(q,choice),alternative=estimate(q,other);
  if(![value,alternative,benchmark(q)].every(Number.isFinite)) return;
  let track=lab.tracks.find(r=>r.term===driver.name);
  if(!track) {
    track={term:driver.name,n:0,missing:0,wealth:1,boundary,peak:1,closedAt:0};
    lab.tracks.push(track);
  }
  const id=digest([q.id,driver.name,series.source,series.series,at]);
  const primary=value!==alternative && !track.open && track.closedAt<at;
  const links=q.document.links.map(l=>['CIK/'+q.cik,'mentions','Exposure/'+l.name,q.document.source]);
  links.push(['CIK/'+q.cik,'exposed','Channel/'+driver.channel,q.document.source],
    ['Provider/'+series.provider,'measures','Series/'+series.provider+'/'+series.dataset+'/'+series.series,series.source],
    ['Series/'+series.provider+'/'+series.dataset+'/'+series.series,'tests','Channel/'+driver.channel,series.source],
    ['Model/'+choice.id,'challenges','Model/'+other.id,series.source]);
  const graph=relationships(q,links);
  if(primary) track.open=id;
  return {id,at,primary,series,driver,graph,delta,value,alternative,control:benchmark(q),
    selected:choice.id,rival:other.id,question:'Does '+driver.channel+' favor the '+(choice===high?'higher':'lower')+
      ' revenue estimate when '+driver.name+' '+(driver.name.endsWith('s')?(delta>0?'rise?':'fall?'):(delta>0?'rises?':'falls?')),
    falsifier:'The selected forecast must beat both the rival and the original benchmark on squared error.'};
}

// Publish the outcome even after an invalidation. Missing observations
// take the worst possible increment, never a free opportunity to retest.
export function resolveExposure(lab,q,outcome) {
  const trial=q.external;
  if(!trial || !lab) return;
  const track=lab.tracks.find(t=>t.term===trial.driver.name);
  if(trial.primary && track.open!==trial.id) throw Error('unmatched-primary');
  const y=q.market.strike!=null?outcome.yes:outcome.sales/q.base-1;
  const valid=!outcome.invalid && Number.isFinite(y) && outcome.published>trial.at &&
    outcome.at>=outcome.published && Boolean(outcome.source);
  const loss=v=>(v-y)**2;
  const model=valid?loss(trial.value):undefined;
  const target=valid?Math.min(loss(trial.control),loss(trial.alternative)):undefined;
  const gain=valid?(target-model)/(target+model+1e-12):-1;
  if(trial.primary) {
    delete track.open;
    track.closedAt=outcome.at;
    track.wealth*=1+gain/2;
    track.peak=Math.max(track.peak,track.wealth);
    if(valid) track.n++;else track.missing++;
  }
  const provider=lab.producers.find(p=>p.code===trial.series.provider);
  if(provider && valid && trial.value!==trial.alternative) {provider.results++;provider.sum+=gain;}
  return {id:trial.id,primary:trial.primary,valid,model,target,gain,source:outcome.source,at:outcome.at};
}

function producer(lab,item) {
  let p=lab.producers.find(v=>v.code===item.provider);
  if(!p) {
    p={code:item.provider,name:item.name,terms:item.terms,requests:0,accepted:0,results:0,sum:0};
    lab.producers.push(p);
  }
  return p;
}

async function investigate(lab,q,at,read) {
  if(!q.document) {
    q.document=await acquireReport(q,read);
    lab.documents++;
    lab.characters+=q.document.characters;
  }
  const d=q.document;
  if(!d.drivers.length) return 'No measurable exposure found';
  if(!lab.registry || at-lab.registry.at>=day) lab.registry=await directory(read);
  const drivers=d.drivers.slice().sort((a,b)=>
    (lab.lookups[a.name]??0)-(lab.lookups[b.name]??0));
  const driver=drivers[0];
  lab.lookups[driver.name]=(lab.lookups[driver.name]??0)+1;
  let search=lab.cache[driver.name];
  if(!search || at-search.at>day) {
    search=await datasets(read,lab.registry,driver.name);
    lab.cache[driver.name]=search;
  }
  const rank=item=>{
    const p=producer(lab,item);
    return (p.requests===0?2:0)+p.sum/(p.results+8)+(p.accepted+1)/(p.requests+2)+
      (item.indexed-at)/(365*day)-Math.min(1,(lab.attempts[item.provider+'/'+item.dataset]??0)*0.2);
  };
  const choices=search.choices.map(item=>({item,rank:rank(item)})).sort((a,b)=>b.rank-a.rank);
  const queried=new Set();
  for(const {item} of choices) {
    if(queried.size>=3) break;
    if(queried.has(item.provider)) continue;
    queried.add(item.provider);
    const p=producer(lab,item),key=p.code+'/'+item.dataset;
    p.requests++;lab.attempts[key]=(lab.attempts[key]??0)+1;
    const check={provider:p.code,dataset:item.dataset,term:driver.name,search:search.source};
    q.reads.push(check);
    let reply;
    try {reply=await observations(read,item);}
    catch {check.failed=true;lab.failures++;continue;}
    check.source=reply.source;
    if(!reply.series) continue;
    p.accepted++;
    q.external=registerExposure(lab,q,driver,reply.series,reply.at);
    if(q.external) {
      lab.registered++;
      return q.external.primary?'Primary comparison registered':
        q.external.value===q.external.alternative?'Identical outcome forecasts':'Overlapping comparison';
    }
  }
  return 'No eligible series';
}

// Read at most one filing and three data responses per tick. Reuse the
// received document across failed searches. Keep each follow-up separate
// from the original graph, quotes, trade decision and evidence clock.
export async function investigateDisclosure(s,at,read) {
  const lab=s.lab??={version:2,documents:0,characters:0,failures:0,registered:0,tracks:[],
    producers:[],attempts:{},lookups:{},cache:{},recent:[]};
  if(lab.version===1) {
    // Keep the original prediction and graph on the preceding journal head.
    // Charge an invalid primary once. A later comparison has its own clock.
    for(const old of s.pending.filter(p=>p.document)) {
      if(old.external && supportsExposure(old.external.driver)) continue;
      if(old.external) {
        old.withdrawn=resolveExposure(lab,old,{invalid:true,at});
        const row=lab.recent.find(r=>r.id===old.id);
        if(row) {
          row.status='Withdrawn · passage does not identify the proposed exposure';
          delete row.question;
        }
        delete old.external;
      }
      delete old.document;
      old.studyAfter=at;
    }
    lab.version=2;
  }
  const q=s.pending.filter(q=>!q.external && q.at<at && at<q.market.close && (q.studyAfter??0)<=at)
    .sort((a,b)=>(a.studyAfter??0)-(b.studyAfter??0)||a.at-b.at)[0];
  if(!q) return;
  q.studyAfter=at+day;
  q.reads=[];
  let status;
  try {status=await investigate(lab,q,at,read);}
  catch(err) {
    lab.failures++;
    status=q.document?'Catalog unavailable':'Document unavailable';
    q.studyAfter=at+3600000;
  }
  if(!q.document?.drivers.length && q.document) q.studyAfter=q.market.close;
  const d=q.document,t=q.external;
  lab.recent=[...lab.recent,{at,asset:q.asset,id:q.id,status,source:d?.source,accession:d?.accession,
    characters:d?.characters,industry:d?.industry,links:d?.links.map(l=>l.name),
    drivers:d?.drivers.map(l=>l.name),checks:q.reads,quote:(t?.driver??d?.drivers[0]??d?.links[0])?.quote,
    provider:t?.series.name,dataset:t?.series.dataset,label:t?.series.label,dates:t?.series.points.slice(-2).map(p=>p.date),
    question:t?.question,registered:t?.at,graph:t?.graph.id}].slice(-8);
}
export function disclosureReport(lab) {
  if(!lab) return;
  const {documents,characters,failures,registered,tracks,recent}=lab;
  return {documents,characters,failures,registered,tracks,recent,listed:lab.registry?.list.length??0,
    candidates:lab.producers.length,queried:lab.producers.filter(p=>p.requests).length,
    admitted:lab.producers.filter(p=>p.accepted)};
}
