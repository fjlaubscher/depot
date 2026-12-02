import type { DisconnectPermit } from './sync/types';
import type { depot } from '@depot/core';
import { offlineStorage, samePersonalScope, type PersonalScope } from './offline-storage';

export class PersonalSessionError extends Error {
  constructor(
    public code: 'account' | 'transition' | 'storage',
    cause?: unknown
  ) {
    super(code, { cause });
  }
}
type Snapshot = Readonly<{
  status: 'loading' | 'ready' | 'pausing' | 'error';
  scope: PersonalScope | null;
  error: string | null;
}>;
let snapshot: Snapshot = { status: 'loading', scope: null, error: null };
const listeners = new Set<() => void>();
type SyncReason = 'local-work' | 'refresh' | 'collection-refresh';
const syncListeners = new Set<(reason: SyncReason) => void>();
export const subscribeSyncState = (listener: (reason: SyncReason) => void) => {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
};
function publishSync(reason: SyncReason, scope: PersonalScope | null) {
  const current = scope && snapshot.scope && samePersonalScope(scope, snapshot.scope);
  syncListeners.forEach((listener) => listener(current ? reason : 'refresh'));
}
export function notifySyncState(reason: SyncReason = 'refresh', scope = snapshot.scope) {
  publishSync(reason, scope);
  channel?.postMessage(reason === 'refresh' ? 'sync' : { reason, scope });
}
const tasks = new Set<Promise<unknown>>();
const editors = new Set<() => Promise<void>>();
let initialization: Promise<void> | undefined;
let reconciliation: Promise<void> | undefined;
let channel: BroadcastChannel | undefined;
let listening = false;
let releaseShared: (() => void) | undefined;
let shared: Promise<unknown> | undefined;
let pausing: Promise<void> | undefined;
const supported = () => !!navigator.locks && typeof BroadcastChannel !== 'undefined';
export const getPersonalSession = () => snapshot;
export const subscribePersonalSession = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function publish(next: Snapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}
export const isCurrentPersonalScope = (scope: PersonalScope) =>
  !!snapshot.scope && snapshot.status !== 'error' && samePersonalScope(scope, snapshot.scope);

export async function runPersonalTask<T>(scope: PersonalScope, work: () => Promise<T>): Promise<T> {
  if (snapshot.status !== 'ready' || !isCurrentPersonalScope(scope))
    throw new PersonalSessionError('transition');
  // Register before work starts so a transition cannot miss an admitted task.
  const task = Promise.resolve().then(work);
  tasks.add(task);
  try {
    const result = await task;
    if (!isCurrentPersonalScope(scope)) throw new PersonalSessionError('transition');
    return result;
  } finally {
    tasks.delete(task);
  }
}
export const registerPersonalEditor = (flush: () => Promise<void>) => {
  editors.add(flush);
  return () => {
    editors.delete(flush);
  };
};
export async function drainPersonalEditors(): Promise<void> {
  await Promise.all([...tasks, ...[...editors].map((flush) => flush())]);
}
async function holdShared() {
  if (releaseShared || !supported()) return;
  await new Promise<void>((resolve, reject) => {
    shared = navigator.locks.request('depot-personal-data', { mode: 'shared' }, async () => {
      await new Promise<void>((release) => {
        releaseShared = release;
        resolve();
      });
      releaseShared = undefined;
    });
    shared.catch(reject);
  });
}
function pause() {
  if (pausing) return pausing;
  publish({ ...snapshot, status: 'pausing' });
  pausing = (async () => {
    await Promise.all([...tasks, ...[...editors].map((flush) => flush())]);
    releaseShared?.();
    await shared;
  })();
  return pausing;
}
async function reconcile() {
  reconciliation ??= (async () => {
    try {
      if (snapshot.status !== 'ready' || !releaseShared)
        publish({ ...snapshot, status: snapshot.scope ? 'pausing' : 'loading' });
      if (pausing) await pausing.catch(() => {});
      for (;;) {
        const state = await offlineStorage.getPersonalState();
        if (state.transitionId && supported()) {
          await pause();
          await navigator.locks.request('depot-personal-transition', async () => {
            const current = await offlineStorage.getPersonalState();
            if (current.transitionId)
              await offlineStorage.cancelPersonalTransition(current.transitionId);
          });
        }
        pausing = undefined;
        await holdShared();
        const current = await offlineStorage.getPersonalState();
        if (current.transitionId) {
          if (!supported()) throw new PersonalSessionError('transition');
          await pause();
          continue;
        }
        publish({
          status: 'ready',
          scope:
            snapshot.scope && samePersonalScope(snapshot.scope, current)
              ? snapshot.scope
              : { accountId: current.accountId, generation: current.generation },
          error: null
        });
        break;
      }
    } catch (error) {
      publish({
        ...snapshot,
        status: 'error',
        error: error instanceof Error ? error.message : 'storage'
      });
      throw error;
    } finally {
      pausing = undefined;
    }
  })().finally(() => {
    reconciliation = undefined;
  });
  return reconciliation;
}
export function initializePersonalSession(): Promise<void> {
  if (snapshot.status === 'error' && initialization) return reconcile();
  initialization ??= (async () => {
    if (supported() && !listening) {
      listening = true;
      channel = new BroadcastChannel('depot-personal');
      channel.addEventListener('message', (event) => {
        if (event.data === 'sync') publishSync('refresh', null);
        if (event.data?.reason === 'local-work' || event.data?.reason === 'collection-refresh')
          publishSync(event.data.reason, event.data.scope);
        if (event.data === 'pause') void pause().catch(() => {});
        if (event.data === 'resume') void reconcile().catch(() => {});
      });
      const resume = () => {
        if (document.visibilityState !== 'hidden') void reconcile().catch(() => {});
      };
      window.addEventListener('pageshow', resume);
      document.addEventListener('visibilitychange', resume);
    }
    await reconcile();
  })().catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}
