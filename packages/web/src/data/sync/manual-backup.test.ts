import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  getPersonalState: vi.fn(),
  getManualBackup: vi.fn(),
  getRoster: vi.fn(),
  getSyncAvailability: vi.fn(),
  prepareManualBackup: vi.fn(),
  settleManualBackup: vi.fn(),
  withSyncSession: vi.fn(),
  put: vi.fn()
}));
vi.mock('../offline-storage', () => ({ offlineStorage: mocks }));
vi.mock('@/auth', () => ({ withSyncSession: mocks.withSyncSession }));
vi.mock('../personal-session', () => ({
  runPersonalTask: async (_: unknown, work: () => Promise<unknown>) => work(),
  subscribePersonalSession: () => () => {},
  getPersonalSession: () => ({ status: 'ready' }),
  isCurrentPersonalScope: () => true
}));
import { backupRoster } from './manual-backup';
const scope = { accountId: 'a', generation: 1 };
const operationId = '12345678-1234-4123-8123-123456789abc';
const roster = {
  id: 'r',
  name: 'Local',
  factionId: 'SM',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  createdAt: '2026-11-14T00:00:00.123Z'
};
const body = JSON.stringify({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null,
  roster
});
const signal = () => new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('navigator', {
    locks: { request: async (_: string, __: unknown, work: () => Promise<unknown>) => work() },
    onLine: true
  });
  mocks.getManualBackup.mockResolvedValue(null);
  mocks.getRoster.mockResolvedValue(roster);
  mocks.getSyncAvailability.mockResolvedValue({
    transferGeneration: 0,
    remaining: 4,
    nextAllowedAt: 0
  });
  mocks.prepareManualBackup.mockImplementation(async (id, body, scope) => ({
    id,
    body,
    scope,
    transferGeneration: 0,
    operationId: JSON.parse(body).operationId
  }));
  mocks.withSyncSession.mockImplementation(async (_attempt, work, signal) =>
    work({ signal, putRoster: mocks.put })
  );
  mocks.put.mockImplementation(async (_id, bytes) => {
    const op = JSON.parse(bytes).operationId;
    return Response.json({ id: 'r', operationId: op, revision: op });
  });
});
it('waits_for_disk_and_preserves_dates', async () => {
  let release!: () => void;
  const flush = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  const pending = backupRoster('r', scope, flush, signal());
  await vi.waitFor(() => expect(flush).toHaveBeenCalled());
  expect(mocks.prepareManualBackup).not.toHaveBeenCalled();
  release();
  expect((await pending).status).toBe('confirmed');
  expect(JSON.parse(mocks.put.mock.calls[0][1]).roster.createdAt).toBe(roster.createdAt);
  expect(mocks.put).toHaveBeenCalledTimes(1);
  expect(mocks.settleManualBackup).toHaveBeenCalledTimes(1);
});
it('flush_or_read_failure_never_consumes_a_cycle', async () => {
  await expect(
    backupRoster(
      'r',
      scope,
      async () => {
        throw Error('disk');
      },
      signal()
    )
  ).rejects.toThrow('disk');
  mocks.getRoster.mockRejectedValue(Error('read'));
  await expect(backupRoster('r', scope, async () => {}, signal())).rejects.toThrow('read');
  expect(mocks.prepareManualBackup).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});
it('retries_identical_bytes_after_restart_and_keeps_concurrent_edits_local', async () => {
  mocks.getManualBackup.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.getRoster.mockResolvedValue({ ...roster, name: 'Edited' });
  await backupRoster('r', scope, async () => {}, signal());
  expect(mocks.put).toHaveBeenCalledWith('r', body);
  expect(mocks.getRoster).not.toHaveBeenCalled();
  expect(mocks.put).toHaveBeenCalledTimes(1);
});
it.each([
  () => Response.json({ id: 'other', operationId, revision: operationId }),
  () => Response.json({ id: 'r', operationId, revision: 'other' }),
  () => new Response('<html>proxy</html>', { status: 401 }),
  () => Response.json({ error: 'unknown' }, { status: 401 }),
  () => new Response('<html>proxy</html>', { status: 200 }),
  () => new Response('{', { status: 200 }),
  () => Response.json({ error: 'unknown' }, { status: 400 }),
  () => Response.json({ error: 'revision_conflict' }, { status: 400 })
])('does_not_settle_foreign_or_proxy_response', async (response) => {
  mocks.getManualBackup.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.put.mockResolvedValue(response());
  expect((await backupRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.settleManualBackup).not.toHaveBeenCalled();
  expect((await mocks.getManualBackup()).pending.body).toBe(body);
});
it.each([
  [400, 'invalid_request', 'rejected'],
  [415, 'unsupported_media_type', 'rejected'],
  [409, 'operation_reused', 'rejected'],
  [413, 'too_large', 'rejected'],
  [412, 'revision_conflict', 'conflict']
] as const)('settles_only_contractual_refusals %s', async (status, error, expected) => {
  mocks.put.mockResolvedValue(Response.json({ error }, { status }));
  expect((await backupRoster('r', scope, async () => {}, signal())).status).toBe(expected);
  expect(mocks.settleManualBackup.mock.calls[0][1]).toEqual({ kind: expected });
});
it('preserves_pending_after_network_failure_and_blocks_conflicts', async () => {
  mocks.put.mockRejectedValue(Error('network'));
  expect((await backupRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.prepareManualBackup).toHaveBeenCalledTimes(1);
  expect(mocks.settleManualBackup).not.toHaveBeenCalled();
  mocks.getManualBackup.mockResolvedValue({ blocked: true });
  await expect(backupRoster('r', scope, async () => {}, signal())).rejects.toMatchObject({
    code: 'conflict'
  });
  expect(mocks.put).toHaveBeenCalledTimes(1);
});
it('cancellation_during_a_personal_transition_drains_without_blocking_disconnect', async () => {
  mocks.getSyncAvailability.mockImplementation(async () => {
    if (mocks.put.mock.calls.length) throw Object.assign(Error('scope'), { code: 'scope' });
    return { transferGeneration: 0, remaining: 5, nextAllowedAt: 0 };
  });
  mocks.getPersonalState.mockResolvedValue({ ...scope, transitionId: 'disconnect' });
  mocks.put.mockRejectedValue(new DOMException('cancelled', 'AbortError'));
  expect((await backupRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.settleManualBackup).not.toHaveBeenCalled();
});
