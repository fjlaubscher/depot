import { expect, it, vi } from 'vitest';
import { handleRosterRead } from './roster-read.js';
const document = {
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  roster: {
    id: 'r',
    name: 'R',
    factionId: 'SM',
    units: [],
    detachments: [],
    enhancements: [],
    points: { current: 0, max: 2000 },
    updatedAt: '2026-11-14T00:00:00.123Z'
  }
};
const store = () => ({
  get: vi.fn().mockResolvedValue({ body: JSON.stringify(document), etag: '"private"' }),
  list: vi.fn().mockResolvedValue({ keys: ['accounts/a/rosters/r.json'], nextCursor: null }),
  put: vi.fn()
});
const call = (s = store(), id: string | null = null, query = '') =>
  handleRosterRead(
    new Request('https://app.example/api/sync/rosters' + query),
    { accountId: 'a' },
    id,
    s
  );
it('isolates_pages_and_preserves_valid_documents', async () => {
  const s = store();
  expect(await (await call(s, null, '?cursor=fromB')).json()).toEqual({
    ids: ['r'],
    nextCursor: null
  });
  expect(s.list).toHaveBeenCalledWith('accounts/a/rosters/', 'fromB', expect.any(AbortSignal));
  const response = await call(s, 'r');
  expect(await response.json()).toEqual(document);
  expect(response.headers.get('cache-control')).toBe('no-store');
  s.list.mockResolvedValue({ keys: [], nextCursor: null });
  expect(await (await call(s)).json()).toEqual({ ids: [], nextCursor: null });
  for (const key of [
    'accounts/b/rosters/r.json',
    'accounts/a/rosters/nested/r.json',
    'accounts/a/rosters/.json'
  ]) {
    s.list.mockResolvedValue({ keys: [key], nextCursor: null });
    expect((await call(s)).status).toBe(503);
  }
});
it('distinguishes_request_document_and_storage_errors', async () => {
  const s = store();
  for (const query of [
    '?other=x',
    '?cursor=',
    '?cursor=a&cursor=b',
    '?cursor=%0A',
    '?cursor=' + 'x'.repeat(4097)
  ])
    expect((await call(s, null, query)).status).toBe(400);
  expect((await call(s, '../r')).status).toBe(400);
  for (const [body, status, error] of [
    ['{', 422, 'invalid_remote_document'],
    [JSON.stringify({}), 422, 'invalid_remote_document'],
    [JSON.stringify({ ...document, schemaVersion: 2 }), 409, 'unsupported_schema'],
    [JSON.stringify({ ...document, edition: 'other' }), 409, 'incompatible_edition'],
    [
      JSON.stringify({ ...document, roster: { ...document.roster, id: 'other' } }),
      422,
      'invalid_remote_document'
    ]
  ] as const) {
    s.get.mockResolvedValue({ body, etag: '"private"' });
    const response = await call(s, 'r');
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  }
  s.get.mockResolvedValue(null as never);
  expect((await call(s, 'r')).status).toBe(404);
  s.get.mockRejectedValue(Error('secret'));
  const response = await call(s, 'r');
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('secret');
});
it('keepsDeletionVisibleInDiscoveryAndDistinguishesItFromAbsence', async () => {
  const s = store();
  const marker = {
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision: document.revision,
    id: 'r',
    deleted: true,
    updatedAt: null
  };
  s.get.mockResolvedValue({ body: JSON.stringify(marker), etag: '"marker"' });
  expect(await (await call(s, 'r')).json()).toEqual(marker);
  expect(await (await call(s)).json()).toEqual({ ids: ['r'], nextCursor: null });
  s.get.mockResolvedValue({ body: JSON.stringify({ ...marker, id: 'other' }), etag: '"marker"' });
  expect((await call(s, 'r')).status).toBe(422);
});

it('forwards listing and GET validators without object reads for a page', async () => {
  const s = store();
  s.list.mockResolvedValue({
    keys: ['accounts/a/rosters/r.json'],
    nextCursor: null,
    etags: { 'accounts/a/rosters/r.json': '"listed"', 'accounts/b/rosters/r.json': '"foreign"' }
  } as never);
  expect(await (await call(s)).json()).toEqual({
    ids: ['r'],
    nextCursor: null,
    etags: { r: '"listed"' }
  });
  expect(s.list).toHaveBeenCalledTimes(1);
  expect(s.get).not.toHaveBeenCalled();
  expect((await call(s, 'r')).headers.get('etag')).toBe('"private"');
});
