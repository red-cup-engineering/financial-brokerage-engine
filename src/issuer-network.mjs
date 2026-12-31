import { issuerNames,tradingLinks,primaryReport } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { factsUrl,directoryOrigin,issuerEvidence,secOrigin } from '@red-cup-engineering/issuer-research-media-service/economic-drivers';
import { reports } from '@red-cup-engineering/issuer-research-media-service/filing-history';
import { transmission,recordMethods,methodReport } from './shock-controls.mjs';
import { relationships } from './mechanisms.mjs';
import { digest } from './experiment.mjs';

const day=86400000;
const doc=(q,archive)=>({id:q.document.source,at:q.document.received,data:archive(q.document.source,'bytes')});
const historyOf=(q,archive)=>q.history??reports({data:archive(q.source),at:q.at},q.cik).slice(-25);
const sourceOf=q=>q.historySource??q.source;
const peerKey=(q,cik)=>q.id+'/'+cik;

async function directory(s,net,at,read,archive) {
  if(net.directory?.expires>at) return archive(net.directory.id);
  if(net.retry>at) return;
  try {
    const packet=s.directory?.listing && s.directory.until>at?
      {data:archive(s.directory.listing),id:s.directory.listing,at:s.directory.until-12*3600000}:
      await read(directoryOrigin+'/files/company_tickers_exchange.json');
    issuerNames(packet.data);
    net.directory={id:packet.id,received:packet.at,expires:packet.at+day};
    return packet.data;
  } catch {net.failures++;net.retry=at+3600000;}
}

function register(net,q,links,filing,received,at) {
  for(const edge of links) {
    if(net.links.some(l=>l.id===q.id && l.cik===edge.cik && l.source===edge.source)) continue;
    const seller=edge.role==='supplier'?edge.cik:q.cik;
    const buyer=seller===edge.cik?q.cik:edge.cik;
    const graph=relationships(q,[['CIK/'+seller,edge.role==='delivery obligation'?'owesDeliveryTo':'reportsSupplyTo','CIK/'+buyer,edge.source]]);
    net.links.push({...edge,id:q.id,asset:q.asset,owner:q.cik,filing,received,listing:net.directory.id,
      graph:graph.id,seller,buyer,attempts:0,requested:at,due:at});
  }
}

function olderAnnual(q,archive) {
  const directory={id:q.document.directory,at:q.document.received,data:archive(q.document.directory)};
  const rows=directory.data.filings.recent;
  const i=rows.form.findIndex((form,i)=>form==='10-K' && Date.parse(rows.reportDate[i])<q.end &&
    q.end-Date.parse(rows.reportDate[i])<=380*day);
  if(i<0) return;
  const filing=rows.reportDate[i]+'/'+rows.accessionNumber[i];
  const report=primaryReport({filing,cik:q.cik,end:Date.parse(rows.reportDate[i]),at:directory.at},directory);
  return {filing,url:report.url};
}

async function corroborate(edge,at,read,names) {
  const page=await read(factsUrl(edge.cik));
  const issuer=issuerEvidence(page,edge.cik);
  if(!issuer) throw Error('missing-counterparty-history');
  const dir=await read(secOrigin+'/submissions/CIK'+String(edge.cik).padStart(10,'0')+'.json');
  const {id:filing,at:end}=issuer.latest;
  const report=primaryReport({cik:edge.cik,filing,end,at:dir.at},dir);
  const full=await read(report.url,'bytes');
  if(full.id===edge.source || full.at<=edge.received || full.at<at) throw Error('duplicate-report');
  const opposite=edge.role==='supplier'?'customer':'supplier';
  const links=tradingLinks(full,edge.cik,names);
  const reciprocal=links.find(l=>l.cik===edge.owner && l.role===opposite);
  return {cik:edge.cik,source:page.id,directory:dir.id,document:full.id,at:full.at,filing,
    history:issuer.history,reciprocal,status:reciprocal?'Both issuers report the relationship':'One issuer reports the relationship'};
}

function study(net,q,peer,edge,controls,archive,at) {
  if(net.trials.some(t=>t.id===q.id && (!edge||t.edge))) return;
  const history=historyOf(q,archive);
  if(history.at(-1)?.id!==q.filing || history.at(-1).growth!==q.baseline) return;
  const test=transmission({cik:q.cik,history},peer,controls,at);
  if(!test) return;
  const family=edge?'Named':'Industry';
  const binary=q.market.strike!=null;
  // Apply the five earlier forecast errors to the new threshold.
  // Add one observation to each side. This is a proposal whose
  // calibration must be measured against subsequent payouts.
  const forecast=(name,y)=>binary?(1+test.audit.filter(r=>
    (1+q.baseline+y+r.response-r.predictions[name])*q.base>q.market.strike).length)/7:q.baseline+y;
  const forecasts=Object.fromEntries(Object.entries(test.future.predictions)
    .map(([name,y])=>[family+' / '+name,forecast(name,y)]));
  for(const [i,h] of q.rivals.entries()) {
    const value=binary?h.probability:h.sales/q.base-1;
    if(Number.isFinite(value)) forecasts[family+(i?' / original rival':' / original leader')]=value;
  }
  const evidence=controls.map(c=>[c.cik,c.source]);
  const trial={id:q.id,asset:q.asset,cik:q.cik,peer:peer.cik,symbol:peer.symbol,at,source:sourceOf(q),
    peerSource:peer.source,evidence,edge:edge?.source,test,forecasts,family};
  trial.key=digest([q.id,at,peer.source,evidence,forecasts]);
  net.trials.push(trial);
  return trial;
}

