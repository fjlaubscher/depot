import { offlineStorage, type PersonalScope } from '../offline-storage';
import { notifySyncState, getDisconnectDeadline } from '../personal-session';
import { abortable, withRosterSyncLock } from './roster-cycle';
import { pullRostersInCycle, type RosterPullSummary } from './roster-pull';
import {
  listExecutableRosterIds,
  pushRostersInCycle,
  type RosterPushSummary
} from './roster-write';
import { listExecutableCollectionIds, pushCollectionsInCycle } from './collection-write';
import { pullCollectionsInCycle } from './collection-pull';
import { applyInitialReconciliation, scanInitialInventory } from './initial-reconciliation';
import { RosterReadError } from './roster-read';
import { CollectionReadError } from './collection-read';
import { SyncTransferError, type SyncCycleAuthorization, type DisconnectPermit } from './types';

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

const stopsCycle = (stop: string) =>
  stop === 'connection_required' ||
  stop === 'offline' ||
  stop === 'cancelled' ||
  stop === 'disabled';

async function runPhases<Outcome extends { stop: string }>(
  cycle: SyncCycleAuthorization,
  phases: ((signal: AbortSignal) => Promise<Outcome>)[],
  endAt: number,
  capLastPhase: boolean,
  deadline: Outcome
): Promise<Outcome[]> {
  const results: Outcome[] = [];
  for (let i = 0; i < phases.length; i++) {
    cycle.signal.throwIfAborted();
    if (i > 0 && !navigator.onLine) {
      results.push({ ...deadline, stop: 'offline' });
      break;
    }
    const phasesLeft = phases.length - i;
    if (phasesLeft === 1 && !capLastPhase) {
      results.push(await phases[i](cycle.signal));
      break;
    }
    const remaining = endAt - performance.now();
    if (remaining <= 0) {
      results.push(deadline);
      break;
    }
    const budget = new AbortController();
    const timer = setTimeout(
      () => budget.abort(new DOMException('deadline', 'TimeoutError')),
      Math.ceil(remaining / phasesLeft)
    );
    const signal = AbortSignal.any([cycle.signal, budget.signal]);
    try {
      results.push(await abortable(phases[i](signal), signal));
    } catch (error) {
      cycle.signal.throwIfAborted();
      if (!budget.signal.aborted) throw error;
      results.push(deadline);
    } finally {
      clearTimeout(timer);
    }
    if (stopsCycle(results[results.length - 1].stop)) break;
  }
  return results;
}

async function executableIds(scope: PersonalScope, signal: AbortSignal, permit?: DisconnectPermit) {
  return Promise.all([
    listExecutableRosterIds(scope, signal, permit),
    listExecutableCollectionIds(scope, signal, permit)
  ]);
}

async function disconnectIds(
  scope: PersonalScope,
  signal: AbortSignal,
  permit: DisconnectPermit
): Promise<[string[], string[]]> {
  if ((await offlineStorage.getReconciliationPhase(scope)) === 'complete')
    return executableIds(scope, signal, permit);
  const { rosters, collections } = await offlineStorage.listAuthorizedInitialWrites(
    scope,
    signal,
    permit
  );
  return [rosters, collections];
}

async function queuedIds(scope: PersonalScope, signal: AbortSignal, permit?: DisconnectPermit) {
  return Promise.all([
    offlineStorage.listQueuedRosterIds(scope, signal, permit),
    offlineStorage.listQueuedCollectionIds(scope, signal, permit)
  ]);
}

function qualifiedIds([rosters, collections]: [string[], string[]]) {
  return [...rosters.map((id) => `roster:${id}`), ...collections.map((id) => `collection:${id}`)];
}

