import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => ({
  getPersonalState: vi.fn(),
  beginPersonalTransition: vi.fn(),
  finishPersonalTransition: vi.fn(),
  cancelPersonalTransition: vi.fn()
}));
vi.mock('./offline-storage', async (original) => ({
  ...(await original<object>()),
  offlineStorage: storage
}));
vi.unmock('./personal-session');
let session: typeof import('./personal-session');
const initial = { accountId: null, generation: 0, transitionId: null };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
let windowEvents: ReturnType<typeof vi.spyOn>;
let documentEvents: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  windowEvents = vi.spyOn(window, 'addEventListener');
  documentEvents = vi.spyOn(document, 'addEventListener');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  vi.resetModules();
  vi.resetAllMocks();
  storage.getPersonalState.mockResolvedValue(initial);
  storage.finishPersonalTransition.mockImplementation(async (_scope, _id, accountId) => {
    storage.getPersonalState.mockResolvedValue({ accountId, generation: 1, transitionId: null });
    return { accountId, generation: 1 };
  });
  // Real shared/exclusive scheduling, scoped to these runtime tests.
  const held = new Map<string, { mode: string; release: Promise<unknown> }[]>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (name: string, options: any, work?: () => Promise<unknown>) => {
        if (typeof options === 'function') {
          work = options;
          options = {};
        }
        for (;;) {
          if (options.signal?.aborted) throw options.signal.reason;
          const active = held.get(name) ?? [];
          const conflicts = active.filter((x) => options.mode !== 'shared' || x.mode !== 'shared');
          if (!conflicts.length) break;
          await Promise.race(conflicts.map((x) => x.release));
        }
        const done = deferred();
        const entry = { mode: options.mode, release: done.promise };
        held.set(name, [...(held.get(name) ?? []), entry]);
        try {
          return await work!();
        } finally {
          held.set(
            name,
            (held.get(name) ?? []).filter((x) => x !== entry)
          );
          done.resolve();
        }
      }
    }
  });
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      postMessage() {}
      addEventListener() {}
    }
  );
  session = await import('./personal-session');
});
afterEach(() => {
  for (const [event, listener] of windowEvents.mock.calls)
    window.removeEventListener(event, listener);
  for (const [event, listener] of documentEvents.mock.calls)
    document.removeEventListener(event, listener);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('drains a pending save before first binding and blocks new mutations while pausing', async () => {
  await session.initializePersonalSession();
  const scope = session.getPersonalSession().scope!;
  const pending = deferred();
  session.registerPersonalEditor(() => pending.promise);
  const transition = session.changePersonalAccount('a', 'google');
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('pausing'));
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
  await expect(session.runPersonalTask(scope, async () => {})).rejects.toThrow();
  pending.resolve();
  await transition;
  expect(session.getPersonalSession().scope).toEqual({ accountId: 'a', generation: 1 });
});
it('does not release an editor after failed save', async () => {
  await session.initializePersonalSession();
  session.registerPersonalEditor(async () => {
    throw Error('disk full');
  });
  await expect(session.changePersonalAccount('a', 'google')).rejects.toMatchObject({
    code: 'transition'
  });
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
  expect(session.getPersonalSession().scope).toMatchObject({ accountId: null, generation: 0 });
  expect(storage.cancelPersonalTransition).toHaveBeenCalled();
});
it('serializes two concurrent transitions and rejects another bound account', async () => {
  await session.initializePersonalSession();
  const results = await Promise.allSettled([
    session.changePersonalAccount('a', 'google'),
    session.changePersonalAccount('b', 'google')
  ]);
  expect(results[0].status).toBe('fulfilled');
  expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'account' } });
});
it('keeps anonymous editing available without coordination APIs', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  await session.initializePersonalSession();
  expect(await session.runPersonalTask(session.getPersonalSession().scope!, async () => 42)).toBe(
    42
  );
  await expect(session.changePersonalAccount('a', 'google')).rejects.toMatchObject({
    code: 'transition'
  });
});
it('recovers an orphan barrier after reload', async () => {
  storage.getPersonalState.mockResolvedValue({ ...initial, transitionId: 'orphan' });
  storage.cancelPersonalTransition.mockImplementation(async () => {
    storage.getPersonalState.mockResolvedValue(initial);
  });
  await session.initializePersonalSession();
  expect(storage.cancelPersonalTransition).toHaveBeenCalledWith('orphan');
  expect(session.getPersonalSession().status).toBe('ready');
});
it('ignores a late hydration result after generation changes', async () => {
  await session.initializePersonalSession();
  const scope = session.getPersonalSession().scope!;
  await session.changePersonalAccount('a', 'google');
  await expect(session.runPersonalTask(scope, async () => 'old')).rejects.toThrow();
});
it('rejects within five seconds when an editor never finishes, retaining its work', async () => {
  await session.initializePersonalSession();
  vi.useFakeTimers();
  const save = deferred();
  session.registerPersonalEditor(() => save.promise);
  const pending = session.changePersonalAccount('a', 'google');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'transition' });
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('pausing'));
  await vi.advanceTimersByTimeAsync(5001);
  await rejected;
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
  save.resolve();
  vi.useRealTimers();
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('ready'));
});

