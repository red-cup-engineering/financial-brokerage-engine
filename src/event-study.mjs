import {marketCondition} from './conditions.mjs';
import {edgeStudy,sourceField} from './edge.mjs';
export {edgeStudy};
import {digest,unit} from './experiment.mjs';
import {measureHitRateAndExpectancy} from '@red-cup-engineering/transaction-cost-replay-service';
import {pairedEvidence} from './validation.mjs';

// Exchange clocks locate the external observation. Only local receipt can
// start a simulated trade. Never use a subscription snapshot as a trigger.
export const channels = [
  {name:'Kraken',url:'wss://ws.kraken.com/v2',subscribe:{method:'subscribe',
    params:{channel:'ticker',event_trigger:'bbo',symbol:['BTC/USD','ETH/USD']}}},
  {name:'Coinbase',url:'wss://ws-feed.exchange.coinbase.com',subscribe:{
    type:'subscribe',channels:['ticker'],product_ids:['BTC-USD','ETH-USD']}}
];

export function update(feed,packet,received) {
  const kraken=feed==='Kraken';
  if(kraken ? packet.channel!=='ticker'||packet.type!=='update' :
      feed!=='Coinbase'||packet.type!=='ticker') return;
  const x=kraken?packet.data?.[0]:packet;
  if(!x) return;
  const key=kraken?x.symbol:x.product_id;
  if(!['BTC','ETH'].some(a=>key===a+(kraken?'/USD':'-USD'))) return;
  const [bid,ask,b,a]=(kraken?[x.bid,x.ask,x.bid_qty,x.ask_qty]:
    [x.best_bid,x.best_ask,x.best_bid_size,x.best_ask_size]).map(Number);
  const stamp=kraken?x.timestamp:x.time;
  const event=Date.parse(stamp);
  if(!(event<=received && received-event<2500 && bid>0 && ask>bid && ask<bid*1.01 &&
    a>0 && b>0 && Number.isFinite(a+b+ask))) return;
  return {feed,asset:key.slice(0,3),stamp,event,received,bid,ask,b,a};
}

const mid=q=>(q.bid+q.ask)/2;
const pressure=q=>(q.b-q.a)/(q.b+q.a);
const change=(q,p)=>10000*(mid(q)/mid(p)-1);

// A source can lead while its price is unchanged. Look for replenishment
// or depletion, a move at the other venue, and confirmation across assets.
export function observe(cache,q) {
  const {feed,asset,received}=q;
  const rows=cache.get(feed+asset)??[],prev=rows.at(-1);
  if(prev && (prev.received>received || prev.event>q.event || (prev.event===q.event && prev.stamp>=q.stamp))) return;
  const recent=rows.filter(r=>received-r.received<=8000);
  cache.set(feed+asset,[...recent.slice(-63),q]);
  if(!recent.length) return;
  const start=recent[0],p=recent.at(-1);
  const values={pressure:pressure(q),depletion:pressure(q)-pressure(p),jump:change(q,start)};
  if(q.bid===p.bid && q.ask===p.ask) values.beforeReprice=values.depletion;
  const peers=[];
  for(const [other,key,field] of [[feed==='Kraken'?'Coinbase':'Kraken',asset,'basis'],
    [feed,asset==='ETH'?'BTC':'ETH','relative']]) {
    const history=cache.get(other+key)?.filter(r=>received-r.received<=8000);
    const last=history?.at(-1);
    if(!last || last.received>received || received-last.received>3000) continue;
    peers.push(history[0],last);
    values[field]=values.jump-change(last,history[0]);
    if(field==='basis') values.agreement=pressure(q)+pressure(last);
  }
  // Compare the incoming depth with the source's own recent distribution.
  // Freeze the prior ticks in the observation. Do not move the baseline
  // with the queue change whose information content we are testing.
  const depth=recent.slice(-16);
  if(depth.length>=4 && received-depth[0].received>=250) {
    const imbalance=depth.map(pressure);
    values.pressureSurprise=pressure(q)-mean(imbalance);
    values.depthShock=Math.log((q.a+q.b)/mean(depth.map(x=>x.a+x.b)));
    values.flowDivergence=values.pressureSurprise-Math.sign(values.jump)*Math.abs(pressure(q));
  }
  const scores=recent.slice(1).map((r,i)=>Math.abs(pressure(r)-pressure(recent[i]))).sort((a,b)=>a-b);
  const threshold=Math.max(.08,scores[Math.floor(scores.length*.75)]??0);
  if(Math.abs(values.depletion)<threshold && Math.abs(values.jump)<.35 && Math.abs(values.pressure)<.85) return;
  return {asset,feed,event:q.event,received,values,threshold,evidence:{start,p,q,peers,depth}};
}

