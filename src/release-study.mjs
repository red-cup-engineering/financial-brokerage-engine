import {digest} from './experiment.mjs';
import {summarize} from './event-study.mjs';
import {pairedEvidence} from './validation.mjs';
export {priceTopics,priceFiles,priceItems,priceReadings,priceOrigin,forecastOffice,hourlyForecast,priorForecast,weatherOrigin,fxOrigin,currencyCatalog,currencyExposures,currencyPanel,aviation,stations,operatingText,premises,readings,registryURL,observationsURL} from '@red-cup-engineering/economic-engine/statistical-catalog';
export {readRelease,releases,releaseOrigins} from '@red-cup-engineering/economic-engine/statistical-catalog';

const day=86400000;
const mean=xs=>xs.reduce((sum,x)=>sum+x,0)/xs.length;

// A daily baseline can outlive the narrow window for initiating a study.
// Add cache residence to elapsed time since first local receipt. Never
// let a restart, a duplicate delivery or a fresh book reset the deadline.
export function releaseDeadline(source,row) {
  if(source.grid) return Math.min(row.expiry,row.event+300000);
  if(source.station) return Math.min(row.expiry,row.event+720000);
  if(source.item) return Math.min(row.expiry,(row.checkedSince??row.observed-900000)+900000,
    row.observed+900000-(row.cacheAgeMs??900000));
  if(source.currency) return Math.min(row.expiry,row.observed+900000-(row.cacheAgeMs??900000));
  return row.expiry;
}

// A refresh of the same edition never resets its clock. A revision requires
// changed measurements for the same period, not a changing HTML wrapper.
export function revision(previous,source,row,recent=[],season=[]) {
  const fingerprint=digest([row.key,row.values]);
  if(previous && (row.event<previous.event || row.observed<previous.observed ||
     previous.fingerprint===fingerprint)) return previous;
  const revised=previous?.key===row.key;
  const late=!source.grid && (!previous || row.observed-previous.observed>(source.item?45:source.currency?5:1)*day);
  const expiry=(source.grid?row.event:row.observed)+source.ttl;
  const accession=digest([row.asset,row.key,fingerprint]);
  const values={...row.values};
  const expectations=expect(source,row,recent,season);
  Object.assign(values,expectations.surprises);
  // Signed empirical ranks against distinct earlier periods. A revision
  // replaces its period in later comparisons and never predicts itself.
  const past=new Map(recent.filter(x=>x.event<row.event).map(x=>[x.key,x.raw]));
  if(past.size>=8) for(const [field,n] of Object.entries(row.values)) {
    const sample=[...past.values()].map(r=>r[field]).filter(Number.isFinite);
    if(sample.length>=8) values['rank_'+field]=mean(sample.map(v=>Math.sign(n-v)));
  }
  if(revised) for(const [field,n] of Object.entries(row.values)) {
    if(Number.isFinite(previous.raw[field])) values['revision_'+field]=n-previous.raw[field];
  }
  return {...row,expectations,raw:row.values,values,fingerprint,accession,expiry,release:true,
    baseline:late,revision:revised,count:(previous?.count??0)+1};
}

// Forecast from earlier receipts only. Freeze the forecast vintage before
// its delivery interval. Never use an updated forecast from the actual page.
export function expect(source,row,recent,season=[]) {
  const estimates=[],surprises={};
  const earlier=r=>r.observed<row.observed && r.event<row.event && r.raw.years===row.values.years;
  const past=[...new Map(recent.filter(earlier).map(r=>[r.key,r])).values()];
  const add=(method,field,n,witnesses)=>{
    if(!Number.isFinite(row.values[field]) || !Number.isFinite(n)) return;
    const delta=row.values[field]-n;
    surprises[method+'_'+field]=delta;
    estimates.push({method,field,expected:n,delta,witnesses:witnesses.map(x=>x.source)});
  };
  const fields=source.grid?['ramp','megawatts']:Object.keys(row.values);
  for(const field of fields) {
    const training=past.filter(r=>Number.isFinite(r.raw[field])).slice(-12);
    if(training.length) add('last',field,training.at(-1).raw[field],training.slice(-1));
    if(training.length>=4) add('trend',field,mean(training.map(r=>r.raw[field])),training);
    const seasonal=r=>source.grid?(row.event-r.event)%day===0:
      ['Jobs','Inflation'].includes(source.asset)?
        new Date(row.event).getUTCMonth()===new Date(r.event).getUTCMonth():
        row.values.years===undefined && (row.event-r.event)%(7*day)===0;
    const same=[...new Map(season.filter(r=>earlier(r) && seasonal(r) &&
      Number.isFinite(r.raw[field])).map(r=>[r.key,r])).values()];
    if(same.length) add('seasonal',field,mean(same.map(r=>r.raw[field])),same);
  }
  const f=row.forecast;
  if(source.station && f && f.issued<=f.observed && f.observed<f.start && f.start<=row.event && row.event<f.end)
    add('office','temperatureC',f.c,[f]);
  const vintage=recent.findLast(r=>earlier(r) && r.observed<row.event && r.forecasts?.some(([t])=>t===row.event));
  if(vintage) add('forecast','megawatts',vintage.forecasts.find(([t])=>t===row.event)[1],[vintage]);
  return {estimates,surprises};
}

export const exitsFor=asset=>['BTC','ETH'].includes(asset)?[32000,60000,120000]:
  ['NewYork','Texas','Weather','Sectors'].includes(asset)?[32000,90000,210000]:[32000,300000,1800000];

