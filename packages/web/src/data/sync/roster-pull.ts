import { withSyncSession } from '@/auth';
import { offlineStorage, samePersonalScope, type PersonalScope } from '../offline-storage';
import { drainPersonalEditors } from '../personal-session';
import { abortable, withRosterSyncLock } from './roster-cycle';
import { readRosterPage, readRemoteRoster, RosterReadError } from './roster-read';
import { SyncTransferError, type SyncCycleAuthorization } from './types';

export type RosterPullSummary = {
  applied: number;
  unchanged: number;
  conflicts: number;
  uncertain: number;
  stop:
    | 'complete'
    | 'partial'
    | 'initial_reconciliation_required'
    | 'offline'
    | 'connection_required'
    | 'disabled'
    | 'limit'
    | 'deadline'
    | 'cancelled'
    | 'storage'
    | 'invalid_remote';
};
const summary = (): RosterPullSummary => ({
  applied: 0,
  unchanged: 0,
  conflicts: 0,
  uncertain: 0,
  stop: 'complete'
});
const reconciled = (scope: PersonalScope, proof: PersonalScope | null) =>
  !!scope.accountId && !!proof?.accountId && samePersonalScope(scope, proof);
function failure(error: unknown, signal: AbortSignal): RosterPullSummary['stop'] {
  const reason = signal.aborted ? signal.reason : error;
  if (reason instanceof DOMException && reason.name === 'TimeoutError') return 'deadline';
  if (signal.aborted || (reason instanceof DOMException && reason.name === 'AbortError'))
    return 'cancelled';
  if (error instanceof SyncTransferError)
    return error.code === 'scope'
      ? 'cancelled'
      : error.code === 'limit'
        ? 'limit'
        : error.code === 'disabled'
          ? 'disabled'
          : 'storage';
  if (error instanceof Error && error.message === 'connection_required')
    return 'connection_required';
  if (!navigator.onLine) return 'offline';
  return error instanceof RosterReadError && error.code !== 'unavailable'
    ? 'invalid_remote'
    : 'partial';
}

// The engine calling this entry point owns the shared lock and the admitted cycle.
export async function pullRostersInCycle(
  cycle: SyncCycleAuthorization,
  reconciledScope: PersonalScope | null,
  advance?: () => void
): Promise<RosterPullSummary> {
  return receiveCycle(cycle, reconciledScope, summary(), advance);
}
async function receiveCycle(
  cycle: SyncCycleAuthorization,
  reconciledScope: PersonalScope | null,
  result: RosterPullSummary,
  advance?: () => void
): Promise<RosterPullSummary> {
  if (!reconciled(cycle.scope, reconciledScope))
    return { ...result, stop: 'initial_reconciliation_required' };
  const signal = cycle.signal;
  try {
    if (offlineStorage.checkRosterSyncCycle(cycle, cycle.scope))
      throw new SyncTransferError('scope');
    const ids = new Set<string>();
    const progress = await offlineStorage.getRosterSyncProgress(cycle.scope);
    const cursors = new Set(progress.visitedCursors);
    let cursor = progress.cursor;
    let firstPage = true;
    const check = async () => {
      signal.throwIfAborted();
      offlineStorage.checkRosterSyncCycle(cycle, cycle.scope);
      const availability = await offlineStorage.getSyncAvailability(cycle.scope, Date.now());
      if (availability.transferGeneration !== cycle.transferGeneration)
        throw new SyncTransferError('scope');
      signal.throwIfAborted();
      if (!navigator.onLine) {
        result.stop = 'offline';
        return false;
      }
      return true;
    };
    do {
      if (!(await check())) break;
      const page = await abortable(
        withSyncSession(cycle, (session) => readRosterPage(session, cursor), signal),
        signal
      ).catch(async (error: unknown) => {
        if (firstPage && cursor !== null && !signal.aborted && error instanceof RosterReadError) {
          await offlineStorage.updateRosterSyncProgress(cycle, {
            cursor: null,
            visitedCursors: []
          });
          result.stop = 'partial';
          return null;
        }
        throw error;
      });
      if (!page) return result;
      firstPage = false;
      signal.throwIfAborted();
      if (page.nextCursor !== null && cursors.has(page.nextCursor)) {
        await offlineStorage.updateRosterSyncProgress(cycle, { cursor: null, visitedCursors: [] });
        result.stop = 'invalid_remote';
        return result;
      }
      await offlineStorage.updateRosterSyncProgress(cycle, { lastExchangeAt: Date.now() });
      for (const id of page.ids) {
        if (ids.has(id)) continue;
        ids.add(id);
        if (!(await check())) return result;
        const record = await offlineStorage.getRosterSync(id, cycle.scope);
        const cache = record?.remote;
        if (
          cache &&
          !record.pending &&
          cache.etag === page.etags?.[id] &&
          (cache.revision === record.revision || cache.revision === record.conflict?.revision)
        ) {
          if (record.conflict || record.blocked || record.rejection) result.conflicts++;
          else result.unchanged++;
          continue;
        }
        const remote = await abortable(
          withSyncSession(cycle, (session) => readRemoteRoster(session, id), signal),
          signal
        );
        signal.throwIfAborted();
        if (remote.status === 'missing') {
          result.stop = 'invalid_remote';
          return result;
        }
        try {
          await abortable(drainPersonalEditors(), signal);
        } catch {
          signal.throwIfAborted();
          throw new SyncTransferError('storage');
        }
        if (!(await check())) return result;
        const received = await offlineStorage.receiveRemoteRoster(
          remote.document,
          remote.etag,
          cycle
        );
        if (received !== 'uncertain' && remote.etag !== null && remote.etag === page.etags?.[id])
          advance?.();
        if (received === 'applied') result.applied++;
        else if (received === 'unchanged') result.unchanged++;
        else if (received === 'uncertain') result.uncertain++;
        else result.conflicts++;
      }
      if (cursor !== null) cursors.add(cursor);
      cursor = page.nextCursor;
      await offlineStorage.updateRosterSyncProgress(cycle, {
        cursor,
        visitedCursors: cursor === null ? [] : [...cursors]
      });
      if (cursor !== null) advance?.();
    } while (cursor !== null);
  } catch (error) {
    result.stop = failure(error, signal);
  }
  return result;
}

export async function pullRosters(
  expected: PersonalScope,
  reconciledScope: PersonalScope | null,
  signal: AbortSignal
): Promise<RosterPullSummary> {
  const result = summary();
  if (!reconciled(expected, reconciledScope))
    return { ...result, stop: 'initial_reconciliation_required' };
  if (!navigator.onLine) return { ...result, stop: 'offline' };
  try {
    return await withRosterSyncLock(expected, signal, undefined, async (combined) => {
      const cycle = await offlineStorage.beginRosterSyncCycle(expected, Date.now(), combined);
      try {
        return await receiveCycle(cycle, reconciledScope, result);
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    return { ...result, stop: failure(error, signal) };
  }
}
