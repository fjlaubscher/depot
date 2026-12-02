import { withSyncSession } from '@/auth';
import { offlineStorage, samePersonalScope, type PersonalScope } from '../offline-storage';
import { drainPersonalEditors } from '../personal-session';
import { abortable, withRosterSyncLock } from './roster-cycle';
import { readRosterPage, readRemoteRoster, RosterReadError } from './roster-read';
import {
  SyncTransferError,
  type SyncCycleAuthorization,
  type RosterReceptionResult
} from './types';
import type { PrivateSyncSession } from '@/auth/keycloak';
import type { RosterListPage } from '@depot/core';
import { CollectionReadError } from './collection-read';
import type { CollectionTransferRecord, RosterSyncRecord } from './types';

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
  return (error instanceof RosterReadError || error instanceof CollectionReadError) &&
    error.code !== 'unavailable'
    ? 'invalid_remote'
    : 'partial';
}

type RemoteRead<State> =
  { status: 'found'; document: State; etag?: string | null } | { status: 'missing' };
type PullSource<State> = {
  kind: 'roster' | 'collection';
  readPage: (session: PrivateSyncSession, cursor: string | null) => Promise<RosterListPage>;
  readDocument: (session: PrivateSyncSession, id: string) => Promise<RemoteRead<State>>;
  getRecord: (
    id: string,
    scope: PersonalScope
  ) => Promise<RosterSyncRecord | CollectionTransferRecord | null>;
  receive: (
    document: State,
    etag: string | null,
    cycle: SyncCycleAuthorization,
    signal?: AbortSignal
  ) => Promise<RosterReceptionResult>;
};

const rosters: PullSource<import('@depot/core').RosterRemoteState> = {
  kind: 'roster',
  readPage: readRosterPage,
  readDocument: readRemoteRoster,
  getRecord: (id, scope) => offlineStorage.getRosterSync(id, scope),
  receive: (document, etag, cycle, signal) =>
    signal
      ? offlineStorage.receiveRemoteRoster(document, etag, cycle, signal)
      : offlineStorage.receiveRemoteRoster(document, etag, cycle)
};

export async function pullRostersInCycle(
  cycle: SyncCycleAuthorization,
  reconciledScope: PersonalScope | null,
  advance?: () => void,
  signal?: AbortSignal
): Promise<RosterPullSummary> {
  return receiveCycle(rosters, cycle, reconciledScope, advance, signal);
}

export async function receiveCycle<State>(
  source: PullSource<State>,
  cycle: SyncCycleAuthorization,
  reconciledScope: PersonalScope | null,
  advance?: () => void,
  phaseSignal?: AbortSignal,
  result = summary()
): Promise<RosterPullSummary> {
  if (!reconciled(cycle.scope, reconciledScope))
    return { ...result, stop: 'initial_reconciliation_required' };
  const signal = phaseSignal ? AbortSignal.any([cycle.signal, phaseSignal]) : cycle.signal;
  const update = (patch: Parameters<typeof offlineStorage.updateRosterSyncProgress>[1]) =>
    source.kind === 'roster' && !phaseSignal
      ? offlineStorage.updateRosterSyncProgress(cycle, patch)
      : offlineStorage.updateRosterSyncProgress(cycle, patch, signal, source.kind);
  try {
    if (offlineStorage.checkRosterSyncCycle(cycle, cycle.scope))
      throw new SyncTransferError('scope');
    const continueAfterDocumentError = source.kind === 'collection' || phaseSignal !== undefined;
    const ids = new Set<string>();
    const progress =
      source.kind === 'roster'
        ? await offlineStorage.getRosterSyncProgress(cycle.scope)
        : await offlineStorage.getRosterSyncProgress(cycle.scope, source.kind);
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
        withSyncSession(cycle, (session) => source.readPage(session, cursor), signal),
        signal
      ).catch(async (error: unknown) => {
        if (
          firstPage &&
          cursor !== null &&
          !signal.aborted &&
          (error instanceof RosterReadError || error instanceof CollectionReadError)
        ) {
          await update({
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
        await update({ cursor: null, visitedCursors: [] });
        result.stop = 'invalid_remote';
        return result;
      }
      if (source.kind === 'roster') await update({ lastExchangeAt: Date.now() });
      for (const id of page.ids) {
        if (ids.has(id)) continue;
        ids.add(id);
        if (!(await check())) return result;
        const record = await source.getRecord(id, cycle.scope);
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
          withSyncSession(cycle, (session) => source.readDocument(session, id), signal),
          signal
        ).catch((error: unknown) => {
          if (
            continueAfterDocumentError &&
            (error instanceof RosterReadError || error instanceof CollectionReadError) &&
            !signal.aborted
          ) {
            const stop = failure(error, signal);
            if (stop === 'invalid_remote' || stop === 'partial') {
              if (result.stop !== 'invalid_remote') result.stop = stop;
              return null;
            }
          }
          throw error;
        });
        signal.throwIfAborted();
        if (!remote) continue;
        if (remote.status === 'missing') {
          result.stop = 'invalid_remote';
          if (continueAfterDocumentError) continue;
          return result;
        }
        try {
          if (source.kind === 'roster') await abortable(drainPersonalEditors(), signal);
        } catch {
          signal.throwIfAborted();
          throw new SyncTransferError('storage');
        }
        if (!(await check())) return result;
        const received = await source.receive(
          remote.document,
          remote.etag ?? null,
          cycle,
          phaseSignal ? signal : undefined
        );
        if (received !== 'uncertain' && remote.etag != null && remote.etag === page.etags?.[id])
          advance?.();
        if (received === 'applied') result.applied++;
        else if (received === 'unchanged') result.unchanged++;
        else if (received === 'uncertain') result.uncertain++;
        else result.conflicts++;
      }
      if (result.stop !== 'complete') return result;
      if (cursor !== null) cursors.add(cursor);
      cursor = page.nextCursor;
      await update({
        cursor,
        visitedCursors: cursor === null ? [] : [...cursors],
        ...(source.kind === 'collection'
          ? { lastCycle: cursor === null ? 'complete' : 'incomplete' }
          : {})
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
        return await receiveCycle(rosters, cycle, reconciledScope, undefined, undefined, result);
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    return { ...result, stop: failure(error, signal) };
  }
}
