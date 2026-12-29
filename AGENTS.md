# Financial brokerage engine

This engine supplies shared financial behavior to Kalshi ASSIST and
Alpaca ASSIST. Its purpose is to make decisions reproducible, portfolio
accounting consistent and each external action attributable to the
authority under which it occurred.

Use the [shared engineering guide](https://github.com/red-cup-engineering/computer-systems-engineering-services-section/blob/main/AGENTS.md)
for product goals, terminology, programming conventions and ownership.
In a recursive checkout, use the version in the enclosing
`computer-systems-engineering-services-section`.

## Design a transition

Begin with a concrete event and the invariant it must preserve. Use
JavaScript ES modules and pure functions for rules. Model the inputs
as prior state, an event, a policy version and the time available to
the decision. Return a value that describes the transition and any
requested effects. Keep persistence and transport in the calling layer.

For example, a partial fill changes the filled quantity, remaining
quantity, cash, fees and holdings together. Processing the same receipt
twice must leave those balances unchanged. A timeout leaves an outstanding
obligation. Reconciliation with the venue determines the next transition.

Use a common record only for a common economic meaning. A share and an
event contract both have a quantity and a cost basis. Their rights and
terminal cash flows differ. Ask the adapter for those facts explicitly.

## Follow the records

| Question | Starting point in `src/` |
| --- | --- |
| Who can act on which account? | `principal-contract.mjs`, `account-authority.mjs` |
| What did the account report? | `account-observation.mjs` |
| What market evidence was available? | `market-tape.mjs` |
| Which shared experiment runs next? | `strategy-search.mjs`, `portfolio.mjs` |
| What did the separate account study decide? | `research.mjs`, `experiment.mjs` |
| What changed in the virtual ledger or test venue? | `order-book.mjs`, `sandbox-execution.mjs`, respectively |

Keep the same mathematical rule in replay and in the running worker.
Give persisted changes a version and test the transition from existing
records. Use stable identities for experiments, decisions, intents and
receipts so that each can be followed across a restart.

Test with small examples whose balances can be checked by hand. Include
a repeated receipt, a later correction, an interrupted write and a change
of authority during a request wherever those cases apply. Exercise shared
rules through both venue adapters.
