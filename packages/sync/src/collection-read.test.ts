import { expect, it, vi } from 'vitest';
import { handleCollectionRead } from './collection-read.js';
const document = {
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  collection: {
    id: 'r',
    name: 'R',
    factionId: 'SM',
    items: [],
    points: { current: 0 },
    updatedAt: '2026-11-14T00:00:00.123Z'
  }
};
const store = () => ({
  get: vi.fn().mockResolvedValue({ body: JSON.stringify(document), etag: '"private"' }),
  list: vi.fn().mockResolvedValue({ keys: ['accounts/a/collections/r.json'], nextCursor: null }),
  put: vi.fn()
});
const call = (s = store(), id: string | null = null, query = '') =>
  handleCollectionRead(
    new Request('https://app.example/api/sync/collections' + query),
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
  expect(s.list).toHaveBeenCalledWith('accounts/a/collections/', 'fromB', expect.any(AbortSignal));
  const response = await call(s, 'r');
  expect(await response.json()).toEqual(document);
  expect(response.headers.get('cache-control')).toBe('no-store');
  s.list.mockResolvedValue({ keys: [], nextCursor: null });
  expect(await (await call(s)).json()).toEqual({ ids: [], nextCursor: null });
  for (const key of [
    'accounts/b/collections/r.json',
    'accounts/a/collections/nested/r.json',
    'accounts/a/collections/.json'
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
      JSON.stringify({ ...document, collection: { ...document.collection, id: 'other' } }),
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

it('rejects_repeated_cursors_wrong_kinds_and_excessive_storage_bodies', async () => {
  const s = store();
  s.list.mockResolvedValue({ keys: [], nextCursor: 'next' } as never);
  expect(await (await call(s)).json()).toEqual({ ids: [], nextCursor: 'next' });
  expect((await call(s, null, '?cursor=next')).status).toBe(503);
  s.get.mockResolvedValue({ body: 'é'.repeat(131073), etag: 'x' });
  expect((await call(s, 'r')).status).toBe(503);
  s.get.mockResolvedValue({ body: JSON.stringify({ ...document, kind: 'roster' }), etag: '"x"' });
  expect((await call(s, 'r')).status).toBe(422);
});

it('lists ETags and reads a collection deletion without content', async () => {
  const s = store();
  const key = 'accounts/a/collections/r.json';
  s.list.mockResolvedValue({
    keys: [key],
    nextCursor: null,
    etags: { [key]: '"private"' }
  } as never);
  expect(await (await call(s)).json()).toEqual({
    ids: ['r'],
    nextCursor: null,
    etags: { r: '"private"' }
  });
  const { collection: _collection, ...state } = document;
  const marker = { ...state, id: 'r', deleted: true, updatedAt: null };
  s.get.mockResolvedValue({ body: JSON.stringify(marker), etag: '"private"' });
  const response = await call(s, 'r');
  expect(response.headers.get('etag')).toBe('"private"');
  expect(await response.json()).toEqual(marker);
});
