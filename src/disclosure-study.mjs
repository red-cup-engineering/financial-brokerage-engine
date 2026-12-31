import { acquireReport,supportsExposure } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { directory,datasets,observations,officialSources,officialObservations,historicalSource,measuredPair } from '@red-cup-engineering/economic-engine/statistical-catalog';
import { relationships } from './mechanisms.mjs';
import { digest } from './experiment.mjs';

import { identifiesIssuer } from './publisher-research.mjs';
import { screen } from './measurement-study.mjs';
import { factsUrl,issuerEvidence } from '@red-cup-engineering/issuer-research-media-service/economic-drivers';

const day=86400000;
const families=7;
// Freeze one primary comparison per exposure before the outcome. Extra
// issuers during an open comparison supply descriptive results only.
// Under conditional mean gain <= 0, 1+gain/2 has expectation <= 1.
// Allocate 5% across both configurations and all seven exposure rules.
const boundary=2*families/0.05;
const benchmark=q=>q.market.strike!=null?q.market.mid:q.baseline;
const estimate=(q,h)=>q.market.strike!=null?h.probability:h.sales/q.base-1;

export function registerExposure(lab,q,driver,study,at) {
  const {best,peer}=study;
  if(!best || !(at>=best.series.at && at>=q.document.received && at>q.at && at<q.market.close)) return;
  const {series,delta,prediction:value,opposite:alternative,question}=best;
  const rivals=q.rivals.map(h=>estimate(q,h));
  if(peer?.test) rivals.push(peer.test.prediction);
  if(![value,alternative,benchmark(q),...rivals].every(Number.isFinite)) return;
  let track=lab.tracks.find(r=>r.term===driver.name);
  if(!track) {
    track={term:driver.name,n:0,missing:0,wealth:1,boundary,peak:1,closedAt:0};
    lab.tracks.push(track);
  }
  const id=digest([q.id,best,peer??null,at]);
  const primary=value!==alternative && !track.open && track.closedAt<at;
  const links=q.document.links.map(l=>['CIK/'+q.cik,'mentions','Exposure/'+l.name,q.document.source]);
  links.push(['CIK/'+q.cik,'exposed','Channel/'+driver.channel,q.document.source],
    ['Provider/'+series.provider,'measures','Series/'+series.provider+'/'+series.dataset+'/'+series.series,series.source],
    ['Series/'+series.provider+'/'+series.dataset+'/'+series.series,'tests','Channel/'+driver.channel,series.source],
    ['Model/'+best.vintage,'challenges','Model/'+q.rivals[0].id,series.source]);
  if(study.withoutPeer) rivals.push(study.withoutPeer.prediction);
  if(study.competitor) {
    rivals.push(study.competitor.prediction);
    links.push(['Model/'+best.vintage,'challenges','Model/'+study.competitor.key,study.competitor.source]);
  }
  if(peer?.test) links.push(['CIK/'+q.cik,'investigates','CIK/'+peer.cik,peer.source]);
  const graph=relationships(q,links);
  if(primary) track.open=id;
  return {id,at,primary,series,driver,graph,delta,value,alternative,control:benchmark(q),rivals,question,
    qualified:best.skill>0 && best.audit.reduction>0 && best.audit.weakest>0 && value!==alternative &&
      (!study.withoutPeer || best.audit.reduction>study.withoutPeer.audit.reduction),
    falsifier:'Beat unchanged growth or the contract midpoint, both issuer models, the opposing prediction and any peer model.'};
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
  const target=valid?Math.min(loss(trial.control),loss(trial.alternative),...(trial.rivals??[]).map(loss)):undefined;
  const gain=valid?(target-model)/(target+model+1e-12):-1;
  if(trial.primary) {
    delete track.open;
    track.closedAt=outcome.at;
    track.wealth*=1+gain/2;
    track.peak=Math.max(track.peak,track.wealth);
    if(valid) track.n++;else track.missing++;
  }
  if(valid && q.screen) {
    const baseline=loss(trial.control);
    for(const test of q.screen.tested) learn(lab,test,baseline,loss);
  }
  const provider=lab.producers.find(p=>p.code===trial.series.provider);
  if(provider && valid && trial.value!==trial.alternative) {provider.results++;provider.sum+=gain;}
  return {id:trial.id,primary:trial.primary,valid,model,target,gain,challenge:scoreChallenge(lab,q,outcome,y),execution:trial.execution,exit:trial.exit,source:outcome.source,at:outcome.at};
}

