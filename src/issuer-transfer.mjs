import { priority as returnPriority } from './method-book.mjs';
import { inferRegressionTree,predictRegressionTree } from '@red-cup-engineering/computer-inference-engine/regression-tree';
import { statementPanel } from '@red-cup-engineering/issuer-research-media-service/filing-history';
import { primaryReport,readNarrative,causalPassages,reportedEffect } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { comparisons } from './disclosure-study.mjs';
import { relationships } from './mechanisms.mjs';
import { proposeTransfer } from './issuer-inference.mjs';
import { digest,unit } from './experiment.mjs';
import { observePolicies,settlePolicies } from './issuer-policies.mjs';

const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
const day=86400000;
const sign=h=>h.effect==='faster growth'?1:-1;
const measured=(panel,tag)=>panel.fields.find(f=>f.tag===tag).values;
const release=e=>e.available+day;
function predict(panel,tag,at,x,subject) {
  const values=measured(panel,tag);
  const rows=panel.events.slice(1).flatMap((event,i)=>release(event)<at?
    [{x:[values[i]],y:event.growth-panel.events[i].growth}]:[]);
  if(rows.length<8) return;
  const result=inferRegressionTree({request:tag,subject,rows,depth:1,minimum:3,observedAt:new Date(at).toISOString()});
  const tree=JSON.parse(result.message.content).tree;
  return {id:result.id,n:rows.length,y:predictRegressionTree(tree,[x]),slope:Math.sign(tree.above-tree.below)||0};
}

// Historical diagnostics only. Freeze the field and direction before
// comparing outcomes. No target label ever enters the transferred fit.
export function transferTest(train,target,h,at) {
  const tag=h.driver,values=measured(target,tag);
  const folds=[];
  for(const i of [12,13,14,15,16,17]) {
    const origin=target.events[i],next=target.events[i+1];
    const cutoff=next?release(origin):at;
    if(release(origin)>at || next && release(next)>at) return;
    const a=predict(train,tag,cutoff,values[i],'peer');
    const local=predict(target,tag,cutoff,values[i],'local');
    if(!a||!local) return;
    // Direction is part of the proposed hypothesis. An unconstrained
    // opposite slope cannot rescue its historical or prospective score.
    if(a.slope!==sign(h)) a.y=0;
    const rival=h.alternative==='firm specific'?local.y:-a.y;
    folds.push({filing:origin.id,cutoff,x:values[i],a,local,rival,actual:next?next.growth-origin.growth:undefined});
  }
  const future=folds.pop();
  const error=f=>mean(folds.map(r=>(r.actual-f(r))**2));
  const loss=error(r=>r.a.y),control=Math.min(error(()=>0),error(r=>r.rival),error(r=>r.local.y));
  const reasons=[];
  if(future.a.slope!==sign(h)) reasons.push('Direction fails in source');
  if(loss>=control) reasons.push('Fails to beat persistence and rivals');
  if(folds.filter(r=>Math.abs(r.a.y-r.actual)<Math.abs(r.rival-r.actual)).length<3) reasons.push('Few quarterly wins');
  return {folds,future,loss,control,reasons};
}

export function decisionGap(q) {
  // Value of resolving disagreement per dollar at risk, in basis points.
  // These are research estimates, never order limits. Use the original
  // paired models because the new study has no outcome at selection time.
  const binary=q.market.strike!=null,yes=q.side==='yes';
  const ask=yes?q.market.ask:unit-q.market.bid;
  const margins=q.rivals.map(h=>(binary?(yes?h.probability:1-h.probability)*unit:
    q.market.reference*unit*(1+h.forecast/(1+q.baseline)))-ask-q.cost-q.budget.reserve);
  const opposite=Math.sign(margins[0])!==Math.sign(margins[1]);
  const potential=ask>0?Math.min(10000,10000*Math.abs(margins[0]-margins[1])/ask):0;
  return {margins,opposite,potential};
}

function priority(q,r,lab) {
  const {margins,opposite,potential}=decisionGap(q);
  const memory=lab.skills.find(x=>x.sic===q.document.sic);
  const probability=((memory?.wins??0)+1)/((memory?.n??0)+2);
  const effort=1+lab.recent.filter(t=>t.peer===r.cik||t.cik===q.cik).length;
  return {margins,opposite,probability,potential,effort,score:potential*probability*(opposite?1:0.1)/effort};
}