// Decide which fast observations deserve scarce book captures. Historical
// best-side, best-exit returns are an upper bound for acquisition ONLY.
// They never set a side, estimate a profit or enter a forecast as a field.
export function opportunity(row) {
  const results=row.horizons.flatMap(h=>[h.sides,...Object.values(h.later??{})].flatMap(s=>Object.values(s)));
  const measured=results.filter(q=>q.filled && !q.reason && Number.isFinite(q.stress));
  return measured.length?Math.max(...measured.map(q=>q.stress)):null;
}

function focus(history,feed) {
  const rows=history.filter(r=>r.feed===feed && r.horizons).slice(-48)
    .map(r=>({values:r.values,net:opportunity(r)})).filter(r=>r.net!=null);
  const opportunities=rows.filter(r=>r.net>0).length;
  const result={count:rows.length,opportunities};
  if(rows.length<12 || opportunities*4>=rows.length) return result;
  const cut=Math.floor(rows.length*2/3),fit=rows.slice(0,cut),later=rows.slice(cut);
  // Use a field only if its largest changes found better books in both
  // periods. Otherwise rotate through unexpected changes in any field.
  let best;
  const fields=[...new Set(fit.flatMap(r=>Object.keys(r.values)))].sort();
  for(const field of fields) {
    if(!sourceField(field)) continue;
    const data=fit.filter(r=>Number.isFinite(r.values[field]));
    if(data.length<8) continue;
    const median=xs=>xs.slice().sort((a,b)=>a-b)[Math.floor(xs.length/2)];
    const center=median(data.map(r=>r.values[field]));
    const cutoff=median(data.map(r=>Math.abs(r.values[field]-center)));
    const large=r=>Math.abs(r.values[field]-center)>cutoff;
    const lift=sample=>{
      const a=sample.filter(large),b=sample.filter(r=>!large(r));
      return a.length>=2 && b.length>=2?mean(a.map(r=>r.net))-mean(b.map(r=>r.net)):0;
    };
    const gain=lift(data);
    if(gain>0 && (!best || gain>best.gain)) best={field,gain,check:()=>lift(later.filter(r=>Number.isFinite(r.values[field])))};
  }
  const repeat=best?.check();
  return {...result,scarce:true,...(repeat>0 && {field:best.field,lift:repeat})};
}

// Keep a background sample even while the destination book is busy.
// Freeze one background per free slot, never include its trigger, and
// use the same slot clock across publishers. A restart warms up anew.
export function captureSelector() {
  const background=new Map(),policies=new Map();
  let slot,opened;
  return (signal,history,sequence,busy)=>{
    const {feed,values,received}=signal;
    const rows=background.get(feed)??[];
    while(rows.length && rows[0].received<received-300000) rows.shift();
    if(slot!==sequence) {slot=sequence;opened=undefined;policies.clear();}
    if(!busy && opened==null) opened=received;
    let policy=policies.get(feed);
    if(!busy && !policy) {
      const evidence=focus(history,feed),limits=[];
      const fields=[...new Set(rows.flatMap(r=>Object.keys(r.values)))].filter(sourceField).sort();
      if(evidence.scarce && sequence%4!==0) for(const field of fields) {
        if(evidence.field && field!==evidence.field) continue;
        const data=rows.map(r=>r.values[field]).filter(Number.isFinite).sort((a,b)=>a-b);
        if(data.length<32) continue;
        const center=data[Math.floor(data.length/2)]||0;
        const distances=data.map(v=>Math.abs(v-center)).sort((a,b)=>a-b);
        const threshold=distances[Math.floor(data.length*.975)];
        limits.push({field,center,threshold,n:data.length});
      }
      policy={version:1,sequence,...evidence,limits,opened,skipped:0};
      policies.set(feed,policy);
    }
    if(!rows.length || received-rows.at(-1).received>=250) {
      rows.push({received,values});
      if(rows.length>256) rows.shift();
      background.set(feed,rows);
    }
    if(busy) return;
    const pulse=policy.limits.find(({field,center,threshold})=>Math.abs(values[field]-center)>threshold);
    const mode=!policy.limits.length?'Control':pulse?'Unusual change':received-opened>=45000?'Timeout control':null;
    if(!mode) {policy.skipped++;return;}
    return {...signal,acquisition:{...policy,mode,trigger:pulse?.field??null}};
  };
}

