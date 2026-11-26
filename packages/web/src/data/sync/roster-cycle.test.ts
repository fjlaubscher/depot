import { beforeEach, expect, it, vi } from 'vitest';
const runtime = vi.hoisted(() => ({ changed: () => {}, current: true }));
vi.mock('../personal-session', () => ({
  subscribePersonalSession: (listener: () => void) => {
    runtime.changed = listener;
    return () => {};
  },
  getPersonalSession: () => ({ status: 'ready' }),
  isCurrentPersonalScope: () => runtime.current,
  isDisconnectPermitValid: () => false
}));
import { withRosterSyncLock } from './roster-cycle';
const scope = { accountId: 'a', generation: 1 };
beforeEach(() => {
  runtime.current = true;
  vi.stubGlobal('navigator', {
    locks: {
      request: vi.fn(async (_: string, __: unknown, work: () => Promise<unknown>) => work())
    }
  });
});
it('aborts uncooperative work on account transition under the shared lock', async () => {
  let admitted!: AbortSignal;
  const pending = withRosterSyncLock(scope, new AbortController().signal, undefined, (signal) => {
    admitted = signal;
    return new Promise(() => {});
  });
  const rejected = expect(pending).rejects.toBeDefined();
  expect(navigator.locks.request).toHaveBeenCalledWith(
    'depot-sync-manual',
    expect.anything(),
    expect.any(Function)
  );
  runtime.current = false;
  runtime.changed();
  await rejected;
  expect(admitted.aborted).toBe(true);
});
it('rejects an already cancelled acquisition without running the work', async () => {
  const controller = new AbortController();
  controller.abort();
  const work = vi.fn();
  await expect(withRosterSyncLock(scope, controller.signal, undefined, work)).rejects.toBeDefined();
  expect(work).not.toHaveBeenCalled();
});
