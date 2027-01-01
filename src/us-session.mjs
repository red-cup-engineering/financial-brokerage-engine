// All US stock feeds share the same exchange clock and bar validation.
export const chartOrigin='https://query1.finance.yahoo.com';
const day=86400000,step=300000;
const clock=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',
  hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
const check=ok=>{if (!ok) throw Error('invalid-us-bars');};

// Only use the scheduled regular-session window. An early close must
// never be completed with zero-volume extended hours or fabricated bars.
export function parseBars(page,symbol) {
  return session(page,symbol,step);
}

function session(page,symbol,width,slots) {
  if(page.data?.chart) {
    const {result,error}=page.data.chart;
    const r=result?.[0],m=r?.meta;
    check(!error && result?.length===1 && m?.symbol===symbol && m.currency==='USD' &&
      m.exchangeTimezoneName==='America/New_York' && m.instrumentType==='EQUITY' && m.dataGranularity===(width===step?'5m':'1m') &&
      ['NMS','NYQ','NGM','NCM','ASE','BTS'].includes(m.exchangeName) && r.indicators?.quote?.length===1);
    page={at:page.at,data:{symbol,'5m':{...r.indicators.quote[0],timestamp:r.timestamp}}};
  }
  else check(width===step);
  const x=page.data?.['5m'];
  check(page.data?.symbol===symbol && x && Array.isArray(x.timestamp));
  const n=x.timestamp.length;
  check(n>0 && n<=(width===step?2000:2500) && ['open','high','low','close','volume'].every(k=>Array.isArray(x[k]) && x[k].length===n));
  const bars=[];
  let last=0;
  for(let i=0;i<n;i++) {
    const start=x.timestamp[i]*1000;
    check(Number.isSafeInteger(x.timestamp[i]) && start>last && start<=page.at);
    // A terminal live tick is not a five-minute candle. Never round it
    // into the grid or discard the completed session that precedes it.
    if(i===n-1 && start%width!==0) continue;
    check(start%width===0);
    last=start;
    if (start+width>page.at || start<page.at-7*day) continue;
    const parts=Object.fromEntries(clock.formatToParts(start).map(p=>[p.type,p.value]));
    const offset=Number(parts.hour)*60+Number(parts.minute)-570;
    if (['Sat','Sun'].includes(parts.weekday) || offset<0 || offset>=390) continue;
    slots?.add(start);
    const volume=x.volume[i];
    if (volume===0 || volume===null) continue;
    const [open,high,low,close]=['open','high','low','close'].map(k=>x[k][i]);
    check([open,high,low,close].every(p=>Number.isFinite(p) && p>0 && p<=1e6) &&
      low<=Math.min(open,close) && high>=Math.max(open,close) && Number.isSafeInteger(volume) && volume>0);
    bars.push({at:start+width,slot:Math.floor(offset/5),open,high,low,close,volume});
  }
  check(bars.length || slots?.size);
  return bars;
}


// Aggregate only on a full minute grid. Absence of reported volume
// supplies no price. Never replace a captured bar or add its volume twice.
export function supplementBars(original,page,symbol) {
  const slots=new Set(),trades=session(page,symbol,60000,slots);
  const grouped=new Map(),base=new Map(original.map(b=>[b.at,b]));
  for(const row of trades) {
    const end=Math.ceil(row.at/step)*step;
    if(!grouped.has(end)) grouped.set(end,[]);
    grouped.get(end).push(row);
  }
  const additions=[];
  let compared=0,empty=0;
  const start=original[0].at-(original[0].slot+1)*step;
  // Only count gaps through the last covered interval. Short sessions
  // end naturally when minute timestamps end.
  for(let slot=0;slot<78;slot++) {
    const at=start+(slot+1)*step;
    if(![1,2,3,4,5].every(i=>slots.has(at-i*60000))) continue;
    const rows=grouped.get(at);
    if(!rows) {if(!base.has(at)) empty++;continue;}
    const close=rows.at(-1).close;
    if(base.has(at)) {
      if(Math.abs(close/base.get(at).close-1)>.005) throw Error('minute-price-disagreement');
      compared++;
      continue;
    }
    const volume=rows.reduce((n,b)=>n+b.volume,0);
    check(Number.isSafeInteger(volume));
    additions.push({at,slot,volume,open:rows[0].open,close,low:Math.min(...rows.map(b=>b.low)),
      high:Math.max(...rows.map(b=>b.high))});
  }
  if(compared<6) throw Error('insufficient-minute-overlap');
  return {bars:[...original,...additions].sort((a,b)=>a.at-b.at),added:additions.length,compared,empty};
}

export async function minuteWindow(read,symbol) {
  check(/^[A-Z]{1,5}$/u.test(symbol));
  return read(chartOrigin+'/v8/finance/chart/'+symbol+'?interval=1m&range=5d');
}

export async function chartWindow(read,symbol) {
  check(/^[A-Z]{1,5}$/u.test(symbol));
  const page=await read(chartOrigin+'/v8/finance/chart/'+symbol+'?interval=5m&range=5d');
  check(page.data?.chart);
  return {provider:'Yahoo Finance',id:page.id,received:page.at,bars:parseBars(page,symbol)};
}
