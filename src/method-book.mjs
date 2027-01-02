import { measureHitRateAndExpectancy } from '@red-cup-engineering/transaction-cost-replay-service';
import { challengeSide,discoveryReport,investigate } from './method-discovery.mjs';
import { compareValue } from './path-value.mjs';
import { chartWindow,minuteWindow,supplementBars } from './us-session.mjs';
import { pairedEvidence } from './validation.mjs';
import { digest,unit } from './experiment.mjs';

const minute=60000,day=1440*minute;
const date=at=>new Date(at).toISOString().slice(0,10);
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;

// No account, order sender or execution permission. Each method gets the
// same one-unit budget and the same later market. All amounts in micro-USD.
export function registerDecision(q,t,at) {
  const m=q.market,binary=m.strike!=null;
  if(!(at>t.at && m.close>at+70*minute) || !m.rule || !binary && !(m.reference>0 && q.baseline>-1)) return;
  const fair={};
  for(const [name,y] of Object.entries(t.forecasts)) {
    const value=binary?y:m.reference*(1+y)/(1+q.baseline);
    if(!Number.isFinite(value) || binary && (value<0 || value>1)) return;
    fair[name]=Math.floor(unit*Math.max(0,value));
    if(!Number.isSafeInteger(fair[name])) return;
  }
  if(!Object.keys(fair).length) return;
  const id=digest(['method-return-v1',t.key,m.rule,at,fair]);
  return {id,question:q.id,trial:t.key,asset:q.asset,cik:q.cik,family:t.family,at,rule:m.rule,fair,binary,yes:true,
    due:at,deadline:Math.min(at+25*minute,m.close),close:m.close,status:'Waiting for a later book'};
}

// Charge both sides of a round trip. The observed spread is already in
// the ask paid and bid received. Fees here are explicit research reserves.
const cost=(binary,price)=>binary?30000:Math.ceil(price/400);
export function markDecision(p,book,at) {
  if(p.done || at<p.due) return;
  if(at>=p.deadline) return Object.assign(p,{done:at,incomplete:true,status:'Missed observation'});
  const probe={...p,cost:0};
  compareValue(probe,book,at);
  const receipt=p.entry?probe.exit:probe.entry;
  if(!receipt || p.entry && (receipt.at<=p.entry.at || receipt.source===p.entry.source && !p.binary)) {
    p.status=probe.status;
    return;
  }
  if(!p.entry) {
    p.entry=receipt;
    const reserve=p.binary?0:Math.ceil(receipt.ask*(p.volatility?.p90??0)/100000);
    p.slippage=reserve;
    p.capital=p.binary?unit+cost(true,unit):receipt.ask+cost(false,receipt.ask);
    p.sides={};
    for(const [name,value] of Object.entries(p.fair)) {
      const no=p.binary && unit-value>unit-receipt.bid+2*cost(true,unit);
      p.sides[name]=value>receipt.ask+2*(cost(p.binary,receipt.ask)+reserve)?'buy':no?'no':'cash';
    }
    // Evaluate the selector itself on later books. Cash remains a policy.
    if(p.challenge) p.sides[p.challenge.name]=challengeSide(p);
    p.sides.selector=p.sides[p.selected]??'cash';
    p.due=receipt.at+30*minute;
    p.deadline=Math.min(receipt.at+50*minute,p.close);
    p.status='Waiting for exit';
    return;
  }
  if(!p.binary && date(receipt.at)!==date(p.entry.at)) {
    Object.assign(p,{done:at,incomplete:true,status:'Session changed'});
    return;
  }
  finish(p,receipt,false);
}

function payoff(p,exit,settled,side) {
  const paid=side==='no'?unit-p.entry.bid:p.entry.ask;
  const received=side==='no'?unit-exit.ask:exit.bid;
  const fees=side==='cash'?0:cost(p.binary,paid)+p.slippage+(settled?0:cost(p.binary,received)+p.slippage);
  const gross=side==='cash'?0:received-paid;
  return {side,gross,fees,net:gross-fees,stress:gross-2*fees};
}

function finish(p,exit,settled) {
  const rows={};
  for(const [method,side] of Object.entries({...p.sides,benchmark:'buy'}))
    rows[method]=payoff(p,exit,settled,side);
  if(p.wait?.entry && exit.at>p.wait.entry.at && (p.binary ||
    exit.source!==p.wait.entry.source && exit.traded>p.wait.entry.traded)) {
    rows.waiting=payoff(p.wait,exit,false,p.wait.sides.original);
    p.capital=Math.max(p.capital,p.wait.capital);
  }
  return Object.assign(p,{rows,done:exit.at,exit,status:settled?'Final payout':'Later bid'});
}