const bp=(value,base)=>10000*value/base;
const match=(r,x)=>x.feed===r.feed && x.values[r.field]*r.sign>=r.cut;
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;

// Compare independently funded, non-overlapping windows within one
// instrument family. Zero for a lapsed entry, total loss for a missing exit.
export function discover(history,feed) {
  const rows=history.filter(x=>x.feed===feed);
  if(rows.length<6) return null;
  let best=null;
  for(const field of new Set(rows.flatMap(x=>Object.keys(x.values)))) for(const sign of [1,-1]) {
    const levels=rows.map(x=>sign*x.values[field]).filter(x=>x>0).sort((a,b)=>a-b);
    for(const cut of new Set([levels[0],levels[Math.floor(levels.length/2)]])) {
      if(!cut) continue;
      const subset=rows.filter(x=>match({feed,field,sign,cut},x));
      if(subset.length<4) continue;
      for(const side of Object.keys(subset[0].sides)) {
        const a=subset.map(x=>x.sides[side]);
        if(a.filter(r=>r.filled).length<4) continue;
        const score=Math.min(mean(a.map(r=>r.stress)),mean(a.map(r=>r.net-r.wait)),
          mean(a.map(r=>r.net))-mean(rows.map(x=>x.sides[side].net)));
        if(!best || score>best.score) best={feed,field,sign,cut,side,score,fit:subset.length};
      }
    }
  }
  return best;
}

// All prices and per-lot fees are integer millionths of USD. Each arm
// simulates an immediate-or-cancel purchase with the same frozen limit.
// An unobserved sale cannot silently erase an already purchased lot.
export function plan(signal,target,prior,history) {
  const {received,feed,asset}=signal;
  if(!Number.isSafeInteger(received) || !(signal.event<=received && prior.at<received &&
    (signal.release?signal.observed>=signal.event && prior.sent>=signal.observed &&
      prior.sent<=prior.at && received<signal.expiry && !signal.baseline:asset==='stocks' || prior.at<signal.event) &&
    prior.at>=prior.time && received-prior.time<15000 && target.rule===prior.rule &&
    target.asset===asset && (!target.close || received+45000<target.close))) return;
  const exits=target.exits;
  if(exits && (!Array.isArray(exits) || exits[0]!==32000 || exits.length!==3 ||
    exits.some((t,i)=>!Number.isSafeInteger(t)||t>3600000||(i && t-exits[i-1]<10000)) ||
    (target.close && received+exits.at(-1)+7500>=target.close))) return;
  if(target.conditions===1 && target.link) {
    const condition=marketCondition(history,signal,target);
    target={...target,link:{...target.link,condition}};
  }
  const link=target.link;
  // Filing item flags vary across issuers. Pool by filing feed, retaining
  // instrument-specific quotes and costs on each individual observation.
  const sample=link && link.method!=='Filing'?history.filter(r=>r.link?.key===link.key):history;
  let edge,rule,side;
  if(target.study===7 || target.study===6) {
    edge=edgeStudy(sample,signal,target,prior);
    rule=edge.status==='Test prospectively'?edge:null;
    side=rule?.side??null;
  } else {
    if(target.study!=null) throw Error('Unsupported study for new decision');
    // Unversioned fixture plans can still exercise the original execution rules.
    const fitted=exits?chooseExit(sample,feed,exits):discover(history,feed);
    rule=link?.protocol===4 && !(fitted?.score>0)?null:fitted;
    side=rule && match(rule,signal)?rule.side:null;
  }
  const limits=Object.fromEntries(Object.entries(prior.sides).map(([name,b])=>
    [name,b.ask+target.tolerance]));
  if(!Object.keys(limits).length) return;
  const id=digest([asset,target.rule,feed,signal.accession??signal.evidence.q.stamp]);
  return {version:exits?(link?3:2):1,id,signal,target,prior,rule,side,limits,...(edge && {edge})};
}

