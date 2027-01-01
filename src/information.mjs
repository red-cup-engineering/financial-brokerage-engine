import {choose,visit} from './source-research.mjs';
import {digest,unit} from './experiment.mjs';
import {pairedEvidence} from './validation.mjs';
import {measureHitRateAndExpectancy} from '@red-cup-engineering/transaction-cost-replay-service';

const minute=60000, gap=12*minute;
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const mid=q=>(q.ask+q.bid)/2;
const day=t=>new Date(t).toISOString().slice(0,10);

// Measure buyer pressure by quantity, number of trades, order size and
// arrival order. No midpoint inference of a missing aggressor side.
// Events are disjoint receipt windows. Ignore a partial stale window.
export function flow(source,feed,trades,since=0) {
  const {at,id}=source,seen=new Set(),rows=[];
  for(const t of trades) {
    if(!Number.isSafeInteger(t.time) || t.time>at || t.time<=Math.max(since,at-120000) ||
       !t.key || ![-1,1].includes(t.sign) || !Number.isFinite(t.size) || t.size<=0) continue;
    if(seen.has(t.key)) continue;
    seen.add(t.key);
    rows.push(t);
  }
  rows.sort((a,b)=>a.time-b.time);
  const n=rows.length;
  if(n<4 || at-rows.at(-1).time>60000) return;
  const pressure=xs=>xs.reduce((v,r)=>v+r.sign*r.size,0)/xs.reduce((v,r)=>v+r.size,0);
  const sizes=rows.map(r=>r.size).sort((a,b)=>a-b);
  const big=rows.filter(r=>r.size>=sizes[Math.floor(3*n/4)]);
  const count=mean(rows.map(r=>r.sign)),volume=pressure(rows),half=Math.floor(n/2);
  const values={count,volume,concentration:volume-count,
    acceleration:pressure(rows.slice(half))-pressure(rows.slice(0,half))};
  if(big.length<n) {
    values.large=pressure(big);
    values.divergence=values.large-volume;
  }
  return {feed,source:id,received:at,event:rows.at(-1).time,start:rows[0].time,n,values};
}

export const kraken='https://api.kraken.com';

// Use the shared source selector to revisit productive series while
// continuing to explore the venue's other currently listed instruments.
export function exploration(previous,candidates,limit) {
  const queue={cycles:1+(previous?.cycles??0),visits:[...(previous?.status?.visits??[])]};
  const selected=choose(queue,candidates,limit);
  return {selected,visits:()=>queue.visits,record(key,signal) {
    const closed=previous?.history?.filter(p=>p.symbol===key && p.hold===2).slice(-8)??[];
    const reward=closed.length?mean(closed.map(p=>p.results[0].early-p.results[0].delayed))/100:0;
    visit(queue,key,signal?'Measured':'No fresh trades',signal?reward:-2);
  }};
}

export async function spotFlow(read,asset,since) {
  if(!/^[A-Z0-9]{2,10}$/.test(asset)) return;
  const pair=({BTC:'XBT',DOGE:'XDG'}[asset]??asset)+'USD';
  const page=await read(kraken+'/0/public/Trades?pair='+pair+'&count=200');
  const result=page.data?.result;
  if(page.data?.error?.length!==0 || !result) return;
  const keys=Object.keys(result).filter(k=>k!=='last');
  const key=keys[0];
  if(keys.length!==1 || ![pair,'X'+pair.slice(0,-3)+'ZUSD'].includes(key) || !Array.isArray(result[key])) return;
  return flow(page,'Kraken trades',result[key].map(r=>({
    key:r[6],size:Number(r[1]),time:Math.floor(r[2]*1000),sign:r[3]==='b'?1:r[3]==='s'?-1:0
  })),since);
}

