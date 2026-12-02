import { expect, it } from 'vitest';
import { onRequest } from '../../../functions/api/sync/[[path]].js';
import { config, digest, network, token } from '../test/fixtures.js';

it.each([undefined, '', 'other', 'Keycloak', ' keycloak '])(
  'disables the API for provider %s without fetching keys',
  async (provider) => {
    const response = await onRequest({
      request: new Request('https://app.example/api/sync/me', {
        headers: { Authorization: `Bearer ${await token()}` }
      }),
      env: {
        SYNC_AUTH_PROVIDER: provider,
        SYNC_OIDC_ISSUER: config.issuer,
        SYNC_OIDC_AUDIENCE: config.audience,
        SYNC_OIDC_JWKS_URL: config.jwksUrl
      }
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(network).not.toHaveBeenCalled();
  }
);

it('rejects absent configuration and requires the literal local opt-in', async () => {
  const request = new Request('https://app.example/api/sync/me');
  for (const env of [
    {},
    {
      SYNC_AUTH_PROVIDER: 'keycloak',
      SYNC_OIDC_ISSUER: 'http://localhost:8080/realms/muster-dev',
      SYNC_OIDC_AUDIENCE: 'muster-sync',
      SYNC_OIDC_JWKS_URL: 'http://localhost:8080/realms/muster-dev/protocol/openid-connect/certs',
      SYNC_OIDC_ALLOW_LOCAL_HTTP: '1'
    }
  ]) {
    const response = await onRequest({ request, env });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'unavailable' });
  }
});
it('switches cached handlers between Google and Keycloak without sharing proofs', async () => {
  const google = { SYNC_AUTH_PROVIDER: 'google', SYNC_GOOGLE_CLIENT_ID: 'google-web' };
  const keycloak = {
    SYNC_AUTH_PROVIDER: 'keycloak',
    SYNC_OIDC_ISSUER: config.issuer,
    SYNC_OIDC_AUDIENCE: config.audience,
    SYNC_OIDC_JWKS_URL: config.jwksUrl
  };
  const proof = await token({ iss: 'accounts.google.com', aud: 'google-web', typ: undefined });
  for (const [env, credential, status] of [
    [google, proof, 200],
    [keycloak, proof, 401],
    [google, await token(), 401],
    [{ ...google, SYNC_GOOGLE_CLIENT_ID: 'other' }, proof, 401],
    [google, proof, 200]
  ] as const) {
    const response = await onRequest({
      env,
      request: new Request('https://app.example/api/sync/me', {
        headers: { Authorization: `Bearer ${credential}` }
      })
    });
    expect(response.status).toBe(status);
    if (status === 200)
      expect(await response.json()).toEqual({ accountId: digest('https://accounts.google.com') });
  }
});
it('reuses one handler and replaces it when any configuration changes', async () => {
  const env = {
    SYNC_AUTH_PROVIDER: 'keycloak',
    SYNC_OIDC_ISSUER: config.issuer,
    SYNC_OIDC_AUDIENCE: config.audience,
    SYNC_OIDC_JWKS_URL: config.jwksUrl
  };
  const call = async (issuer: string, jwksUrl: string) =>
    onRequest({
      env: { ...env, SYNC_OIDC_ISSUER: issuer, SYNC_OIDC_JWKS_URL: jwksUrl },
      request: new Request('https://app.example/api/sync/me', {
        headers: { Authorization: `Bearer ${await token({ iss: issuer })}` }
      })
    });
  for (const issuer of [
    config.issuer,
    config.issuer,
    'https://second.example/realm',
    config.issuer
  ]) {
    const response = await call(issuer, `${issuer}/keys`);
    expect(await response.json()).toEqual({ accountId: digest(issuer) });
  }
  expect(network).toHaveBeenCalledTimes(3);
  expect(network.mock.calls.map(([url]) => url)).toEqual([
    `${config.issuer}/keys`,
    'https://second.example/realm/keys',
    `${config.issuer}/keys`
  ]);
  const localIssuer = 'http://localhost:8080/realms/muster-dev';
  const local = await onRequest({
    env: {
      ...env,
      SYNC_OIDC_ISSUER: localIssuer,
      SYNC_OIDC_JWKS_URL: `${localIssuer}/protocol/openid-connect/certs`,
      SYNC_OIDC_ALLOW_LOCAL_HTTP: 'true'
    },
    request: new Request('https://app.example/api/sync/me')
  });
  expect(local.status).toBe(401);
});

