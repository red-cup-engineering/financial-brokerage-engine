import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formPrincipalOnboardingOffer, acceptPrincipalOnboardingOffer, grantBrokerageAuthority,
} from '../src/principal-contract.mjs';
import { observeBrokerageAccount } from '../src/account-observation.mjs';

const clock = () => '2026-01-01T00:00:00Z';
const validUntil = '2026-01-02T00:00:00Z';
const scopes = ['account:read', 'positions:read'];
const offer = formPrincipalOnboardingOffer({
  principal: 'person', venue: 'example', expectedCapital: { amount: 100, currency: 'USD' },
  riskPolicy: { maximumLossFraction: 0.1, maximumOrderFraction: 0.05, maximumAggregateMultiple: 1, concentrationLimit: 0.25 },
  scopes, validUntil,
});
const contract = acceptPrincipalOnboardingOffer({
  offer, accountReference: 'account', observedCapitalAmount: 120, acceptanceReference: 'acceptance',
});
const grantFor = overrides => grantBrokerageAuthority({
  contract, adapter: 'example', credentialReference: 'private-reference', scopes, validUntil, ...overrides,
});
const grant = grantFor();
const read = (resolveAccess, adapter, resources = ['account', 'positions']) =>
  observeBrokerageAccount({ resolveAccess, createAdapter: () => adapter, clock, resources });

test('a contract binds observed capital, authority bounds and account identity', async () => {
  assert.equal(contract.risk.maximumLossAmount, 12);
  assert.throws(() => grantFor({ scopes: ['orders:live'] }));
  assert.throws(() => grantFor({ validUntil: '2027-01-01T00:00:00Z' }));
  assert.throws(() => { grant.scopes.push('orders:live'); });
  let calls = 0;
  const adapter = { readAccount() { calls++; }, listPositions() { calls++; } };
  for (const change of [
    { principal: 'other' }, { accountReference: 'other' }, { venue: 'other' },
    { adapter: 'other' }, { principalContract: 'other' }, { revoked: true },
    { validUntil: clock() }, { scopes: ['account:read'] },
  ]) {
    await assert.rejects(read(() => ({ contract, grant: { ...grant, ...change } }), adapter));
  }
  await assert.rejects(read(() => ({ grant, contract: { ...contract, scopes: [] } }), adapter));
  await assert.rejects(read(() => ({ contract, grant }), adapter, ['placeOrder']));
  assert.equal(calls, 0);
});

test('revocation while the final receipt is pending discards the observation', async () => {
  let revoked = false;
  const adapter = { readAccount() {
    revoked = true;
    return { method: 'GET', scope: 'account:read', product: grant.venue, grant: grant.id,
      id: 'receipt', observedAt: clock(), status: 200, payload: {} };
  } };
  await assert.rejects(read(() => ({ contract, grant: { ...grant, revoked } }), adapter, ['account']),
    /brokerage-authority/);
});

test('an incomplete reader refuses the whole request before touching an account', async () => {
  let calls = 0;
  await assert.rejects(read(() => ({ contract, grant }), {
    readAccount() { calls++; },
  }), /reader-required/);
  assert.equal(calls, 0);
});

test('a read connection refuses cross-venue or malformed evidence before reading positions', async () => {
  const connection = { type: 'AccountReadConnection', principal: 'person', venue: 'example',
    reference: 'connection', expiresAt: null, revoked: false, scopes };
  for (const change of [{ product: 'different' }, { observedAt: 'unknown' }, { observedAt: undefined }, { connection: undefined }, { grant: 'other' }, { method: 'POST' }]) {
    let calls = 0;
    const reader = {
      readAccount: () => ({ status: 200, method: 'GET', scope: 'account:read', product: 'example',
        id: 'source', connection: connection.reference, observedAt: clock(), payload: {}, ...change }),
      listPositions() { calls++; },
    };
    await assert.rejects(read(() => ({ connection }), reader), /receipt-refused|source-time/);
    assert.equal(calls, 0);
  }
});

test('the same connection ID cannot switch credentials or terms between reads', async () => {
  for (const update of [{ credentialReference: 'replacement' }, { expiresAt: validUntil }]) {
    const connection = { type: 'AccountReadConnection', principal: 'person', venue: 'example',
      reference: 'ref', expiresAt: null, revoked: false, scopes, credentialReference: 'original' };
    await assert.rejects(read(() => ({ connection }), {
      readAccount() {
        Object.assign(connection, update);
        return { status: 200, method: 'GET', scope: 'account:read', product: 'example',
          id: 'source', connection: 'ref', observedAt: clock(), payload: {} };
      },
      listPositions() { assert.fail('changed authority reached the venue'); },
    }), /binding-changed/);
  }
});

test('revocation while writing the independent record blocks its release', async () => {
  const access = structuredClone({ contract, grant });
  let recorded = false;
  await assert.rejects(observeBrokerageAccount({
    clock, resources: ['account'], resolveAccess: () => access,
    createAdapter: venue => ({
      readAccount: () => ({ status: 200, method: 'GET', scope: 'account:read', product: venue,
        id: 'source', grant: grant.id, observedAt: clock(), payload: {} }),
    }),
    async record(result, binding) {
      assert.equal(binding.grant, grant.id);
      assert.doesNotMatch(JSON.stringify([result, binding]), /private-reference/);
      recorded = true;
      access.grant.revoked = true;
      return 'withheld';
    },
  }), /brokerage-authority/);
  assert.ok(recorded);
});