function shortlist(s,lab,at) {
  const rows=[];
  for(const q of s.pending) {
    if(!q.document?.directory || q.document.received>=at || q.market.close<=at || lab.open.some(t=>t.id===q.id)) continue;
    for(const {r,lead,reason,broad} of comparisons(s,q)) {
      if(!r.document?.source || r.document.received>=at || Math.abs(q.end-r.end)>120*day) continue;
      const key=digest([q.cik,q.filing,r.cik,r.filing]);
      if(lab.tried.includes(key)) continue;
      const links=r.document.links.flatMap(left=>{
        const right=q.document.links.find(x=>x.name===left.name);
        return right?[{name:left.name,left:{...left},right:{...right}}]:[];
      }).sort((a,b)=>b.left.score+b.right.score-a.left.score-a.right.score).slice(0,3);
      if(!links.length) continue;
      const value=priority(q,r,lab);
      const family=lead?'Named':'Industry';
      const experience=s.network?.methods[family+' / linked']?.quarters??[];
      const weight=experience.reduce((sum,g)=>sum+g.sum/g.n,0)/(experience.length+8);
      // Keep exploring both methods. Only forward outcomes influence the queue.
      value.returnWeight=returnPriority(s.network?.returns,family);
      value.methodWeight=(1+weight)*value.returnWeight;
      value.score*=value.methodWeight*(lead?2:1);
      if(Number.isFinite(value.score)) rows.push({key,q,r,links,reason,lead,broad,value,from:r.market.ticker,to:q.market.ticker});
    }
  }
  return rows.sort((a,b)=>b.value.score-a.value.score||a.key.localeCompare(b.key));
}
export function panel(q,archive) {
  const data=archive(q.source);
  const p=statementPanel({at:q.at,data},q.cik,q.filing);
  if(p?.events.length===18 && p.events.at(-1).growth===q.baseline) return p;
}

function measurements(a,b,links,pair,archive) {
  const text=links.map(l=>l.left.quote+' '+l.right.quote).join(' ').toLowerCase();
  const common=a.fields.filter(f=>b.fields.some(g=>g.tag===f.tag&&g.kind===f.kind) &&
    !/Other|Tax|Accumulated|Noncontrolling|RetainedEarnings|Liabilities$|Stockholders|PerShare|Comprehensive|Goodwill|NetIncome|ProfitLoss|TreasuryStock/u.test(f.tag));
  const matches=f=>f.tag.replace(/([a-z])([A-Z])/gu,'$1 $2').toLowerCase().split(' ')
    .filter(w=>w.length>=5 && w!=='current' && text.includes(w.replace(/s$/u,''))).length;
  const hits=[pair.r,pair.q].map(q=>causalPassages({id:q.document.source,at:q.document.received,
    data:archive(q.document.source,'bytes')},common));
  const sorted=common.map(f=>({...f,passage:hits[0].get(f.tag)??hits[1].get(f.tag)}))
    .sort((f,g)=>Number(!!g.passage)-Number(!!f.passage)||matches(g)-matches(f)||f.tag.length-g.tag.length);
  // Cap the prompt. If a causal clause exists, require a witnessed
  // driver. Otherwise allow exploration but veto the screened position.
  return sorted[0]?.passage?sorted.filter(f=>f.passage).slice(0,3):sorted.slice(0,10);
}

async function challenge(t,read,archive,at) {
  const w=t.witness;
  w.attempts++;
  try {
    const d={id:t.directory,at:t.at,data:archive(t.directory)};
    const report=primaryReport({cik:t.cik,filing:w.filing,end:Date.parse(w.filing.split('/')[0]),at:t.at},d);
    const page=await read(report.url,'bytes');
    if(page.at<at||page.at<=t.at||[t.left.source,t.right.source].includes(page.id)) throw Error('duplicate-report');
    const link=readNarrative(page).links.find(l=>l.name===t.choice.exposure);
    const cause=causalPassages(page,[t.driver]).get(t.driver.tag);
    const effect=cause && ['Sales','Revenue','Revenues'].map(tag=>reportedEffect(cause,{tag,label:tag})).find(r=>r.linked);
    const direction=effect?.linked && !effect.accounting?effect.sign:0;
    const verdict=direction===-sign(t.choice)?'Contrary direction':direction?'Consistent direction':
      link?'Exposure mentioned, direction unresolved':'No corroboration';
    Object.assign(w,{source:page.id,at:page.at,link,cause,verdict});
    if(direction===-sign(t.choice)) t.test.reasons.push(verdict);
  } catch {
    w.due=at+3600000;
    if(w.attempts>=3) w.verdict='Unavailable';
  }
}

export async function transferOptions(s,at,read,archive) {
  if(!read.infer) return [];
  const lab=s.transfers??={tried:[],open:[],recent:[],skills:[],attempts:0,proposed:0,scored:0};
  const due=lab.open.find(t=>!t.witness.verdict && t.witness.due<=at && t.at<at);
  if(due) await challenge(due,read,archive,at);
  if(lab.retry>at) return [];
  const queue=shortlist(s,lab,at);
  lab.queue=queue.length;
  return queue;
}

