import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runRosterSyncCycle } from './roster-sync-run';

const m = vi.hoisted(() => ({
  begin: vi.fn(),
  finish: vi.fn(),
  progress: vi.fn(),
  update: vi.fn(),
  queued: vi.fn(),
  conflicts: vi.fn(),
  executable: vi.fn(),
  push: vi.fn(),
  pull: vi.fn()
}));
vi.mock('../offline-storage', () => ({
  samePersonalScope: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
  offlineStorage: {
    beginRosterSyncCycle: m.begin,
    finishRosterSyncCycle: m.finish,
    getRosterSyncProgress: m.progress,
    updateRosterSyncProgress: m.update,
    getRosterConflicts: m.conflicts,
    listQueuedRosterIds: m.queued,
    getSyncAvailability: async () => ({ remaining: 5, nextAllowedAt: 0 })
  }
}));
vi.mock('../personal-session', () => ({
  subscribePersonalSession: () => () => {},
  getPersonalSession: () => ({ status: 'ready' }),
  isCurrentPersonalScope: () => true,
  notifySyncState: () => {}
}));
vi.mock('./roster-write', () => ({
  listExecutableRosterIds: m.executable,
  pushRostersInCycle: m.push
}));
vi.mock('./roster-pull', () => ({ pullRostersInCycle: m.pull }));

const scope = { accountId: 'account', generation: 1 };
const run = (proof: typeof scope | null = scope) =>
  runRosterSyncCycle(scope, proof, new AbortController().signal);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('navigator', {
    locks: { request: async (_name: string, _opts: unknown, work: () => unknown) => work() },
    onLine: true
  });
  m.begin.mockImplementation(async (scope, _now, signal) => ({ scope, signal }));
  m.progress.mockResolvedValue({ cursor: null });
  m.queued.mockResolvedValue([]);
  m.conflicts.mockResolvedValue([]);
  m.executable.mockResolvedValue(['r']);
  m.push.mockResolvedValue({ confirmed: 1, remaining: 0, blocked: 0, stop: 'complete' });
  m.pull.mockResolvedValue({ stop: 'complete' });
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
it('only starts when a phase can run', async () => {
  m.executable.mockResolvedValue([]);
  expect(await run(null)).toBe('idle');
  expect(m.begin).not.toHaveBeenCalled();
  expect(await run()).toBe('complete');
  expect(m.push).not.toHaveBeenCalled();
  expect(m.pull).toHaveBeenCalledOnce();
  m.executable.mockResolvedValue(['r']);
  expect(await run(null)).toBe('idle');
  expect(m.push).toHaveBeenCalledOnce();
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
  await run(null);
  expect(m.update).toHaveBeenLastCalledWith(expect.anything(), { lastCycle: 'incomplete' });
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
  expect(await run(null)).toBe('error');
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
