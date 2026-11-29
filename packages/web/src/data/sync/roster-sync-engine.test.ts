import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getRosterSyncSnapshot, startRosterSync } from './roster-sync-engine';
import type { RosterCycleOutcome } from './roster-sync-run';

const m = vi.hoisted(() => ({
  auth: { enabled: true, status: 'connected', identity: { accountId: 'a' } },
  personal: { status: 'ready', scope: { accountId: 'a', generation: 1 } },
  authChanged: () => {},
  personalChanged: () => {},
  notify: (_reason: string) => {},
  phase: vi.fn(),
  work: vi.fn(),
  settings: vi.fn(),
  availability: vi.fn(),
  progress: vi.fn(),
  queued: vi.fn(),
  conflicts: vi.fn(),
  run: vi.fn()
}));
vi.mock('@/auth', () => ({
  getAuthState: () => m.auth,
  subscribeAuth: (fn: () => void) => {
    m.authChanged = fn;
    return () => {};
  }
}));
vi.mock('../personal-session', () => ({
  getPersonalSession: () => m.personal,
  subscribePersonalSession: (fn: () => void) => {
    m.personalChanged = fn;
    return () => {};
  },
  subscribeSyncState: (fn: (reason: string) => void) => {
    m.notify = fn;
    return () => {};
  }
}));
vi.mock('../offline-storage', () => ({
  samePersonalScope: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
  offlineStorage: {
    getReconciliationPhase: m.phase,
    getInitialWork: m.work,
    getSettings: m.settings,
    getSyncAvailability: m.availability,
    getRosterSyncProgress: m.progress,
    listQueuedRosterIds: m.queued,
    getRosterConflicts: m.conflicts,
    listQueuedCollectionIds: async () => [],
    getCollectionConflicts: async () => []
  }
}));
vi.mock('./roster-sync-run', () => ({ runRosterSyncCycle: m.run }));

