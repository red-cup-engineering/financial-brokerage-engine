import { observeResearch } from './research-returns.mjs';
import { evaluateMethods } from './method-book.mjs';
import { factsUrl } from '@red-cup-engineering/issuer-research-media-service/economic-drivers';
import { prefix,sessions,stockFrame,dailyVolume } from './equity-evidence.mjs';
import { compareValue } from './path-value.mjs';
import { unit } from './experiment.mjs';

const day=86400000;
async function context(s,at,read,daily,archive) {
  const lab=s.transfers;
  if(lab.context?.next>at) return;
  try {
    let frame,date;
    if(daily?.id && daily.date) {
      date=daily.date;
      frame=stockFrame({id:daily.id,at:daily.received,data:archive(daily.id,'bytes')},date);
    } else {
      const nav=await read(prefix+'NAV_History.CSV','bytes');
      for(const d of sessions(nav.data,nav.at).slice(-2).reverse()) {
        if(Date.parse(d)+day>at) continue;
        try {frame=stockFrame(await read(prefix+'FundHoldings_'+d+'.CSV','bytes'),d);date=d;break;}
        catch {continue;}
      }
    }
    if(!frame || frame.at+5*day<at || frame.at+day>at) throw Error('missing-frame');
    const names=new Set(s.pending.map(q=>q.market.ticker));
    const rows=frame.rows.filter(r=>names.has(r.symbol));
    const v=await dailyVolume(null,date,at,rows,read);
    const volume=new Map(v?.matched);
    lab.context={date,price:frame.id,volume:v?.source,next:at+(v?.source?3600000:600000),
      rows:rows.filter(r=>rows.filter(x=>x.symbol===r.symbol).length===1)
        .map(({key,symbol,bid})=>({key,symbol,cents:bid,volume:volume.get(key)}))};
  } catch {lab.context={next:at+600000,rows:[],missing:true};}
}

// SEC annual and interim disclosures are incomplete between reports.
// A positive flag censors raw-price comparisons. Silence is not evidence
// of no distribution, and the study never reports total returns.
export function actionScreen(page,cik,after) {
  const gaap=page.data.facts?.['us-gaap'];
  if(!gaap || Number(page.data.cik)!==cik) throw Error('identity');
  const events=[];
  for(const [tag,f] of Object.entries(gaap)) {
    if(!/StockSplit|DividendsPerShare|CommonStockDividends|StockDividend/u.test(tag)) continue;
    for(const x of Object.values(f.units??{}).flat()) {
      if(Date.parse(x.filed)+day>page.at || Date.parse(x.end)<after || !Number.isFinite(x.val) || !x.val) continue;
      events.push({tag,end:x.end,filed:x.filed,accession:x.accn});
    }
  }
  return {source:page.id,at:page.at,events:events.slice(-8)};
}

function close(log,p,bid,status) {
  if(p.done) return;
  p.done=true;p.status=status;
  if(p.entry) log.reserved-=p.reserved;
  if(bid==null) {log.incomplete++;return;}
  p.net=bid-p.reserved;
  log.scored++;
  for(const [name,accept] of [['original',true],['screened',p.accept]]) {
    const account=log[name];
    account.realized+=accept?p.net:0;
    account.high=Math.max(account.realized,account.high);
    account.drawdown=Math.max(account.drawdown,account.high-account.realized);
    if(!accept) account.skipped+=p.net;
  }
}

export function settlePolicies(lab,t,outcome) {
  const p=t.policy;
  if(!p || p.done) return;
  if(!p.binary || !p.entry || outcome.invalid || !(outcome.published>p.entry.at) || !t.result?.source)
    return close(lab.policies,p,null,'Incomplete at resolution');
  p.exit={source:outcome.source,at:outcome.at};
  close(lab.policies,p,Number(p.yes===Boolean(outcome.yes))*unit,'Settled');
}

