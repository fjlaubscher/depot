import { expect, it } from 'vitest';
import { createIdentityVerifier } from './auth.js';
import { createSyncHandler } from './index.js';
import { a, b, digest, keys, network, token } from '../test/fixtures.js';
import { exportJWK, SignJWT } from 'jose';
import { vi } from 'vitest';

const config = { provider: 'google', clientId: 'web.apps.googleusercontent.com' } as const;
const claims = {
  iss: 'https://accounts.google.com',
  aud: config.clientId,
  typ: undefined
};
const googleToken = (change = {}) => token({ ...claims, ...change });

it('canonicalizes Google issuers and ignores email for identity', async () => {
  const verify = createIdentityVerifier(config);
  for (const iss of ['https://accounts.google.com', 'accounts.google.com']) {
    expect(await verify(await googleToken({ iss, email: 'one@example.org' }))).toEqual({
      accountId: digest('https://accounts.google.com')
    });
  }
  expect(await verify(await googleToken({ email: 'other@example.org' }))).toEqual({
    accountId: digest('https://accounts.google.com')
  });
  expect(
    network.mock.calls.every(([url]) => url === 'https://www.googleapis.com/oauth2/v3/certs')
  ).toBe(true);
});
it.each([
  { aud: 'other' },
  { aud: undefined },
  { aud: [config.clientId, 'other'] },
  { iss: 'https://evil.example' },
  { exp: 1 },
  { exp: undefined },
  { sub: undefined },
  { sub: '' },
  { sub: 42 },
  { azp: 'other' },
  { azp: 42 }
])('rejects Google claims %j', async (change) => {
  expect(await createIdentityVerifier(config)(await googleToken(change))).toBeNull();
});
it('rejects opaque access tokens and Keycloak proofs', async () => {
  const verify = createIdentityVerifier(config);
  expect(await verify('opaque-google-access-token')).toBeNull();
  expect(await verify(await token())).toBeNull();
  expect(await verify(await googleToken({ azp: config.clientId }))).toBeTruthy();
});
it('rejects forged and unsupported signatures, ignoring token key URLs', async () => {
  const verify = createIdentityVerifier(config);
  expect(await verify(await token(claims, 'a', b.privateKey))).toBeNull();
  expect(
    await verify(
      await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new Uint8Array(32))
    )
  ).toBeNull();
  const signed = await new SignJWT({ ...claims, sub: 'alice', exp: Date.now() / 1000 + 300 })
    .setProtectedHeader({ alg: 'RS256', kid: 'a', jku: 'https://evil.example/keys' })
    .sign(a.privateKey);
  expect(await verify(signed)).toBeTruthy();
  expect(
    network.mock.calls.every(([url]) => url === 'https://www.googleapis.com/oauth2/v3/certs')
  ).toBe(true);
});
it('supports rotation and fails closed when Google keys expire', async () => {
  const verify = createIdentityVerifier(config);
  expect(await verify(await googleToken())).toBeTruthy();
  keys.push({ ...(await exportJWK(b.publicKey)), kid: 'b' });
  const rotated = await token(claims, 'b', b.privateKey);
  expect(await verify(rotated)).toBeNull();
  vi.setSystemTime(Date.now() + 30001);
  expect(await verify(rotated)).toBeTruthy();
  network.mockRejectedValue(new Error('private detail'));
  vi.setSystemTime(Date.now() + 600001);
  await expect(verify(await googleToken())).rejects.toThrow();
});
it('returns the same private identity contract for Google', async () => {
  const handler = createSyncHandler(config);
  for (const [proof, status] of [
    [await googleToken(), 200],
    [await token(), 401],
    ['opaque', 401]
  ] as const) {
    const response = await handler(
      new Request('https://app.example/api/sync/me', {
        headers: { Authorization: `Bearer ${proof}` }
      })
    );
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    if (status === 200) expect(await response.json()).toEqual({ accountId: digest(claims.iss) });
  }
});
it('rejects an empty Google client ID', () => {
  expect(() => createIdentityVerifier({ ...config, clientId: '' })).toThrow();
});