// Scan complete originals once. One earlier annual or opposite-side
// disclosure can be acquired per tick. The queue survives failed reads.
export async function investigateNetwork(s,at,read,archive) {
  const net=s.network??={version:1,scanned:[],links:[],trials:[],recent:[],annual:[],methods:{},scored:0,missing:0,failures:0};
  const data=await directory(s,net,at,read,archive);
  if(!data) return;
  const names=issuerNames(data);
  const decision=Math.max(net.directory.received,at);
  const pending=s.pending.filter(q=>q.document?.directory && q.document.received<at && q.market.close>at);
  const eligible=pending.filter(q=>!net.scanned.includes(q.id));
  for(const q of eligible.slice(0,32)) {
    const page=doc(q,archive);
    const links=tradingLinks(page,q.cik,names);
    register(net,q,links,q.filing,page.at,decision);
    net.scanned.push(q.id);
    if(!links.length && q.document.links.some(l=>['supplier','customer'].includes(l.name))) {
      let annual;
      try {annual=olderAnnual(q,archive);} catch {net.failures++;}
      if(annual) net.annual.push({id:q.id,...annual,at,due:at,attempts:0});
    }
  }
  net.scanned=net.scanned.slice(-512);
  const active=new Map(pending.map(q=>[q.id,q]));
  net.annual=net.annual.filter(a=>active.has(a.id));
  net.links=net.links.filter(e=>active.has(e.id));
  net.links.sort((a,b)=>Number(b.role==='delivery obligation')-Number(a.role==='delivery obligation'));
  const due=net.links.find(e=>!e.witness && e.requested<at && e.due<=at && e.attempts<3);
  const annual=net.annual.find(a=>a.at<at && !a.source && a.due<=at && a.attempts<3);
  const work=due??annual;
  if(work) {
    work.attempts++;
    try {
      if(due) due.witness=await corroborate(due,at,read,names);
      else {
        const page=await read(annual.url,'bytes');
        const q=active.get(annual.id);
        if(page.at<=annual.at || page.id===q.document.source) throw Error('duplicate-report');
        register(net,q,tradingLinks(page,q.cik,names),annual.filing,page.at,page.at);
        annual.source=page.id;
      }
    } catch {work.due=at+3600000;net.failures++;}
  }
  const candidates=pending.filter(q=>net.scanned.includes(q.id) && !net.trials.some(t=>t.id===q.id && (t.edge || !net.links.some(l=>l.id===q.id))));
  const cases=candidates.flatMap(q=>{
    const edge=net.links.find(e=>e.id===q.id && e.witness)??net.links.find(e=>e.id===q.id);
    if(edge) return edge.witness?[{q,edge,peer:{...edge.witness,symbol:edge.symbol}}]:[];
    const other=pending.find(r=>r.cik!==q.cik && r.document.sic===q.document.sic &&
      /^\d{4}$/u.test(q.document.sic) && q.document.sic!=='0000' && r.history?.length>=16);
    if(!other) return [];
    return [{q,peer:{cik:other.cik,history:other.history,symbol:other.market.ticker,source:sourceOf(other)}}];
  }).sort((a,b)=>Number(Boolean(b.edge))-Number(Boolean(a.edge))||(a.q.networkAt??0)-(b.q.networkAt??0));
  for(const {q,edge,peer} of cases.slice(0,3)) {
    const registered=Math.max(decision,peer.at??at);
    if(registered>=q.market.close) continue;
    const controls=pending.filter(r=>r.history?.length>=16 && r.cik!==q.cik && r.cik!==peer.cik)
      .sort((a,b)=>Number(b.document.sic?.slice(0,2)===q.document.sic?.slice(0,2))-
        Number(a.document.sic?.slice(0,2)===q.document.sic?.slice(0,2))||a.cik-b.cik)
      .slice(0,16).map(r=>({cik:r.cik,history:r.history,source:sourceOf(r)}));
    study(net,q,peer,edge,controls,archive,registered);
    q.networkAt=registered;
  }
}

export function resolveNetwork(net,q,outcome) {
  if(!net) return;
  for(const trial of net.trials.filter(t=>t.id===q.id)) {
    recordMethods(net,trial,q,outcome);
    net.trials.splice(net.trials.indexOf(trial),1);
    net.recent=[...net.recent,trial].slice(-32);
  }
}
export function networkReport(net) {
  if(!net) return;
  return {scanned:net.scanned.length,annual:net.annual.filter(a=>a.source).length,failures:net.failures,
    scored:net.scored,missing:net.missing,methods:methodReport(net),registered:net.trials.length,
    links:net.links.slice(-10).map(e=>({asset:e.asset,symbol:e.symbol,role:e.role,quote:e.quote,
      status:e.witness?.status??(e.attempts>=3?'Counterparty unavailable':'Checking counterparty')})),
    trials:net.trials.toSorted((a,b)=>Number(!!b.edge)-Number(!!a.edge)||b.at-a.at).slice(0,12)
      .map(t=>({asset:t.asset,symbol:t.symbol,family:t.family,losses:t.test.losses,verdict:t.test.verdict}))};
}
