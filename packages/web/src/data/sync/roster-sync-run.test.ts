import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pushQueuedDocuments, runRosterSyncCycle } from './roster-sync-run';

const m = vi.hoisted(() => ({
  phase: vi.fn(),
  work: vi.fn(),
  authorized: vi.fn(),
  scan: vi.fn(),
  apply: vi.fn(),
  begin: vi.fn(),
  finish: vi.fn(),
  progress: vi.fn(),
  update: vi.fn(),
  queued: vi.fn(),
  queuedCollections: vi.fn(),
  conflicts: vi.fn(),
  executable: vi.fn(),
  push: vi.fn(),
  pull: vi.fn(),
  pullCollections: vi.fn(),
  pushCollections: vi.fn(),
  executableCollections: vi.fn()
}));
vi.mock('../offline-storage', () => ({
  samePersonalScope: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
  offlineStorage: {
    getReconciliationPhase: m.phase,
    getInitialWork: m.work,
    listAuthorizedInitialWrites: m.authorized,
    beginRosterSyncCycle: m.begin,
    finishRosterSyncCycle: m.finish,
    getRosterSyncProgress: m.progress,
    updateRosterSyncProgress: m.update,
    getRosterConflicts: m.conflicts,
    listQueuedRosterIds: m.queued,
    listQueuedCollectionIds: m.queuedCollections,
    getCollectionConflicts: async () => [],
    getSyncAvailability: async () => ({ remaining: 5, nextAllowedAt: 0 })
  }
}));
vi.mock('../personal-session', () => ({
  subscribePersonalSession: () => () => {},
  getPersonalSession: () => ({ status: 'ready' }),
  isCurrentPersonalScope: () => true,
  notifySyncState: () => {},
  getDisconnectDeadline: () => Date.now() + 5000
}));
vi.mock('./roster-write', () => ({
  listExecutableRosterIds: m.executable,
  pushRostersInCycle: m.push
}));
vi.mock('./initial-reconciliation', () => ({
  scanInitialInventory: m.scan,
  applyInitialReconciliation: m.apply
}));
vi.mock('./roster-pull', () => ({ pullRostersInCycle: m.pull }));
vi.mock('./collection-pull', () => ({ pullCollectionsInCycle: m.pullCollections }));
vi.mock('./collection-write', () => ({
  listExecutableCollectionIds: m.executableCollections,
  pushCollectionsInCycle: m.pushCollections
}));

