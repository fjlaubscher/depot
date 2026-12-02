import { expect, it } from 'vitest';
import { createSyncHandler } from './index.js';
import { config, digest, network, token } from '../test/fixtures.js';

it('returns only the verified identity', async () => {
  const response = await createSyncHandler(config)(
    new Request('https://app.example/api/sync/me', {
      headers: { Authorization: `Bearer ${await token()}` }
    })
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ accountId: digest() });
});
it.each([
  ['/me', 'GET', {}, 401, 'unauthorized'],
  ['/me', 'GET', { Authorization: 'Bearer ' }, 401, 'unauthorized'],
  ['/me', 'GET', { Authorization: 'Basic abc' }, 401, 'unauthorized'],
  ['/me', 'GET', { Authorization: 'Bearer bad' }, 401, 'unauthorized'],
  ['/me?access_token=secret', 'GET', { Cookie: 'access_token=secret' }, 401, 'unauthorized'],
  ['/me', 'POST', {}, 405, 'method_not_allowed'],
  ['/me', 'HEAD', {}, 405, 'method_not_allowed'],
  ['/missing', 'GET', {}, 404, 'not_found'],
  ['', 'GET', {}, 404, 'not_found']
] as const)('handles %s %s', async (path, method, headers, status, error) => {
  const response = await createSyncHandler(config)(
    new Request(`https://app.example/api/sync${path}`, { method, headers })
  );
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ error });
  if (status === 401) expect(response.headers.get('www-authenticate')).toBe('Bearer');
  if (status === 405) expect(response.headers.get('allow')).toBe('GET');
});
it('hides infrastructure failures', async () => {
  network.mockRejectedValue(new Error('secret infrastructure details'));
  const response = await createSyncHandler(config)(
    new Request('https://app.example/api/sync/me', {
      headers: { Authorization: `Bearer ${await token({ email: 'private@example.org' })}` }
    })
  );
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'unavailable' });
});
it('rejects invalid configuration at creation', () => {
  expect(() => createSyncHandler({ ...config, audience: '' })).toThrow();
});

it('authenticates before reading the body and isolates two owners', async () => {
  const get = (await import('vitest')).vi.fn().mockResolvedValue(null);
  const put = (await import('vitest')).vi.fn().mockResolvedValue('written');
  const handler = createSyncHandler(config, { get, put, list: (await import('vitest')).vi.fn() });
  const body = JSON.stringify({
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
  });
  const unauthorized = new Request('https://app.example/api/sync/rosters/r', {
    method: 'PUT',
    body
  });
  expect((await handler(unauthorized)).status).toBe(401);
  expect(unauthorized.bodyUsed).toBe(false);
  expect(get).not.toHaveBeenCalled();
  for (const sub of ['alice', 'bob']) {
    expect(
      (
        await handler(
          new Request('https://app.example/api/sync/rosters/r', {
            method: 'PUT',
            body,
            headers: {
              Authorization: `Bearer ${await token({ sub })}`,
              'Content-Type': 'application/json'
            }
          })
        )
      ).status
    ).toBe(200);
  }
  expect(get.mock.calls.map(([key]) => key)).toEqual([
    `accounts/${digest(config.issuer, 'alice')}/rosters/r.json`,
    `accounts/${digest(config.issuer, 'bob')}/rosters/r.json`
  ]);
  for (const id of ['%2F', '%252F', 'a/b', '%5C', '..%2Fx']) {
    expect(
      (
        await handler(
          new Request(`https://app.example/api/sync/rosters/${id}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${await token()}` }
          })
        )
      ).status
    ).toBe(400);
  }
  const method = await handler(
    new Request('https://app.example/api/sync/rosters/r', { method: 'DELETE' })
  );
  expect(method.status).toBe(405);
  expect(method.headers.get('allow')).toBe('GET, PUT');
});
it.each(['rosters', 'collections'])(
  'routes_authenticated_reads_and_methods: %s',
  async (resource) => {
    const { vi } = await import('vitest');
    const list = vi.fn().mockResolvedValue({ keys: [], nextCursor: null });
    const get = vi.fn().mockResolvedValue(null);
    const handler = createSyncHandler(config, { list, get, put: vi.fn() });
    for (const path of ['', '/r']) {
      const url = `https://app.example/api/sync/${resource}` + path;
      expect((await handler(new Request(url))).status).toBe(401);
      expect(list).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      const response = await handler(new Request(url, { method: 'DELETE' }));
      expect(response.headers.get('allow')).toBe(path ? 'GET, PUT' : 'GET');
    }
    const headers = { Authorization: `Bearer ${await token()}` };
    expect(
      (await handler(new Request(`https://app.example/api/sync/${resource}`, { headers }))).status
    ).toBe(200);
    expect(
      (await handler(new Request(`https://app.example/api/sync/${resource}/r`, { headers }))).status
    ).toBe(404);
  }
);
