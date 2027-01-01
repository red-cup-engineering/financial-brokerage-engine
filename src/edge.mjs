import {unit} from './experiment.mjs';

// Predict the change from the decision midpoint to a later midpoint,
// never the value of a physical observation in dollars. All moves and
// trading hurdles below are basis points of the same simulated capital.
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const quote=r=>r.sides.buy??r.sides.yes;
const gross=q=>Number.isFinite(q?.before) && Number.isFinite(q.remaining)?q.before+q.remaining:null;
const priced=q=>q?.filled && !q.reason && gross(q)!==null;
const direction=side=>side==='no'?-1:1;

export function diagnosis(history) {
  if(history.length<6) return 'Collect matched prices';
  const quotes=history.map(quote),good=quotes.filter(priced);
  if(good.length<.8*quotes.length) return 'Unreliable depth';
  if(good.every(q=>!q.remaining && !q.before)) return 'No repricing';
  if(mean(good.map(q=>q.wait-q.net))>0) return 'Waiting wins';
  if(mean(good.map(q=>Math.abs(q.remaining)))<mean(good.map(q=>gross(q)-q.stress))) return 'Costs dominate';
  return 'Unstable direction';
}

// Generate interactions from measured failure modes. A different
// explanation changes which predictors are fitted on the *next* prefix.
function feature(values,field,method) {
  const x=values[field];
  if(!Number.isFinite(x)) return;
  if(method==='reversal') return -Math.abs(x)*values.repricedBp;
  if(method==='friction') return x/(1+values.hurdleBp);
  if(method==='persistence') return x/(1+values.ageSeconds);
  if(method==='extremes') return x*Math.abs(x);
  return x;
}

function fit(train,exits,reason) {
  const methods=['linear',reason==='Waiting wins'?'reversal':
    reason==='Unreliable depth' || reason==='Costs dominate'?'friction':
      reason==='No repricing'?'persistence':'extremes'];
  const fields=[...new Set(train.flatMap(r=>Object.keys(r.values)))].sort();
  let best,tried=0;
  for(const [index,hold] of exits.entries()) {
    const rows=train.map(r=>({values:r.values,q:quote(r.horizons[index])})).filter(r=>priced(r.q));
    if(rows.length<8 || rows.length<train.length*.8) continue;
    const friction=mean(rows.map(({q})=>gross(q)-q.stress));
    for(const field of fields) for(const method of methods) {
      const data=[];
      for(const {values,q} of rows) {
        const x=feature(values,field,method);
        if(Number.isFinite(x)) data.push([x,gross(q)]);
      }
      if(data.length<8 || data.length<.8*rows.length) continue;
      const center=mean(data.map(d=>d[0])),intercept=mean(data.map(d=>d[1]));
      let xx=0,xy=0,yy=0;
      for(const [x,y] of data) {
        xx+=(x-center)**2;xy+=(x-center)*(y-intercept);yy+=(y-intercept)**2;
      }
      if(!(xx>0 && yy>0)) continue;
      tried++;
      const slope=xy/xx,skill=xy*xy/(xx*yy)*data.length/train.length;
      if(!best || skill>best.skill) best={field,method,index,hold,slope,center,intercept,friction,
        skill,fit:data.length,error:Math.sqrt(Math.max(0,yy-slope*xy)/data.length)};
    }
  }
  return {best,tried};
}

function predict(model,values) {
  const x=feature(values,model.field,model.method);
  if(Number.isFinite(x)) return model.intercept+model.slope*(x-model.center);
}

// Select once on an earlier prefix. A failed winner cannot be replaced
// using the same reserved outcomes. All controls, including missed fills,
// enter the economic comparison. Only future decisions count as returns.
export function edgeStudy(history,signal,target,prior) {
  const {feed,received}=signal,{exits,binary}=target;
  const rows=history.filter(r=>r.feed===feed && r.received<received &&
    r.horizons?.length===exits.length && r.horizons.every((h,i)=>h.hold===exits[i]))
    .sort((a,b)=>a.received-b.received);
  const count=rows.length,cut=Math.floor(count*2/3);
  if(count<12) return {count,reason:diagnosis(rows),status:'Collecting observations'};
  const later=rows.slice(cut);
  const train=rows.slice(0,cut).filter(r=>r.received+exits.at(-1)+7500<later[0].received);
  const reason=diagnosis(train);
  const {best,tried}=fit(train,exits,reason);
  const result={count,reason,tried,status:'No stable sensitivity'};
  if(!best) return result;
  let error=0,flat=0,scored=0;
  const returns=[];
  for(const r of later) {
    const estimate=predict(best,r.values),h=r.horizons[best.index];
    if(!Number.isFinite(estimate)) continue;
    const mark=gross(quote(h));
    if(mark!==null) {
      scored++;error+=(estimate-mark)**2;flat+=mark**2;
    }
    const side=binary?(estimate<0?'no':'yes'):'buy';
    const cost=Math.max(best.friction,r.values.stressHurdleBp??0);
    if(direction(side)*estimate>cost+best.error) returns.push(h.sides[side]);
  }
  const estimate=predict(best,signal.values);
  const side=binary?(estimate<0?'no':'yes'):'buy';
  const q=prior.sides[side];
  const capital=binary?unit:q.ask+target.tolerance+q.entryFee;
  const hurdle=10000*(q.ask-q.bid+2*(q.entryFee+q.exitFee))/capital;
  const cushion=Math.max(best.friction,hurdle)+best.error;
  const score=returns.length?Math.min(mean(returns.map(x=>x.stress)),mean(returns.map(x=>x.net-x.wait))):null;
  const surplus=Number.isFinite(estimate)?direction(side)*estimate-cushion:null;
  const status=scored<4 || scored<.8*later.length || !(error<flat)?'No gain over unchanged price':
    returns.length<3?'Too few opportunities':returns.some(r=>!priced(r))?'Missing executable prices':
    !(score>0)?'Failed cost or delay test':!(surplus>0)?'No current surplus':'Test prospectively';
  return {...result,...best,status,scored,qualified:returns.length,score,side,
    improvement:flat?1-error/flat:null,estimate:estimate??null,hurdle,cushion,surplus};
}
