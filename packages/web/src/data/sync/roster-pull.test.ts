import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  receiveRemoteRoster: vi.fn(),
  getRosterSync: vi.fn(),
  beginRosterSyncCycle: vi.fn(),
  finishRosterSyncCycle: vi.fn(),
  checkRosterSyncCycle: vi.fn(),
  getSyncAvailability: vi.fn(),
  getRosterSyncProgress: vi.fn(),
  updateRosterSyncProgress: vi.fn(),
  drain: vi.fn()
}));
vi.mock('../offline-storage', () => ({
  offlineStorage: m,
  samePersonalScope: (a: any, b: any) =>
    a.accountId === b.accountId && a.generation === b.generation
}));
vi.mock('@/auth', () => ({
  withSyncSession: async (_: any, work: any, signal: AbortSignal) =>
    work({ signal, listRosters: m.list, getRoster: m.get })
}));
vi.mock('../personal-session', () => ({
  subscribePersonalSession: () => () => {},
  getPersonalSession: () => ({ status: 'ready' }),
  isCurrentPersonalScope: () => true,
  drainPersonalEditors: m.drain
}));
import { pullRosters, pullRostersInCycle } from './roster-pull';
import { SyncTransferError } from './types';
const scope = { accountId: 'a', generation: 1 };
const revision = '12345678-1234-4123-8123-123456789abc';
const document = (id = 'r') => ({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision,
  roster: {
    id,
    name: 'R',
    factionId: 'SM',
    units: [],
    detachments: [],
    enhancements: [],
    points: { current: 0, max: 2000 }
  }
});
const signal = () => new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('navigator', {
    onLine: true,
    locks: { request: async (_: any, __: any, work: any) => work() }
  });
  m.beginRosterSyncCycle.mockImplementation(async (scope, _now, signal) => ({
    kind: 'read',
    scope,
    signal,
    transferGeneration: 0,
    cycleId: 'c'
  }));
  m.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  m.getRosterSync.mockResolvedValue(null);
  let progress = { cursor: null, visitedCursors: [], lastExchangeAt: null };
  m.getRosterSyncProgress.mockImplementation(async () => progress);
  m.updateRosterSyncProgress.mockImplementation(async (_, patch) => {
    progress = { ...progress, ...patch };
  });
  m.drain.mockResolvedValue(undefined);
  m.receiveRemoteRoster.mockResolvedValue('applied');
  m.list.mockImplementation(async () => Response.json({ ids: ['r'], nextCursor: null }));
  m.get.mockImplementation(async (id: string) =>
    Response.json(document(id), { headers: { ETag: '"get"' } })
  );
});
it('requires initial reconciliation for this exact attachment before admission or network', async () => {
  for (const reconciled of [
    null,
    { ...scope, generation: 2 },
    { ...scope, accountId: 'b' },
    { accountId: null, generation: 1 }
  ])
    expect((await pullRosters(scope, reconciled, signal())).stop).toBe(
      'initial_reconciliation_required'
    );
  expect(m.beginRosterSyncCycle).not.toHaveBeenCalled();
  expect(m.list).not.toHaveBeenCalled();
});
it('uses one cycle and no GETs for twenty cached objects', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `r${i}`);
  m.list.mockResolvedValue(
    Response.json({
      ids,
      nextCursor: null,
      etags: Object.fromEntries(ids.map((id) => [id, '"same"']))
    })
  );
  m.getRosterSync.mockResolvedValue({ revision, remote: { revision, etag: '"same"' } });
  expect(await pullRosters(scope, scope, signal())).toMatchObject({
    unchanged: 20,
    stop: 'complete'
  });
  expect(m.list).toHaveBeenCalledTimes(1);
  expect(m.get).not.toHaveBeenCalled();
  expect(m.beginRosterSyncCycle).toHaveBeenCalledTimes(1);
  expect(m.finishRosterSyncCycle).toHaveBeenCalledTimes(1);
});
it('downloads only changed objects and stores the GET validator after draining editors', async () => {
  m.list.mockResolvedValue(
    Response.json({
      ids: ['r', 's', 't'],
      nextCursor: null,
      etags: { r: '"same"', s: '"new"', t: '"new"' }
    })
  );
  m.getRosterSync.mockResolvedValue({ revision, remote: { revision, etag: '"same"' } });
  expect(await pullRosters(scope, scope, signal())).toMatchObject({
    applied: 2,
    unchanged: 1,
    stop: 'complete'
  });
  expect(m.get.mock.calls.map((c) => c[0])).toEqual(['s', 't']);
  expect(m.receiveRemoteRoster.mock.calls[0].slice(0, 2)).toEqual([document('s'), '"get"']);
  expect(m.drain.mock.invocationCallOrder[0]).toBeLessThan(
    m.receiveRemoteRoster.mock.invocationCallOrder[0]
  );
});
it('keeps cached conflicts visible and clarifies pending attempts even with equal ETags', async () => {
  m.list.mockImplementation(async () =>
    Response.json({ ids: ['r'], nextCursor: null, etags: { r: '"same"' } })
  );
  const record = {
    revision: 'base',
    blocked: true,
    conflict: document(),
    remote: { revision, etag: '"same"' }
  };
  m.getRosterSync.mockResolvedValue(record);
  expect((await pullRosters(scope, scope, signal())).conflicts).toBe(1);
  expect(m.get).not.toHaveBeenCalled();
  m.getRosterSync.mockResolvedValue({ ...record, pending: { body: 'uncertain' } });
  m.receiveRemoteRoster.mockResolvedValue('uncertain');
  expect((await pullRosters(scope, scope, signal())).uncertain).toBe(1);
  expect(m.get).toHaveBeenCalledTimes(1);
});
it('continues empty pages and deduplicates IDs but rejects A B A cursor cycles', async () => {
  m.list.mockImplementation(async (cursor: string | null) =>
    Response.json(
      cursor === null
        ? { ids: [], nextCursor: 'A' }
        : cursor === 'A'
          ? { ids: ['r'], nextCursor: 'B' }
          : { ids: ['r'], nextCursor: 'A' }
    )
  );
  expect(await pullRosters(scope, scope, signal())).toMatchObject({
    applied: 1,
    stop: 'invalid_remote'
  });
  expect(m.get).toHaveBeenCalledTimes(1);
});
it('retains partial progress and stops on missing or invalid documents', async () => {
  for (const response of [
    Response.json({ error: 'not_found' }, { status: 404 }),
    Response.json({ ...document('s'), schemaVersion: 2 })
  ]) {
    m.list.mockResolvedValue(Response.json({ ids: ['r', 's'], nextCursor: null }));
    m.get.mockResolvedValueOnce(Response.json(document())).mockResolvedValueOnce(response);
    expect(await pullRosters(scope, scope, signal())).toMatchObject({
      applied: 1,
      stop: 'invalid_remote'
    });
  }
});
it('does not apply when editor drainage fails', async () => {
  m.drain.mockRejectedValue(Error('disk'));
  expect((await pullRosters(scope, scope, signal())).stop).toBe('storage');
  expect(m.receiveRemoteRoster).not.toHaveBeenCalled();
});
it('rejects disabled exhausted and offline cycles without transfers', async () => {
  for (const code of ['disabled', 'limit'] as const) {
    m.beginRosterSyncCycle.mockRejectedValue(new SyncTransferError(code));
    expect((await pullRosters(scope, scope, signal())).stop).toBe(code);
  }
  vi.stubGlobal('navigator', { onLine: false });
  expect((await pullRosters(scope, scope, signal())).stop).toBe('offline');
  expect(m.list).not.toHaveBeenCalled();
});
it('uses an admitted cycle without admitting or finishing it', async () => {
  const cycle = {
    kind: 'read' as const,
    scope,
    signal: signal(),
    transferGeneration: 0,
    cycleId: 'c'
  };
  expect((await pullRostersInCycle(cycle, scope)).stop).toBe('complete');
  expect(m.beginRosterSyncCycle).not.toHaveBeenCalled();
  expect(m.finishRosterSyncCycle).not.toHaveBeenCalled();
});
it('bounds uncooperative network promises and releases the cycle', async () => {
  vi.useFakeTimers();
  try {
    m.list.mockImplementation(() => new Promise(() => {}));
    const pending = pullRosters(scope, scope, signal());
    await vi.advanceTimersByTimeAsync(25001);
    expect((await pending).stop).toBe('deadline');
    expect(m.finishRosterSyncCycle).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
it('retains applied counts when a later read exceeds the global deadline', async () => {
  vi.useFakeTimers();
  try {
    m.list.mockResolvedValue(Response.json({ ids: ['r', 's'], nextCursor: null }));
    m.get
      .mockResolvedValueOnce(Response.json(document()))
      .mockImplementationOnce(() => new Promise(() => {}));
    const pending = pullRosters(scope, scope, signal());
    await vi.advanceTimersByTimeAsync(25001);
    expect(await pending).toMatchObject({ applied: 1, stop: 'deadline' });
  } finally {
    vi.useRealTimers();
  }
});
it('ignores late responses after cancellation or transfer disablement', async () => {
  let release!: (response: Response) => void;
  m.get.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const controller = new AbortController();
  const pending = pullRosters(scope, scope, controller.signal);
  await vi.waitFor(() => expect(release).toBeDefined());
  controller.abort();
  expect((await pending).stop).toBe('cancelled');
  release(Response.json(document()));
  await Promise.resolve();
  expect(m.receiveRemoteRoster).not.toHaveBeenCalled();
  m.get.mockImplementation(async () => {
    m.getSyncAvailability.mockRejectedValue(new SyncTransferError('disabled'));
    return Response.json(document());
  });
  expect((await pullRosters(scope, scope, signal())).stop).toBe('disabled');
  expect(m.receiveRemoteRoster).not.toHaveBeenCalled();
});

it('resumes the interrupted page', async () => {
  m.list.mockImplementation(async (cursor) =>
    Response.json(
      cursor === null
        ? { ids: [], nextCursor: 'page-2' }
        : { ids: ['r', 's'], nextCursor: null, etags: { r: '"get"' } }
    )
  );
  m.get.mockImplementationOnce(async () =>
    Response.json(document('r'), { headers: { ETag: '"get"' } })
  );
  m.get.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }));
  expect((await pullRosters(scope, scope, signal())).stop).toBe('partial');
  expect(await m.getRosterSyncProgress()).toMatchObject({ cursor: 'page-2' });
  m.getRosterSync.mockImplementation(async (id) =>
    id === 'r' ? { revision, remote: { revision, etag: '"get"' } } : null
  );
  expect((await pullRosters(scope, scope, signal())).stop).toBe('complete');
  expect(m.list.mock.calls.map(([cursor]) => cursor)).toEqual([null, 'page-2', 'page-2']);
  expect(m.get.mock.calls.map(([id]) => id)).toEqual(['r', 's', 's']);
});
it('rejects repeated cursors across cycles', async () => {
  m.getRosterSyncProgress.mockResolvedValue({ cursor: 'B', visitedCursors: ['A'] });
  m.list.mockResolvedValue(Response.json({ ids: ['r'], nextCursor: 'A' }));
  expect((await pullRosters(scope, scope, signal())).stop).toBe('invalid_remote');
  expect(m.receiveRemoteRoster).not.toHaveBeenCalled();
});
it.each([400, 503])('clears a rejected saved cursor (HTTP %i)', async (status) => {
  m.getRosterSyncProgress.mockResolvedValue({ cursor: 'A', visitedCursors: [] });
  m.list.mockResolvedValue(Response.json({ error: 'unavailable' }, { status }));
  expect((await pullRosters(scope, scope, signal())).stop).toBe('partial');
  expect(m.updateRosterSyncProgress).toHaveBeenCalledWith(expect.anything(), {
    cursor: null,
    visitedCursors: []
  });
});
