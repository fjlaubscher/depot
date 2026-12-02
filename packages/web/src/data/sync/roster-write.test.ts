import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  getReconciliationPhase: vi.fn(),
  listAuthorizedInitialWrites: vi.fn(),
  listQueuedRosterIds: vi.fn(),
  beginRosterSyncCycle: vi.fn(),
  finishRosterSyncCycle: vi.fn(),
  get: vi.fn(),
  getPersonalState: vi.fn(),
  getRosterSync: vi.fn(),
  getRosterStrict: vi.fn(),
  getSyncAvailability: vi.fn(),
  prepareRosterTransfer: vi.fn(),
  prepareRosterConflictReplay: vi.fn(),
  receiveRemoteRoster: vi.fn(),
  settleRosterTransfer: vi.fn(),
  withSyncSession: vi.fn(),
  put: vi.fn()
}));
vi.mock('../offline-storage', () => ({ offlineStorage: mocks }));
vi.mock('@/auth', () => ({ withSyncSession: mocks.withSyncSession }));
vi.mock('../personal-session', () => ({
  runPersonalTask: async (_: unknown, work: () => Promise<unknown>) => work(),
  subscribePersonalSession: () => () => {},
  getPersonalSession: () => ({ status: 'ready' }),
  notifySyncState: () => {},
  isCurrentPersonalScope: () => true
}));
import { SyncTransferError } from './types';
import { transferRoster, pushQueuedRosters, clarifyRosterConflictInCycle } from './roster-write';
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
  mocks.getReconciliationPhase.mockResolvedValue('complete');
  mocks.listQueuedRosterIds.mockResolvedValue(['r']);
  mocks.beginRosterSyncCycle.mockImplementation(async (scope, _now, signal) => ({
    kind: 'read',
    scope,
    signal,
    cycleId: 'cycle',
    transferGeneration: 0
  }));
  mocks.get.mockImplementation(async () => Response.json({ error: 'not_found' }, { status: 404 }));
  mocks.getRosterSync.mockResolvedValue(null);
  mocks.getRosterStrict.mockResolvedValue(roster);
  mocks.getSyncAvailability.mockResolvedValue({
    transferGeneration: 0,
    remaining: 4,
    nextAllowedAt: 0
  });
  mocks.prepareRosterTransfer.mockImplementation(async (id, body, scope) => ({
    id,
    body,
    scope,
    transferGeneration: 0,
    operationId: JSON.parse(body).operationId
  }));
  mocks.withSyncSession.mockImplementation(async (_attempt, work, signal) =>
    work({ signal, putRoster: mocks.put, getRoster: mocks.get })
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
  const pending = transferRoster('r', scope, flush, signal());
  await vi.waitFor(() => expect(flush).toHaveBeenCalled());
  expect(mocks.prepareRosterTransfer).not.toHaveBeenCalled();
  release();
  expect((await pending).status).toBe('confirmed');
  expect(JSON.parse(mocks.put.mock.calls[0][1]).roster.createdAt).toBe(roster.createdAt);
  expect(mocks.put).toHaveBeenCalledTimes(1);
  expect(mocks.settleRosterTransfer).toHaveBeenCalledTimes(1);
});
it('flush_or_read_failure_never_consumes_a_cycle', async () => {
  await expect(
    transferRoster(
      'r',
      scope,
      async () => {
        throw Error('disk');
      },
      signal()
    )
  ).rejects.toThrow('disk');
  mocks.getRosterStrict.mockRejectedValue(Error('read'));
  await expect(transferRoster('r', scope, async () => {}, signal())).rejects.toThrow('read');
  expect(mocks.prepareRosterTransfer).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});
