import { inspectTransmission,primaryReport,reportedEffect } from '@red-cup-engineering/issuer-research-media-service/primary-document';
import { statementPanel } from '@red-cup-engineering/issuer-research-media-service/filing-history';
import { reviseBeliefRecord } from '@red-cup-engineering/trading-belief-service';
import { digest,fit } from './experiment.mjs';
import { mean } from './economic-research.mjs';

const train=[0,1,2,3,4,5,6,7];
export const audit=[13,14,15];
const loss=(a,b)=>(a-b)**2;
const scale=xs=>Math.sqrt(mean(train.map(i=>xs[i]**2)))||1;

export function model(columns,target) {
  const units=columns.map(scale);
  const row=i=>[1,...columns.map((c,j)=>c[i]/units[j])];
  const beta=fit(train.map(i=>({x:row(i),target:target[i],prior:0})),units.length+1);
  const predict=x=>beta[0]+x.reduce((s,v,i)=>s+beta[i+1]*v/units[i],0);
  return {beta,units,predict,at:i=>predict(columns.map(c=>c[i]))};
}

// Estimate the incremental contribution of X after conditioning on the
// rival driver. A stale X is a timing placebo, not an independent sample.
function diagnose(t,b,rival,panel) {
  const values=d=>panel.fields.find(f=>f.tag===d.tag).values;
  const x=values(b.driver),z=values(rival.driver),m=values(t.measure),y=m.slice(1);
  const base=model([m,z],y),joint=model([m,z,x],y);
  const rows=audit.map(i=>{
    const cost=prediction=>loss(y[i],prediction);
    return {id:panel.events[i+1].id,rival:cost(base.at(i)),joint:cost(joint.at(i)),
      stale:cost(joint.predict([m[i],z[i],x[i-1]]))};
  });
  const gain=rs=>mean(rs.map(r=>r.rival-r.joint));
  const incremental=gain(rows),placebo=mean(rows.map(r=>r.stale-r.joint));
  const weakest=Math.min(...rows.map((_,i)=>gain(rows.filter((_,j)=>i!==j))));
  const original=reportedEffect(b.passage,t.measure);
  const reasons=[];
  if(original.accounting) reasons.push('Valuation or accounting convention');
  if(!original.linked) reasons.push('Passage does not name the predicted effect');
  if(original.denied || original.sign===-Math.sign(b.equation.beta[2])) reasons.push('Direction conflicts with the passage');
  if(b.audit.some(v=>v<=0)) reasons.push('Lost a reserved forecast comparison');
  if(incremental<=0) reasons.push('No improvement over the rival alone');
  if(weakest<=0) reasons.push('Fails when a quarter is omitted');
  if(placebo<=0) reasons.push('Older data predict as well');
  return {key:b.key,original,reasons,rows,incremental,weakest,placebo};
}

// Each decision is logged before a new fetch on a subsequent tick. An
// unsuccessful request is retried with the same accession and question.
function request(t,index,at) {
  const filing=t.periods[index];
  return {id:digest([t.id,filing]),filing,at,due:at,attempts:0,
    question:'Does a separate filing attribute a change in '+t.measure.label+' to '+
      t.branches.map(b=>b.driver.label).join(' or ')+', or contradict that direction?'};
}

export function planReview(t,q,at,archive) {
  const directory=q?.document?.directory;
  if(!directory || !q.document.source || t.branches.some(b=>b.passage.source!==q.document.source)) return;
  const panel=statementPanel({at:t.at,data:archive(t.source)},t.cik,t.filing,t.branches.map(b=>b.driver.tag).concat(t.measure.tag));
  if(!panel || panel.fields.length!==3 || panel.events.length!==18) return;
  const checks=t.branches.map((b,i)=>diagnose(t,b,t.branches[1-i],panel));
  // Choose the second witness without looking at its text or its actual
  // outcome. Ask for the report following the largest model disagreement.
  const values=d=>panel.fields.find(f=>f.tag===d.tag).values;
  const candidates=[9,10,11,13,14,15].map(i=>{
    const predictions=t.branches.map(b=>{
      const {beta,units}=b.equation;
      return beta[0]+beta[1]*values(t.measure)[i]/units[0]+beta[2]*values(b.driver)[i]/units[1];
    });
    return {index:i+1,predictions,gap:Math.abs(predictions[0]-predictions[1])};
  });
  const disagreement=candidates.sort((a,b)=>b.gap-a.gap)[0];
  return {at,directory,checks,disagreement,received:[],request:request(t,13,at),status:'Seeking same quarter one year earlier'};
}