function producer(lab,item) {
  let p=lab.producers.find(v=>v.code===item.provider);
  if(!p) {
    p={code:item.provider,name:item.name,terms:item.terms,requests:0,accepted:0,results:0,sum:0};
    lab.producers.push(p);
  }
  return p;
}

// Direct sources have independent failure and refresh clocks. Reserve at
// most two attempts per series per UTC day on each configuration.
async function direct(lab,items,reads,at,read) {
  const pool=[];
  for(const item of items) {
    const p=producer(lab,item),key=item.provider+'/'+item.dataset;
    const check={provider:p.code,dataset:item.dataset,term:item.term};
    reads.push(check);
    let entry=lab.direct[key];
    if(!entry || at>=entry.retry) {
      const today=Math.floor(at/day),attempts=entry?.today===today?entry.attempts+1:1;
      const previous=entry;
      entry=lab.direct[key]={today,attempts,retry:attempts>=2?(today+1)*day:at+day/2};
      p.requests++;
      try {
        const page=await read(item.url,item.editions||item.provider==='UST'?'bytes':undefined);
        entry.series=officialObservations(page,item);
        if(!entry.series.length) throw Error('empty-series');
        entry.source=page.id;
        p.accepted++;
      } catch {
        lab.failures++;
        check.failed=true;
        if(previous?.series?.length && at-previous.series[0].at<2*day) {
          entry.series=previous.series;
          entry.source=previous.source;
        }
      }
    }
    check.source=entry.source;
    if(entry.series) pool.push(...entry.series);
    else check.failed=true;
  }
  return pool;
}

async function acquire(lab,q,driver,at,read) {
  const pool=await direct(lab,q.document.drivers.flatMap(d=>officialSources(d.name,at)),q.reads,at,read);
  try {
    if(!lab.registry || at-lab.registry.at>=day) lab.registry=await directory(read);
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
      if(queried.size>=(pool.length?1:3)) break;
      if(queried.has(item.provider)) continue;
      queried.add(item.provider);
      const p=producer(lab,item),key=p.code+'/'+item.dataset;
      p.requests++;lab.attempts[key]=(lab.attempts[key]??0)+1;
      const check={provider:p.code,dataset:item.dataset,term:driver.name,search:search.source};
      q.reads.push(check);
      try {
        const reply=await observations(read,item);
        check.source=reply.source;
        if(reply.series.length) p.accepted++;
        pool.push(...reply.series.slice(0,4));
      } catch {check.failed=true;lab.failures++;}
    }
  } catch {lab.failures++;}
  return pool;
}

async function history(q,read) {
  if(q.history) return;
  const e=issuerEvidence(await read(factsUrl(q.cik)),q.cik);
  if(e?.latest.id!==q.filing || e.latest.growth!==q.baseline || e.base!==q.base) throw Error('changed-report');
  q.history=e.history;
  q.historySource=e.source;
  q.historyAt=e.received;
}

export function comparisons(s,q) {
  const sic=q.document.sic;
  const peers=[];
  for(const r of s.pending) {
    if(r.cik===q.cik) continue;
    const lead=q.document.links.find(l=>['supplier','customer','competition'].includes(l.name) &&
      identifiesIssuer(r,l.quote));
    const match=/^\d{4}$/u.test(sic) && sic!=='0000' && sic===(r.document?.sic??r.industryCode);
    if(lead||match) peers.push({r,reason:lead?'Identified in '+lead.name+' passage':'Industry control '+sic,lead,
      broad:/\b(?:nec|not elsewhere classified|miscellaneous|other services)\b/iu.test(q.document.industry??'')||sic.endsWith('9')});
  }
  return peers.sort((a,b)=>Number(!!b.lead)-Number(!!a.lead)||a.r.cik-b.r.cik);
}

function comparison(s,q) {
  return comparisons(s,q)[0];
}

