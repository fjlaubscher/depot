import { expect, it, vi } from 'vitest';
import { handleRosterBackup } from './roster-backup.js';
import type { S3Store } from './s3.js';
const id = 'list';
const operationId = '12345678-1234-4123-8123-123456789abc';
const old = '12345678-1234-4123-8123-123456789abd';
const roster = {
  id,
  name: 'Army',
  factionId: 'SM',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 0, max: 2000 }
};
const body = {
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null as string | null,
  roster
};
const doc = (revision = operationId) => ({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision,
  roster
});
const request = (value: unknown = body, headers: Record<string, string> = {}) =>
  new Request(`https://app.example/api/sync/rosters/${id}`, {
    method: 'PUT',
    body: typeof value === 'string' ? value : JSON.stringify(value),
    headers: { 'content-type': 'application/json', ...headers }
  });
const store = () => ({
  list: vi.fn<S3Store['list']>(),
  get: vi.fn<S3Store['get']>().mockResolvedValue(null),
  put: vi.fn<S3Store['put']>().mockResolvedValue('written')
});
const call = (req: Request, s: S3Store) => handleRosterBackup(req, { accountId: 'account' }, id, s);
const deletion = { ...body, roster: undefined, id, deleted: true, updatedAt: null };
it('writesMinimalDeletionConditionally', async () => {
  const s = store();
  s.get.mockResolvedValue({ body: JSON.stringify(doc(old)), etag: '"old"' });
  expect((await call(request(deletion), s)).status).toBe(412);
  expect((await call(request({ ...deletion, expectedRevision: old }), s)).status).toBe(200);
  expect(s.put.mock.calls[0][2]).toBe('"old"');
  expect(JSON.parse(s.put.mock.calls[0][1])).toEqual({
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision: operationId,
    id,
    deleted: true,
    updatedAt: null
  });
});
it('replaysIdenticalDeletionAndRejectsReusedOperation', async () => {
  const s = store();
  s.get.mockResolvedValue({
    body: JSON.stringify({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: operationId,
      id,
      deleted: true,
      updatedAt: null
    }),
    etag: '"old"'
  });
  expect((await call(request(deletion), s)).status).toBe(200);
  expect(
    (await call(request({ ...deletion, updatedAt: '2026-11-25T00:00:00.001Z' }), s)).status
  ).toBe(409);
  expect(s.put).not.toHaveBeenCalled();
  expect((await call(request({ ...deletion, id: 'other' }), s)).status).toBe(400);
});
it('creates_only_absent_and_replaces_only_expected_revision', async () => {
  const s = store();
  expect((await call(request(), s)).status).toBe(200);
  expect(s.get).toHaveBeenCalledWith('accounts/account/rosters/list.json', expect.any(AbortSignal));
  expect(s.put.mock.calls[0][0]).toBe('accounts/account/rosters/list.json');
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
    body: JSON.stringify({ ...doc(), roster: { ...roster, name: 'Other' } }),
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
  expect((await call(request({ ...body, roster: { ...roster, id: 'other' } }), s)).status).toBe(
    400
  );
});