it('rejects an activation admitted before another tab changed the generation', async () => {
  await session.initializePersonalSession();
  storage.getPersonalState.mockResolvedValue({
    accountId: null,
    generation: 2,
    transitionId: null
  });
  await expect(session.changePersonalAccount('a', 'google')).rejects.toMatchObject({
    code: 'transition'
  });
  expect(storage.beginPersonalTransition).not.toHaveBeenCalled();
});
it('retries a state read after a later storage failure', async () => {
  await session.initializePersonalSession();
  storage.getPersonalState.mockRejectedValueOnce(new Error('unavailable'));
  window.dispatchEvent(new Event('pageshow'));
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('error'));
  await session.initializePersonalSession();
  expect(session.getPersonalSession().status).toBe('ready');
});
it('cleans up an abort occurring during the barrier commit before flushing editors', async () => {
  await session.initializePersonalSession();
  const begin = deferred();
  storage.beginPersonalTransition.mockReturnValueOnce(begin.promise);
  const flush = vi.fn(() => new Promise<void>(() => {}));
  session.registerPersonalEditor(flush);
  const controller = new AbortController();
  const pending = session.changePersonalAccount('a', 'google', controller.signal);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'transition' });
  await vi.waitFor(() => expect(storage.beginPersonalTransition).toHaveBeenCalled());
  controller.abort();
  begin.resolve();
  await rejected;
  expect(flush).not.toHaveBeenCalled();
  expect(storage.cancelPersonalTransition).toHaveBeenCalled();
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
});

it('drains an admitted save before disconnecting a bound account', async () => {
  const bound = { accountId: 'a', generation: 1, transitionId: null };
  storage.getPersonalState.mockResolvedValue(bound);
  storage.finishPersonalTransition.mockImplementation(async () => {
    storage.getPersonalState.mockResolvedValue({ ...initial, generation: 2 });
    return { accountId: null, generation: 2 };
  });
  await session.initializePersonalSession();
  const save = deferred();
  const saving = session.runPersonalTask(bound, () => save.promise);
  const disconnecting = session.changePersonalAccount(null);
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('pausing'));
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
  save.resolve();
  await Promise.all([saving, disconnecting]);
  expect(session.getPersonalSession().scope).toEqual({ accountId: null, generation: 2 });
});
it('runsFinalPushAfterEditorsDrainAndInvalidatesPermitBeforePurge', async () => {
  storage.getPersonalState.mockResolvedValue({ accountId: 'a', generation: 1, transitionId: null });
  await session.initializePersonalSession();
  const scope = session.getPersonalSession().scope!;
  const editor = deferred();
  session.registerPersonalEditor(() => editor.promise);
  let permit: import('./sync/types').DisconnectPermit | undefined;
  let checks: boolean[] = [];
  const push = vi.fn(async (value) => {
    permit = value;
    checks = [
      session.isDisconnectPermitValid(value, scope, value.transitionId),
      session.isDisconnectPermitValid({ ...value }, scope, value.transitionId),
      session.isDisconnectPermitValid(value, { ...scope, accountId: 'other' }),
      storage.finishPersonalTransition.mock.calls.length > 0
    ];
  });
  const task = session.changePersonalAccount(null, undefined, undefined, push);
  await vi.waitFor(() => expect(session.getPersonalSession().status).toBe('pausing'));
  expect(push).not.toHaveBeenCalled();
  editor.resolve();
  await task;
  expect(push).toHaveBeenCalledOnce();
  expect(checks).toEqual([true, false, false, false]);
  expect(session.isDisconnectPermitValid(permit!, scope)).toBe(false);
});
it('expiresFinalPushAfter5000msEvenWhenNetworkIgnoresAbort', async () => {
  vi.useFakeTimers();
  storage.getPersonalState.mockResolvedValue({ accountId: 'a', generation: 1, transitionId: null });
  await session.initializePersonalSession();
  let permit: import('./sync/types').DisconnectPermit | undefined;
  const task = session.changePersonalAccount(null, undefined, undefined, async (value) => {
    permit = value;
    await new Promise(() => {});
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(permit).toBeDefined();
  await vi.advanceTimersByTimeAsync(4999);
  expect(session.isDisconnectPermitValid(permit!, permit!.scope)).toBe(true);
  expect(storage.finishPersonalTransition).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await task;
  expect(permit!.signal.aborted).toBe(true);
  expect(session.isDisconnectPermitValid(permit!, permit!.scope)).toBe(false);
  expect(storage.finishPersonalTransition).toHaveBeenCalledOnce();
});

it('distinguishes committed local work from refreshes', async () => {
  await session.initializePersonalSession();
  const listener = vi.fn();
  const unsubscribe = session.subscribeSyncState(listener);
  session.notifySyncState();
  session.notifySyncState('local-work');
  unsubscribe();
  session.notifySyncState();
  expect(listener.mock.calls).toEqual([['refresh'], ['local-work']]);
});
