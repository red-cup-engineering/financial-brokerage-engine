import { investigate, freezeBasket, settleBasket } from './hypotheses.mjs';
import { digest } from './experiment.mjs';
import { simulateEventDrivenExecution } from '@red-cup-engineering/transaction-cost-replay-service';
import { discoveryAllocation } from './allocation.mjs';
import { compareSearch, propose, shortlist, synthesize } from './strategy-search.mjs';

// Prices and fees are integers in the same units. Returns and weights
// are estimates. A rank is a simulated choice, never an order forecast.
const mean = a => a.reduce((sum,n)=>sum+n,0)/a.length;
const mid = q => (q.bid+q.ask)/2;
const day = 86400000;
const dailyPlan={ lag:2, maxStep:5*day, cost:0.002, extra:0.002 };
const plans = {
  daily:dailyPlan, issuers:dailyPlan,
  us:{lag:1,maxStep:300000,extra:0.001,cost:0},
  intraday:{ lag:1, maxStep:12*60000, cost:0.001, extra:0.001 },
  books:{ lag:1, maxStep:12*60000, cost:0, extra:10000 }
};

const bookCost=x=>Math.round(x[4]*1000000*(1+x[2]/2))+30000;
function allocation(stream,multiple=1) {
  const plan=plans[stream];
  return { multiple,limit:plan===dailyPlan ? 10 : 5,
    // x[4] is YES midpoint in dollars. x[2] is spread over midpoint.
    stress:plan!==plans.books ? ()=>plan.extra :
      x=>plan.extra/bookCost(x),
    // A future ask is unknown. Never require a price improvement for
    // the model to have a chance of clearing stress at a dollar exit.
    ...(plan===plans.books && { payout:(x,threshold)=>{
      const cost=bookCost(x), room=1000000-30000-cost;
      return { ceiling:room/cost,feasible:room>threshold*plan.extra };
    } }) };
}

export function startRanking(stream) {
  if (!Object.hasOwn(plans,stream)) throw Error('unknown-ranking-study');
  return { version:5,hold:1,stream,observations:0,groups:0,labels:0,gaps:0,attempts:0,screened:0,
    history:[],training:[],active:null,pending:null,trigger:'initial' };
}

// Fit only on closed discovery groups. The final third supplies a later
// cost screen and stake history. Never revise the active trial or backdate
// a new challenge onto an existing entry. This portfolio has no order port.
export function refreshChallenger(s,at) {
  if (!s || s.training.length<6 || s.active?.phase==='holdout') {
    if (s) delete s.challenger;
    return;
  }
  const recent=s.history.slice(-4).map(h=>h.name);
  const id=digest([3,s.stream,s.hold,s.training,s.trigger,recent,s.attempts]);
  if (s.challenger?.id!==id) {
    const model=synthesize(s.stream,s.training,recent,s.trigger,s.attempts+1);
    if (!model) { delete s.challenger; return; }
    const policy=allocation(s.stream);
    const screen=s.training.slice(Math.floor(s.training.length*2/3)).map(group=>{
      const rows=group.rows.map(([x,net,stress],i)=>({key:String(i),x,net,stress}));
      const slots=shortlist(model,rows,policy);
      const stressed=mean(slots.map(r=>r.invest ? r.net-(r.stress ?? r.hurdle) : 0));
      return {at:group.at,stressed,benchmark:mean(rows.map(r=>r.net)),slots};
    });
    const returns=screen.map(g=>g.stressed);
    const diagnostic=discoveryAllocation(screen.at(-1).slots,returns,id);
    const comparison=compareSearch(s.stream,s.training,policy);
    s.challenger={id,at,model,returns,diagnostic,...(comparison && {comparison}),screened:returns.length,
      excess:mean(screen.map(r=>r.stressed-Math.max(0,r.benchmark)))};
  }
  const p=s.pending,c=s.challenger;
  if (!p || p.step!==0 || !p.forward || p.challenge || p.received<at) return;
  const slots=shortlist(c.model,p.rows.map(({key,x,symbol})=>({key,x,symbol})),allocation(s.stream));
  const plan=discoveryAllocation(slots,c.returns,id);
  p.challenge={id,at,program:c.model.program.program,cash:plan.cash,
    positions:slots.map(({key,symbol,value},i)=>({key,symbol,value,weight:plan.weights[i]}))};
}

