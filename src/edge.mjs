import {fitDeterministicRidge,predictDeterministicRidge} from '@red-cup-engineering/deterministic-ridge-fit-service';
import {unit} from './experiment.mjs';

// Predict the change from the first entry midpoint to a later midpoint,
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

// Compare the future move available from the first entry book with what
// the destination market already predicts. These fields are never news.
const market=['impliedYes','breakEvenYes','sinceCloseBp','repricedBp','spreadBp','hurdleBp','stressHurdleBp','ageSeconds'];
export const sourceField=key=>!market.includes(key) && key!=='marketRelativeBp';
const finite=Number.isFinite;
const complete=(v,fields)=>fields.every(k=>finite(v[k]));
const vector=(v,fields)=>fields.map(k=>v[k]||0);
const ridge=samples=>fitDeterministicRidge({samples,lambda:1});
export const minimum=24;
const read=(r,key)=>r.values[key]??(r.feed==='SEC 8-K' && /^(Item |Joint )/.test(key)?0:undefined);

// One completed, non-overlapping window per observation and relationship.
// A concurrent capture cannot cross a split even if it completed first.
export function sample(history,signal,exits) {
  const seen=new Set(),rows=[];
  let next=-Infinity;
  const duration=exits.at(-1)+7500;
  for(const r of history.slice().sort((a,b)=>a.received-b.received)) {
    if(r.feed!==signal.feed || r.received<next || r.received+duration>=signal.received ||
      !finite(r.values?.stressHurdleBp) || r.horizons?.length!==exits.length || r.horizons.some((h,i)=>h.hold!==exits[i])) continue;
    const id=r.accession??r.id??r.received;
    if(seen.has(id) || (signal.accession && id===signal.accession)) continue;
    seen.add(id);
    rows.push(r);
    next=r.received+duration;
  }
  return rows;
}

// Center products using the fit period only. A conjunction can work even
// when neither observation predicts a return on its own.
function terms(rows) {
  const fields=[...new Set(rows.flatMap(r=>Object.keys(r.values)))].sort()
    .filter(sourceField).flatMap(key=>{
      const xs=rows.map(r=>read(r,key)).filter(finite);
      if(xs.length<.8*rows.length) return [];
      const center=mean(xs),scale=Math.sqrt(mean(xs.map(x=>(x-center)**2)));
      return scale>0 && finite(scale)?[{key,center,scale,n:xs.length}]:[];
    }).sort((a,b)=>b.n-a.n).slice(0,12);
  return fields.flatMap((a,i)=>[[a],...fields.slice(i).map(b=>[a,b])]);
}
const measurement=(r,term)=>term.reduce((x,f)=>x*((read(r,f.key)-f.center)/f.scale),1);

function atEntry(h,entry) {
  return entry===500?h.sides:h.later?.[entry];
}
function fit(rows,index,term,fields,early=false,entry=500) {
  const data=[];
  for(const r of rows) {
    const sides=atEntry(r.horizons[index],entry);
    if(!sides) continue;
    const q=sides.buy??sides.yes,x=measurement(r,term);
    if(!finite(x) || !complete(r.values,fields) || !finite(early?q.before:q.remaining)) continue;
    const features=vector(r.values,fields);
    data.push({features,x:x||0,target:(early?q.before:q.remaining)||0,cost:priced(q)?q.remaining-q.stress:undefined});
  }
  if(data.length<.8*rows.length || data.length<10) return;
  const costs=data.map(d=>d.cost).filter(finite);
  if(!early && costs.length<.5*rows.length) return;
  const base=ridge(data);
  const full=ridge(data.map(d=>({...d,features:[...d.features,d.x]})));
  const error=Math.sqrt(mean(data.map(d=>(d.target-predictDeterministicRidge(full,[...d.features,d.x]))**2)));
  const baseError=Math.sqrt(mean(data.map(d=>(d.target-predictDeterministicRidge(base,d.features))**2)));
  return {base,full,error,baseError,index,entry,term,fields,friction:early?0:mean(costs)};
}

function forecast(model,r,binary,current) {
  const {values}=r;
  const x=measurement(r,model.term);
  if(!finite(x) || !complete(values,model.fields)) return;
  const features=vector(values,model.fields);
  const price=predictDeterministicRidge(model.base,features);
  const estimate=predictDeterministicRidge(model.full,[...features,x||0]);
  const sideOf=y=>binary?(y<0?'no':'yes'):'buy';
  const side=sideOf(estimate),control=sideOf(price);
  const hurdle=s=>current?current(s):values.stressHurdleBp;
  const cost=s=>Math.max(model.friction,hurdle(s));
  const surplus=direction(side)*estimate-cost(side)-model.error;
  return {estimate,price,side,control,hurdle:hurdle(side),surplus,
    trade:surplus>0,benchmark:direction(control)*price>cost(control)+model.baseError};
}

