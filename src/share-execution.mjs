import { simulateEventDrivenExecution } from '@red-cup-engineering/transaction-cost-replay-service';

const iso=t=>new Date(t).toISOString();
const market=bar=>({share:{price:bar.close,volume:bar.volume}});

/** UTC milliseconds, USD prices, volume in shares, simulated capital in USD. */
export function replayShares(at,first,last,capital) {
  return simulateEventDrivenExecution({initialCapital:capital,
    execution:{maximumParticipationRate:0.01,spreadBps:5,impactBpsAtFullParticipation:20},
    periodsPerYear:1,periods:[
      {at:iso(at),fillAt:iso(first.at),outcomeAt:iso(last.at),market:market(first),
        weights:{share:1},realizedReturns:{share:last.close/first.close-1}},
      {at:iso(last.at),fillAt:iso(last.at),outcomeAt:iso(last.at+1),market:market(last),
        weights:{},realizedReturns:{share:0}}
    ]});
}
