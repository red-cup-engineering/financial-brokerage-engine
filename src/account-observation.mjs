import { isDeepStrictEqual } from 'node:util';
import { requireBrokerageAccountAuthority } from './account-authority.mjs';

import { accountSource, reads, scopesFor } from '@red-cup-engineering/venue-algebra/account';
import { requireVenueGrant } from '@red-cup-engineering/venue-algebra/authority';

const named = value => typeof value === 'string' && value.trim().length > 0;
function expiry(value) {
  if (!named(value) || !Number.isFinite(Date.parse(value))) throw new TypeError('invalid-brokerage-expiry');
  return Date.parse(value);
}

function requireScopes(scopes, requested) {
  if (!Array.isArray(scopes) || requested.some(scope => !scopes.includes(scope))) {
    throw new TypeError('brokerage-observation-scope-refused');
  }
}

// A provider resolves these records from its own current custody, never from tool arguments.
// A sealed connection authorizes observation only. It is not a funded contract or grant.
export function requireBrokerageReadAccess({ contract, grant, connection }, resources, at) {
  const scopes = scopesFor(resources);
  if (!Number.isFinite(at)) throw new TypeError('invalid-observation-clock');
  if (connection !== undefined) {
    if (contract || grant || connection?.type !== 'AccountReadConnection'
        || !named(connection.principal) || !named(connection.venue) || !named(connection.reference)
        || connection.revoked !== false || (connection.expiresAt !== null && expiry(connection.expiresAt) <= at)) {
      throw new TypeError('current-read-connection-required');
    }
    requireScopes(connection.scopes, scopes);
    return { principal: connection.principal, venue: connection.venue, connection: connection.reference };
  }
  const account = requireBrokerageAccountAuthority(contract, grant);
  if (!named(grant.id) || !named(grant.credentialReference) || contract.revoked === true
      || expiry(contract.validUntil) <= at
      || expiry(grant.validUntil) > expiry(contract.validUntil)) {
    throw new TypeError('current-brokerage-read-authority-required');
  }
  requireScopes(contract.scopes, scopes);
  requireVenueGrant(grant, contract.venue, scopes, at);
  return { ...account, contract: contract.id, grant: grant.id };
}

/**
 * Resolve once per resource and again before releasing private evidence.
 * Compare the complete authorization, including terms that may change under
 * the same reference. Never expose credential references in the observation.
 */
export async function observeBrokerageAccount({ resolveAccess, createAdapter, resources, clock = Date.now, record }) {
  const scopesUsed = scopesFor(resources);
  const selected = [...resources];
  if (typeof resolveAccess !== 'function' || typeof createAdapter !== 'function'
      || typeof clock !== 'function' || (record !== undefined && typeof record !== 'function')) {
    throw new TypeError('brokerage-observation-reader-required');
  }

  let original;
  async function current() {
    const access = structuredClone(await resolveAccess());
    const now = new Date(clock());
    const binding = requireBrokerageReadAccess(access, selected, now.getTime());
    if (original && !isDeepStrictEqual(original, access)) throw new TypeError('brokerage-observation-binding-changed');
    original ??= structuredClone(access);
    return { binding, grant: access.grant, connection: access.connection, now: now.toISOString() };
  }

  let access = await current();
  const { binding } = access;
  const adapter = createAdapter(binding.venue);
  if (selected.some(key => typeof adapter?.[reads[key].method] !== 'function')) {
    throw new TypeError('brokerage-observation-reader-required');
  }
  const receipts = {};
  const sources = {};
  for (const key of selected) {
    const { grant, connection, now } = access;
    const receipt = await adapter[reads[key].method]({ grant, connection, now,
      accountReference: binding.accountReference ?? receipts.account?.accountReference });
    sources[key] = accountSource(key, receipt, binding);
    receipts[key] = receipt;
    access = await current();
  }
  const observation = Object.freeze({
    type: 'BrokerageAccountObservation', version: 1, venue: binding.venue,
    observedAt: access.now, scopesUsed, sources: Object.freeze(sources), atomicSnapshot: false, orderEffect: false,
  });
  const result = Object.freeze({ observation, receipts: Object.freeze(receipts) });
  if (!record) return result;
  const recorded = await record(result, Object.freeze(binding));
  await current();
  return recorded;
}
