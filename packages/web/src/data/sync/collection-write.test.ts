import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  put: vi.fn(),
  settleCollectionTransfer: vi.fn(),
  withSyncSession: vi.fn()
}));
vi.mock('../offline-storage', () => ({ offlineStorage: mocks }));
vi.mock('@/auth', () => ({ withSyncSession: mocks.withSyncSession }));
import { writeRemoteCollection } from './collection-write';
const attempt = {
  kind: 'collection-write' as const,
  scope: { accountId: 'a', generation: 1 },
  transferGeneration: 0,
  id: 'c',
  operationId: '12345678-1234-4123-8123-123456789abc',
  body: '{"snapshot":true}'
};
const signal = new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.withSyncSession.mockImplementation(async (_, work, signal) =>
    work({
      putCollection: mocks.put,
      signal,
      requireConnection: () => {
        throw Error('connection_required');
      }
    })
  );
});
it('settles_only_valid_collection_write_responses', async () => {
  for (const [status, error, expected] of [
    [400, 'invalid_request', 'rejected'],
    [415, 'unsupported_media_type', 'rejected'],
    [409, 'operation_reused', 'rejected'],
    [413, 'too_large', 'rejected'],
    [412, 'revision_conflict', 'conflict'],
    [401, 'unauthorized', 'connection_required'],
    [503, 'unavailable', 'uncertain']
  ] as const) {
    mocks.settleCollectionTransfer.mockClear();
    mocks.put.mockResolvedValue(Response.json({ error }, { status }));
    expect(await writeRemoteCollection(attempt, signal)).toBe(expected);
    if (expected === 'rejected' || expected === 'conflict')
      expect(mocks.settleCollectionTransfer).toHaveBeenCalledWith(
        attempt,
        { kind: status === 409 ? 'operation_reused' : expected },
        signal,
        undefined
      );
    else expect(mocks.settleCollectionTransfer).not.toHaveBeenCalled();
  }
  mocks.put.mockResolvedValue(
    Response.json({
      id: attempt.id,
      operationId: attempt.operationId,
      revision: attempt.operationId
    })
  );
  expect(await writeRemoteCollection(attempt, signal)).toBe('confirmed');
  expect(mocks.put).toHaveBeenLastCalledWith(attempt.id, attempt.body);
  expect(mocks.settleCollectionTransfer).toHaveBeenLastCalledWith(
    attempt,
    { kind: 'confirmed', revision: attempt.operationId },
    signal,
    undefined
  );
});
it('keeps_pending_for_lost_invalid_excessive_and_uncommitted_responses', async () => {
  for (const response of [
    Response.json({ id: 'wrong', operationId: attempt.operationId, revision: attempt.operationId }),
    new Response('{'),
    new Response('é'.repeat(131073)),
    Response.json({ error: 'revision_conflict' }, { status: 409 }),
    Response.json({ error: 'unauthorized', extra: true }, { status: 401 })
  ]) {
    mocks.put.mockResolvedValue(response);
    expect(await writeRemoteCollection(attempt, signal)).toBe('uncertain');
    expect(mocks.settleCollectionTransfer).not.toHaveBeenCalled();
  }
  mocks.put.mockRejectedValue(Error('lost'));
  expect(await writeRemoteCollection(attempt, signal)).toBe('uncertain');
  mocks.put.mockResolvedValue(
    Response.json({
      id: attempt.id,
      operationId: attempt.operationId,
      revision: attempt.operationId
    })
  );
  mocks.settleCollectionTransfer.mockRejectedValue(Error('local failure'));
  expect(await writeRemoteCollection(attempt, signal)).toBe('uncertain');
});
