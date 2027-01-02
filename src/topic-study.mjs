import { revisitSource } from '@red-cup-engineering/web-source-acquisition-engine/survey';
import { digest } from './experiment.mjs';
import { providers,issuerSurvey } from './publisher-research.mjs';

const day=86400000;
const normalize=text=>text.toLowerCase().replace(/[^a-z0-9]+/gu,' ').trim();

// An unseen phrase shared by distinct publishers generates a new test.
// Register opposing predictions and the observation that discriminates
// between them before asking for any later evidence.
export function registerTopic(s,q) {
  const item=q.topics.find(t=>!s.pending.some(r=>r.topic?.phrase===t.phrase));
  if(!item) return;
  const [higher,lower]=q.rivals.slice().sort((a,b)=>b.sales-a.sales);
  if(higher.sales===lower.sales) return;
  q.topic={...item,id:digest([q.id,item.phrase,q.at]),registered:q.at,after:q.at+day,until:q.at+8*day,checks:0,
    hypothesis:'If new publishers keep covering “'+item.phrase+'”, does the higher sales estimate beat the lower one?',
    persistent:higher.id,transient:lower.id,challengers:[]};
}

// Never retime a headline to before receipt. A missing response cannot
// supply negative evidence. The condition must close before the outcome.
export async function followTopic(s,at,read) {
  for(const q of s.pending) {
    const t=q.topic;
    if(t && !t.verdict && at>t.until) t.verdict='Incomplete';
  }
  const q=s.pending.filter(q=>q.topic && !q.topic.verdict && at>=q.topic.after && at<q.market.close)
    .sort((a,b)=>a.topic.after-b.topic.after)[0];
  if(!q) return;
  const t=q.topic;
  const survey=issuerSurvey(q,read,1);
  const result=await revisitSource(t,{at,interval:day,until:Math.min(q.market.close,t.until),
    search:()=>survey.search({terms:[t.phrase]})});
  if(result.status==='expired') {t.verdict='Incomplete';return;}
  Object.assign(t,result.next);
  if(result.status==='retry') {s.failures++;return;}
  if(result.status!=='observed') return;
  const rows=result.rows.filter(r=>r.reported>t.registered && normalize(r.title).includes(t.phrase));
  for(const row of rows) {
    const id=digest(normalize(row.title));
    if(t.hosts.includes(row.host)||t.challengers.some(c=>c.host===row.host||c.id===id)) continue;
    providers(s,row.host);
    t.challengers.push({id,host:row.host,reported:row.reported,source:row.source});
    if(t.challengers.length===2) break;
  }
  if(t.challengers.length===2 || t.checks>=3) {
    t.verdict=t.challengers.length===2?'persistent':'transient';
    t.decided=result.received;
    t.prediction=t[t.verdict];
  }
}