// The price-only alternative can abstain, buy or choose the opposite side.
// Count cash in all three paired comparisons. No credit for missing depth.
function evaluate(model,rows,binary) {
  let error=0,flat=0,baseline=0,scored=0,qualified=0,missing=0;
  let cash=0,delay=0,increment=0;
  for(const r of rows) {
    const f=forecast(model,r,binary);
    if(!f || !finite(f.surplus)) continue;
    const h=r.horizons[model.index],sides=atEntry(h,model.entry);
    if(!sides) {missing++;continue;}
    const q=sides.buy??sides.yes,trade=sides[f.side],control=sides[f.control];
    if(finite(q.remaining)) {
      scored++;error+=(f.estimate-q.remaining)**2;flat+=q.remaining**2;baseline+=(f.price-q.remaining)**2;
    }
    if((f.trade && (!priced(trade) || (trade.waitMissing??!!r.missing) || !finite(trade.wait))) ||
        (f.benchmark && !priced(control))) {missing++;continue;}
    if(f.trade) {
      qualified++;cash+=trade.stress;
      delay+=trade.net-trade.wait;
      increment+=trade.stress;
    }
    if(f.benchmark) increment-=control.stress;
  }
  const score=Math.min(cash,delay,increment)/rows.length;
  const status=missing?'Missing executable prices':scored<.8*rows.length?'Insufficient coverage':
    !(error<flat && error<baseline)?'No gain over market prices':qualified<3?'Too few opportunities':
    !(score>0)?'Failed cost, delay or market test':'Passed';
  return {status,score,scored,qualified,missing,cash:cash/rows.length,delay:delay/rows.length,
    increment:increment/rows.length,improvement:baseline?1-error/baseline:null};
}

// Run the clock backwards as a diagnostic only. Can the observation
// predict the move up to the first book? Decide that question on earlier
// windows, then compare the same direction with later executable exits.
function arrival(model,rows,binary) {
  let loss=0,baseline=0,flat=0,scored=0;
  const exits=rows[0].horizons.map(({hold})=>({hold,n:0,net:0}));
  for(const r of rows) {
    const f=forecast(model,r,binary);
    const first=quote(r.horizons[0]).before;
    if(!f || !finite(first)) continue;
    loss+=(first-f.estimate)**2;baseline+=(first-f.price)**2;flat+=first**2;scored++;
    if(!binary && f.estimate<=0 || Math.abs(f.estimate)<=model.error) continue;
    for(const [i,h] of r.horizons.entries()) {
      const q=h.sides[f.side];
      if(priced(q)) {exits[i].n++;exits[i].net+=q.stress;}
    }
  }
  const gain=scored>=.8*rows.length && flat>0 && baseline>0?1-loss/Math.min(flat,baseline):null;
  return {gain,scored,exits};
}

function timingStudy(terms,train,select,reserve,fields,binary,signal) {
  let best;
  for(const term of terms) {
    const model=fit(train,0,term,fields,true);
    if(!model) continue;
    const {gain}=arrival(model,select,binary);
    if(gain>(best?.gain??0)) best={gain,model};
  }
  if(!best) return {status:'No early advantage'};
  const {gain,model}=best;
  const held=arrival(model,reserve,binary);
  const current=forecast(model,signal,binary);
  const status=!(held.gain>0)?'Early response failed later':
    held.exits.some(x=>x.n<3)?'Early response, sparse exits':
    held.exits.every(x=>x.net<=0)?'Early response, no profitable exit':'Early response, check later edge';
  return {field:model.term.map(t=>t.key).join(' × '),gain,held,estimate:current?.estimate??null,status};
}

/** Freeze a research proposal. Prices and profits are basis points of one
 * simulated lot's budget. Only a later book can supply an execution. */
export function edgeStudy(history,signal,target,prior) {
  const {binary,exits}=target;
  const rows=sample(history,signal,exits),count=rows.length;
  const n=Math.floor(count/4),train=rows.slice(0,count-2*n);
  const result={version:target.study===7?7:6,count,reason:diagnosis(train),tried:0,status:'Collecting observations'};
  if(count<minimum) return result;
  const select=rows.slice(count-2*n,count-n),reserve=rows.slice(-n);
  const fields=market.filter(k=>train.every(r=>finite(r.values[k])));
  if(!fields.includes('stressHurdleBp')) return {...result,status:'Awaiting comparable spreads'};
  const candidates=terms(train);
  result.arrival=timingStudy(candidates,train,select,reserve,fields,binary,signal);
  let best;
  // Select the entry and exit together. No reserved observation can
  // choose a second clock after the original winner fails.
  const clocks=exits.map((_,i)=>[500,...(result.version===7?
    Object.keys(train[0].horizons[i].later??{}).map(Number):[])]);
  for(const term of candidates) for(const index of exits.keys()) for(const entry of clocks[index]) {
    const model=fit(train,index,term,fields,false,entry);
    if(!model) continue;
    result.tried++;
    const dev=evaluate(model,select,binary);
    const rank=[Number(dev.status==='Passed'),Number(!dev.missing && dev.qualified>=3),
      dev.score,dev.improvement??-Infinity];
    const difference=best && rank.findIndex((value,i)=>value!==best.rank[i]);
    if(best && (difference<0 || rank[difference]<best.rank[difference])) continue;
    best={model,dev,rank};
  }
  if(!best) return {...result,status:'No comparable measurements'};
  const {model,dev}=best;
  const assessed=dev.status==='Passed'?evaluate(model,reserve,binary):null;
  const current=forecast(model,signal,binary,side=>{
    const q=prior.sides[side];
    const capital=binary?unit:q.ask+target.tolerance+q.entryFee;
    return 10000*(q.ask-q.bid+2*(q.entryFee+q.exitFee))/capital;
  });
  const status=!assessed?'Selection · '+dev.status:assessed.status!=='Passed'?'Reserved · '+assessed.status:
    !current?'Missing measurement':!current.trade?'No current surplus':'Test prospectively';
  return {...result,method:model.term.length===1?'Level':'Interaction',field:model.term.map(t=>t.key).join(' × '),
    entry:model.entry,hold:exits[model.index],fit:train.length,split:select[0].received,reserved:reserve[0].received,
    model,dev,assessed,...current,status};
}
