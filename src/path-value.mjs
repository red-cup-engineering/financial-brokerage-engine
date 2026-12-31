import { digest,unit } from './experiment.mjs';
import { pairedEvidence } from './validation.mjs';

const minute=60000;
// Test whether rejecting weak stories would have improved the issuer
// signal. Both policies see the same later book. No private account access.
export function scheduleValue(q,t,at) {
  const binary=q.market.strike!=null;
  const r=t.review;
  const yes=!binary || q.side==='yes';
  // A confirmation has to point in the direction of the original signal.
  const accept=r.checks.some((c,i)=>c.verdict==='Awaiting prospective test' &&
    (yes?t.branches[i].salesChange>0:t.branches[i].salesChange<0));
  const id=digest([q.id,t.id,at,yes,accept,q.cost]);
  return {id,asset:q.asset,rule:q.market.rule,close:q.market.close,binary,yes,accept,
    at,cost:q.cost,status:'Waiting for entry',due:at,deadline:Math.min(q.market.close,at+12*minute)};
}

export function compareValue(v,book,at) {
  if(v.done || at<v.due) return;
  const when=Math.max(at,book?.at??at);
  if(when>=v.deadline) return Object.assign(v,{done:when,status:'Missing price',incomplete:true,reason:v.status});
  if(!book?.quoted || book.at<=v.at || book.at<at || book.rule!==v.rule ||
    !book.source || !book.check || book.check===book.source ||
    !(book.buySize>=1 && book.sellSize>=1) || !(book.ask>=book.bid && book.bid>0) ||
    !Number.isSafeInteger(book.ask) || !Number.isSafeInteger(book.bid) ||
    (v.binary ? book.ask>=unit || book.session!=='binary':
      book.session!=='regular' || !(book.traded>v.at) || book.traded>book.at)) {
    v.status=book?.reason??'Missing corroborated price';
    return;
  }
  const ask=v.yes?book.ask:unit-book.bid,bid=v.yes?book.bid:unit-book.ask;
  const receipt={at:book.at,source:book.source,check:book.check,ask,bid,traded:book.traded};
  if(!v.entry) {
    v.entry=receipt;
    v.due=book.at+5*minute;
    v.deadline=Math.min(v.close,book.at+15*minute);
    v.status='Waiting for exit';
    return;
  }
  if(book.at<v.due || (!v.binary && book.traded<=v.entry.traded)) return;
  v.exit=receipt;
  v.done=book.at;
  v.status='Compared with cash';
  v.unfiltered=bid-v.entry.ask-2*v.cost;
  v.filtered=v.accept?v.unfiltered:0;
  v.difference=v.filtered-v.unfiltered;
  v.returnBps=10000*v.difference/(v.entry.ask+v.cost);
}

export async function testValue(s,at,quote,open=true) {
  if(!s.paths || !quote) return;
  const log=s.values??={closed:[],scored:0,missing:0};
  const v=log.active;
  if(v && at>=v.due) {
    let book;
    const q=s.pending.find(q=>q.id===v.question);
    if(q && at<v.deadline && open) {
      try {book=await quote(q);} catch {v.failures=(v.failures??0)+1;}
    }
    compareValue(v,book,at);
    if(v.done) {
      if(v.incomplete) log.missing++; else log.scored++;
      log.closed=[...log.closed,v].slice(-128);
      delete log.active;
    }
    return;
  }
  if(v || !open) return;
  for(const t of s.paths.pending) {
    // A failed numerical test cannot be rescued by a later passage.
    // Lock that veto before the additional filing request is answered.
    const r=t.review;
    if(!r || t.value || t.first || !(r.checks.every(c=>c.reasons.length) || r.completed<at)) continue;
    const q=s.pending.find(q=>q.pathStudy?.id===t.id);
    if(!q || q.market.close-at<30*minute || !Number.isSafeInteger(q.cost) || q.cost<=0) continue;
    log.active={...scheduleValue(q,t,at),question:q.id};
    t.value=log.active.id;
    return;
  }
}

export function valueReport(log) {
  if(!log) return;
  const {active,closed,scored,missing}=log;
  const differences=closed.filter(v=>!v.incomplete).map(v=>v.returnBps);
  return {active,scored,missing,recent:closed.slice(-5),
    evidence:differences.length?pairedEvidence(differences,4):undefined};
}
