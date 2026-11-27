import { getAuthState, subscribeAuth } from '@/auth';
import { offlineStorage, samePersonalScope, type PersonalScope } from '../offline-storage';
import {
  getPersonalSession,
  subscribePersonalSession,
  subscribeSyncState
} from '../personal-session';
import { ROSTER_SYNC_LOCK } from './roster-cycle';
import { runRosterSyncCycle, type RosterCycleOutcome } from './roster-sync-run';
import { listExecutableRosterIds } from './roster-write';
import { listExecutableCollectionIds } from './collection-write';

export type RosterSyncSnapshot = Readonly<{
  status:
    | 'loading'
    | 'disabled'
    | 'connection_required'
    | 'offline'
    | 'waiting'
    | 'syncing'
    | 'error'
    | 'conflict'
    | 'synced'
    | 'idle';
  remaining: number | null;
  nextAllowedAt: number | null;
  retryAt: number | null;
  lastExchangeAt: number | null;
}>;

const empty: RosterSyncSnapshot = {
  status: 'loading',
  remaining: null,
  nextAllowedAt: null,
  retryAt: null,
  lastExchangeAt: null
};
const retryDelays = [20, 40, 80].map((minutes) => minutes * 60000);
let snapshot = empty;
const listeners = new Set<() => void>();
export const getRosterSyncSnapshot = () => snapshot;
export const subscribeRosterSync = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function publish(next: RosterSyncSnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function connected(scope: PersonalScope) {
  const auth = getAuthState();
  return (
    auth.enabled && auth.status === 'connected' && auth.identity?.accountId === scope.accountId
  );
}

export function startRosterSync(getReconciledScope: () => PersonalScope | null): () => void {
  let disposed = false;
  let revision = 0;
  let queuedRefresh = false;
  let attachment: PersonalScope | null = null;
  let transferGeneration: number | null = null;
  let eligible = false;
  let pending = false;
  let active: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoffAt = 0;
  let attempts = 0;
  let failed = false;
  let needsConnection = false;

  function cancel() {
    active?.abort();
    active = null;
    eligible = false;
    pending = false;
    backoffAt = 0;
    attempts = 0;
    failed = false;
    needsConnection = false;
    clearTimeout(timer);
  }

  function request() {
    pending = true;
    if (!backoffAt && !active) attempts = 0;
    failed = false;
    refresh();
  }

  function refresh() {
    if (disposed) return;
    revision++;
    if (queuedRefresh) return;
    queuedRefresh = true;
    queueMicrotask(() => {
      queuedRefresh = false;
      const read = revision;
      if (disposed) return;
      void update(read).catch(() => {
        if (read !== revision || disposed) return;
        cancel();
        publish({ ...empty, status: 'error' });
      });
    });
  }

  function run(scope: PersonalScope) {
    const controller = new AbortController();
    active = controller;
    pending = false;
    backoffAt = 0;
    const finish = (outcome: RosterCycleOutcome) => {
      if (controller.signal.aborted || active !== controller) return;
      active = null;
      if (outcome === 'limit' || outcome === 'more') pending = true;
      if (outcome === 'retry') {
        const delay = retryDelays[attempts++];
        if (delay !== undefined) {
          pending = true;
          backoffAt = Date.now() + delay;
        } else {
          if (pending) attempts = 0;
          failed = !pending;
        }
      } else if (outcome !== 'limit') {
        attempts = 0;
        failed = outcome === 'error';
      }
      if (outcome === 'connection_required') {
        pending = false;
        needsConnection = true;
      }
      refresh();
    };
    void runRosterSyncCycle(scope, getReconciledScope(), controller.signal).then(finish, () =>
      finish('error')
    );
  }

  async function update(read: number) {
    clearTimeout(timer);
    const isCurrent = () => read === revision && !disposed;
    const personal = getPersonalSession();
    if (personal.status !== 'ready' || !personal.scope) {
      publish({ ...empty, status: personal.status === 'error' ? 'error' : 'loading' });
      return;
    }
    const scope = personal.scope;
    const settings = await offlineStorage.getSettings();
    if (!isCurrent()) return;
    const enabled = settings?.syncEnabled ?? false;
    if (!scope.accountId) {
      cancel();
      publish({ ...empty, status: enabled ? 'connection_required' : 'disabled' });
      return;
    }
    const [
      available,
      progress,
      queued,
      conflicts,
      collectionProgress,
      collectionQueued,
      collectionConflicts
    ] = await Promise.all([
      offlineStorage.getSyncAvailability(scope, Date.now(), undefined, false),
      offlineStorage.getRosterSyncProgress(scope),
      offlineStorage.listQueuedRosterIds(scope, new AbortController().signal),
      offlineStorage.getRosterConflicts(scope),
      offlineStorage.getRosterSyncProgress(scope, 'collection'),
      offlineStorage.listQueuedCollectionIds(scope, new AbortController().signal),
      offlineStorage.getCollectionConflicts(scope)
    ]);
    if (!isCurrent()) return;
    const generationChanged = transferGeneration !== available.transferGeneration;
    transferGeneration = available.transferGeneration;
    const mayRun = enabled && connected(scope) && navigator.onLine && !!navigator.locks;
    if (generationChanged || !mayRun) cancel();
    if (mayRun && !eligible) {
      eligible = true;
      pending = true;
    }

    const locks = mayRun && progress.lastCycle === 'active' ? await navigator.locks.query() : null;
    if (!isCurrent()) return;
    const syncing = locks?.held?.some((lock) => lock.name === ROSTER_SYNC_LOCK);
    const now = Date.now();
    const due = Math.max(backoffAt, available.nextAllowedAt);
    const proof = getReconciledScope();
    const reconciled = !!proof && samePersonalScope(scope, proof);
    if (mayRun && !needsConnection && pending && !active) {
      if (!reconciled) {
        if (!queued.length && !collectionQueued.length) pending = false;
        else if (due > now) {
          const signal = new AbortController().signal;
          const [rosters, collections] = await Promise.all([
            listExecutableRosterIds(scope, signal),
            listExecutableCollectionIds(scope, signal)
          ]);
          if (!isCurrent()) return;
          if (!rosters.length && !collections.length) pending = false;
        }
      }
    }
    if (mayRun && !needsConnection && pending && !active) {
      if (due > now) timer = setTimeout(refresh, due - now);
      else run(scope);
    }
    const status = !enabled
      ? 'disabled'
      : !connected(scope) || needsConnection
        ? 'connection_required'
        : !navigator.onLine
          ? 'offline'
          : syncing
            ? 'syncing'
            : active || pending
              ? 'waiting'
              : conflicts.length || collectionConflicts.length
                ? 'conflict'
                : failed || progress.lastCycle === 'error' || !navigator.locks
                  ? 'error'
                  : queued.length ||
                      collectionQueued.length ||
                      progress.cursor !== null ||
                      collectionProgress.cursor !== null
                    ? 'waiting'
                    : progress.lastCycle === 'complete' &&
                        collectionProgress.lastCycle === 'complete' &&
                        reconciled
                      ? 'synced'
                      : 'idle';
    publish({
      status,
      remaining: available.remaining,
      nextAllowedAt: available.nextAllowedAt,
      retryAt: pending && backoffAt > now ? due : null,
      lastExchangeAt: progress.lastExchangeAt
    });
  }

  function sessionChanged() {
    const personal = getPersonalSession();
    const scope = personal.status === 'ready' ? personal.scope : null;
    if (!scope || !attachment || !samePersonalScope(attachment, scope)) {
      cancel();
      transferGeneration = null;
      publish(empty);
    } else if (!connected(scope)) {
      cancel();
    } else if (needsConnection) {
      needsConnection = false;
      eligible = false;
    }
    attachment = scope;
    refresh();
  }

  const visible = () => {
    if (document.visibilityState === 'visible') request();
  };
  const offline = () => {
    cancel();
    refresh();
  };
  const unsubscribe = [
    subscribePersonalSession(sessionChanged),
    subscribeAuth(sessionChanged),
    subscribeSyncState((reason) => (reason === 'local-work' ? request() : refresh()))
  ];
  window.addEventListener('online', request);
  window.addEventListener('offline', offline);
  window.addEventListener('pageshow', visible);
  document.addEventListener('visibilitychange', visible);
  sessionChanged();

  return () => {
    disposed = true;
    cancel();
    unsubscribe.forEach((stop) => stop());
    window.removeEventListener('online', request);
    window.removeEventListener('offline', offline);
    window.removeEventListener('pageshow', visible);
    document.removeEventListener('visibilitychange', visible);
    publish(empty);
  };
}