function conclude(lab,t,at) {
  const review=t.review;
  const memory=lab.challenges??=[];
  for(const [i,c] of review.checks.entries()) {
    const evidence=review.received.map(r=>r.hits[i]).filter(Boolean);
    const adverse=evidence.find(h=>h.contrary);
    const support=evidence.find(h=>h.supports);
    c.verdict=adverse?'Contrary disclosure':c.reasons.length?'Failed controls':support?'Awaiting prospective test':'Unconfirmed';
    const b=t.branches[i],h=adverse??support;
    if(h) {
      const field=adverse?'contraryObservations':'supportingObservations';
      b.belief=reviseBeliefRecord({...b.belief,[field]:[...new Set([...(b.belief[field]??[]),h.passage.source])]},
        {at:new Date(at).toISOString(),note:c.verdict});
    }
    // Missing evidence never supplies a negative label.
    if(adverse || c.reasons.length) memory.push({key:c.key,trial:t.id,at,reason:c.verdict});
  }
  lab.challenges=memory.slice(-512);
  review.completed=at;
  review.status=review.checks.some(c=>c.verdict==='Contrary disclosure')?'Contrary disclosure':
    review.checks.every(c=>c.reasons.length)?'Both failed controls':
    review.checks.some(c=>c.verdict==='Awaiting prospective test')?'Waiting for new filings':'Insufficient corroboration';
  delete review.request;
}

async function collect(lab,t,at,read,archive) {
  const review=t.review,r=review.request;
  r.attempts++;
  let page,report;
  try {
    const directory={id:review.directory,at:t.at,data:archive(review.directory)};
    report=primaryReport({filing:r.filing,cik:t.cik,end:Date.parse(r.filing.split('/')[0]),at:t.at},directory);
    page=await read(report.url,'bytes');
    if(!(page.at>r.at && page.at>=at && page.at>=report.published) ||
        t.branches.some(b=>b.passage.source===page.id) || review.received.some(d=>d.source===page.id)) throw Error('invalid-witness');
    const hits=t.branches.map(b=>inspectTransmission(page,b,t.measure)??null);
    review.received.push({id:r.id,filing:r.filing,source:page.id,requested:r.at,at:page.at,published:report.published,hits});
  } catch {
    lab.failures++;
    if(r.attempts<3) {
      r.due=at+3600000*r.attempts;
      review.status='Retrying missing report';
      return;
    }
    review.missing=r.filing;
  }
  const when=page?.at??at;
  // Lack of a link calls for another period. Contrary evidence is
  // retained even if a second report supports the competing explanation.
  if(r.filing===t.periods[13] && !review.received[0]?.hits.every(h=>h?.supports || h?.contrary)) {
    review.request=request(t,review.disagreement.index,when);
    review.status='Checking the quarter of greatest disagreement';
  } else conclude(lab,t,when);
}

export async function reviewPaths(s,at,read,archive) {
  const lab=s.paths;
  const due=lab.pending.filter(t=>t.review?.request?.due<=at && t.review.request.at<at)
    .sort((a,b)=>a.review.request.at-b.review.request.at)[0];
  if(due) await collect(lab,due,at,read,archive);
  const candidates=lab.pending.filter(t=>!t.review && t.at<=at)
    .sort((a,b)=>Number(b.branches.every(v=>v.audit.some(x=>x<=0)))-Number(a.branches.every(v=>v.audit.some(x=>x<=0))) || a.at-b.at);
  for(const t of candidates) {
    const q=s.pending.find(q=>q.pathStudy?.id===t.id);
    if(!q?.document?.directory) continue;
    t.review=planReview(t,q,at,archive);
    if(t.review) break;
  }
}

// A single non-overlapping sequence per configuration tests the search
// policy, including all its selection choices. Do not promote individual
// tags based on this statistic. Missing outcomes count against the policy.
export function enroll(lab,t) {
  const track=lab.policy??={n:0,missing:0,wealth:1,threshold:40};
  if(track.open || t.at<=(track.closed??0)) return;
  const chosen=t.branches[0].selection[0]+t.branches[0].selection[1]>=
    t.branches[1].selection[0]+t.branches[1].selection[1]?0:1;
  track.open=t.id;
  t.primary={chosen,at:t.at};
}

export function evaluatePolicy(lab,t) {
  if(!t.primary) return;
  const track=lab.policy;
  if(track.open!==t.id) throw Error('policy-trial-mismatch');
  const valid=t.stage==='Scored';
  const b=t.branches[t.primary.chosen];
  const gain=valid?Math.min(b.firstGain,(t.change**2-loss(t.change,b.salesChange))/
    (t.change**2+loss(t.change,b.salesChange)+1e-12)):-1;
  track.wealth*=1+gain/2;
  track.n++;
  if(!valid) track.missing++;
  track.closed=t.closed;
  t.primary.gain=gain;
  delete track.open;
}
