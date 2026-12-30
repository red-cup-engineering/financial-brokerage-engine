# Financial brokerage engine

ASSIST uses these rules for the Kalshi and Alpaca configurations.
A reviewer should be able to replay a decision, check the balances,
and see who gave the service permission to act.

Read the [shared engineering guide](https://github.com/red-cup-engineering/computer-systems-engineering-services-section/blob/main/AGENTS.md).
If you checked out the entire project, use the copy in
`computer-systems-engineering-services-section`.

## Write a rule for one event

Suppose a broker fills four shares of a ten-share order. Record four
filled and six remaining. Update cash, fees, and holdings together.
If the broker sends the same receipt again, leave all balances unchanged.
If the request times out, keep it open. Ask the broker what happened
before deciding what to do next.

Write the rule as a pure function in a JavaScript ES module. Give it
the previous state, the event, the policy version, and the time of the
decision. Return the new state and any actions to take. Have the caller
save the changes and send the requests.

Shares and event contracts both have a quantity and a cost basis.
Use common fields for those values. Ask the venue adapter what rights
the holder has and what the position pays when it ends.

## Where to look

| Question | Files in `src/` |
| --- | --- |
| Who can act on this account? | `principal-contract.mjs`, `account-authority.mjs` |
| What did the account report? | `account-observation.mjs` |
| What market data did we have? | `market-tape.mjs` |
| Which shared experiment runs next? | `strategy-search.mjs`, `portfolio.mjs` |
| What did the study for this account decide? | `research.mjs`, `experiment.mjs` |
| What changed in the virtual ledger? | `order-book.mjs` |
| What happened at the test venue? | `sandbox-execution.mjs` |

## Test the rule

Use amounts you can check by hand. Run the same calculation in the
worker and during replay. Keep the IDs of experiments, decisions,
order intents, and receipts stable across restarts. When a saved
record changes format, version it and test with old records.

Test shared rules through both venue adapters. For receipts, test a
duplicate and a later correction. For writes, interrupt one. For
requests that require permission, withdraw it while a request is
in progress. Check the balances after each event.
