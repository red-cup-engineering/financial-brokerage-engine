import { digest } from './experiment.mjs';
import { propose, estimate, shortlist } from './strategy-search.mjs';

// Prices and fees are integers in the same units. Returns and weights
// are estimates. A rank is a simulated choice, never an order forecast.
const mean = a => a.reduce((sum,n)=>sum+n,0)/a.length;
const mid = q => (q.bid+q.ask)/2;
const day = 86400000;
const dailyPlan={ lag:2, maxStep:5*day, cost:0.002, extra:0.002 };
const plans = {
  daily:dailyPlan, issuers:dailyPlan,
  books:{ lag:1, maxStep:12*60000, cost:0, extra:10000 }
};

const bookCost=x=>Math.round(x[4]*1000000*(1+x[2]/2))+30000;
function allocation(stream,multiple=1,bounded=false) {
  const plan=plans[stream];
  return { multiple,limit:plan===dailyPlan ? 10 : 5,
    // x[4] is YES midpoint in dollars. x[2] is spread over midpoint.
    stress:plan===dailyPlan ? ()=>plan.extra :
      x=>plan.extra/bookCost(x),
    // A future ask is unknown. Never require a price improvement for
    // the model to have a chance of clearing stress at a dollar exit.
    ...(bounded && plan===plans.books && { payout:(x,threshold)=>{
      const cost=bookCost(x), room=1000000-30000-cost;
      return { ceiling:room/cost,feasible:room>threshold*plan.extra };
    } }) };
}

export function startRanking(stream) {
  if (!Object.hasOwn(plans,stream)) throw Error('unknown-ranking-study');
  return { version:1,stream,observations:0,groups:0,labels:0,gaps:0,attempts:0,screened:0,
    history:[],training:[],active:null,pending:null,trigger:'initial' };
}

// A version 7 tape must reproduce its original presentation of interrupted
// intervals. Upgrade a running study without altering any frozen decision.
export function upgradeRanking(s) {
  if (s.version>=2) return;
  s.version=2;
  s.hold=1;
  for (const row of s.active?.results ?? []) {
    row.attempted=row.forward;
    if (row.missing) row.forward=false;
  }
  if (s.last) {
    s.last.attempted=s.last.forward;
    if (s.last.missing) s.last.forward=false;
  }
}

function launch(s,frame) {
  if (s.active || s.training.length<6) return;
  const prior = s.history.at(-1);
  const choice = propose(s.stream,s.training,s.history.slice(-4).map(h=>h.name),s.trigger,
    s.version>=3 ? allocation(s.stream,1,s.version>=4) : undefined);
  if (!choice) return;
  const { model,board,evidence,split } = choice;
  const number = ++s.attempts;
  s.screened+=board.length;
  const identity=[s.version,s.stream,number,frame.id,evidence,model];
  if (s.version>=2) identity.push(s.hold);
  if (choice.multiple) identity.push(choice.multiple);
  const id=digest(identity);
  s.active={ id,number,...(s.version>=4 && {bounded:true}),...(choice.multiple && {multiple:choice.multiple}),...(s.version>=2 && {hold:s.hold}),parent:prior?.id ?? null,trigger:s.trigger,model,registered:frame.at,
    source:frame.id,received:frame.received,evidence,split,phase:'validation',results:[],
    alternatives:board.slice(0,4).map(({rule,score,multiple})=>({ name:rule.name,score,...(multiple && {multiple}) })) };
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
  if (s.version>=2) score.attempted=rows.filter(r=>r.attempted).length;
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
    ...(s.version>=2 && {hold:s.hold}),...(trial.multiple && {multiple:trial.multiple}) });
  s.history=s.history.slice(-8);
  s.trigger=verdict==='pass' ? 'replicate' : verdict;
  s.active=null;
  // Repeated cost failures test whether the edge needs longer to develop.
  // Rebuild controls. Returns over a prior horizon cannot train this one.
  const unproductive=v=>v==='costs' || (s.version>=3 && v==='idle');
  if (s.version>=2 && unproductive(verdict) && unproductive(s.history.at(-2)?.verdict) &&
      (s.history.at(-2).hold ?? 1)===s.hold) {
    s.hold=s.hold===1 ? 3 : s.hold===3 ? 6 : 1;
    s.training=[];
  }
  if (phase==='holdout' || verdict==='coverage') s.training=[];
}

