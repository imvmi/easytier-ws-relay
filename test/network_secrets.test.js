import test from 'node:test';
import assert from 'node:assert/strict';
import { getAllowedNetworks, isNetworkAllowed } from '../src/worker/core/config.js';
import { generateDigestFromStr } from '../src/worker/core/crypto.js';

const digest = (name, secret) => generateDigestFromStr(name, secret);

test('unset NETWORK_SECRETS allows any network', () => {
  assert.equal(getAllowedNetworks({}), null);
  assert.equal(isNetworkAllowed({}, 'any', Buffer.alloc(32)), true);
});

test('only listed networks with the right secret are allowed', () => {
  const env = { NETWORK_SECRETS: JSON.stringify({ home: 's3cret' }) };
  assert.equal(isNetworkAllowed(env, 'home', digest('home', 's3cret')), true);
  assert.equal(isNetworkAllowed(env, 'home', digest('home', 'wrong')), false);
  assert.equal(isNetworkAllowed(env, 'home', Buffer.alloc(0)), false);
  assert.equal(isNetworkAllowed(env, 'other', digest('other', 's3cret')), false);
  assert.equal(isNetworkAllowed(env, '__proto__', digest('__proto__', 's3cret')), false);
});

test('a digest works in place of the secret', () => {
  const env = { NETWORK_SECRETS: JSON.stringify({ home: `digest:${digest('home', 's3cret').toString('hex')}` }) };
  assert.equal(isNetworkAllowed(env, 'home', digest('home', 's3cret')), true);
  assert.equal(isNetworkAllowed(env, 'home', digest('home', 'wrong')), false);
});

test('malformed NETWORK_SECRETS throws instead of allowing everyone', () => {
  for (const raw of ['nope', '{}', '[]', 'null', '"x"', '{"a":1}', '{"a":""}', '{"a":"digest:12"}']) {
    assert.throws(() => getAllowedNetworks({ NETWORK_SECRETS: raw }), /NETWORK_SECRETS/, raw);
  }
});