it('retries_identical_bytes_after_restart_and_keeps_concurrent_edits_local', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.getRosterStrict.mockResolvedValue({ ...roster, name: 'Edited' });
  await transferRoster('r', scope, async () => {}, signal());
  expect(mocks.put).toHaveBeenCalledWith('r', body);
  expect(mocks.getRosterStrict).not.toHaveBeenCalled();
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
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.put.mockResolvedValue(response());
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.settleRosterTransfer).not.toHaveBeenCalled();
  expect((await mocks.getRosterSync()).pending.body).toBe(body);
});
it.each([
  [400, 'invalid_request', 'rejected'],
  [415, 'unsupported_media_type', 'rejected'],
  [409, 'operation_reused', 'rejected'],
  [413, 'too_large', 'rejected'],
  [412, 'revision_conflict', 'conflict']
] as const)('settles_only_contractual_refusals %s', async (status, error, expected) => {
  mocks.put.mockResolvedValue(Response.json({ error }, { status }));
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe(expected);
  expect(mocks.settleRosterTransfer.mock.calls[0][1]).toEqual({
    kind: error === 'operation_reused' ? error : expected
  });
});
it('preserves_pending_after_network_failure_and_blocks_conflicts', async () => {
  mocks.put.mockRejectedValue(Error('network'));
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.prepareRosterTransfer).toHaveBeenCalledTimes(1);
  expect(mocks.settleRosterTransfer).not.toHaveBeenCalled();
  mocks.getRosterSync.mockResolvedValue({ blocked: true });
  await expect(transferRoster('r', scope, async () => {}, signal())).rejects.toMatchObject({
    code: 'conflict'
  });
  expect(mocks.put).toHaveBeenCalledTimes(1);
});
it('cancellation_during_a_personal_transition_drains_without_blocking_disconnect', async () => {
  mocks.getSyncAvailability.mockImplementation(async () => {
    if (mocks.put.mock.calls.length) throw new SyncTransferError('scope');
    return { transferGeneration: 0, remaining: 5, nextAllowedAt: 0 };
  });
  mocks.getPersonalState.mockResolvedValue({ ...scope, transitionId: 'disconnect' });
  mocks.put.mockRejectedValue(new DOMException('cancelled', 'AbortError'));
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('uncertain');
  expect(mocks.settleRosterTransfer).not.toHaveBeenCalled();
});
it('transfers_the_durable_queue_without_reading_another_snapshot', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: null,
    blocked: false,
    rejection: null,
    queued: { kind: 'upsert', roster: { ...roster, name: 'Durable' } }
  });
  mocks.getRosterStrict.mockRejectedValue(Error('must not read'));
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('confirmed');
  expect(JSON.parse(mocks.put.mock.calls[0][1]).roster.name).toBe('Durable');
});
it('sendsDeletionWithoutReadingLocalContent', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: null,
    blocked: false,
    rejection: null,
    queued: { kind: 'delete', updatedAt: null }
  });
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('confirmed');
  expect(JSON.parse(mocks.put.mock.calls[0][1])).toMatchObject({
    id: 'r',
    deleted: true,
    updatedAt: null
  });
  expect(mocks.getRosterStrict).not.toHaveBeenCalled();
});
it('never_retries_a_reused_operation', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false,
    rejection: 'operation_reused',
    queued: null
  });
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('rejected');
  expect(mocks.prepareRosterTransfer).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});

it('pushesTwoRostersInOneCycleAndStopsAtSnapshotBoundary', async () => {
  let remaining = ['a', 'b'];
  mocks.listQueuedRosterIds.mockImplementation(async () => [...remaining]);
  mocks.getRosterSync.mockImplementation(async (id) => ({
    revision: null,
    pending: null,
    blocked: false,
    rejection: null,
    queued: { kind: 'upsert', roster: { ...roster, id } }
  }));
  mocks.put.mockImplementation(async (id, body) => {
    remaining = remaining.filter((r) => r !== id);
    if (id === 'a') remaining.push('new');
    const operationId = JSON.parse(body).operationId;
    return Response.json({ id, operationId, revision: operationId });
  });
  expect(await pushQueuedRosters(scope, signal())).toEqual({
    confirmed: 2,
    remaining: 1,
    blocked: 0,
    stop: 'partial'
  });
  expect(mocks.put.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  expect(mocks.beginRosterSyncCycle).toHaveBeenCalledTimes(1);
  expect(mocks.finishRosterSyncCycle).toHaveBeenCalledTimes(1);
});
it('clarifiesLostResponseBeforeReplay', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.get.mockResolvedValue(
    Response.json({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: operationId,
      roster
    })
  );
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('confirmed');
  expect(mocks.put).not.toHaveBeenCalled();
  expect(mocks.settleRosterTransfer).toHaveBeenCalledWith(
    expect.objectContaining({ body }),
    { kind: 'confirmed', revision: operationId },
    expect.any(AbortSignal),
    undefined,
    expect.anything()
  );
});
it('blocksUnknownSuccessorRevision', async () => {
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: { operationId, body },
    blocked: false
  });
  mocks.get.mockResolvedValue(
    Response.json({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: '12345678-1234-4123-8123-123456789abd',
      roster
    })
  );
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe('conflict');
  expect(mocks.put).not.toHaveBeenCalled();
});