// Millionths of USD per displayed lot. The same exit, fees and capital
// denominator apply to both timing arms. NO enters against the YES bid.
function result(p,exit,binary,side) {
  const {early:e,late:l,before}=p,no=side==='NO';
  const ask=q=>no?unit-q.bid:q.ask;
  const proceeds=no?unit-exit.ask:exit.bid;
  const capital=binary?unit+e.fee:Math.max(ask(e)+e.fee,ask(l)+l.fee);
  const bp=dollars=>10000*dollars/capital;
  const fees=e.fee+exit.fee,net=proceeds-ask(e)-fees;
  const later=proceeds-ask(l)-l.fee-exit.fee;
  const drift=before?(no?-1:1)*(mid(e)-mid(before)):null;
  const momentum=drift===null?null:drift>0?net:drift<0 && binary?
    (no?exit.bid-e.ask:e.bid-exit.ask)-fees:0;
  return {side,net,later,fees,capital,early:bp(net),delayed:bp(later),advantage:bp(net-later),
    stress:bp(net-fees),preMove:drift===null?null:bp(drift),
    postMove:bp((no?-1:1)*(mid(exit)-mid(e))),momentum:momentum===null?null:bp(momentum)};
}
function metrics(rows) {
  if(!rows.length) return {n:0};
  const avg=k=>mean(rows.map(r=>r[k]));
  const paired=rows.filter(r=>r.momentum!==null);
  const {expectancy,hitRate}=measureHitRateAndExpectancy(rows.map(r=>r.early));
  return {n:rows.length,early:expectancy,hitRate,delayed:avg('delayed'),advantage:avg('advantage'),
    stress:avg('stress'),paired:paired.length,preMove:paired.length?mean(paired.map(p=>p.preMove)):null,
    vsMomentum:paired.length?mean(paired.map(p=>p.early-p.momentum)):null,postMove:avg('postMove')};
}
function verdict(rows) {
  const score=metrics(rows.map(r=>r.result));
  if(score.n<16) return {...score,status:'Testing on later events'};
  const blocks=new Map();
  for(const {at,result} of rows) {
    if(!blocks.has(day(at))) blocks.set(day(at),[]);
    blocks.get(day(at)).push(result);
  }
  const dates=[...blocks.values()].map(metrics);
  if(dates.length<16) return {...score,status:'Awaiting more trading dates'};
  const lower=k=>pairedEvidence(dates.map(r=>r[k]),4).bootstrap.lower;
  const cashFloor=lower('stress'),speedFloor=lower('advantage');
  return {...score,dates:dates.length,cashFloor,speedFloor,
    status:cashFloor>0 && speedFloor>0?'Positive timing diagnostic':'Advantage unconfirmed'};
}
function qualifies(rule,p) {
  return p.feed===rule.feed && p.values[rule.field]*rule.polarity>=rule.cut;
}

// Discover the measurement, cutoff, direction and exit on closed pairs.
// Score a single non-overlapping path in time order for each hypothesis.
// The discovery ranking never counts toward the frozen trial's returns.
function learn(s,at) {
  const groups=new Map();
  for(const r of s.history) for(const field of Object.keys(r.values)) {
    const name=r.feed+'/'+field+'/'+r.hold;
    if(!groups.has(name)) groups.set(name,{field,feed:r.feed,hold:r.hold,rows:[]});
    groups.get(name).rows.push(r);
  }
  const candidates=[];
  for(const {field,feed,hold,rows} of groups.values()) {
    for(const polarity of [1,-1]) {
      const levels=rows.map(p=>p.values[field]*polarity).filter(v=>v>0).sort((a,b)=>a-b);
      if(levels.length<4) continue;
      for(const cut of new Set([levels[0],levels[Math.floor(levels.length/2)]])) {
        let busy=0;
        const chosen=[];
        const rule={field,feed,polarity,cut,hold};
        for(const p of rows) {
          if(p.received<=busy || !qualifies(rule,p)) continue;
          chosen.push(p);
          busy=p.end;
        }
        if(chosen.length<4) continue;
        for(const side of s.stream==='contracts'?['YES','NO']:['buy']) {
          const fit=metrics(chosen.map(p=>p.results.find(r=>r.side===side)));
          const quality=Math.min(fit.stress,fit.advantage,fit.vsMomentum??Infinity);
          candidates.push({rule:{...rule,side},fit,quality});
        }
      }
    }
  }
  s.tested=candidates.length;
  // An open slow experiment must not block discovery on a faster feed.
  // Compare the rule to later signals of the same kind only.
  for(const c of candidates.sort((a,b)=>b.quality-a.quality || b.fit.n-a.fit.n)) {
    const {rule}=c;
    if(s.trials.some(a=>a.rule.feed===rule.feed)) continue;
    if(s.retired.slice(-8).some(r=>at-r.at<3600000 && r.rule.field===rule.field &&
      r.rule.feed===rule.feed && r.rule.hold===rule.hold && r.rule.side===rule.side &&
      r.rule.polarity===rule.polarity)) continue;
    s.trials.push({id:digest([s.stream,at,rule]),at,...c,rows:[],missed:0});
  }
}
function retire(s,a,at,reason) {
  s.retired=[...s.retired,{at,reason,rule:a.rule,forward:verdict(a.rows)}].slice(-12);
  s.trials=s.trials.filter(t=>t!==a);
}
const price=q=>({at:q.time,received:q.received,ask:q.ask,bid:q.bid,fee:q.fee,source:q.source});
function close(s,p,q,at) {
  const binary=s.stream==='contracts';
  const results=(binary?['YES','NO']:['buy']).map(side=>result(p,q,binary,side));
  const row={historical:s.status.historical,symbol:p.symbol,feed:p.feed,received:p.received,hold:p.age,values:p.values,end:q.received,results};
  s.history.push(row);
  s.closed++;
  const baseline=results[binary && p.values.volume<0?1:0];
  s.last={...row,source:p.source,event:p.event,early:p.early,late:p.late,exit:price(q),before:p.before,result:baseline};
  const a=s.trials.find(t=>t.id===p.trial);
  if(a && p.age===a.rule.hold) {
    const outcome=results.find(r=>r.side===a.rule.side);
    a.rows=[...a.rows,{at:p.early.received,result:outcome}].slice(-256);
    delete a.busy;
    const test=metrics(a.rows.slice(-4).map(r=>r.result));
    if(test.n===4 && Math.min(test.stress,test.advantage,test.vsMomentum??Infinity)<=0) retire(s,a,at,'Failed later comparisons');
  }
}