// Equal-weight opportunities within a UTC entry date, including abstentions.
// Different horizons and families never pool. A missing exit is censored.
function record(log,p,horizon) {
  const key=horizon+' / '+p.family;
  const group=log.groups[key]??={dates:[],missing:0};
  if(p.incomplete) group.missing++;
  else {
    const stamp=date(p.entry.at);
    let bucket=group.dates.find(d=>d.stamp===stamp);
    if(!bucket) {
      bucket={stamp,methods:{}};
      group.dates.push(bucket);
      group.dates.sort((a,b)=>a.stamp.localeCompare(b.stamp));
      group.dates=group.dates.slice(-252);
    }
    for(const [name,r] of Object.entries(p.rows)) {
      const arm=bucket.methods[name]??={n:0,trades:0,net:0,stress:0,excess:0,fees:0,paired:0};
      const scale=10000/p.capital;
      arm.n++;arm.trades+=Number(r.side!=='cash');
      arm.net+=scale*r.net;arm.stress+=scale*r.stress;arm.fees+=r.fees;
      arm.excess+=scale*(r.net-p.rows.benchmark.net);
      arm.paired+=scale*(r.net-(p.rows[p.family+' / matched']?.net??0));
    }
  }
  log.recent=[...log.recent,{...p,horizon}].slice(-64);
}

export function scores(log) {
  if(!log) return [];
  return Object.entries(log.groups).flatMap(([group,g])=>{
    const names=new Set(g.dates.flatMap(d=>Object.keys(d.methods)));
    return [...names].map(name=>{
      const rows=g.dates.map(d=>d.methods[name]).filter(Boolean);
      const series=k=>rows.map(r=>r[k]/r.n);
      const net=series('net'),evidence=pairedEvidence(net,4);
      const excess=pairedEvidence(series('excess'),4),paired=pairedEvidence(series('paired'),4);
      const stress=mean(series('stress'));
      const reliable=evidence.blocks>=4 && evidence.bootstrap.lower>0 && excess.bootstrap.lower>0 &&
        paired.bootstrap.lower>0 && stress>0 && g.missing===0;
      const {hitRate,expectancy}=measureHitRateAndExpectancy(net);
      return {group,name,days:rows.length,missing:g.missing,trades:rows.reduce((s,r)=>s+r.trades,0),
        opportunities:rows.reduce((s,r)=>s+r.n,0),fees:rows.reduce((s,r)=>s+r.fees,0),hitRate,expectancy,
        stress,excess:excess.mean,paired:paired.mean,lower:evidence.bootstrap?.lower,
        status:reliable?'Positive diagnostic':evidence.blocks<4?'Collecting dates':'Unresolved'};
    });
  });
}

// Bounded change in the research queue only. Do not confer trade authority.
export function priority(log,family) {
  const row=log?.ranking.find(r=>r.group==='30 min / '+family && r.name===family+' / linked');
  if(!row) return 1;
  const improvement=Math.min(row.stress,row.excess,row.paired);
  const value=row.missing?Math.min(0,improvement):improvement;
  return 1+0.5*Math.tanh(value/50)*row.days/(row.days+16);
}

// Freeze the research winner before fetching an entry, then measure its
// subsequent results as an additional policy. No in-sample winner returns.
export function choose(log,p) {
  const candidates=log.ranking.filter(r=>r.group==='30 min / '+p.family &&
    (Object.hasOwn(p.fair,r.name) || p.challenge?.name===r.name) && r.status==='Positive diagnostic');
  const floor=r=>Math.min(r.lower,r.stress,r.excess,r.paired);
  const best=candidates.sort((a,b)=>floor(b)-floor(a)||a.name.localeCompare(b.name))[0];
  return best?.name??'cash';
}

async function checkHistory(log,pending,at,read) {
  const q=pending.find(q=>/^[A-Z]{1,5}$/u.test(q.market.ticker) &&
    (!log.history[q.cik] || log.history[q.cik].retry<=at));
  if(!q || log.retry>at) return;
  const symbol=q.market.ticker;
  try {
    const page=await chartWindow(read,symbol);
    let bars=page.bars.filter(b=>b.at<=page.received);
    const last=bars.at(-1),start=last.at-(last.slot+1)*5*minute;
    const latest=bars.filter(b=>b.at>start);
    let supplement;
    if(latest.length>=6 && latest.length<=last.slot) {
      try {
        const detail=await minuteWindow(read,symbol);
        const result=supplementBars(latest,detail,symbol);
        bars=bars.filter(b=>b.at<=start).concat(result.bars);
        supplement={source:detail.id,at:detail.at,added:result.added,empty:result.empty};
      } catch {supplement={unavailable:true};}
    }
    const changes=bars.slice(1).flatMap((b,i)=>b.at-bars[i].at===5*minute?
      [Math.abs(10000*(b.close/bars[i].close-1))]:[]);
    if(changes.length<12 || page.received-bars.at(-1).at>5*day) throw Error('thin-window');
    changes.sort((a,b)=>a-b);
    const received=supplement?.at??page.received;
    log.history[q.cik]={symbol,source:page.id,primaryAt:page.received,supplement,at:received,retry:received+day,
      bars:bars.length,through:bars.at(-1).at,p90:changes[Math.floor(changes.length*.9)]};
    log.failures=0;
  } catch {
    log.failures++;
    log.retry=at+Math.min(60,2**Math.min(log.failures,6))*minute;
    log.history[q.cik]={symbol,unavailable:true,retry:at+3600000};
  }
}