export const stages=[500,12000,32000];
export function schedule(p) {
  if(p.version===1) return stages;
  const deadlines=[500,12000,...p.target.exits];
  return p.version===3?deadlines.flatMap(t=>[t,t+2500]):deadlines;
}
export function admissible(p,book,index) {
  const start=p.signal.received+schedule(p)[index];
  return !!book && book.rule===p.target.rule && book.sent>=start && book.at>=book.sent &&
    book.at<=start+(p.version===3?2000:7500) && book.time>=start && book.time<=book.at &&
    (!p.target.close || book.at<p.target.close);
}

function compare(p,books,name) {
  const [first,delayed,exit]=books.map(b=>b?.sides[name]);
  const reference=p.prior.sides[name],limit=p.limits[name];
  const capital=p.target.binary?unit:limit+reference.entryFee;
  const price=(book,scale)=>scale===1?book:book?.large;
  function simulate(entry,scale,stress) {
    const buy=price(entry,scale),sell=price(exit,scale);
    if(!buy || buy.worst>limit) return {net:0,filled:false,reason:buy?'Limit exceeded':'No fresh depth'};
    const debit=buy.ask+buy.entryFee;
    if(!sell) return {filled:true,net:bp(-debit,capital),reason:'Unpriced exit, full debit reserved'};
    const fees=buy.entryFee+sell.exitFee;
    const net=sell.bid-buy.ask-fees*(stress?2:1);
    return {filled:true,net:bp(net,capital),fees,profit:net};
  }
  const trade=simulate(first,1,false);
  return {...trade,capital,...(p.target.study===6 && {waitMissing:!delayed || !exit}),wait:simulate(delayed,1,false).net,stress:simulate(first,1,true).net,
    large:simulate(first,10,false),before:first?bp(mid(first)-mid(reference),capital):null,
    remaining:exit&&first?bp(mid(exit)-mid(first),capital):null};
}

// Require two separate observations of executable size. Charge the
// worse price and larger fee. This is a stress test, not a queue model.
export function persistent(a,b) {
  if(!a || !b) return null;
  const pair=(q,r)=>q && r && ({ask:Math.max(q.ask,r.ask),bid:Math.min(q.bid,r.bid),
    worst:Math.max(q.worst,r.worst),entryFee:Math.max(q.entryFee,r.entryFee),exitFee:Math.max(q.exitFee,r.exitFee)});
  const sides={};
  for(const [name,q] of Object.entries(a.sides)) {
    const r=b.sides[name];
    if(r) sides[name]={...pair(q,r),large:pair(q.large,r.large)};
  }
  return {sides};
}

// Report what an executable book left after decision latency. A move
// toward a forecast before entry is consistent with earlier price
// discovery. These observations cannot identify the cause of the move.
function attribution(p,sides) {
  const side=p.edge.side??(p.target.binary?'yes':'buy');
  const q=sides[side],sign=side==='no'?-1:1;
  const observed=p.signal.values.repricedBp;
  const prior=Number.isFinite(observed)?sign*observed:null;
  const {before,remaining}=q;
  const record={side,prior,before,remaining};
  if(before==null || remaining==null) return {...record,status:'Missing book'};
  if(!q.filled || q.reason) return {...record,status:'Outside limit'};
  const cost=remaining-q.stress;
  const status=q.stress>0?'Move survived costs':
    before>0 && before>=remaining?'Moved by entry':
    prior>0 && prior>=remaining?'Moved by decision':
    remaining>0?'Costs absorbed move':remaining===0?'No later move':'Adverse move';
  return {...record,cost,stress:q.stress,status};
}