// Compare disappearance of depth to the rest of the contemporary book.
// A disappearing order is not necessarily a trade. These hypotheses
// stay separate from measured aggressor flow. Freeze the two largest
// dislocations before seeing the following book or its membership.
function displacement(previous,frame) {
  if(!previous || frame.at<=previous.at || frame.at-previous.at>gap) return [];
  const prior=new Map(previous.rows.map(q=>[q.rule,q]));
  const rows=[];
  for(const q of frame.rows) {
    const p=prior.get(q.rule);
    if(!p || q.symbol!==p.symbol || q.time<=previous.at || q.time<=p.time) continue;
    const bid=Math.log(q.depth*(1+q.pressure)/(p.depth*(1+p.pressure)));
    const ask=Math.log(q.depth*(1-q.pressure)/(p.depth*(1-p.pressure)));
    if(Number.isFinite(bid+ask)) rows.push({p,q,bid,ask});
  }
  if(rows.length<6) return [];
  const median=field=>rows.map(r=>r[field]).sort((a,b)=>a-b)[Math.floor(rows.length/2)];
  const bids=median('bid'),asks=median('ask');
  return rows.map(({p,q,bid,ask})=>{
    const volume=(bid-bids)-(ask-asks);
    return {feed:'Relative depth',symbol:q.symbol,rule:q.rule,source:q.source,reference:p.source,
      event:q.time,received:frame.at,anchor:price({...p,received:p.received??previous.at}),
      values:{volume,bid:bid-bids,ask:ask-asks,
        absorption:volume*Math.sign(mid(q)-mid(p)),scarcity:Math.min(bid-bids,ask-asks)}};
  }).sort((a,b)=>Math.abs(b.values.volume)-Math.abs(a.values.volume)).slice(0,2);
}

// Rebuild discovery examples once from archived two-sided books. No trial,
// open position or prospective return can be inherited from a backtest.
export function timingStudy(prior,stream,frame,archive,evidence) {
  let base=prior;
  if(!base) {
    let sample,last,pending=[];
    for(const f of archive().slice(-84)) {
      if(f.at>=frame.at || (last && f.at<=last.at)) continue;
      sample=informationStudy(sample,stream,f.at,pending,f,{historical:true});
      pending=displacement(last,f);
      last=f;
    }
    if(sample) {
      base={...sample,open:[],last:undefined,cycles:0,registered:0,missed:0,closed:0,
        historical:sample.history.length,depth:last,next:pending};
      if(base.history.length) learn(base,base.at);
    }
  }
  const s=informationStudy(base,stream,frame.at,[...(base?.next??[]),...evidence.signals],frame,evidence.status);
  const depth=frame.panel??frame;
  s.next=displacement(base?.depth,depth);
  s.depth=depth;
  return s;
}