async function investigate(s,q,at,read) {
  const lab=s.lab;
  if(!q.document) {
    q.document=await acquireReport(q,read);
    lab.documents++;
    lab.characters+=q.document.characters;
  }
  const d=q.document;
  if(!d.drivers.length) return 'No measurable exposure found';
  await history(q,read);
  const match=comparison(s,q);
  let peer;
  if(match) {
    const {r,reason,lead,broad}=match;
    try {
      await history(r,read);
      peer={cik:r.cik,issuer:r.issuer,reason,history:r.history,source:r.historySource??r.source,
        at:r.historyAt??r.at,passage:lead?.quote,broad};
    } catch {lab.failures++;}
  }
  const priority=h=>(1+h.score+Number(h.passages.length>1)+4*Number(officialSources(h.name,at).length===0))/
    (1+(q.tried?.[h.name]??0)*10);
  const driver=d.drivers.slice().sort((a,b)=>priority(b)-priority(a)||(lab.lookups[a.name]??0)-(lab.lookups[b.name]??0))[0];
  q.tried??={};
  q.tried[driver.name]=(q.tried[driver.name]??0)+1;
  lab.lookups[driver.name]=(lab.lookups[driver.name]??0)+1;
  let last=at;
  const pool=await acquire(lab,q,driver,at,async(...args)=>{
    const page=await read(...args);
    last=Math.max(last,page.at);
    return page;
  });
  const received=Math.max(last,d.received,q.historyAt??0,peer?.at??0,...pool.map(z=>z.at));
  q.screen=screen(s,q,driver,pool,peer,received);
  lab.screened+=q.screen.tested.length;
  if(q.screen.peer?.test) lab.paired++;
  const selected=d.drivers.find(r=>r.name===q.screen.term);
  q.external=registerExposure(lab,q,selected,q.screen,received);
  if(!q.external) {
    q.studyAfter=at+(pool.length?day:3600000);
    return pool.length?'No aligned forecast':'No matching measure';
  }
  lab.registered++;
  return q.external.primary?'Primary comparison registered':'Exploratory comparison';
}
// One later, separately timestamped challenge per issuer forecast. The
// revised run cannot influence the choice of driver, lag or registration.
// Use the same procedure and quarters for both runs. A challenge has no
// execution route and cannot replace a primary or reset its evidence.
async function challenge(s,at,read) {
  const lab=s.lab;
  const candidates=s.pending.filter(q=>q.external && !q.challenge && q.history &&
    at>q.external.at && at<q.market.close && (q.retryArchive??0)<=at && q.document?.drivers.some(d=>historicalSource(d.name)));
  const q=candidates.sort((a,b)=>a.external.at-b.external.at)[0];
  if(!q) return;
  const leads=q.document.drivers.map(d=>historicalSource(d.name)).filter(Boolean);
  const checks=[];
  const pool=await direct(lab,leads,checks,at,read);
  const received=Math.max(at,...pool.map(z=>z.at));
  const log=lab.revisions??={registered:0,scored:0,missing:0,gain:0,recent:[]};
  q.retryArchive=at+day;
  const row={asset:q.asset,at:received,checks,status:'No matching observations'};
  if(pool.length && received<q.market.close) {
    const driver=q.document.drivers[0];
    const study=screen(s,q,driver,pool,null,received);
    const best=study.best;
    row.tested=study.tested.length;
    row.status='No aligned comparison';
    if(best) {
      const z=pool.find(r=>r.series===best.series.series);
      const revised=screen(s,q,driver,[{...z,editions:false,series:z.series+'-revised'}],null,received);
      const matching=revised.tested.find(t=>t.lag===best.lag);
      if(matching) {
        const pairs=q.history.slice(-study.quarters).map(r=>measuredPair(z,r,best.lag));
        const changed=pairs.filter(pair=>pair.some(p=>p.value!==p.revised)).length;
        const flipped=pairs.filter(([a,b])=>(b.value-a.value)*(b.revised-a.revised)<0).length;
        const id=digest([q.id,received,best,matching,pairs]);
        q.challenge={id,at:received,best,matching,pairs,changed,flipped,original:q.external.id};
        Object.assign(row,{id,status:'Awaiting release',key:best.key,label:z.label,lag:best.lag,
          estimate:best.prediction,revised:matching.prediction,original:q.external.value,
          changed,flipped,n:pairs.length,weakest:best.audit.weakest});
        log.registered++;
      }
    }
  }
  log.recent=[...log.recent,row].slice(-10);
}

function scoreChallenge(lab,q,outcome,y) {
  const c=q.challenge;
  if(!c) return;
  const log=lab.revisions;
  const valid=!outcome.invalid && outcome.source && Number.isFinite(y) &&
    outcome.published>c.at && outcome.at>=outcome.published;
  const row=log.recent.find(r=>r.id===c.id);
  if(row) row.status=valid?'Scored':'Missing or late';
  if(!valid) {
    log.missing++;
    return {id:c.id,valid:false};
  }
  const loss=x=>(y-x)**2;
  const historical=loss(c.best.prediction),revised=loss(c.matching.prediction);
  const original=loss(q.external.value);
  const gain=(revised-historical)/(revised+historical+1e-12);
  log.scored++;
  log.gain+=gain;
  // One update per measure and target, even if the primary screened it.
  if(!q.screen?.tested.some(t=>t.key===c.best.key))
    learn(lab,c.best,loss(benchmark(q)),loss);
  return {id:c.id,valid:true,historical,revised,original,gain};
}