const account=()=>({realized:0,high:0,drawdown:0,skipped:0});
export async function observePolicies(s,at,read,archive,quote,open=true,daily) {
  const lab=s.transfers;
  await observeResearch(s,at,read,quote,open);
  await evaluateMethods(s,at,read,quote,open);
  if(!lab?.open.length || !quote) return;
  const log=lab.policies??={original:account(),screened:account(),scored:0,incomplete:0,reserved:0};
  await context(s,at,read,daily,archive);
  const ctx=lab.context;
  log.marks=ctx.rows.length;log.volumes=ctx.rows.filter(r=>r.volume>0).length;log.date=ctx.date;
  for(const t of lab.open) {
    if(!t.witness.verdict || (t.witness.at??t.at)>=at) continue;
    const q=s.pending.find(q=>q.id===t.id);
    if(!q) continue;
    const binary=q.market.strike!=null,yes=q.side==='yes';
    const shock=s.network?.trials.find(c=>c.id===q.id && c.peer===t.peer);
    const p=t.policy??={at,binary,yes,rule:q.market.rule,cost:q.cost,close:q.market.close,
      shock:shock?.key,accept:(!!shock && shock.test.stable && shock.test.losses.linked<shock.test.losses.matched &&
        shock.test.losses.linked<Math.min(shock.test.losses.common,shock.test.losses.placebo,shock.test.losses.flat,shock.test.losses.local)) &&
        !t.test.reasons.length && t.witness.verdict==='Consistent direction' &&
        (yes?t.test.future.a.y>0:t.test.future.a.y<0),due:at,
      deadline:Math.min(at+5*day,q.market.close),status:'Awaiting entry'};
    if(p.done || p.at>=at || at<p.due || binary && p.entry) continue;
    if(at>=p.deadline) {close(log,p,null,'Expired');continue;}
    if(!open) continue;
    const mark=ctx.rows.find(r=>r.symbol===t.to);
    if(!mark?.volume || !ctx.price || !ctx.volume || Date.parse(ctx.date)+5*day<at || !binary && !p.rule.endsWith('/'+mark.key)) {
      p.status='Missing independent context';p.due=ctx.next;continue;
    }
    p.due=at+900000;
    try {
      const page=await read(factsUrl(q.cik));
      const actions=actionScreen(page,q.cik,p.entry?.at??Date.parse(ctx.date));
      if(!binary && actions.events.length) {p.actions=actions;close(log,p,null,'Corporate action');return;}
      const book=await quote(q);
      const trial={...p,due:at};
      compareValue(trial,book,at);
      const receipt=p.entry?trial.exit:trial.entry;
      if(!receipt) {p.status=trial.status;return;}
      const reference={...mark,date:ctx.date,priceSource:ctx.price,volumeSource:ctx.volume,actions};
      if(!binary && (Math.abs((book.bid+book.ask)/20000/mark.cents-1)>0.15 || p.entry && p.entry.reference.key!==mark.key)) {
        close(log,p,null,'Listing or price discontinuity');return;
      }
      if(p.entry) {
        p.exit={...receipt,reference};
        close(log,p,receipt.bid,'20 calendar days');
      } else {
        if(!binary) p.cost=Math.max(p.cost,Math.ceil(receipt.ask/400));
        const reserved=receipt.ask+p.cost*(binary?1:2);
        if(log.reserved+reserved>(binary?10:10000)*unit ||
          lab.open.some(r=>r.cik===t.cik && r.policy?.entry && !r.policy.done)) {
          close(log,p,null,'Capital or issuer limit');return;
        }
        log.reserved+=reserved;
        p.entry={...receipt,reference};p.reserved=reserved;
        p.due=receipt.at+20*day;p.deadline=Math.min(p.close,p.due+5*day);
        p.status=binary?'Holding until settlement':'Holding for 20 days';
      }
    } catch {p.status='Evidence unavailable';}
    return;
  }
}