function finish(s,frame,quotes,plan) {
  const p=s.pending, daily=plans[s.stream]===dailyPlan, examples=[], selected=[], control=[];
  let missing=0;
  for (const row of p.rows) {
    const exit=quotes.get(row.key);
    const ratio=exit && row.entry ? (exit.bid-exit.fee)/row.entry : null;
    // Check all legs of the path, including a potential split before entry.
    if (!Number.isFinite(ratio) || (daily && (ratio<0.7 || ratio>1.3))) {
      if (row.pick) missing++;
      continue;
    }
    const net=ratio-1-plan.cost;
    control.push(net);
    const stress=daily ? plan.extra : plan.extra/row.entry;
    examples.push(s.version>=3 ? [row.x,net,stress] : [row.x,net]);
    if (row.pick) selected.push([net,net-stress,row.invest]);
  }
  const gap=control.length < Math.max(12,p.rows.length*0.85);
  if (gap || missing) s.gaps++;
  if (!gap && s.active?.phase!=='holdout') {
    const n=Math.min(examples.length,96);
    s.training.push({ at:frame.at,rows:Array.from({length:n},(_,i)=>examples[Math.floor(i*examples.length/n)]) });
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
    if (s.version>=2) {
      result.attempted=p.attempted ?? p.forward;
      result.forward=Boolean(p.forward && !result.missing && p.entryAt>p.received && !frame.historical);
    }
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
 * @param {number} version Version 1 reproduces market tape 7.
 */
export function rankFrame(s,frame,version=2) {
  if (version>=2) upgradeRanking(s);
  if (version>=3) s.version=version;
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
        if (!r.missing && p.step===plan.lag) r.entry=q.ask+q.fee;
      }
      if (p.step===plan.lag) {
        p.entryAt=frame.at;
        if (p.received>=frame.at || frame.historical) p.forward=false;
      }
      if (!p.broken) return;
    }
    if (!p.broken && p.step<plan.lag+(s.hold ?? 1)) {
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
    const x=[1,q.feature,daily ? Math.abs(move) : (q.ask-q.bid)/price,
      move,daily ? Math.log(price) : price/1000000];
    rows.push({ key:q.key,symbol:q.symbol,price,x });
  }
  if (s.stream==='daily') {
    rows.sort((a,b)=>b.x[1]-a.x[1] || a.key.localeCompare(b.key));
    rows.length=Math.min(500,rows.length);
  }
  if (rows.length<16) return;
  const picks=[];
  let slots;
  if (s.active) {
    const model=s.active.model;
    if (s.version>=3) {
      // Leave any registered version 3 cash policy unchanged. Older
      // mandatory baskets use the new rule only as a comparison.
      const bounded=s.version>=4 && (s.active.bounded || !s.active.multiple);
      const policy=allocation(s.stream,s.active.multiple,bounded);
      slots=shortlist(model,rows.map(r=>({key:r.key,x:r.x,r})),policy)
        .map(({r,value,hurdle,invest,ceiling})=>{
          r.pick=true;
          r.invest=invest;
          picks.push(r.symbol);
          return { symbol:r.symbol,value,hurdle,invest,...(ceiling!=null && {ceiling}) };
        });
    } else {
      const ranked=rows.map(r=>({ r,value:estimate(model,r.x) }))
        .sort((a,b)=>b.value-a.value || a.r.key.localeCompare(b.r.key));
      for(const {r} of ranked.slice(0,Math.min(daily ? 10 : 5,Math.ceil(rows.length/5)))) {
        r.pick=true;
        picks.push(r.symbol);
      }
    }
  }
  s.pending={ at:frame.at,received:frame.received,step:0,...(s.version>=2 && {attempted:!frame.historical}),forward:!frame.historical,rows,picks,...(slots && {slots}) };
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
  const next=step==null ? 'Wait for comparable prices' : step<plans[s.stream].lag ?
    'Check later entry prices' : step+1<plans[s.stream].lag+(s.hold ?? 1) ?
    'Track holdings until the scheduled exit' : 'Measure exit against cash and the full panel';
  return { ...report,training:training.length,next,
    method:s.stream==='issuers' ? 'SEC forecasts and daily stock valuations' : s.stream==='daily' ? 'Daily stock marks' : 'Short interval YES books',
    active:active && { ...active,results:undefined,progress:active.results.length,
      attemptsForward:active.results.filter(r=>r.attempted ?? r.forward).length,
      completedForward:active.results.filter(r=>r.forward && !r.missing).length },
    pending:pending && { at:pending.at,...(s.version>=3 && {received:pending.received}),count:pending.rows.length,step,
      selected:active?.multiple ? pending.slots.filter(r=>r.invest).length : pending.picks.length,
      examples:(active?.multiple ? pending.slots.filter(r=>r.invest).map(r=>r.symbol) : pending.picks).slice(0,6),
      ...(pending.slots && { slots:pending.slots }) },
    last:last && { ...last,symbols:last.symbols.slice(0,6) } };
}
