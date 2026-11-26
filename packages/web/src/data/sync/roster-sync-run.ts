import { offlineStorage, samePersonalScope, type PersonalScope } from '../offline-storage';
import { notifySyncState } from '../personal-session';
import { abortable, withRosterSyncLock } from './roster-cycle';
import { pullRostersInCycle } from './roster-pull';
import {
  listExecutableRosterIds,
  pushRostersInCycle,
  type RosterPushSummary
} from './roster-write';
import { SyncTransferError } from './types';

export type RosterCycleOutcome =
  | 'idle'
  | 'complete'
  | 'more'
  | 'retry'
  | 'limit'
  | 'offline'
  | 'connection_required'
  | 'cancelled'
  | 'error';

async function push(
  cycle: Awaited<ReturnType<typeof offlineStorage.beginRosterSyncCycle>>,
  ids: string[],
  reservePullTime: boolean
): Promise<Pick<RosterPushSummary, 'stop' | 'confirmed'>> {
  if (!ids.length) return { stop: 'complete', confirmed: 0 };
  if (!reservePullTime) return pushRostersInCycle(cycle, ids, cycle.signal);
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new DOMException('deadline', 'TimeoutError')), 10000);
  const signal = AbortSignal.any([cycle.signal, budget.signal]);
  try {
    return await abortable(pushRostersInCycle(cycle, ids, signal), signal);
  } catch (error) {
    cycle.signal.throwIfAborted();
    if (budget.signal.aborted) return { stop: 'deadline', confirmed: 0 };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function runRosterSyncCycle(
  scope: PersonalScope,
  reconciledScope: PersonalScope | null,
  signal: AbortSignal
): Promise<RosterCycleOutcome> {
  if (signal.aborted) return 'cancelled';
  if (!navigator.onLine) return 'offline';
  const canPull =
    !!scope.accountId && !!reconciledScope && samePersonalScope(scope, reconciledScope);
  let pullAdvanced = false;
  let startIds: string[] = [];
  let started = false;
  try {
    return await withRosterSyncLock(scope, signal, undefined, async (combined) => {
      if (!navigator.onLine) return 'offline';
      const available = await offlineStorage.getSyncAvailability(scope, Date.now());
      startIds = await listExecutableRosterIds(scope, combined);
      if (!canPull && !startIds.length) return 'idle';
      if (!available.remaining || Date.now() < available.nextAllowedAt) return 'limit';
      if (!navigator.onLine) return 'offline';
      const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), combined);
      started = true;
      let lastCycle: 'incomplete' | 'complete' | 'error' = 'error';
      try {
        await offlineStorage.updateRosterSyncProgress(cycle, { lastCycle: 'active' });
        const pushed = await push(cycle, startIds, canPull);
        if (
          pushed.stop === 'connection_required' ||
          pushed.stop === 'offline' ||
          pushed.stop === 'cancelled'
        ) {
          lastCycle = 'incomplete';
          return pushed.stop;
        }
        const pulled = canPull
          ? await pullRostersInCycle(cycle, reconciledScope, () => {
              pullAdvanced = true;
            })
          : null;
        if (
          pulled?.stop === 'connection_required' ||
          pulled?.stop === 'offline' ||
          pulled?.stop === 'cancelled'
        ) {
          lastCycle = 'incomplete';
          return pulled.stop;
        }
        if (pulled?.stop === 'invalid_remote' || pulled?.stop === 'storage') return 'error';
        const [waiting, conflicts] = await Promise.all([
          offlineStorage.listQueuedRosterIds(scope, combined),
          offlineStorage.getRosterConflicts(scope)
        ]);
        if (
          pulled?.stop === 'complete' &&
          pushed.stop === 'complete' &&
          !waiting.length &&
          !conflicts.length
        ) {
          lastCycle = 'complete';
          return 'complete';
        }
        lastCycle = 'incomplete';
        if (pushed.stop === 'retry' || pulled?.stop === 'partial') return 'retry';
        if (waiting.length) {
          const remaining = await listExecutableRosterIds(scope, combined);
          if (
            remaining.length &&
            (pushed.confirmed ||
              remaining.some((id) => !startIds.includes(id)) ||
              remaining.length < startIds.length)
          )
            return 'more';
          if (!conflicts.length && (pushed.stop === 'partial' || !remaining.length)) {
            lastCycle = 'error';
            return 'error';
          }
        }
        if (pushed.stop === 'deadline' || pulled?.stop === 'deadline') return 'retry';
        return 'idle';
      } finally {
        try {
          if (!combined.aborted)
            await offlineStorage.updateRosterSyncProgress(cycle, { lastCycle });
        } finally {
          offlineStorage.finishRosterSyncCycle(cycle);
        }
      }
    });
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError'))
      return 'cancelled';
    if (!navigator.onLine) return 'offline';
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      if (pullAdvanced) return 'more';
      if (started && startIds.length > 1) {
        const remaining = await listExecutableRosterIds(scope, signal).catch(() => []);
        if (signal.aborted) return 'cancelled';
        if (remaining.length > 0 && remaining.length < startIds.length) return 'more';
      }
      return 'retry';
    }
    if (error instanceof SyncTransferError) {
      if (error.code === 'scope' || error.code === 'disabled') return 'cancelled';
      if (error.code === 'limit') return 'limit';
    }
    return 'error';
  } finally {
    if (started) notifySyncState();
  }
}
