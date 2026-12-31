// All US stock feeds share the same exchange clock and bar validation.
export const chartOrigin='https://query1.finance.yahoo.com';
const day=86400000,step=300000;
const clock=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',
  hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
const check=ok=>{if (!ok) throw Error('invalid-us-bars');};

// Only use the scheduled regular-session window. An early close must
// never be completed with zero-volume extended hours or fabricated bars.
export function parseBars(page,symbol) {
  if(page.data?.chart) {
    const {result,error}=page.data.chart;
    const r=result?.[0],m=r?.meta;
    check(!error && result?.length===1 && m?.symbol===symbol && m.currency==='USD' &&
      m.exchangeTimezoneName==='America/New_York' && m.instrumentType==='EQUITY' && m.dataGranularity==='5m' &&
      ['NMS','NYQ','NGM','NCM','ASE','BTS'].includes(m.exchangeName) && r.indicators?.quote?.length===1);
    page={at:page.at,data:{symbol,'5m':{...r.indicators.quote[0],timestamp:r.timestamp}}};
  }
  const x=page.data?.['5m'];
  check(page.data?.symbol===symbol && x && Array.isArray(x.timestamp));
  const n=x.timestamp.length;
  check(n>0 && n<=2000 && ['open','high','low','close','volume'].every(k=>Array.isArray(x[k]) && x[k].length===n));
  const bars=[];
  let last=0;
  for(let i=0;i<n;i++) {
    const start=x.timestamp[i]*1000;
    check(Number.isSafeInteger(x.timestamp[i]) && start>last && start<=page.at);
    // A terminal live tick is not a five-minute candle. Never round it
    // into the grid or discard the completed session that precedes it.
    if(i===n-1 && start%step!==0) continue;
    check(start%step===0);
    last=start;
    if (start+step>page.at || start<page.at-7*day) continue;
    const parts=Object.fromEntries(clock.formatToParts(start).map(p=>[p.type,p.value]));
    const offset=Number(parts.hour)*60+Number(parts.minute)-570;
    if (['Sat','Sun'].includes(parts.weekday) || offset<0 || offset>=390) continue;
    const volume=x.volume[i];
    if (volume===0 || volume===null) continue;
    const [open,high,low,close]=['open','high','low','close'].map(k=>x[k][i]);
    check([open,high,low,close].every(p=>Number.isFinite(p) && p>0 && p<=1e6) &&
      low<=Math.min(open,close) && high>=Math.max(open,close) && Number.isSafeInteger(volume) && volume>0);
    bars.push({at:start+step,slot:offset/5,open,high,low,close,volume});
  }
  check(bars.length);
  return bars;
}


export async function chartWindow(read,symbol) {
  check(/^[A-Z]{1,5}$/u.test(symbol));
  const page=await read(chartOrigin+'/v8/finance/chart/'+symbol+'?interval=5m&range=5d');
  check(page.data?.chart);
  return {provider:'Yahoo Finance',id:page.id,received:page.at,bars:parseBars(page,symbol)};
}
