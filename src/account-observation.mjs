import { isDeepStrictEqual } from 'node:util';
import { requireBrokerageAccountAuthority } from './account-authority.mjs';

const reads = Object.freeze({
  account: ['account:read', 'readAccount'],
  positions: ['positions:read', 'listPositions'],
  orders: ['orders:read', 'listOpenOrders'],
});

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

function scopesFor(resources) {
  if (!Array.isArray(resources) || !resources.length || new Set(resources).size !== resources.length
      || [...resources].some(key => typeof key !== 'string' || !Object.hasOwn(reads, key))) {
    throw new TypeError('invalid-brokerage-observation-resources');
  }
  return Object.freeze(resources.map(key => reads[key][0]));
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
      || expiry(contract.validUntil) <= at || expiry(grant.validUntil) <= at
      || expiry(grant.validUntil) > expiry(contract.validUntil)) {
    throw new TypeError('current-brokerage-read-authority-required');
  }
  requireScopes(contract.scopes, scopes);
  requireScopes(grant.scopes, scopes);
  return { ...account, contract: contract.id, grant: grant.id, credential: grant.credentialReference };
}

/** Read only the requested account resources. Never assume coverage of omitted
 * resources, an atomic snapshot, or authority to place an order. The caller
 * projects venue-specific payloads and retains the original source receipts. */
export async function observeBrokerageAccount({ resolveAccess, adapter, resources, clock = Date.now }) {
  const scopesUsed = scopesFor(resources);
  const selected = [...resources];
  // Refuse an incomplete reader before it can fetch any private data.
  if (typeof resolveAccess !== 'function' || typeof clock !== 'function'
      || selected.some(key => typeof adapter?.[reads[key][1]] !== 'function')) {
    throw new TypeError('brokerage-observation-reader-required');
  }

  let identity;
  const current = async () => {
    const access = structuredClone(await resolveAccess());
    const now = new Date(clock());
    const binding = requireBrokerageReadAccess(access, selected, now.getTime());
    if (identity && !isDeepStrictEqual(binding, identity)) throw new TypeError('brokerage-observation-binding-changed');
    identity = binding;
    return { grant: access.grant, connection: access.connection, now: now.toISOString() };
  };
  const receipts = {};
  const sources = {};
  for (const key of selected) {
    const [scope, method] = reads[key];
    const input = await current();
    const receipt = await adapter[method]({ ...input,
      accountReference: identity.accountReference ?? receipts.account?.accountReference });
    if (!Number.isInteger(receipt?.status) || receipt.status < 200 || receipt.status >= 300
        || receipt.method !== 'GET' || receipt.scope !== scope || receipt.payload == null
        || (receipt.product !== undefined && receipt.product !== identity.venue)
        || (input.grant && (receipt.grant !== identity.grant || receipt.product === undefined))
        || (input.connection && receipt.grant !== undefined && receipt.grant !== identity.connection)) {
      throw new TypeError('brokerage-observation-receipt-refused');
    }
    if (key !== 'account' && !Array.isArray(receipt.payload)) throw new TypeError('brokerage-observation-list-required');
    if (key === 'account' && (typeof receipt.payload !== 'object' || Array.isArray(receipt.payload))) {
      throw new TypeError('brokerage-observation-account-required');
    }
    const reference = receipt.sourceSha256 ?? receipt.id;
    if (!named(reference)) throw new TypeError('brokerage-observation-source-required');
    const observedAt = receipt.receivedAt ?? receipt.observedAt ?? input.now;
    if (!named(observedAt) || !Number.isFinite(Date.parse(observedAt))) {
      throw new TypeError('invalid-brokerage-observation-source-time');
    }
    sources[key] = Object.freeze({
      reference, observedAt,
      ...(key === 'account' ? {} : { count: receipt.payload.length }),
      ...(receipt.cursor === undefined ? {} : { more: Boolean(receipt.cursor) }),
    });
    receipts[key] = receipt;
  }
  // Discard pending responses if the account was disconnected, changed or revoked.
  const { now } = await current();
  const observation = Object.freeze({
    type: 'BrokerageAccountObservation', version: 1, venue: identity.venue,
    observedAt: now, scopesUsed, sources: Object.freeze(sources), atomicSnapshot: false, orderEffect: false,
  });
  return Object.freeze({ observation, receipts: Object.freeze(receipts) });
}
