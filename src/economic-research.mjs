import { createBeliefRecord, reviseBeliefRecord } from '@red-cup-engineering/trading-belief-service';
import { digest } from './experiment.mjs';
import { pairedEvidence } from './validation.mjs';

export const mean=xs=>xs.reduce((sum,v)=>sum+v,0)/xs.length;
const product=(x,term)=>term.reduce((v,k)=>v*x[k],1);
export const estimate=(model,x)=>model.terms.reduce((v,t)=>v+t.weight*product(x,t.keys),0);
export { pairedEvidence };
const explain=term=>(term.weight>0?' + ':' − ')+Math.abs(term.weight).toPrecision(3)+' × '+term.keys.join(' × ');

// Each group is a date or disjoint forecast window. Give every group
// equal mass. Fit a sparse correction to the configured benchmark.
// Extend products that explain residual errors. An unused later block
// checks the whole fitted equation. It never chooses terms or signs.
/** @param {{at:number,rows:{x:Record<string,number>,target:number}[]}[]} groups */
export function develop(groups,drivers) {
  if(groups.length<12) return;
  const keys=Object.keys(groups[0].rows[0].x).sort();
  const cut=Math.floor(groups.length*2/3),fit=groups.slice(0,cut),check=groups.slice(cut);
  const terms=[],tried=new Set();
  let frontier=drivers.map(k=>[k]);
  const training=fit.flatMap(g=>g.rows.map(r=>({...r,w:1/g.rows.length,error:r.target})));
  for(let step=0;step<3;step++) {
    let best;
    for(const term of frontier) {
      const id=term.join('|');
      if(tried.has(id)) continue;
      tried.add(id);
      let cross=0,square=0;
      for(const r of training) {
        const v=product(r.x,term);
        cross+=r.w*v*r.error;
        square+=r.w*v*v;
      }
      if(!(square>1e-10)) continue;
      const weight=cross/(square+0.05*fit.length),gain=cross*weight;
      if(gain>0 && (!best || gain>best.gain)) best={keys:term,weight,gain};
    }
    if(!best) break;
    terms.push(best);
    for(const r of training) r.error-=best.weight*product(r.x,best.keys);
    frontier=terms.flatMap(t=>keys.filter(k=>!t.keys.includes(k)).map(k=>[...t.keys,k].sort()));
    // Reconsider the other main effects against the new residuals.
    for(const k of drivers) if(!terms.some(t=>t.keys.length===1 && t.keys[0]===k)) {
      tried.delete(k);
      frontier.push([k]);
    }
  }
  if(!terms.length) return;
  const gains=check.map(g=>mean(g.rows.map(r=>r.target**2-(r.target-estimate({terms},r.x))**2)));
  return {terms,equation:terms.map(explain).join('').trim(),evaluations:tried.size,
    training:fit.length,through:fit.at(-1).at,check:pairedEvidence(gains,2),testedThrough:check.at(-1).at};
}

export function register({at,subject,model,reason,benchmark,falsifier,days,inputs,parent}) {
  const id=digest(['economic-v1',at,subject,model,inputs,parent]);
  const belief=createBeliefRecord({id,proposition:reason+' Predicted adjustment to '+benchmark+' = '+model.equation+'.',
    affectedEntities:[{kind:'panel',identifier:subject}],direction:'increase',magnitude:Math.sqrt(Math.max(0,model.check.mean)),
    horizon:{amount:days,unit:'days'},confidence:0,falsifier,heldDate:new Date(at).toISOString(),
    dependsOnBeliefIds:parent?[parent]:[]});
  return {id,belief,at,subject,model,inputs,benchmark};
}

/** Finish exactly one frozen forecast with a later price or settlement. */
export function finish(q,{at,source,excess,...result}) {
  if(!(at>q.at && source && (excess===null || Number.isFinite(excess)))) throw Error('invalid-economic-observation');
  const status=excess===null?'incomplete':excess>0?'replicate':'contrary';
  const belief=reviseBeliefRecord({...q.belief,supportingObservations:excess>0?[source]:[],
    contraryObservations:status==='contrary'?[source]:[]},{at:new Date(at).toISOString(),note:status});
  return {...q,belief,status,result:{at,source,excess,...result}};
}

export function economicReport(s) {
  if(!s) return;
  const display=({inputs,controls,entry,...q})=>({...q,inputs,
    ...(entry && {entry:{...entry,marks:undefined}})});
  const groups=new Map();
  for(const q of s.closed) if(q.result.excess!==null) {
    if(!groups.has(q.group)) groups.set(q.group,[]);
    groups.get(q.group).push(q.result.excess);
  }
  const series=[...groups.values()].map(mean);
  return {version:1,authority:'research only',status:s.status,coverage:s.coverage,units:s.units,
    pending:s.pending.map(display),latest:s.closed.slice(-4).map(display),incomplete:s.closed.filter(q=>q.result.excess===null).length,
    evidence:series.length?pairedEvidence(series):null};
}