it.each(['rosters', 'collections'])(
  'keeps identity available without valid storage and rotates S3 signing credentials: %s',
  async (resource) => {
    const env = {
      SYNC_AUTH_PROVIDER: 'keycloak',
      SYNC_OIDC_ISSUER: config.issuer,
      SYNC_OIDC_AUDIENCE: config.audience,
      SYNC_OIDC_JWKS_URL: config.jwksUrl,
      SYNC_S3_ENDPOINT: 'https://s3.example',
      SYNC_S3_REGION: 'auto',
      SYNC_S3_BUCKET: 'test',
      SYNC_S3_ACCESS_KEY_ID: 'first',
      SYNC_S3_SECRET_ACCESS_KEY: 'private'
    };
    const authorization = `Bearer ${await token()}`;
    const rosterBody = {
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      operationId: '12345678-1234-4123-8123-123456789abc',
      expectedRevision: null,
      roster: {
        id: 'r',
        name: 'R',
        factionId: 'SM',
        detachments: [],
        points: { current: 0, max: 2000 },
        units: [],
        enhancements: []
      }
    };
    const body = JSON.stringify(
      resource === 'rosters'
        ? rosterBody
        : {
            schemaVersion: 1,
            kind: 'collection',
            edition: 'wh40k11ed',
            operationId: rosterBody.operationId,
            expectedRevision: null,
            collection: { id: 'r', name: 'C', factionId: 'SM', items: [], points: { current: 0 } }
          }
    );
    const credentials: string[] = [];
    network.mockImplementation(async (input: string | Request) => {
      if (typeof input === 'string')
        return Response.json({ keys: (await import('../test/fixtures.js')).keys });
      credentials.push(input.headers.get('authorization')!);
      return input.method === 'GET'
        ? new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
        : new Response(null);
    });
    for (const accessKeyId of ['first', 'second']) {
      const response = await onRequest({
        env: { ...env, SYNC_S3_ACCESS_KEY_ID: accessKeyId },
        request: new Request(`https://app.example/api/sync/${resource}/r`, {
          method: 'PUT',
          body,
          headers: { Authorization: authorization, 'Content-Type': 'application/json' }
        })
      });
      expect(response.status).toBe(200);
    }
    expect(credentials[0]).toContain('Credential=first/');
    expect(credentials[2]).toContain('Credential=second/');
    expect(
      (
        await onRequest({
          env: { ...env, SYNC_S3_ENDPOINT: '' },
          request: new Request('https://app.example/api/sync/me', {
            headers: { Authorization: authorization }
          })
        })
      ).status
    ).toBe(200);
    expect(
      (
        await onRequest({
          env: { ...env, SYNC_S3_ENDPOINT: '' },
          request: new Request(`https://app.example/api/sync/${resource}/r`, {
            method: 'PUT',
            body,
            headers: { Authorization: authorization, 'Content-Type': 'application/json' }
          })
        })
      ).status
    ).toBe(503);
  }
);
it.each(['rosters', 'collections'])('serves_private_gets_through_pages: %s', async (resource) => {
  const env = {
    SYNC_AUTH_PROVIDER: 'keycloak',
    SYNC_OIDC_ISSUER: config.issuer,
    SYNC_OIDC_AUDIENCE: config.audience,
    SYNC_OIDC_JWKS_URL: config.jwksUrl,
    SYNC_S3_ENDPOINT: 'https://s3.example',
    SYNC_S3_REGION: 'auto',
    SYNC_S3_BUCKET: 'test',
    SYNC_S3_ACCESS_KEY_ID: 'test',
    SYNC_S3_SECRET_ACCESS_KEY: 'private'
  };
  network.mockImplementation(async (input: string | Request) => {
    if (typeof input === 'string')
      return Response.json({ keys: (await import('../test/fixtures.js')).keys });
    return new URL(input.url).searchParams.has('list-type')
      ? new Response(
          `<ListBucketResult><Prefix>accounts/${digest(config.issuer)}/${resource}/</Prefix><IsTruncated>false</IsTruncated></ListBucketResult>`
        )
      : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  });
  for (const [path, status] of [
    ['', 200],
    ['/r', 404]
  ] as const) {
    const response = await onRequest({
      env,
      request: new Request(`https://app.example/api/sync/${resource}` + path, {
        headers: { Authorization: `Bearer ${await token()}` }
      })
    });
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
});