export function settle(p,captures) {
  if(![1,2,3].includes(p.version) || captures.length!==schedule(p).length) throw Error('Invalid event sequence');
  const books=captures.map((b,i)=>admissible(p,b,i)?b:null);
  const {feed,asset,values,event,received}=p.signal;
  const checked=p.version===3;
  const path=checked?books.filter((_,i)=>i%2===0).map((a,i)=>persistent(a,books[2*i+1])):books;
  const flexible=p.target.study===7;
  const times=[500,12000,...(p.target.exits??[32000])];
  const results=(exit,entry=0)=>Object.fromEntries(Object.keys(p.limits).map(name=>{
    const other=entry===0?1:0;
    const cost=compare(p,[path[entry],path[other],path[exit]],name);
    if(checked) {
      const first=compare(p,[books[2*entry],books[2*other],books[2*exit]],name);
      cost.displayed=first.filled;
      cost.indicated=first.net;
    }
    return [name,cost];
  }));
  const horizons=p.version>=2?p.target.exits.map((hold,i)=>{
    const sides=results(i+2);
    if(!flexible) return {hold,sides};
    const later={};
    for(let k=1;k<i+2;k++) later[times[k]]=results(i+2,k);
    // Use the best of the other same-direction entries as a deliberately
    // difficult control. Missing observations cannot confer timing credit.
    const options=[sides,...Object.values(later)];
    for(const arm of options) for(const [name,q] of Object.entries(arm)) {
      const others=options.filter(x=>x!==arm).map(x=>x[name]);
      q.waitMissing=others.some(x=>x.before==null || x.remaining==null);
      q.wait=Math.max(...others.map(x=>x.net));
    }
    return {hold,sides,later};
  }):null;
  const hold=p.rule?.hold??(p.edge?.version>=6?p.edge.hold:undefined)??32000;
  const h=horizons?.find(x=>x.hold===hold);
  const entry=flexible?p.edge?.entry??500:500;
  const sides=!h?results(2):entry===500?h.sides:h.later[entry];
  const first=books[times.indexOf(entry)*(checked?2:1)];
  const timing=p.edge?.version>=6?attribution(p,sides):null;
  return {id:p.id,asset,feed,values,received,...(p.signal.acquisition && {acquisition:p.signal.acquisition}),...(timing && {timing}),sourceLag:received-event,symbol:p.target.symbol,
    missing:books.filter(x=>!x).length,...(flexible && {entry}),entryLag:first?first.at-received:null,
    ...(checked && {link:p.target.link}),...(p.edge && {edge:p.edge}),side:p.side,sides,...(horizons && {horizons,hold,...((p.signal.release || checked) && {accession:p.signal.accession}),observed:p.signal.observed??received,decision:p.rule})};
}

// Each candidate sees the same arrivals and entry books at all deadlines.
// An incomplete exit still counts against that deadline. Historical one-exit
// records can be replayed but cannot enter this comparison.
export function chooseExit(history,feed,exits) {
  const rows=history.filter(r=>r.feed===feed && r.horizons?.length===exits.length &&
    r.horizons.every((h,i)=>h.hold===exits[i]));
  let best=null;
  for(const [index,hold] of exits.entries()) {
    const trial=discover(rows.map(r=>({...r,sides:r.horizons[index].sides})),feed);
    if(trial && (!best || trial.score>best.score)) best={...trial,hold};
  }
  return best;
}

export function summarize(rows) {
  if(!rows.length) return {n:0};
  const lead=rows.map(x=>x.net-x.wait);
  const marked=rows.filter(r=>r.filled && r.remaining!==null);
  const unchanged=marked.filter(r=>r.before===0);
  const {expectancy,hitRate}=measureHitRateAndExpectancy(rows.map(x=>x.net));
  const checked=rows.filter(r=>r.displayed!==undefined);
  return {...(checked.length && {checked:checked.length,displayed:checked.filter(r=>r.displayed).length,
      persistent:checked.filter(r=>r.filled).length,indicated:mean(checked.map(r=>r.indicated)),
      confirmed:mean(checked.map(r=>r.net))}),
    n:rows.length,filled:rows.filter(x=>x.filled).length,unpriced:rows.filter(x=>x.filled&&x.reason).length,
    beforeReprice:unchanged.length,unchangedNet:unchanged.length?mean(unchanged.map(r=>r.net)):null,
    prior:marked.length?mean(marked.map(r=>r.before)):null,remaining:marked.length?mean(marked.map(r=>r.remaining)):null,
    net:expectancy,hitRate,wait:mean(rows.map(x=>x.wait)),lead:mean(lead),stress:mean(rows.map(x=>x.stress)),
    large:mean(rows.map(x=>x.large.net)),largeFills:rows.filter(x=>x.large.filled).length,
    ...(rows.length>=16 && {leadFloor:pairedEvidence(lead,4).bootstrap.lower})};
}