const scope = { accountId: 'account', generation: 1 };
const run = () => runRosterSyncCycle(scope, new AbortController().signal);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('navigator', {
    locks: { request: async (_name: string, _opts: unknown, work: () => unknown) => work() },
    onLine: true
  });
  m.phase.mockResolvedValue('complete');
  m.work.mockResolvedValue({ runnable: true, conflicts: 0 });
  m.authorized.mockResolvedValue({ rosters: [], collections: [] });
  m.scan.mockResolvedValue('complete');
  m.apply.mockResolvedValue('complete');
  m.begin.mockImplementation(async (scope, _now, signal) => ({ scope, signal }));
  m.progress.mockResolvedValue({ cursor: null });
  m.queued.mockResolvedValue([]);
  m.queuedCollections.mockResolvedValue([]);
  m.conflicts.mockResolvedValue([]);
  m.executable.mockResolvedValue(['r']);
  m.push.mockResolvedValue({ confirmed: 1, remaining: 0, blocked: 0, stop: 'complete' });
  m.pull.mockResolvedValue({ stop: 'complete' });
  m.pullCollections.mockResolvedValue({ stop: 'complete' });
  m.executableCollections.mockResolvedValue([]);
  m.pushCollections.mockResolvedValue({ confirmed: 1, remaining: 0, blocked: 0, stop: 'complete' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('counts one start for push and pull', async () => {
  expect(await run()).toBe('complete');
  expect(m.begin).toHaveBeenCalledOnce();
  expect(m.push.mock.calls[0][0]).toBe(m.pull.mock.calls[0][0]);
  expect(m.finish).toHaveBeenCalledOnce();
});
it('starts ordinary reception with a completed attachment and empty queues', async () => {
  m.executable.mockResolvedValue([]);
  expect(await run()).toBe('complete');
  expect(m.push).not.toHaveBeenCalled();
  expect(m.pull).toHaveBeenCalledOnce();
});
it('keeps time for pull when push hangs', async () => {
  vi.useFakeTimers();
  m.push.mockImplementation(() => new Promise(() => {}));
  const running = run();
  await vi.advanceTimersByTimeAsync(9999);
  expect(m.pull).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(m.push.mock.calls[0][2].aborted).toBe(true);
  expect(m.pull.mock.calls[0][0].signal.aborted).toBe(true);
  expect(await running).toBe('retry');
});
it('does not report partial runs as complete', async () => {
  m.pull.mockResolvedValueOnce({ stop: 'partial' });
  await run();
  expect(m.update).toHaveBeenLastCalledWith(expect.anything(), { lastCycle: 'incomplete' });
  m.conflicts.mockResolvedValue(['conflict']);
  await run();
  expect(m.update).toHaveBeenLastCalledWith(expect.anything(), { lastCycle: 'incomplete' });
});

it('reports an exhausted permanent refusal as an error', async () => {
  m.push.mockResolvedValue({ stop: 'partial', confirmed: 0 });
  m.queued.mockResolvedValue(['r']);
  m.executable.mockResolvedValueOnce(['r']).mockResolvedValue([]);
  expect(await run()).toBe('error');
  expect(m.update).toHaveBeenLastCalledWith(expect.anything(), { lastCycle: 'error' });
});

it('continues a page after making progress without reaching the next cursor', async () => {
  vi.useFakeTimers();
  m.executable.mockResolvedValue([]);
  m.pull.mockImplementation(async (_cycle, _scope, advanced) => {
    advanced?.();
    await new Promise(() => {});
  });
  const pending = run();
  await vi.advanceTimersByTimeAsync(25000);
  expect(await pending).toBe('more');
});

it('admits all four phases once even when the roster PUT ignores abort', async () => {
  vi.useFakeTimers();
  m.executableCollections.mockResolvedValue(['c']);
  m.push.mockImplementation(() => new Promise(() => {}));
  const running = run();
  await vi.advanceTimersByTimeAsync(4999);
  expect(m.pushCollections).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(m.push.mock.calls[0][2].aborted).toBe(true);
  expect(m.begin).toHaveBeenCalledOnce();
  expect(m.pushCollections.mock.calls[0][0]).toBe(m.push.mock.calls[0][0]);
  expect(m.pull).toHaveBeenCalledOnce();
  expect(m.pullCollections).toHaveBeenCalledOnce();
  expect(await running).toBe('retry');
});

it('keeps the global status incomplete after a partial collection discovery', async () => {
  m.pullCollections.mockResolvedValue({ stop: 'partial' });
  expect(await run()).toBe('retry');
  expect(m.update).toHaveBeenLastCalledWith(expect.anything(), { lastCycle: 'incomplete' });
});

it('shares the disconnect deadline and one admitted cycle across both queues', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const permit = { scope, transitionId: 'detach', signal: controller.signal };
  m.queued.mockResolvedValue(['r']);
  m.queuedCollections.mockResolvedValueOnce(['c']).mockResolvedValue([]);
  m.executableCollections.mockResolvedValue(['c']);
  m.push.mockImplementation(() => new Promise(() => {}));
  setTimeout(() => controller.abort(), 5000);
  const running = pushQueuedDocuments(scope, permit.signal, permit);
  await vi.advanceTimersByTimeAsync(2500);
  expect(await running).toMatchObject({ confirmed: 1, remaining: 1, stop: 'deadline' });
  expect(m.begin).toHaveBeenCalledOnce();
  expect(m.pushCollections.mock.calls[0][0]).toBe(m.push.mock.calls[0][0]);
  expect(m.pushCollections.mock.calls[0][3]).toBe(permit);
  expect(m.push.mock.calls[0][2].aborted).toBe(true);
});

it('accounts for both queues when the disconnect permit expires waiting for the lock', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  m.queued.mockResolvedValue(['r']);
  m.queuedCollections.mockResolvedValue(['c']);
  vi.stubGlobal('navigator', {
    onLine: true,
    locks: {
      request: async (_key: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    }
  });
  setTimeout(() => controller.abort(), 5000);
  const running = pushQueuedDocuments(scope, controller.signal, {
    scope,
    transitionId: 'detach',
    signal: controller.signal
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await running).toMatchObject({ remaining: 2, confirmed: 0, stop: 'deadline' });
  expect(m.begin).not.toHaveBeenCalled();
});

it('starts reconciliation with empty queues', async () => {
  m.phase.mockResolvedValue('inventory');
  m.executable.mockResolvedValue([]);
  expect(await run()).toBe('more');
  expect(m.begin).toHaveBeenCalledOnce();
  expect(m.scan).toHaveBeenCalledOnce();
  expect(m.apply).toHaveBeenCalledOnce();
  expect(m.push).not.toHaveBeenCalled();
  expect(m.pull).not.toHaveBeenCalled();
});

it('does not spend a slot waiting only for a choice', async () => {
  m.phase.mockResolvedValue('apply');
  m.work.mockResolvedValue({ runnable: false, conflicts: 1 });
  expect(await run()).toBe('idle');
  expect(m.begin).not.toHaveBeenCalled();
});

it('disconnect sends only authorized initial work', async () => {
  const { signal } = new AbortController();
  m.phase.mockResolvedValue('apply');
  m.queued.mockResolvedValue(['r']);
  expect(
    await pushQueuedDocuments(scope, signal, { scope, signal, transitionId: 'detach' })
  ).toMatchObject({ confirmed: 0, remaining: 1, stop: 'partial' });
  expect(m.begin).not.toHaveBeenCalled();
  expect(m.push).not.toHaveBeenCalled();
});