const minute = 60000;
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let stop: (() => void) | undefined;
const start = () => {
  stop = startRosterSync();
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  const locks = { query: async () => ({ held: [] }) };
  vi.stubGlobal('navigator', { onLine: true, locks });
  m.auth = { enabled: true, status: 'connected', identity: { accountId: 'a' } };
  m.personal = { status: 'ready', scope: { accountId: 'a', generation: 1 } };
  m.phase.mockResolvedValue('complete');
  m.work.mockResolvedValue({ runnable: false, conflicts: 0 });
  m.settings.mockResolvedValue({ syncEnabled: true });
  m.availability.mockResolvedValue({ remaining: 5, nextAllowedAt: 0, transferGeneration: 1 });
  m.progress.mockResolvedValue({ cursor: null, lastCycle: 'complete', lastExchangeAt: 123 });
  m.queued.mockResolvedValue([]);
  m.conflicts.mockResolvedValue([]);
  m.run.mockResolvedValue('complete');
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('coalesces requests and ignores internal refreshes', async () => {
  start();
  m.notify('local-work');
  m.notify('local-work');
  await advance();
  expect(m.run).toHaveBeenCalledOnce();
  m.notify('refresh');
  await advance(60 * minute);
  expect(m.run).toHaveBeenCalledOnce();
});
it('keeps the next request made during a cycle', async () => {
  let finish!: (value: RosterCycleOutcome) => void;
  m.run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  start();
  await advance();
  m.notify('local-work');
  m.notify('local-work');
  await advance();
  expect(m.run).toHaveBeenCalledOnce();
  finish('complete');
  await advance();
  expect(m.run).toHaveBeenCalledTimes(2);
});
it('backs off without polling', async () => {
  m.run.mockResolvedValue('retry');
  start();
  await advance();
  const first = Date.now();
  m.availability.mockResolvedValue({
    remaining: 4,
    nextAllowedAt: first + 25 * minute,
    transferGeneration: 1
  });
  m.notify('local-work');
  await advance();
  expect(getRosterSyncSnapshot()).toMatchObject({ retryAt: first + 25 * minute });
  await advance(25 * minute - 1);
  expect(m.run).toHaveBeenCalledOnce();
  await advance(1);
  await advance(40 * minute);
  await advance(80 * minute);
  expect(m.run).toHaveBeenCalledTimes(4);
  expect(getRosterSyncSnapshot().status).toBe('error');
  m.notify('refresh');
  await advance(120 * minute);
  expect(m.run).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
  m.notify('local-work');
  await advance();
  expect(m.run).toHaveBeenCalledTimes(5);
});
it('resumes on visibility without renewing the quota', async () => {
  const nextAllowedAt = Date.now() + 20 * minute;
  m.availability.mockResolvedValue({ remaining: 0, nextAllowedAt, transferGeneration: 1 });
  start();
  await advance();
  expect(m.run).not.toHaveBeenCalled();
  vi.setSystemTime(nextAllowedAt);
  m.availability.mockResolvedValue({ remaining: 5, nextAllowedAt: 0, transferGeneration: 1 });
  document.dispatchEvent(new Event('visibilitychange'));
  await advance();
  expect(m.run).toHaveBeenCalledOnce();
});
it('shows pending or conflict despite a successful exchange', async () => {
  m.queued.mockResolvedValue(['r']);
  start();
  await advance();
  expect(getRosterSyncSnapshot()).toMatchObject({ status: 'waiting', lastExchangeAt: 123 });
  m.conflicts.mockResolvedValue(['r']);
  m.notify('refresh');
  await advance();
  expect(getRosterSyncSnapshot().status).toBe('conflict');
});
it('ignores replies after disable', async () => {
  let finish!: (outcome: RosterCycleOutcome) => void;
  m.run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  start();
  await advance();
  const signal = m.run.mock.calls[0][1];
  m.auth = { ...m.auth, status: 'disabled', enabled: false };
  m.settings.mockResolvedValue({ syncEnabled: false });
  m.authChanged();
  expect(signal.aborted).toBe(true);
  finish('retry');
  await advance(80 * minute);
  expect(m.run).toHaveBeenCalledOnce();
  expect(getRosterSyncSnapshot().status).toBe('disabled');
  m.auth = { ...m.auth, status: 'connected', enabled: true };
  m.settings.mockResolvedValue({ syncEnabled: true });
  m.authChanged();
  await advance();
  expect(m.run).toHaveBeenCalledTimes(2);
});
it('drops the previous account on disconnect', async () => {
  let finish!: (outcome: RosterCycleOutcome) => void;
  m.run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  start();
  await advance();
  m.personal = { ...m.personal, status: 'pausing' };
  m.personalChanged();
  expect(m.run.mock.calls[0][1].aborted).toBe(true);
  expect(getRosterSyncSnapshot().lastExchangeAt).toBeNull();
  m.auth = { ...m.auth, identity: { accountId: 'b' } };
  m.personal = { status: 'ready', scope: { accountId: 'b', generation: 3 } };
  m.progress.mockResolvedValue({ cursor: null, lastCycle: null, lastExchangeAt: null });
  m.personalChanged();
  finish('more');
  await advance(80 * minute);
  expect(m.run.mock.calls.map(([scope]) => scope.accountId)).toEqual(['a', 'b']);
  expect(getRosterSyncSnapshot().lastExchangeAt).toBeNull();
});
it('cancels an expired session and leaves reconnect available', async () => {
  m.run.mockImplementationOnce(() => new Promise(() => {}));
  start();
  await advance();
  m.auth = { ...m.auth, status: 'required' };
  m.authChanged();
  await advance();
  expect(m.run.mock.calls[0][1].aborted).toBe(true);
  expect(getRosterSyncSnapshot().status).toBe('connection_required');
});

it('does not schedule another cycle when waiting only for a choice', async () => {
  m.phase.mockResolvedValue('apply');
  m.work.mockResolvedValue({ runnable: false, conflicts: 1 });
  m.availability.mockResolvedValue({
    remaining: 4,
    nextAllowedAt: Date.now() + minute,
    transferGeneration: 1
  });
  start();
  await advance();
  expect(m.run).not.toHaveBeenCalled();
  expect(getRosterSyncSnapshot().status).toBe('conflict');
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores stale progress reads and treats an orphaned active cycle as incomplete', async () => {
  const stale = Promise.withResolvers<{
    cursor: null;
    lastCycle: 'complete';
    lastExchangeAt: number;
  }>();
  m.progress.mockReturnValueOnce(stale.promise);
  start();
  await advance();
  m.progress.mockResolvedValue({ cursor: null, lastCycle: 'active', lastExchangeAt: 456 });
  m.notify('refresh');
  await advance();
  expect(getRosterSyncSnapshot()).toMatchObject({ status: 'idle', lastExchangeAt: 456 });
  stale.resolve({ cursor: null, lastCycle: 'complete', lastExchangeAt: 123 });
  await advance();
  expect(getRosterSyncSnapshot()).toMatchObject({ status: 'idle', lastExchangeAt: 456 });
});