// One call per public sample. Signals must be selected before fetching the
// book. For a delayed source the receipt, not its publication, starts entry.
// All clocks in UTC ms. Only a different, strictly newer quote can advance.
export function informationStudy(previous,stream,at,signals,frame,status={}) {
  const s=structuredClone(previous??{version:2,trials:[],stream,seen:[],open:[],history:[],retired:[],
    prior:[],registered:0,closed:0,missed:0,cycles:0});
  if(s.version===1) {
    s.trials=s.active?[s.active]:[];
    delete s.active;
    s.version=2;
  }
  if(s.stream!==stream || s.version!==2 || !Number.isSafeInteger(at)) throw Error('invalid-information-stream');
  if(at<=s.at) return s;
  s.at=at;
  s.cycles++;
  s.status=status;
  const quotes=new Map();
  for(const q of frame.rows) {
    const received=q.received??frame.at;
    if(!q.source || !q.rule || !q.symbol || ![q.time,received,q.bid,q.ask,q.fee].every(Number.isSafeInteger) ||
       received>at || q.time>received || received-q.time>90000 || q.bid<=0 || q.ask<=q.bid || q.fee<0 ||
       (stream==='contracts' && q.ask>=unit)) continue;
    quotes.set(q.rule,quotes.has(q.rule)?null:{...q,received});
  }
  for(const signal of signals) {
    const {event,received,source,rule,symbol,feed,values}=signal;
    const decision=signal.scheduled??received;
    if(!Number.isSafeInteger(decision) || decision<received || decision>at ||
      (decision!==received && (stream!=='stocks' || !['SEC 8-K','SEC Form 4'].includes(signal.feed) || at-event>=4*86400000))) continue;
    if(!source || !rule || !feed || !symbol || !Number.isSafeInteger(received) || !Number.isSafeInteger(event) ||
      event>received || received>at || at-decision>gap || !Object.keys(values).length ||
      !Object.values(values).every(Number.isFinite)) continue;
    const key=digest([feed,rule,event,signal.accession??signal.driver??'']);
    if(s.seen.includes(key)) continue;
    s.seen.push(key);
    const before=s.prior.find(q=>q.rule===rule && q.symbol===symbol &&
      q.received<(signal.start??event) && event-q.received<=gap);
    const anchor=signal.anchor;
    const prior=anchor && anchor.received<event && anchor.source===signal.reference &&
      anchor.at<=anchor.received && event-anchor.received<=gap?anchor:before && price(before);
    const p={...signal,key,before:prior,age:0};
    const a=s.trials.find(t=>t.rule.feed===feed);
    if(a && !a.busy && received>a.at && qualifies(a.rule,p)) {
      a.busy=key;
      p.trial=a.id;
    }
    s.open.push(p);
    s.registered++;
  }
  const horizons=stream==='contracts'?[2,6]:stream==='stocks'?[2,6,12]:[2,6,24];
  s.open=s.open.filter(p=>{
    const q=quotes.get(p.rule),since=p.last??p.scheduled??p.received;
    const fresh=q && q.symbol===p.symbol && q.time>(p.last??p.received) && q.received>since &&
      (!q.sent || q.sent>=since) && (!q.close || q.received<q.close);
    if((fresh?q.received:at)-since>gap || !fresh) {
      if(!p.early && at-since<gap) return true;
      s.missed++;
      const active=s.trials.find(t=>t.id===p.trial && t.busy===p.key);
      if(active) {
        active.missed++;
        retire(s,active,at,'Missing execution quote');
      }
      return false;
    }
    p.last=q.received;
    if(!p.early) {p.early=price(q);return true;}
    p.age++;
    if(p.age===1) p.late=price(q);
    if(horizons.includes(p.age)) close(s,p,q,at);
    return p.age<horizons.at(-1);
  });
  s.prior=[...quotes.values()].filter(Boolean).map(q=>({...price(q),time:q.time,rule:q.rule,symbol:q.symbol}));
  s.seen=s.seen.slice(-512);
  s.history=s.history.slice(-512);
  for(const a of s.trials) if(!a.busy && at-(a.rows.at(-1)?.at??a.at)>86400000)
    retire(s,a,at,'No later occurrences');
  if(!s.status.historical && s.history.length>=4) learn(s,at);
  return s;
}

export function informationReport(s) {
  if(!s) return;
  const p=s.last;
  const byFeed=new Map();
  for(const row of s.history) {
    if(row.historical) continue;
    const key=row.feed+'/'+row.hold;
    if(!byFeed.has(key)) byFeed.set(key,{feed:row.feed,hold:row.hold,rows:[]});
    byFeed.get(key).rows.push(row.results[s.stream==='contracts' && row.values.volume<0?1:0]);
  }
  return {stream:s.stream,historical:s.historical??0,registered:s.registered,closed:s.closed,missed:s.missed,open:s.open.length,
    sources:Object.fromEntries(Object.entries(s.status).filter(([key])=>key!=='visits')),waiting:s.waiting?.length,retired:s.retired.length,tested:s.tested??0,
    screening:[...byFeed.values()].map(({feed,hold,rows})=>({feed,hold,...metrics(rows)})),
    trials:(s.trials??(s.active?[s.active]:[])).map(a=>({at:a.at,rule:a.rule,fit:a.fit,forward:verdict(a.rows)})),
    latest:p && {symbol:p.symbol,feed:p.feed,at:p.end,hold:p.hold,side:p.result.side,
      sourceLag:p.received-p.event,entryLag:p.early.received-p.received,
      wait:p.late.received-p.early.received,...p.result}};
}