export async function tryTransfer(lab,pair,at,infer,archive) {
  const {q,r,from,to,key,value,links,reason,lead,broad}=pair;
  const train=panel(r,archive),target=panel(q,archive);
  const fields=train&&target?measurements(train,target,links,pair,archive):[];
  if(!fields.length) {lab.tried=[...lab.tried,key].slice(-2048);return 'No comparable fields';}
  const proposal=await proposeTransfer(pair,fields,at,infer);
  lab.attempts++;
  lab.last={from,to,...proposal};
  if(proposal.status==='Model unavailable') {lab.retry=at+3600000;return proposal.status;}
  lab.tried=[...lab.tried,key].slice(-2048);
  if(proposal.received<at || proposal.received>=q.market.close) return 'Outside observation window';
  if(proposal.status!=='Proposed') return proposal.status;
  const {choice,received}=proposal;
  const test=transferTest(train,target,choice,received);
  if(!test) {lab.last.status='Insufficient aligned history';return lab.last.status;}
  const {left,right}=links.find(l=>l.name===choice.exposure);
  left.source=r.document.source;right.source=q.document.source;
  const {tag,kind,label,passage}=fields.find(f=>f.tag===choice.driver);
  if(!passage) test.reasons.push('Driver lacks causal passage');
  const period=test.folds.slice(0,-1).sort((a,b)=>Math.abs(b.a.y-b.rival)-Math.abs(a.a.y-a.rival))[0];
  const filing=target.events[target.events.findIndex(e=>e.id===period.filing)+1].id;
  const edges=[[r,left],[q,right]].flatMap(([issuer,passage])=>[
    ['CIK/'+issuer.cik,'exposed','Exposure/'+choice.exposure,passage.source],
    ['CIK/'+issuer.cik,'reports','Concept/'+tag,issuer.source]]);
  if(lead) edges.push(['CIK/'+q.cik,'mentions','CIK/'+r.cik,lead.source]);
  edges.push(['Model/'+proposal.result,'tests','Concept/'+tag,proposal.source]);
  const graph=relationships(q,edges);
  const study={id:q.id,key,asset:q.asset,from,to,cik:q.cik,peer:r.cik,at:received,sic:q.document.sic,
    peerFiling:r.filing,filing:q.filing,directory:q.document.directory,reason,broad,lead,value,
    left,right,choice,proposal,passage,driver:{tag,kind,label},graph:{id:graph.id,edges},test,
    witness:{filing,due:received,attempts:0}};
  lab.open.push(study);
  lab.proposed++;
  return 'Registered';
}

export function finishTransfer(s,q,outcome) {
  const lab=s.transfers;
  const t=lab?.open.find(t=>t.id===q.id);
  if(!t) return;
  const f=t.test.future;
  if(!outcome.invalid && outcome.published>t.at && outcome.published<=outcome.at && outcome.source) {
    const binary=q.market.strike!=null;
    const actual=binary?outcome.yes:outcome.sales/q.base-1-q.baseline;
    const error=y=>(actual-(binary?Number((1+q.baseline+y)*q.base>q.market.strike):y))**2;
    const loss=error(f.a.y),control=Math.min(error(0),error(f.rival),error(f.local.y));
    t.result={loss,control,actual,source:outcome.source,at:outcome.at,won:loss<control};
    let skill=lab.skills.find(x=>x.sic===t.sic);
    if(!skill) lab.skills.push(skill={sic:t.sic,n:0,wins:0});
    skill.n++;skill.wins+=Number(t.result.won);
    lab.scored++;
  } else t.result={incomplete:true};
  settlePolicies(lab,t,outcome);
  lab.open.splice(lab.open.indexOf(t),1);
  lab.recent=[...lab.recent,t].slice(-64);
}

export function transferReport(lab) {
  if(!lab) return;
  const {queue,attempts,proposed,scored,last,policies}=lab;
  return {queue,attempts,proposed,scored,last,policies,
    recent:[...lab.recent.slice(-3),...lab.open.slice(-5)].map(t=>({
      from:t.from,to:t.to,reason:t.reason,choice:t.choice,reasons:t.test.reasons,
      loss:t.test.loss,control:t.test.control,verdict:t.witness.verdict,filing:t.witness.filing,
      mechanism:t.passage?.quote,statement:t.left.quote,target:t.right.quote,value:t.value,result:t.result,policy:t.policy?.status
    }))};
}
export {observePolicies};