it.each([
  ['different-content', 'rejected', false],
  ['starting-revision', 'confirmed', true],
  ['missing-known-base', 'conflict', false],
  ['marker-successor', 'conflict', false],
  ['invalid-read', 'uncertain', false]
] as const)('clarifies %s without adopting an unknown revision', async (state, status, replay) => {
  const base = '12345678-1234-4123-8123-123456789abd';
  const pendingBody =
    state === 'missing-known-base' || state === 'starting-revision'
      ? JSON.stringify({ ...JSON.parse(body), expectedRevision: base })
      : body;
  mocks.getRosterSync.mockResolvedValue({
    revision: state === 'missing-known-base' || state === 'starting-revision' ? base : null,
    pending: { operationId, body: pendingBody },
    blocked: false
  });
  if (state === 'different-content')
    mocks.get.mockResolvedValue(
      Response.json({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: operationId,
        roster: { ...roster, name: 'Other' }
      })
    );
  if (state === 'starting-revision')
    mocks.get.mockResolvedValue(
      Response.json({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: base,
        roster
      })
    );
  if (state === 'marker-successor')
    mocks.get.mockResolvedValue(
      Response.json({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: base,
        id: 'r',
        deleted: true,
        updatedAt: null
      })
    );
  if (state === 'invalid-read') mocks.get.mockResolvedValue(new Response('{'));
  expect((await transferRoster('r', scope, async () => {}, signal())).status).toBe(status);
  expect(mocks.put).toHaveBeenCalledTimes(replay ? 1 : 0);
  if (replay) expect(mocks.put).toHaveBeenCalledWith('r', pendingBody);
});
it('releasesTheLockAtTheDeadlineAndRejectsLateAcknowledgment', async () => {
  vi.useFakeTimers();
  let respond!: (response: Response) => void;
  mocks.put.mockReturnValue(
    new Promise<Response>((resolve) => {
      respond = resolve;
    })
  );
  const pending = transferRoster('r', scope, async () => {}, signal());
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.put).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(25000);
  expect((await pending).status).toBe('uncertain');
  const operationId = JSON.parse(mocks.put.mock.calls[0][1]).operationId;
  respond(Response.json({ id: 'r', operationId, revision: operationId }));
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.settleRosterTransfer).not.toHaveBeenCalled();
  expect(mocks.finishRosterSyncCycle).toHaveBeenCalledOnce();
  vi.useRealTimers();
});
it('continuesAfterALocallyInvalidRoster', async () => {
  mocks.listQueuedRosterIds.mockResolvedValue(['a', 'b']);
  mocks.getRosterSync.mockImplementation(async (id) => ({
    revision: null,
    pending: null,
    blocked: false,
    queued: { kind: 'upsert', roster: { ...roster, id, name: id === 'a' ? '<invalid>' : 'Valid' } }
  }));
  mocks.put.mockImplementation(async (id, body) => {
    const operationId = JSON.parse(body).operationId;
    return Response.json({ id, operationId, revision: operationId });
  });
  const result = await pushQueuedRosters(scope, signal());
  expect(result.confirmed).toBe(1);
  expect(result.stop).toBe('partial');
  expect(mocks.put.mock.calls.map((call) => call[0])).toEqual(['b']);
});
it('returnsCancellationSummaryWithoutReadingThroughAnAbortedSignal', async () => {
  const controller = new AbortController();
  mocks.getRosterSync.mockResolvedValue({
    revision: null,
    pending: null,
    blocked: false,
    queued: { kind: 'upsert', roster }
  });
  mocks.listQueuedRosterIds.mockImplementation(async (_scope, signal) => {
    signal.throwIfAborted();
    return ['r'];
  });
  mocks.put.mockImplementation(async () => {
    controller.abort();
    await new Promise(() => {});
  });
  expect(await pushQueuedRosters(scope, controller.signal)).toMatchObject({
    confirmed: 0,
    remaining: 1,
    stop: 'cancelled'
  });
});