function archive(log,p) {
  record(log,p,'30 min');
  log.open.splice(log.open.indexOf(p),1);
  log.ranking=scores(log);
}

export async function evaluateMethods(s,at,read,quote,open) {
  const net=s.network;
  if(!net || !quote) return;
  const log=net.returns??={version:1,open:[],recent:[],ranking:[],groups:{},history:{},failures:0};
  const active=new Map(s.pending.map(q=>[q.id,q]));
  const trials=net.trials.map(t=>t.refit??t).filter(t=>t.test.losses.matched!=null && active.has(t.id));
  for(const cik of Object.keys(log.history)) if(!s.pending.some(q=>String(q.cik)===cik)) delete log.history[cik];
  await checkHistory(log,trials.map(t=>active.get(t.id)),at,read);
  for(const p of [...log.open]) {
    if(at<p.deadline && active.has(p.question)) continue;
    Object.assign(p,{done:at,incomplete:true,status:'Missing later market'});
    archive(log,p);
  }
  investigate(log,at,payoff);
  if(!open) return;
  const due=log.open.filter(p=>p.due<=at && p.at<at).sort((a,b)=>Number(!!b.entry)-Number(!!a.entry)||a.deadline-b.deadline);
  for(const p of due.slice(0,2)) {
    const q=active.get(p.question);
    try {markDecision(p,await quote(q),at);}
    catch {p.status='Book unavailable';}
    if(p.done) archive(log,p);
    else if(p.binary && p.entry && !p.hold) {
      // A second ledger holds the original entry to official settlement.
      const trial=trials.find(t=>t.key===p.trial);
      if(trial && !trial.hold) {trial.hold=structuredClone(p);p.hold=true;}
    }
  }
  if(log.open.length>=6) return;
  const available=trials.filter(t=>t.at<at && !log.open.some(p=>p.cik===t.cik) &&
    !log.recent.some(p=>p.cik===t.cik && date(p.at)===date(at)) && (!t.attempted || at-t.attempted>=day));
  const t=available.sort((a,b)=>(a.attempted??0)-(b.attempted??0)||Number(!!b.edge)-Number(!!a.edge)||a.at-b.at)[0];
  if(!t) return;
  const p=registerDecision(active.get(t.id),t,at);
  t.attempted=at;
  if(p) {
    if(log.discovery.active) p.challenge=log.discovery.active;
    p.selected=choose(log,p);
    const h=log.history[p.cik];
    if(h?.source && h.at<at && at-h.at<=day && h.symbol===active.get(t.id).market.ticker) p.volatility=h;
    log.open.push(p);
  }
}

export function closeMethods(net,trial,outcome) {
  const log=net.returns;
  if(!log) return;
  const p=trial.hold;
  if(p && !p.done) {
    if(!outcome.invalid && outcome.source && outcome.published>p.entry.at && outcome.at>=outcome.published && [0,1].includes(outcome.yes)) {
      const value=outcome.yes*unit;
      finish(p,{at:outcome.at,bid:value,ask:value,source:outcome.source},true);
    } else Object.assign(p,{incomplete:true,done:outcome.at,status:'Invalid settlement'});
    record(log,p,'Settlement');
    log.ranking=scores(log);
  }
}

export function returnReport(net) {
  const log=net.returns;
  if(!log) return;
  const history=Object.values(log.history).filter(h=>h.source);
  return {discovery:discoveryReport(log),open:log.open.map(p=>({asset:p.asset,status:p.status,due:p.due,selected:p.selected})),
    holding:net.trials.filter(t=>(t.refit??t).hold).length,
    incomplete:Object.values(log.groups).reduce((s,g)=>s+g.missing,0),
    added:history.reduce((n,h)=>n+(h.supplement?.added??0),0),markets:history.length,bars:history.reduce((s,h)=>s+h.bars,0),failures:log.failures,
    ranking:log.ranking,recent:log.recent.slice(-4).map(({asset,horizon,status})=>({asset,horizon,status}))};
}