// Only predictions made before entry are evidence for a source. Time
// blocks group repeated events. They cannot certify a searched strategy.
// Keep daily forward payoffs beyond the learner's 192-event memory.
// One busy afternoon must never count as independent days of replication.
export function accumulate(days,row) {
  if(!row.horizons) return days;
  const benchmark=row.edge?.version===7 && row.edge.status==='No current surplus' && row.edge.benchmark;
  if(!row.side && !benchmark) return days;
  const date=Math.floor(row.received/day),r=row.sides[row.side];
  const next={...days};
  const add=key=>{
    const list=days[key]??[];
    const last=list.find(d=>d.date===date)??{date,n:0,net:0,stress:0,lead:0,unpriced:0};
    const updated={date,n:last.n+1,net:last.net+r.net,stress:last.stress+r.stress,
      lead:last.lead+r.net-r.wait,unpriced:last.unpriced+Number(r.filled && !!r.reason)};
    if(row.link?.protocol===4) updated.failed=(last.failed??0)+Number(!r.filled || !!r.reason || !!r.waitMissing);
    next[key]=[...list.filter(d=>d.date!==date),updated].sort((a,b)=>a.date-b.date).slice(-64);
  };
  if(row.side) add(JSON.stringify([row.feed,row.hold]));
  if(row.edge?.version===7) {
    const control=row.edge.benchmark?row.sides[row.edge.control]:null;
    const list=days.timing??[];
    const previous=list.find(d=>d.date===date)??{date,n:0,net:0,stress:0,lead:0,increment:0,late:0,missing:0};
    const absent=row.side && (!r.filled || r.reason || r.waitMissing) || row.edge.benchmark && (!control?.filled || control.reason);
    const updated={date,n:previous.n+Number(!!row.side),net:previous.net+(r?.net??0),stress:previous.stress+(r?.stress??0),
      lead:previous.lead+(r?r.net-r.wait:0),increment:previous.increment+(r?.stress??0)-(control?.stress??0),
      late:previous.late+Number(!!row.side && row.entry>500),missing:previous.missing+Number(!!absent)};
    next.timing=[...list.filter(d=>d.date!==date),updated].sort((a,b)=>a.date-b.date).slice(-64);
  }
  if(row.side && row.link?.protocol===4) {
    add('policy');
    add(JSON.stringify(['exposure',row.feed,row.link.key]));
  }
  return next;
}

// Evaluate the rolling selection policy once per completed UTC date.
// Require an independent chronological replication against all three
// controls. Never let the current day enter either period.
export function repeatability(days,now,streams) {
  const rows=(days.timing??[]).filter(d=>d.date<Math.floor(now/day));
  const count=k=>rows.reduce((n,d)=>n+d[k],0);
  const summary={dates:rows.length,trades:count('n'),delayed:count('late'),missing:count('missing')};
  if(summary.missing) return {...summary,status:'Incomplete clock comparison'};
  if(rows.filter(r=>r.n).length<36) return {...summary,status:'Collecting later dates'};
  const check=period=>{
    const scores=['stress','lead','increment'].map(k=>pairedEvidence(period.map(d=>d[k]/Math.max(1,d.n)),2));
    const floor=Math.min(...scores.map(s=>s.bootstrap.lower));
    const adjusted=Math.min(1,Math.max(...scores.map(s=>s.signTail))*streams);
    return {floor,adjusted,dates:period.length,passed:floor>0 && adjusted<=.05};
  };
  const cut=Math.floor(rows.length/2);
  const first=check(rows.slice(0,cut)),repeat=check(rows.slice(cut));
  return {...summary,first,repeat,status:first.passed && repeat.passed?'Replicated in simulation':'Advantage unconfirmed'};
}

function evidence(dates) {
  const result={days:dates.length,observations:dates.reduce((n,d)=>n+d.n,0),
    dailyNet:dates.length?mean(dates.map(d=>d.net/d.n)):null,status:'Collecting later dates'};
  if(dates.length<16) return result;
  const lower=f=>pairedEvidence(dates.map(d=>d[f]/d.n),4).bootstrap.lower;
  const stressed=lower('stress'),lead=lower('lead');
  return {...result,stressed,lead,status:Math.min(stressed,lead)>0 && !dates.some(d=>d.unpriced || d.failed)?
    'Positive screen, needs replication':'No demonstrated advantage'};
}

export function comparisons(rows,days=rows.reduce(accumulate,{})) {
  const groups=new Map();
  for(const row of rows) for(const h of row.horizons??[]) {
    const key=JSON.stringify([row.feed,h.hold]);
    const g=groups.get(key)??{feed:row.feed,hold:h.hold,control:[],selected:[],paired:[]};
    g.control.push(h.sides.buy??h.sides.yes);
    if(row.side) {
      if(!row.entry || row.entry===500) g.paired.push(h.sides[row.side].net-row.horizons[0].sides[row.side].net);
      if(row.hold===h.hold) g.selected.push(row);
    }
    groups.set(key,g);
  }
  return [...groups.values()].map(g=>{
    const selected=g.selected.map(r=>r.sides[r.side]);
    return {feed:g.feed,hold:g.hold,baseline:summarize(g.control),
      forward:summarize(selected),paired:g.paired.length,overShortest:g.paired.length?mean(g.paired):null,
      ...evidence(days[JSON.stringify([g.feed,g.hold])]??[])};
  });
}
