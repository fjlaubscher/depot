import { expect, it, vi } from 'vitest';
import { handleCollectionBackup } from './collection-backup.js';
import type { S3Store } from './s3.js';
const id = 'list';
const operationId = '12345678-1234-4123-8123-123456789abc';
const old = '12345678-1234-4123-8123-123456789abd';
const collection = {
  id,
  name: 'Army',
  factionId: 'SM',
  items: [],
  points: { current: 0 }
};
const body = {
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null as string | null,
  collection
};
const doc = (revision = operationId) => ({
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  revision,
  collection
});
const request = (value: unknown = body, headers: Record<string, string> = {}) =>
  new Request(`https://app.example/api/sync/collections/${id}`, {
    method: 'PUT',
    body: typeof value === 'string' ? value : JSON.stringify(value),
    headers: { 'content-type': 'application/json', ...headers }
  });
const store = () => ({
  list: vi.fn<S3Store['list']>(),
  get: vi.fn<S3Store['get']>().mockResolvedValue(null),
  put: vi.fn<S3Store['put']>().mockResolvedValue('written')
});
const call = (req: Request, s: S3Store) =>
  handleCollectionBackup(req, { accountId: 'account' }, id, s);
it('creates_only_absent_and_replaces_only_expected_revision', async () => {
  const s = store();
  expect((await call(request(), s)).status).toBe(200);
  expect(s.get).toHaveBeenCalledWith(
    'accounts/account/collections/list.json',
    expect.any(AbortSignal)
  );
  expect(s.put.mock.calls[0][0]).toBe('accounts/account/collections/list.json');
  expect(JSON.parse(s.put.mock.calls[0][1])).toEqual(doc());
  expect(s.put.mock.calls[0][2]).toBeNull();
  s.get.mockResolvedValue({ body: JSON.stringify(doc(old)), etag: '"old"' });
  expect((await call(request({ ...body, expectedRevision: old }), s)).status).toBe(200);
  expect(s.put.mock.calls[1][2]).toBe('"old"');
});
it('replay_ignores_property_order', async () => {
  const s = store();
  s.get.mockResolvedValue({
    body: JSON.stringify(Object.fromEntries(Object.entries(doc()).reverse())),
    etag: '"x"'
  });
  const response = await call(request(), s);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id, operationId, revision: operationId });
  expect(s.get).toHaveBeenCalledTimes(1);
  expect(s.put).not.toHaveBeenCalled();
});
it('same_operation_other_content_is_409', async () => {
  const s = store();
  s.get.mockResolvedValue({
    body: JSON.stringify({ ...doc(), collection: { ...collection, name: 'Other' } }),
    etag: '"x"'
  });
  expect((await call(request(), s)).status).toBe(409);
  expect(s.put).not.toHaveBeenCalled();
});
it('blocks_unknown_stale_missing_bases_and_native_races', async () => {
  for (const existing of [null, { body: JSON.stringify(doc(old)), etag: '"old"' }]) {
    for (const base of [null, operationId]) {
      if (!existing && !base) continue;
      const s = store();
      s.get.mockResolvedValue(existing);
      expect((await call(request({ ...body, expectedRevision: base }), s)).status).toBe(412);
      expect(s.put).not.toHaveBeenCalled();
    }
  }
  const s = store();
  s.put.mockResolvedValue('precondition_failed');
  expect((await call(request(), s)).status).toBe(412);
});
it('does_not_confirm_corruption_or_lost_writes', async () => {
  for (const invalid of ['{', JSON.stringify({ ...doc(), schemaVersion: 9 })]) {
    const s = store();
    s.get.mockResolvedValue({ body: invalid, etag: '"x"' });
    expect((await call(request(), s)).status).toBe(503);
    expect(s.put).not.toHaveBeenCalled();
  }
  const s = store();
  s.put.mockRejectedValue(new Error('secret'));
  const response = await call(request(), s);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('secret');
  expect(response.headers.get('cache-control')).toBe('no-store');
});
it('bounds_actual_utf8_bytes', async () => {
  for (const headers of [{}, { 'content-length': '1' }, { 'content-length': '262145' }] as Record<
    string,
    string
  >[]) {
    const s = store();
    expect((await call(request('é'.repeat(131073), headers), s)).status).toBe(413);
    expect(s.get).not.toHaveBeenCalled();
    expect(s.put).not.toHaveBeenCalled();
  }
  const s = store();
  expect((await call(request(' '.repeat(262144)), s)).status).toBe(400);
  for (const headers of [
    { 'content-type': 'text/plain' },
    { 'content-encoding': 'gzip' }
  ] as Record<string, string>[]) {
    expect((await call(request(body, headers), s)).status).toBe(415);
  }
  expect((await call(request('{'), s)).status).toBe(400);
  expect(
    (await call(request({ ...body, collection: { ...collection, id: 'other' } }), s)).status
  ).toBe(400);
});

it('accepts_exact_body_limit_and_rejects_one_more_byte', async () => {
  const json = JSON.stringify({ ...body, collection: { ...collection, name: 'é' } });
  for (const headers of [{}, { 'content-length': '1' }] as Record<string, string>[]) {
    const s = store();
    const exact = json + ' '.repeat(262144 - new TextEncoder().encode(json).byteLength);
    expect((await call(request(exact, headers), s)).status).toBe(200);
    expect((await call(request(exact + ' ', headers), s)).status).toBe(413);
  }
  const s = store();
  expect((await call(request({ ...body, kind: 'roster' }), s)).status).toBe(400);
  expect(s.put).not.toHaveBeenCalled();
});

const deletion = {
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  id,
  deleted: true,
  updatedAt: null,
  operationId,
  expectedRevision: old
};

it('replays the same collection deletion', async () => {
  const s = store();
  s.get.mockResolvedValue({ body: JSON.stringify(doc(old)), etag: '"old"' });
  const first = await call(request(deletion), s);
  expect(first.status).toBe(200);
  const stored = s.put.mock.calls[0][1];
  expect(JSON.parse(stored)).toEqual({
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    id,
    deleted: true,
    updatedAt: null,
    revision: operationId
  });
  s.get.mockResolvedValue({ body: stored, etag: '"new"' });
  expect(await (await call(request(deletion), s)).json()).toEqual(await first.json());
  expect(s.put).toHaveBeenCalledTimes(1);
});

it('rejects a stale collection deletion', async () => {
  const s = store();
  s.get.mockResolvedValue({ body: JSON.stringify(doc(old)), etag: '"old"' });
  expect((await call(request({ ...deletion, expectedRevision: null }), s)).status).toBe(412);
  expect(s.put).not.toHaveBeenCalled();
});

it('rejects a deletion for another document kind or id', async () => {
  const s = store();
  expect((await call(request({ ...deletion, kind: 'roster' }), s)).status).toBe(400);
  expect((await call(request({ ...deletion, id: 'different' }), s)).status).toBe(400);
  expect(s.get).not.toHaveBeenCalled();
});
