import { sourceSurvey, selectProvider } from '@red-cup-engineering/web-source-acquisition-engine/survey';
import { indexedStories,searchIndex } from '@red-cup-engineering/newswire-engine/sources/publisher-index';
import { digest } from './experiment.mjs';

const words=s=>s.toLowerCase().match(/[a-z]{3,}/gu)??[];
const common=new Set(words('for the and has its who are but his her our how can new over through before more stock stocks shares price news quarter third fourth first second investors earnings report results financial analyst revenue market should will this that says after with from over billion million could company today why what their about more amid under forecast update group announces inc corporation nasdaq nyse'));
const similarity=(a,b)=>a.filter(v=>b.includes(v)).length/Math.max(a.length,b.length);
const affinity=(h,terms)=>words(h.query+' '+h.claim.replace(/^.*?may reflect /u,'').split('.')[0])
  .filter(w=>!common.has(w)&&terms.some(t=>t.slice(0,5)===w.slice(0,5))).length;

export function providers(s,host) {
  let p=s.providers.find(v=>v.host===host);
  if(!p) {
    p={host,found:s.cycles,pulls:0,hits:0,outcomes:0,skill:0};
    s.providers.push(p);
  }
  return p;
}

// Learn a two-word topic from distinct publishers. Echoes of the same
// syndicated title contribute once. This is a search lead, never a fact.
export function topics(stories,subject) {
  const skip=new Set([...common,...words(subject)]),pairs=new Map(),seen=[];
  for(const story of stories) {
    const terms=[...new Set(words(story.title).filter(w=>!skip.has(w)))];
    if(terms.length<2 || seen.some(r=>similarity(r,terms)>=0.8)) continue;
    seen.push(terms);
    const all=words(story.title);
    for(const [i,w] of all.entries()) {
      if(!i||skip.has(w)||skip.has(all[i-1])) continue;
      const pair=all[i-1]+' '+w;
      if(!pairs.has(pair)) pairs.set(pair,new Set());
      pairs.get(pair).add(story.host);
    }
  }
  return [...pairs].filter(([,hosts])=>hosts.size>1).sort((a,b)=>b[1].size-a[1].size||a[0].localeCompare(b[0]))
    .slice(0,4).map(([phrase,hosts])=>({phrase,hosts:[...hosts]}));
}

// A common name can identify a city or another business. Require the
// entire issuer name and a ticker or legal suffix in the headline itself.
const normalized=value=>String(value).normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/gu,' ').trim();
export function identifiesIssuer(q,title) {
  const name=normalized(q.subject),line=' '+normalized(title)+' ';
  if(!name || !line.includes(' '+name+' ')) return false;
  const ticker=q.market.ticker;
  if(ticker && /^[A-Z]{2,5}$/u.test(ticker) && normalized(ticker)!==name &&
    title.split(/[^A-Za-z0-9]+/u).includes(ticker)) return true;
  const legal=normalized(q.issuer?.split('/')[0]);
  if(legal && legal!==name && line.includes(' '+legal+' ')) return true;
  const suffix=legal.slice(name.length).trim().split(' ')[0];
  const forms=[['inc','incorporated'],['corp','corporation'],['ltd','limited'],['plc'],['co','company']]
    .find(group=>group.includes(suffix))??[];
  return legal.startsWith(name+' ') && forms.some(word=>line.includes(' '+name+' '+word+' '));
}

export function issuerSurvey(q,read,limit) {
  return sourceSurvey({
    limit,
    locate:query=>searchIndex(q.subject,query),
    read:url=>read(url,'bytes'),
    interpret:(page,{site})=>indexedStories(page,site),
    accept:row=>identifiesIssuer(q,row.title)
  });
}

export async function investigatePublishers(s,q,read,{focused=false,since,termsFor}={}) {
  const {search:pull,queries}=issuerSurvey(q,read,2+q.rivals.length);
  async function search(site,terms=[]) {
    const {rows,receipt}=await pull({site,terms});
    if(receipt.at!==undefined) q.at=Math.max(q.at,receipt.at);
    return since===undefined ? rows : rows.filter(r=>r.reported>since && r.reported<=r.received);
  }
  const stories=focused?[]:[...await search(undefined,q.market.ticker?[q.market.ticker]:[])];
  const candidates=[...new Set([...(q.settlement??[]),...stories.map(r=>r.host)])];
  const score=p=>(p.hits+1)/(p.pulls+2)+p.skill/(p.outcomes+5)+(s.cycles-(p.last??0))*0.005;
  const ranked=candidates.map(host=>providers(s,host));
  q.topics=topics(stories,[q.subject,q.market.ticker,q.issuer].join(' '));
  q.publishers=candidates.length;
  // Ask one of the newly identified publishers for an independent
  // observation and commission a search specific to each explanation.
  const p=selectProvider(ranked,{preferred:q.topics[0]?.hosts,score});
  if(p && !focused) {
    const rows=await search(p.host,q.topics.length?[q.topics[0].phrase]:[]);
    p.pulls++;p.last=s.cycles;
    if(rows.length) p.hits++;
    stories.push(...rows);
  }
  const seen=[];
  for(const h of q.rivals) {
    const extra=await search(undefined,termsFor?termsFor(h):[h.query]);
    h.leads=[];
    for(const r of [...extra,...stories]) {
      const terms=[...new Set(words(r.title).filter(w=>!common.has(w)))];
      if(!affinity(h,terms)||seen.some(v=>similarity(v,terms)>=0.8)||h.leads.some(v=>v.host===r.host)) continue;
      seen.push(terms);
      providers(s,r.host);
      const topic=q.topics.find(t=>r.title.toLowerCase().includes(t.phrase))?.phrase;
      h.leads.push({id:digest(r.title),host:r.host,reported:r.reported,received:r.received,source:r.source,topic});
      if(h.leads.length>=3) break;
    }
  }
  q.queries=queries;
  s.providers=s.providers.sort((a,b)=>(b.last??b.found)-(a.last??a.found)).slice(0,512);
}