function launch(s,frame) {
  if (s.active || s.training.length<6) return;
  const prior = s.history.at(-1);
  const choice = propose(s.stream,s.training,s.history.slice(-4).map(h=>h.name),s.trigger,
    allocation(s.stream),s.attempts+1);
  if (!choice) return;
  const { model,board,evidence,split } = choice;
  const number = ++s.attempts;
  s.screened+=board.length;
  const id=digest([s.version,s.stream,number,frame.id,evidence,model,s.hold,choice.multiple]);
  s.active={ id,number,lineage:choice.lineage,...(choice.comparison && {comparison:choice.comparison}),...(choice.synthesis && {synthesis:choice.synthesis}),multiple:choice.multiple,hold:s.hold,parent:prior?.id ?? null,trigger:s.trigger,model,registered:frame.at,
    source:frame.id,received:frame.received,evidence,split,phase:'validation',results:[],
    alternatives:board.slice(0,4).map(({rule,score,multiple})=>({ name:rule.name,score,multiple })) };
}

function assess(s,result) {
  const trial = s.active;
  trial.results.push(result);
  const rows = trial.results;
  if (!result.missing && rows.length<6) return;
  const score = { groups:rows.length,net:result.missing ? null : mean(rows.map(r=>r.net)),
    stress:result.missing ? null : mean(rows.map(r=>r.stress)),
    control:mean(rows.map(r=>r.control)),wins:rows.filter(r=>r.stress>Math.max(0,r.control)).length,
    missing:rows.reduce((n,r)=>n+r.missing,0),prospective:rows.filter(r=>r.forward).length };
  score.attempted=rows.filter(r=>r.attempted).length;
  if (trial.multiple) {
    score.invested=rows.reduce((n,r)=>n+r.pair.invested,0);
    score.slots=rows.reduce((n,r)=>n+r.pair.slots,0);
    score.forcedStress=score.missing ? null : mean(rows.map(r=>r.pair.forcedStress));
  }
  const verdict = score.missing ? 'coverage' : score.invested===0 ? 'idle' : score.stress<=0 ? 'costs' :
    score.stress<=score.control ? 'benchmark' : score.wins<4 ? 'unstable' : 'pass';
  if (verdict==='pass' && trial.phase==='validation') {
    trial.validation=score;
    trial.phase='holdout';
    trial.results=[];
    return;
  }
  const { id,number,registered,phase,validation }=trial;
  s.history.push({ id,number,name:trial.model.rule.name,registered,at:result.at,phase,validation,score,verdict,
    hold:s.hold,...(trial.multiple && {multiple:trial.multiple}) });
  s.history=s.history.slice(-8);
  s.trigger=verdict==='pass' ? 'replicate' : verdict;
  s.active=null;
  // Repeated cost failures test whether the edge needs longer to develop.
  // Rebuild controls. Returns over a prior horizon cannot train this one.
  const unproductive=v=>v==='costs' || v==='idle';
  if (unproductive(verdict) && unproductive(s.history.at(-2)?.verdict) &&
      (s.history.at(-2).hold ?? 1)===s.hold) {
    s.hold=s.hold===1 ? 3 : s.hold===3 ? 6 : 1;
    s.training=[];
  }
  if (phase==='holdout' || verdict==='coverage') s.training=[];
}

// A one-share-equivalent lot can trade up to 1% of the observed
// five-minute volume. The simulated exit must completely flatten the lot.
function barReturn(p,row,exit,at) {
  const market=(price,volume)=>({share:{price:price/1000000,volume}});
  const iso=n=>new Date(n).toISOString();
  const report=simulateEventDrivenExecution({initialCapital:row.entry/1000000,
    execution:{maximumParticipationRate:0.01,spreadBps:5,impactBpsAtFullParticipation:20},
    periodsPerYear:1,periods:[
      {at:iso(p.at),fillAt:iso(p.entryAt),outcomeAt:iso(at),market:market(row.entry,row.volume),
        weights:{share:1},realizedReturns:{share:exit.bid/row.entry-1}},
      {at:iso(at),fillAt:iso(at),outcomeAt:iso(at+1),market:market(exit.bid,exit.volume),
        weights:{},realizedReturns:{share:0}}
    ]});
  return Object.keys(report.finalWeights).length ? null : report.metrics.totalReturn;
}