export async function changePersonalAccount(
  accountId: string | null,
  provider?: depot.Settings['syncProvider'],
  signal?: AbortSignal,
  beforeDetach?: (permit: DisconnectPermit) => Promise<void>
): Promise<void> {
  const admitted = snapshot.scope;
  await initializePersonalSession();
  const admissionScope = admitted ?? snapshot.scope!;
  if (!supported()) throw new PersonalSessionError('transition');
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await navigator.locks.request(
      'depot-personal-transition',
      { signal: controller.signal },
      async () => {
        const expected = await offlineStorage.getPersonalState();
        if (expected.accountId && accountId && expected.accountId !== accountId)
          throw new PersonalSessionError('account');
        if (!samePersonalScope(expected, admissionScope))
          throw new PersonalSessionError('transition');
        const transitionId = crypto.randomUUID();
        let began = false;
        try {
          controller.signal.throwIfAborted();
          await offlineStorage.beginPersonalTransition(expected, transitionId);
          began = true;
          controller.signal.throwIfAborted();
          channel!.postMessage('pause');
          // A stuck editor retains its shared lock. Never steal it at timeout.
          const drained = pause();
          await Promise.race([
            drained,
            new Promise<never>((_, reject) => {
              controller.signal.addEventListener(
                'abort',
                () => reject(new PersonalSessionError('transition')),
                { once: true }
              );
            })
          ]);
          await navigator.locks.request(
            'depot-personal-data',
            { signal: controller.signal },
            async () => {
              controller.signal.throwIfAborted();
              if (accountId === null && beforeDetach && expected.accountId) {
                clearTimeout(timeout);
                const final = new AbortController();
                const permit = Object.freeze({
                  scope: Object.freeze({
                    accountId: expected.accountId,
                    generation: expected.generation
                  }),
                  transitionId,
                  signal: AbortSignal.any([controller.signal, final.signal])
                });
                disconnectPermits.set(permit, Date.now() + 5000);
                const deadline = setTimeout(() => final.abort(), 5000);
                let abortFinal: () => void = () => {};
                try {
                  await Promise.race([
                    Promise.resolve().then(() => beforeDetach(permit)),
                    new Promise<void>((resolve) => {
                      abortFinal = resolve;
                      permit.signal.addEventListener('abort', abortFinal, { once: true });
                      if (permit.signal.aborted) resolve();
                    })
                  ]).catch(() => {});
                } finally {
                  disconnectPermits.delete(permit);
                  final.abort();
                  clearTimeout(deadline);
                  permit.signal.removeEventListener('abort', abortFinal);
                }
              }
              try {
                await offlineStorage.finishPersonalTransition(
                  expected,
                  transitionId,
                  accountId,
                  provider
                );
              } catch (error) {
                throw new PersonalSessionError('storage', error);
              }
            }
          );
        } catch (error) {
          if (error instanceof PersonalSessionError) throw error;
          throw new PersonalSessionError(began ? 'transition' : 'storage', error);
        } finally {
          if (began) {
            try {
              await offlineStorage.cancelPersonalTransition(transitionId);
            } catch (error) {
              publish({ ...snapshot, status: 'error', error: 'storage' });
              throw new PersonalSessionError('storage', error);
            } finally {
              channel!.postMessage('resume');
            }
          }
        }
      }
    );
  } catch (error) {
    if (error instanceof PersonalSessionError) throw error;
    throw new PersonalSessionError('transition', error);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    if (controller.signal.aborted) void reconcile().catch(() => {});
    else await reconcile();
  }
}

const disconnectPermits = new WeakMap<DisconnectPermit, number>();
export const getDisconnectDeadline = (permit: DisconnectPermit) => disconnectPermits.get(permit);
export function isDisconnectPermitValid(
  permit: DisconnectPermit,
  scope: PersonalScope,
  transitionId?: string
): boolean {
  const deadline = disconnectPermits.get(permit);
  return (
    deadline !== undefined &&
    Date.now() < deadline &&
    !permit.signal.aborted &&
    snapshot.status === 'pausing' &&
    samePersonalScope(permit.scope, scope) &&
    (transitionId === undefined || permit.transitionId === transitionId)
  );
}
