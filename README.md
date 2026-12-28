# Financial brokerage engine

The root module records outcome attestations and market events in a
content-addressed journal. Its exports are `BROKERAGE_WITNESS_ACTOR`,
`attestOutcome`, `createOutcomeRecorder` and `createMarketEventRecorder`.

## Accounts

- `./principal-contract` owns onboarding offers, acceptance, contracts, grants and revocations.
- `./account-authority` binds the principal, account, venue and contract to a grant.
- `./account-observation` checks read access and assembles source receipts.

Call `observeBrokerageAccount({resolveAccess, createAdapter, resources, clock, record})`.
The host resolves either a read-only connection or a contract and grant.
After validating all requested scopes, the engine calls `createAdapter(venue)`.
The adapter supplies the GET operations specified by `venue-algebra/account`.
The engine checks the complete authority after every response. Revocation,
expiry and changed terms under the same reference all stop the reading.

By default the caller receives `{observation, receipts}`. The optional
`record(result, binding)` callback can save evidence to independent books.
The engine checks access again before releasing the callback result. A lost
authorization at this point withholds the reply without undoing the record.
The observation describes individual responses and never certifies an atomic
snapshot or permission to trade.

Run `npm run test:account-observation` with the dependencies installed.