function finish(s,frame,quotes,plan) {
  const p=s.pending, daily=plans[s.stream]===dailyPlan, examples=[], selected=[], control=[];
  const stressed=new Map();
  const weights=new Map(p.challenge?.positions.map(r=>[r.key,r.weight]));
  let challengeNet=0,challengeStress=0,missingWeight=false;
  let missing=0;
  for (const row of p.rows) {
    const exit=quotes.get(row.key);
    const ratio=exit && row.entry ? (exit.bid-exit.fee)/row.entry : null;
    // Check all legs of the path, including a potential split before entry.
    if (!Number.isFinite(ratio) || (daily && (ratio<0.7 || ratio>1.3))) {
      if (weights.get(row.key)>0) missingWeight=true;
      if (row.pick) missing++;
      continue;
    }
    const net=plan===plans.us ? barReturn(p,row,exit,frame.at) : ratio-1-plan.cost;
    if(net===null) { if(row.pick) missing++; continue; }
    control.push(net);
    const stress=plan!==plans.books ? plan.extra : plan.extra/row.entry;
    const weight=weights.get(row.key) ?? 0;
    stressed.set(row.key,net-stress);
    challengeNet+=weight*net;
    challengeStress+=weight*(net-stress);
    examples.push([row.x,net,stress]);
    if (row.pick) selected.push([net,net-stress,row.invest]);
  }
  const gap=control.length < Math.max(s.stream==='us'?5:12,p.rows.length*0.85);
  if (p.challenge) {
    const measured=!gap && !missingWeight && p.forward && !frame.historical && p.entryAt>p.challenge.at;
    s.challengeResult={id:p.challenge.id,program:p.challenge.program,at:frame.at,
      measured,cash:p.challenge.cash,net:measured ? challengeNet : null,stress:measured ? challengeStress : null,
      benchmark:measured ? mean(control) : null};
  }
  settleBasket(s,frame,stressed,control,gap);
  if (gap || missing) s.gaps++;
  if (!gap && s.active?.phase!=='holdout') {
    const n=Math.min(examples.length,96);
    s.training.push({ at:frame.at,sources:[frame.id],rows:Array.from({length:n},(_,i)=>examples[Math.floor(i*examples.length/n)]) });
    s.training=s.training.slice(-12);
  }
  s.groups++;
  s.labels+=control.length;
  if (s.active) {
    const result={ at:frame.at,decision:p.at,entry:p.entryAt,forward:p.forward,
      missing:gap ? Math.max(1,missing) : missing,covered:control.length,total:p.rows.length,
      net:missing || gap ? null : selected.length ? mean(selected.map(r=>r[0])) : 0,
      stress:missing || gap ? null : selected.length ? mean(selected.map(r=>r[1])) : 0,
      control:control.length ? mean(control) : 0 };
    result.attempted=p.attempted;
    result.forward=Boolean(p.forward && !result.missing && p.entryAt>p.received && !frame.historical);
    if (p.slots) {
      const pair={ slots:p.slots.length,invested:p.slots.filter(r=>r.invest).length,
        forcedNet:result.net,forcedStress:result.stress,
        net:result.missing ? null : mean(selected.map(([net,,invest])=>invest ? net : 0)),
        stress:result.missing ? null : mean(selected.map(([,stress,invest])=>invest ? stress : 0)) };
      result.pair=pair;
      const totals=s.comparison ??= { complete:0,incomplete:0,slots:0,invested:0,stress:0,forcedStress:0 };
      if (result.missing) totals.incomplete++;
      else {
        totals.complete++;
        for (const key of ['slots','invested','stress','forcedStress']) totals[key]+=pair[key];
      }
      if (s.active.multiple) {
        result.net=pair.net;
        result.stress=pair.stress;
      }
    }
    s.last={ ...result,trial:s.active.id,symbols:p.picks };
    assess(s,result);
  }
  s.pending=null;
}

/** Advance caller-owned state once per market time.
 * @param {object} s Persisted experiment state
 * @param {{at:number,received:number,id:string,rows:object[],historical?:boolean,gap?:boolean}} frame Times in UTC milliseconds
 */
