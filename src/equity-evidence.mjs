export const fundOrigin='https://www.schwabassetmanagement.com';
export const prefix=fundOrigin+'/sites/g/files/eyrktu361/files/product_files/SCHB/SCHB_';
const hour=3600000,day=24*hour;
const check=ok=>{ if (!ok) throw Error('invalid-stock-disclosure'); };
const dateText=at=>new Date(at).toISOString().slice(0,10);

// Use published NAV dates as the session calendar. Never fill holidays or
// a missing disclosure with yesterday's marks.
export function sessions(bytes,received) {
  const lines=bytes.toString('utf8').trim().split(/\r?\n/u);
  check(lines.shift()==='Date,Fund NAV');
  const dates=[];
  for (const line of lines) {
    if (!line.trim() || line.startsWith('"')) break;
    const match=/^(\d\d)\/(\d\d)\/(\d{4}),(\d+\.\d+)$/u.exec(line);
    check(match && Number(match[4])>0);
    const date=match[3]+'-'+match[1]+'-'+match[2];
    const at=Date.parse(date);
    check(Number.isFinite(at) && dateText(at)===date && at<=received &&
      (!dates.length || date>dates.at(-1)));
    dates.push(date);
  }
  check(dates.length>=60);
  return dates;
}

function fields(line) {
  const values=[];
  let text='',quoted=false;
  for (let i=0;i<line.length;i++) {
    const c=line[i];
    if (c==='"') {
      if (quoted && line[i+1]==='"') { text+='"'; i++; }
      else quoted=!quoted;
    } else if (!quoted && c===',') { values.push(text); text=''; }
    else text+=c;
  }
  check(!quoted);
  values.push(text);
  return values;
}

// Quantity and weight have ten decimal places. A dollar in the cash row
// is worth one USD. Only keep prices that round to the same cent at both
// ends of the reported weights' rounding intervals.
const scale=10000000000n;
function decimal(text) {
  check(/^-?\d{1,14}\.\d{10}$/u.test(text));
  return BigInt(text.replace('.',''));
}
function cents(cash,shares,weight) {
  const price=side=>{
    const n=100n*cash.amount*(2n*weight+side);
    const d=shares*(2n*cash.weight-side);
    return Number((n+d/2n)/d);
  };
  const low=price(-1n), high=price(1n);
  return low===high && low>0 && low<=100000000 ? low : null;
}

export function stockFrame(page,date) {
  const at=Date.parse(date);
  check(dateText(at)===date && at+17*hour<=page.at);
  const lines=page.data.toString('utf8').trim().split(/\r?\n/u);
  check(lines.shift()==='As-Of-Date,Symbol,Quantity,Percent of Assets,Name,BBG FIGI,Country,Currency,Exchange,Exchange (fx) Rate,Market Currency,Sector');
  let cash,total=0n;
  const securities=[];
  for (const line of lines) {
    if (!line.trim()) break;
    const row=fields(line);
    const [asOf,symbol,quantity,pct,name,figi,country,currency,exchange,fx,market]=row;
    check(row.length===12 && asOf===date);
    const weight=decimal(pct);
    total+=weight;
    if (currency!=='USD' || market!=='USD' || fx!=='1.0000000000') continue;
    if (symbol==='USD' && name==='US DOLLAR' && exchange==='OTC') {
      const amount=decimal(quantity);
      check(!cash && weight*amount>0n);
      const sign=amount<0n ? -1n : 1n;
      cash={ amount:sign*amount,weight:sign*weight };
    } else if (country==='US' && /^X(NYS|NGS|NMS|NAS|ASE|NCM)$/u.test(exchange) &&
        /^[A-Z][A-Z.]{0,5}$/u.test(symbol) && /^BBG[A-Z0-9]{9}$/u.test(figi) && weight>0n) {
      securities.push({ key:[figi,symbol,exchange].join('/'),symbol,quantity:decimal(quantity),weight,sector:row[11] });
    }
  }
  check(cash && cash.weight>1000n && total>99n*scale && total<101n*scale);
  const rows=[],seen=new Set();
  let aligned=0;
  for (const {key,symbol,quantity,weight,sector} of securities) {
    check(quantity>0n && !seen.has(key));
    seen.add(key);
    const mark=cents(cash,quantity,weight);
    // Reject an inconsistent cash anchor even if the column shape is valid.
    if (seen.size<=250 && mark && Math.abs(100*Number(cash.amount)*Number(weight)/
        Number(cash.weight)/Number(quantity)-mark)<0.05) aligned++;
    if (mark) rows.push({ key,symbol,sector,bid:mark,ask:mark,fee:0,feature:Math.log(Number(weight)/Number(scale)) });
  }
  check(rows.length>=1000 && aligned>=200);
  return { id:page.id,at,received:page.at,rows,omitted:securities.length-rows.length };
}

export const volumeOrigin='https://cdn.finra.org';

// FINRA reports transactions at its facilities. This is a separate daily
// measurement, never consolidated intraday volume or short interest.
export function reportedVolume(page,date) {
  const lines=page.data.toString('utf8').trim().split(/\r?\n/u);
  check(lines.shift()==='Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market');
  const n=Number(lines.pop());
  check(lines.length===n && n>0 && n<=100000 && Date.parse(date)<page.at);
  const volumes=new Map();
  for(const line of lines) {
    const [stamp,symbol,short,exempt,total,market]=line.split('|');
    check(stamp===date.replaceAll('-','') && symbol && market &&
      [short,exempt,total].every(v=>/^\d{1,14}(?:\.\d{1,6})?$/u.test(v)) &&
      Number(short)<=Number(total) && Number(exempt)<=Number(total) && !volumes.has(symbol));
    volumes.set(symbol,Number(total));
  }
  return volumes;
}

export async function dailyVolume(previous,date,at,names,read) {
  if(previous?.date===date && (previous.source || previous.retry>at)) return previous;
  if(!/^\d{4}-\d{2}-\d{2}$/u.test(date) || Date.parse(date)+day>at || at-Date.parse(date)>7*day) return;
  try {
    const page=await read(volumeOrigin+'/equity/regsho/daily/CNMSshvol'+date.replaceAll('-','')+'.txt','bytes');
    const volumes=reportedVolume(page,date);
    const matched=names.filter(r=>volumes.has(r.symbol)).map(r=>[r.key,volumes.get(r.symbol)]);
    check(matched.length);
    return {date,source:page.id,received:page.at,matched};
  } catch {return {date,retry:at+hour};}
}

