import { digest } from './experiment.mjs';
import { propose, estimate } from './strategy-search.mjs';

// Prices and fees are integers in the same units. Returns and weights
// are estimates. A rank is a simulated choice, never an order forecast.
const mean = a => a.reduce((sum,n)=>sum+n,0)/a.length;
const mid = q => (q.bid+q.ask)/2;
const day = 86400000;
const plans = {
  daily:{ lag:2, maxStep:5*day, cost:0.002, extra:0.002 },
  books:{ lag:1, maxStep:12*60000, cost:0, extra:10000 }
};

export function startRanking(stream) {
  if (!Object.hasOwn(plans,stream)) throw Error('unknown-ranking-study');
  return { version:1,stream,observations:0,groups:0,labels:0,gaps:0,attempts:0,screened:0,
    history:[],training:[],active:null,pending:null,trigger:'initial' };
}

// A version 7 tape must reproduce its original presentation of interrupted
// intervals. Upgrade a running study without altering any frozen decision.
export function upgradeRanking(s) {
  if (s.version===2) return;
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
  const choice = propose(s.stream,s.training,s.history.slice(-4).map(h=>h.name),s.trigger);
  if (!choice) return;
  const { model,board,evidence,split } = choice;
  const number = ++s.attempts;
  s.screened+=board.length;
  const identity=[s.version,s.stream,number,frame.id,evidence,model];
  if (s.version>=2) identity.push(s.hold);
  const id=digest(identity);
  s.active={ id,number,...(s.version>=2 && {hold:s.hold}),parent:prior?.id ?? null,trigger:s.trigger,model,registered:frame.at,
    source:frame.id,received:frame.received,evidence,split,phase:'validation',results:[],
    alternatives:board.slice(0,4).map(({rule,score})=>({ name:rule.name,score })) };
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
  const verdict = score.missing ? 'coverage' : score.stress<=0 ? 'costs' :
    score.stress<=score.control ? 'benchmark' : score.wins<4 ? 'unstable' : 'pass';
  if (verdict==='pass' && trial.phase==='validation') {
    trial.validation=score;
    trial.phase='holdout';
    trial.results=[];
    return;
  }
  const { id,number,registered,phase,validation }=trial;
  s.history.push({ id,number,name:trial.model.rule.name,registered,at:result.at,phase,validation,score,verdict,
    ...(s.version>=2 && {hold:s.hold}) });
  s.history=s.history.slice(-8);
  s.trigger=verdict==='pass' ? 'replicate' : verdict;
  s.active=null;
  // Repeated cost failures test whether the edge needs longer to develop.
  // Rebuild controls. Returns over a prior horizon cannot train this one.
  if (s.version>=2 && verdict==='costs' && s.history.at(-2)?.verdict==='costs' &&
      (s.history.at(-2).hold ?? 1)===s.hold) {
    s.hold=s.hold===1 ? 3 : s.hold===3 ? 6 : 1;
    s.training=[];
  }
  if (phase==='holdout' || verdict==='coverage') s.training=[];
}

function finish(s,frame,quotes,plan) {
  const p=s.pending, daily=s.stream==='daily', examples=[], selected=[], control=[];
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
    examples.push([row.x,net]);
    if (row.pick) selected.push([net,net-(daily ? plan.extra : plan.extra/row.entry)]);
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
  const plan=plans[s.stream],daily=s.stream==='daily';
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
    const price=mid(q), before=previous.get(q.key);
    if (!before || (daily && (price<500 || Math.abs(price/before-1)>0.30))) continue;
    const move=price/before-1;
    const x=[1,q.feature,daily ? Math.abs(move) : (q.ask-q.bid)/price,
      move,daily ? Math.log(price) : price/1000000];
    rows.push({ key:q.key,symbol:q.symbol,price,x });
  }
  if (daily) {
    rows.sort((a,b)=>b.x[1]-a.x[1] || a.key.localeCompare(b.key));
    rows.length=Math.min(500,rows.length);
  }
  if (rows.length<16) return;
  const picks=[];
  if (s.active) {
    const model=s.active.model;
    const ranked=rows.map(r=>({ r,value:estimate(model,r.x) }))
      .sort((a,b)=>b.value-a.value || a.r.key.localeCompare(b.r.key));
    for(const {r} of ranked.slice(0,Math.min(daily ? 10 : 5,Math.ceil(rows.length/5)))) {
      r.pick=true;
      picks.push(r.symbol);
    }
  }
  s.pending={ at:frame.at,received:frame.received,step:0,...(s.version>=2 && {attempted:!frame.historical}),forward:!frame.historical,rows,picks };
}

export function rankingReport(s) {
  if (!s) return;
  const { active,pending,previous,training,last,...report }=s;
  const step=pending?.step;
  const next=step==null ? 'Wait for comparable prices' : step<plans[s.stream].lag ?
    'Check later entry prices' : step+1<plans[s.stream].lag+(s.hold ?? 1) ?
    'Track holdings until the scheduled exit' : 'Measure exit against cash and the full panel';
  return { ...report,training:training.length,next,
    method:s.stream==='daily' ? 'Daily stock marks' : 'Short interval YES books',
    active:active && { ...active,results:undefined,progress:active.results.length,
      attemptsForward:active.results.filter(r=>r.attempted ?? r.forward).length,
      completedForward:active.results.filter(r=>r.forward && !r.missing).length },
    pending:pending && { at:pending.at,count:pending.rows.length,step,
      selected:pending.picks.length,examples:pending.picks.slice(0,6) },
    last:last && { ...last,symbols:last.symbols.slice(0,6) } };
}