it('clarifies blocked pending without sending queued work', async () => {
  const record = {
    revision: null,
    pending: { operationId, body },
    blocked: true,
    queued: { kind: 'delete', updatedAt: null },
    rejection: null
  };
  mocks.getRosterSync.mockResolvedValueOnce(record).mockResolvedValue({ ...record, pending: null });
  mocks.get.mockResolvedValue(
    Response.json({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: '22345678-1234-4123-8123-123456789abc',
      roster
    })
  );
  const cycle = await mocks.beginRosterSyncCycle(scope, Date.now(), signal());
  expect(await clarifyRosterConflictInCycle('r', cycle)).toBe('rejected');
  expect(mocks.get).toHaveBeenCalledTimes(1);
  expect(mocks.put).not.toHaveBeenCalled();
  expect(mocks.receiveRemoteRoster).toHaveBeenCalledTimes(1);
  expect(mocks.beginRosterSyncCycle).toHaveBeenCalledTimes(1);
});
it('replays only exact pending against unchanged base', async () => {
  const revision = '22345678-1234-4123-8123-123456789abc';
  const frozen = JSON.stringify({ ...JSON.parse(body), expectedRevision: revision });
  const record = {
    revision,
    pending: { operationId, body: frozen },
    blocked: true,
    queued: { kind: 'delete', updatedAt: null },
    rejection: null
  };
  mocks.getRosterSync.mockResolvedValue(record);
  mocks.get.mockResolvedValue(
    Response.json({ schemaVersion: 1, kind: 'roster', edition: 'wh40k11ed', revision, roster })
  );
  mocks.prepareRosterConflictReplay.mockResolvedValue({
    id: 'r',
    scope,
    operationId,
    body: frozen,
    transferGeneration: 0
  });
  const cycle = await mocks.beginRosterSyncCycle(scope, Date.now(), signal());
  expect(await clarifyRosterConflictInCycle('r', cycle)).toBe('confirmed');
  expect(mocks.put).toHaveBeenCalledWith('r', frozen);
  expect(mocks.prepareRosterTransfer).not.toHaveBeenCalled();
});
it.each(['missing', 'error'])('keeps blocked pending on %s reads', async (kind) => {
  mocks.getRosterSync.mockResolvedValue({ pending: { operationId, body }, blocked: true });
  if (kind === 'error') mocks.get.mockRejectedValue(Error('offline'));
  const cycle = await mocks.beginRosterSyncCycle(scope, Date.now(), signal());
  expect(await clarifyRosterConflictInCycle('r', cycle)).toBe('uncertain');
  expect(mocks.receiveRemoteRoster).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});

it('clarifies a newly blocked write even when the account cannot pull', async () => {
  const queued = { kind: 'upsert', roster };
  const fresh = { revision: null, pending: null, blocked: false, queued };
  const blocked = { ...fresh, pending: { operationId, body }, blocked: true };
  mocks.getRosterSync.mockResolvedValue(fresh);
  mocks.put.mockResolvedValue(Response.json({ error: 'revision_conflict' }, { status: 412 }));
  const remote = {
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision: '22345678-1234-4123-8123-123456789abc',
    roster
  };
  mocks.get.mockResolvedValue(Response.json(remote));
  mocks.settleRosterTransfer.mockImplementation(async () => {
    mocks.getRosterSync.mockResolvedValue(blocked);
  });
  mocks.receiveRemoteRoster.mockImplementation(async () => {
    mocks.getRosterSync.mockResolvedValue({ ...blocked, pending: null, conflict: remote });
  });
  await pushQueuedRosters(scope, signal());
  expect(mocks.get).toHaveBeenCalledWith('r');
  expect(mocks.receiveRemoteRoster).toHaveBeenCalledOnce();
});

it('reports a transient clarification failure after sending unrelated lists', async () => {
  const ready = {
    revision: null,
    pending: null,
    blocked: false,
    queued: { kind: 'upsert', roster }
  };
  mocks.getRosterSync.mockImplementation(async (id) =>
    id === 'blocked' ? { ...ready, blocked: true, pending: { operationId, body } } : ready
  );
  mocks.get.mockResolvedValue(Response.json({ error: 'unavailable' }, { status: 503 }));
  const cycle = await mocks.beginRosterSyncCycle(scope, Date.now(), signal());
  const { pushRostersInCycle } = await import('./roster-write');
  expect(await pushRostersInCycle(cycle, ['blocked', 'r'], signal())).toMatchObject({
    confirmed: 1,
    stop: 'retry'
  });
});

it('does not reserve a manual slot before the inventories are reconciled', async () => {
  mocks.getReconciliationPhase.mockResolvedValue('inventory');
  await expect(transferRoster('r', scope, async () => {}, signal())).rejects.toMatchObject({
    code: 'stale_base'
  });
  expect(mocks.beginRosterSyncCycle).not.toHaveBeenCalled();
  expect(mocks.put).not.toHaveBeenCalled();
});