function learn(lab,test,baseline,loss) {
  const err=loss(test.prediction);
  const record=lab.learning.find(r=>r.key===test.key)??{key:test.key,n:0,sum:0};
  record.n++;
  record.sum+=(baseline-err)/(baseline+err+1e-12);
  lab.learning=[...lab.learning.filter(r=>r!==record),record].slice(-512);
}

export async function investigateDisclosure(s,at,read) {
  const lab=s.lab??={version:3,learning:[],direct:{},screened:0,paired:0,documents:0,characters:0,failures:0,registered:0,tracks:[],
    producers:[],attempts:{},lookups:{},cache:{},recent:[]};
  if(lab.version<3) {
    // Keep the original prediction and graph on the preceding journal head.
    // Charge an invalid primary once. A later comparison has its own clock.
    for(const old of s.pending.filter(p=>p.document)) {
      old.industryCode=old.document.sic;
      if(old.external && old.external.series.frequency==='monthly' && supportsExposure(old.external.driver)) continue;
      if(old.external) {
        old.withdrawn=resolveExposure(lab,old,{invalid:true,at});
        const row=lab.recent.find(r=>r.id===old.id);
        if(row) {
          row.status='Withdrawn · frequency or passage mismatch';
          delete row.question;
        }
        delete old.external;
      }
      delete old.document;
      old.studyAfter=at;
    }
    Object.assign(lab,{version:3,learning:[],direct:{},screened:0,paired:0});
  }
  if(lab.version<4) {
    // Leave registered comparisons on their original clocks. Re-read
    // uncommitted passages before admitting any new measurement.
    for(const item of s.pending) if(!item.external && item.document) {
      item.industryCode=item.document.sic;
      delete item.document;
      item.studyAfter=at;
    }
    lab.version=4;
  }
  await challenge(s,at,read);
  const q=s.pending.filter(q=>!q.external && q.at<at && at<q.market.close && (q.studyAfter??0)<=at)
    .sort((a,b)=>(a.studyAfter??0)-(b.studyAfter??0)||a.at-b.at)[0];
  if(!q) return;
  q.studyAfter=at+day;
  q.reads=[];
  let status;
  try {delete q.screen;status=await investigate(s,q,at,read);}
  catch(err) {
    lab.failures++;
    status=q.document?'Study inputs unavailable':'Document unavailable';
    q.studyAfter=at+3600000;
  }
  if(!q.document?.drivers.length && q.document) q.studyAfter=q.market.close;
  const d=q.document,t=q.external,v=q.screen;
  lab.recent=[...lab.recent,{at,asset:q.asset,id:q.id,status,source:d?.source,accession:d?.accession,
    characters:d?.characters,industry:d?.industry,links:d?.links.map(l=>l.name),
    drivers:d?.drivers.map(l=>l.name),checks:q.reads,
    term:v?.term,withoutPeer:v?.withoutPeer,competitor:v?.competitor,peer:v?.peer,quarters:v?.quarters,rejected:v?.rejected,tested:v?.tested.length,
    measure:v?.best && {key:v.best.key,unit:t?.series.unit,lag:v.best.lag,skill:v.best.skill,audit:v.best.audit,
      vintage:v.vintage,claims:v.best.claims,estimate:t?.value,opposite:t?.alternative,qualified:t?.qualified},
    quote:(t?.driver??d?.drivers.find(r=>r.name===v?.term)??d?.drivers[0]??d?.links[0])?.quote,
    provider:t?.series.name,dataset:t?.series.dataset,label:t?.series.label,dates:v?.best?.dates,
    question:t?.question,registered:t?.at,graph:t?.graph.id}].slice(-8);
}
export function disclosureReport(lab) {
  if(!lab) return;
  const {documents,characters,failures,registered,tracks,recent}=lab;
  return {revisions:lab.revisions,screened:lab.screened,paired:lab.paired,documents,characters,failures,registered,tracks,recent,listed:lab.registry?.list.length??0,
    candidates:lab.producers.length,queried:lab.producers.filter(p=>p.requests).length,
    admitted:lab.producers.filter(p=>p.accepted)};
}