function pushDocuments(
  cycle: SyncCycleAuthorization,
  [rosters, collections]: [string[], string[]],
  endAt: number,
  capLastPhase: boolean,
  permit?: DisconnectPermit
) {
  const phases: ((signal: AbortSignal) => Promise<RosterPushSummary>)[] = [];
  if (rosters.length) phases.push((signal) => pushRostersInCycle(cycle, rosters, signal, permit));
  if (collections.length)
    phases.push((signal) => pushCollectionsInCycle(cycle, collections, signal, permit));
  return runPhases<RosterPushSummary>(cycle, phases, endAt, capLastPhase, {
    confirmed: 0,
    remaining: 0,
    blocked: 0,
    stop: 'deadline'
  });
}

export async function pushQueuedDocuments(
  scope: PersonalScope,
  signal: AbortSignal,
  permit: DisconnectPermit
): Promise<RosterPushSummary> {
  const summary: RosterPushSummary = { confirmed: 0, remaining: 0, blocked: 0, stop: 'complete' };
  const endAt =
    performance.now() + Math.max(0, (getDisconnectDeadline(permit) ?? Date.now()) - Date.now());
  try {
    summary.remaining = (await queuedIds(scope, signal, permit)).flat().length;
    if (!summary.remaining) return summary;
    const admitted = await disconnectIds(scope, signal, permit);
    summary.blocked = Math.max(0, summary.remaining - admitted.flat().length);
    if (!admitted.some((type) => type.length)) return { ...summary, stop: 'partial' };
    await withRosterSyncLock(scope, signal, permit, async (combined) => {
      const ids = await disconnectIds(scope, combined, permit);
      summary.blocked = Math.max(0, summary.remaining - ids.flat().length);
      if (!ids.some((type) => type.length)) return;
      if (!navigator.onLine) {
        summary.stop = 'offline';
        return;
      }
      const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), combined, permit);
      try {
        const results = await pushDocuments(cycle, ids, endAt, false, permit);
        summary.confirmed = results.reduce((total, result) => total + result.confirmed, 0);
        summary.remaining = (await queuedIds(scope, combined, permit)).flat().length;
        summary.stop =
          results.find((result) => stopsCycle(result.stop))?.stop ??
          results.find((result) => result.stop === 'deadline')?.stop ??
          (summary.remaining ? 'partial' : 'complete');
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    if (permit.signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError'))
      summary.stop = 'deadline';
    else if (signal.aborted) summary.stop = 'cancelled';
    else if (error instanceof SyncTransferError)
      summary.stop =
        error.code === 'scope'
          ? 'cancelled'
          : error.code === 'limit' || error.code === 'disabled'
            ? error.code
            : 'storage';
    else summary.stop = 'storage';
  }
  if (summary.remaining && summary.stop === 'complete') summary.stop = 'partial';
  return summary;
}

export async function runRosterSyncCycle(
  scope: PersonalScope,
  signal: AbortSignal
): Promise<RosterCycleOutcome> {
  if (signal.aborted) return 'cancelled';
  if (!navigator.onLine) return 'offline';
  const endAt = performance.now() + 25000;
  let advanced = false;
  const advance = () => {
    advanced = true;
  };
  let startIds: string[] = [];
  let started = false;
  let initial = false;
  try {
    return await withRosterSyncLock(scope, signal, undefined, async (combined) => {
      if (!navigator.onLine) return 'offline';
      const available = await offlineStorage.getSyncAvailability(scope, Date.now());
      const phase = await offlineStorage.getReconciliationPhase(scope);
      if (!phase) return 'idle';
      if (phase !== 'complete' && !(await offlineStorage.getInitialWork(scope)).runnable)
        return 'idle';
      const ids =
        phase === 'complete'
          ? await executableIds(scope, combined)
          : ([[], []] as [string[], string[]]);
      startIds = qualifiedIds(ids);
      if (!available.remaining || Date.now() < available.nextAllowedAt) return 'limit';
      if (!navigator.onLine) return 'offline';
      const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), combined);
      started = true;
      let lastCycle: 'incomplete' | 'complete' | 'error' = 'error';
      try {
        if (phase !== 'complete') {
          initial = true;
          if (
            phase === 'inventory' &&
            (await scanInitialInventory(cycle, combined, advance)) === 'more'
          )
            return 'more';
          const outcome = await applyInitialReconciliation(cycle, combined, advance);
          return outcome === 'choice' ? 'idle' : 'more';
        }
        await offlineStorage.updateRosterSyncProgress(cycle, { lastCycle: 'active' });
        const pushed = await pushDocuments(
          cycle,
          ids,
          Math.min(endAt, performance.now() + 10000),
          true
        );
        const stopped = pushed.find((value) => stopsCycle(value.stop));
        if (stopped) {
          lastCycle = 'incomplete';
          return stopped.stop === 'disabled' ? 'cancelled' : (stopped.stop as RosterCycleOutcome);
        }
        const pulled = await runPhases<RosterPullSummary>(
          cycle,
          [
            (phase) => pullRostersInCycle(cycle, scope, advance, phase),
            (phase) => pullCollectionsInCycle(cycle, scope, phase, advance)
          ],
          endAt,
          false,
          { applied: 0, unchanged: 0, conflicts: 0, uncertain: 0, stop: 'deadline' }
        );
        const pullStop = pulled.find((value) => stopsCycle(value.stop));
        if (pullStop) {
          lastCycle = 'incomplete';
          return pullStop.stop === 'disabled' ? 'cancelled' : (pullStop.stop as RosterCycleOutcome);
        }
        if (pulled.some(({ stop }) => stop === 'invalid_remote' || stop === 'storage'))
          return 'error';
        const [queues, rosterConflicts, collectionConflicts] = await Promise.all([
          queuedIds(scope, combined),
          offlineStorage.getRosterConflicts(scope),
          offlineStorage.getCollectionConflicts(scope)
        ]);
        const waiting = queues.flat().length;
        const conflicts = rosterConflicts.length + collectionConflicts.length;
        if (
          pulled.length === 2 &&
          pulled.every(({ stop }) => stop === 'complete') &&
          pushed.every(({ stop }) => stop === 'complete') &&
          !waiting &&
          !conflicts
        ) {
          lastCycle = 'complete';
          return 'complete';
        }
        lastCycle = 'incomplete';
        if (
          pushed.some(({ stop }) => stop === 'retry') ||
          pulled.some(({ stop }) => stop === 'partial')
        )
          return 'retry';
        if (waiting) {
          const remaining = qualifiedIds(await executableIds(scope, combined));
          if (
            remaining.length &&
            (pushed.some(({ confirmed }) => confirmed) ||
              remaining.some((id) => !startIds.includes(id)) ||
              remaining.length < startIds.length)
          )
            return 'more';
          if (!conflicts && (pushed.some(({ stop }) => stop === 'partial') || !remaining.length)) {
            lastCycle = 'error';
            return 'error';
          }
        }
        if ([...pushed, ...pulled].some(({ stop }) => stop === 'deadline'))
          return advanced && !pushed.some(({ stop }) => stop === 'deadline') ? 'more' : 'retry';
        return 'idle';
      } finally {
        try {
          if (!combined.aborted && phase === 'complete')
            await offlineStorage.updateRosterSyncProgress(cycle, { lastCycle });
        } finally {
          offlineStorage.finishRosterSyncCycle(cycle);
        }
      }
    });
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError'))
      return 'cancelled';
    if (!navigator.onLine || (error instanceof Error && error.message === 'offline'))
      return 'offline';
    if (error instanceof Error && error.message === 'connection_required')
      return 'connection_required';
    if (initial && error instanceof TypeError) return 'retry';
    if (
      (error instanceof RosterReadError || error instanceof CollectionReadError) &&
      error.code === 'unavailable'
    )
      return 'retry';
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      if (advanced) return 'more';
      if (started && startIds.length > 1) {
        const remaining = await executableIds(scope, signal)
          .then(qualifiedIds)
          .catch(() => []);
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