export function rankFrame(s,frame) {
  const plan=plans[s.stream],daily=plans[s.stream]===dailyPlan;
  if (!Number.isSafeInteger(frame.at) || !Number.isSafeInteger(frame.received) ||
      frame.at>frame.received || !frame.id) throw Error('invalid-ranking-frame');
  if (s.at>=frame.at) return;
  const quotes=new Map();
  for (const q of frame.rows) {
    if (!q.key || !q.symbol || quotes.has(q.key) || ![q.bid,q.ask,q.fee].every(Number.isSafeInteger) ||
        q.ask<q.bid || q.bid<=0 || q.fee<0 || !Number.isFinite(q.feature)) throw Error('invalid-ranking-quote');
    quotes.set(q.key,q);
  }
  s.version=5;
  const continuous=s.at && frame.at-s.at<=plan.maxStep;
  s.observations++;
  const previous=new Map(continuous ? s.previous : []);
  s.at=frame.at;
  s.previous=frame.rows.map(q=>[q.key,mid(q)]);
  if (s.pending) {
    const p=s.pending;
    p.step++;
    if (!continuous || frame.gap) p.broken=true;
    if (p.step<=plan.lag) {
      for (const r of p.rows) {
        const q=quotes.get(r.key);
        if (!q || p.broken || (daily && Math.abs(q.ask/r.price-1)>0.30)) r.missing=true;
        if (!r.missing && p.step===plan.lag) {
          r.entry=q.ask+q.fee;
          if (plan===plans.us) r.volume=q.volume;
        }
      }
      if (p.step===plan.lag) {
        p.entryAt=frame.at;
        if (p.received>=frame.at || frame.historical) p.forward=false;
      }
      if (!p.broken) return;
    }
    if (!p.broken && p.step<plan.lag+s.hold) {
      for (const r of p.rows) {
        const q=quotes.get(r.key);
        if (!q || (daily && Math.abs(q.ask/r.entry-1)>0.3)) r.entry=null;
      }
      return;
    }
    finish(s,frame,p.broken ? new Map() : quotes,plan);
  }
  if (!continuous || frame.gap) return;
  launch(s,frame);
  const rows=[];
  for (const q of quotes.values()) {
    if (q.exitOnly) continue;
    const price=mid(q), before=previous.get(q.key);
    if (!before || (daily && (price<500 || Math.abs(price/before-1)>0.30))) continue;
    const move=price/before-1;
    const x=s.stream==='us' ? q.vector : [1,q.feature,daily ? Math.abs(move) : (q.ask-q.bid)/price,
      move,daily ? Math.log(price) : price/1000000];
    rows.push({ key:q.key,symbol:q.symbol,price,x });
  }
  if (s.stream==='daily') {
    rows.sort((a,b)=>b.x[1]-a.x[1] || a.key.localeCompare(b.key));
    rows.length=Math.min(500,rows.length);
  }
  if (rows.length<(s.stream==='us'?6:16)) return;
  const picks=[];
  let slots;
  if (s.active) {
    const model=s.active.model;
    const policy=allocation(s.stream,s.active.multiple);
    slots=shortlist(model,rows.map(r=>({key:r.key,x:r.x,r})),policy)
      .map(({r,value,hurdle,invest,ceiling})=>{
        r.pick=true;
        r.invest=invest;
        picks.push(r.symbol);
        return { symbol:r.symbol,value,hurdle,invest,...(ceiling!=null && {ceiling}) };
      });
  }
  s.pending={ at:frame.at,received:frame.received,step:0,attempted:!frame.historical,forward:!frame.historical,rows,picks,...(slots && {slots}) };
  if(s.inquiry) freezeBasket(s,allocation(s.stream));
}

// Return aggregate historical evidence only. The running study never
// inherits a registration, position or forward result from this replay.
export function historicalComparison(s) {
  const { complete=0,incomplete=0,invested=0,slots=0,stress,forcedStress }=s.comparison ?? {};
  return { observations:s.observations,screened:s.screened,trials:s.attempts,complete,incomplete,
    invested,slots,stress:complete ? stress/complete : null,forcedStress:complete ? forcedStress/complete : null };
}

export function rankingReport(s) {
  if (!s) return;
  const { active,pending,previous,training,last,comparison,...report }=s;
  const step=pending?.step;
  const next=s.stream==='us' ? 'Resume this cohort on its next captured session' : step==null ? 'Wait for comparable prices' : step<plans[s.stream].lag ?
    'Check later entry prices' : step+1<plans[s.stream].lag+s.hold ?
    'Track holdings until the scheduled exit' : 'Measure exit against cash and the full panel';
  return { ...report,training:training.length,next,
    method:s.stream==='us' ? 'US five-minute bar replay' : s.stream==='issuers' ? 'SEC forecasts and daily stock valuations' : s.stream==='intraday' ? 'XGAT intraday replay' : s.stream==='daily' ? 'Daily stock marks' : 'Short interval YES books',
    active:active && { ...active,results:undefined,progress:active.results.length,
      attemptsForward:active.results.filter(r=>r.attempted ?? r.forward).length,
      completedForward:active.results.filter(r=>r.forward && !r.missing).length },
    pending:pending && { challenge:pending.challenge,at:pending.at,received:pending.received,count:pending.rows.length,step,
      selected:active?.multiple ? pending.slots.filter(r=>r.invest).length : pending.picks.length,
      examples:(active?.multiple ? pending.slots.filter(r=>r.invest).map(r=>r.symbol) : pending.picks).slice(0,6),
      ...(pending.slots && { slots:pending.slots }) },
    last:last && { ...last,symbols:last.symbols.slice(0,6) } };
}

// Run once after a sample. Preserve the clock of the most recent receipt.
export async function researchHypotheses(study,at) {
  if (!study || !['books','daily','us'].includes(study.stream)) return;
  const policy=allocation(study.stream);
  await investigate(study,Math.max(at,study.at ?? 0,study.pending?.received ?? 0),policy);
  freezeBasket(study,policy);
}
