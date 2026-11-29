import type { CollectionRemoteState, RosterRemoteState } from '@depot/core';
import { withSyncSession } from '@/auth';
import { offlineStorage } from '../offline-storage';
import { notifySyncState } from '../personal-session';
import { readCollectionPage, readRemoteCollection, CollectionReadError } from './collection-read';
import { readRosterPage, readRemoteRoster, RosterReadError } from './roster-read';
import { initialRemoteState } from './initial-document';
import {
  SyncTransferError,
  type ReconciliationDocumentKey,
  type SyncCycleAuthorization
} from './types';
import { pushRostersInCycle } from './roster-write';
import { pushCollectionsInCycle } from './collection-write';

export { classifyInitialDocument } from './initial-document';

export async function readInitialDocument(
  cycle: SyncCycleAuthorization,
  key: ReconciliationDocumentKey,
  signal: AbortSignal
) {
  const read = key.kind === 'roster' ? readRemoteRoster : readRemoteCollection;
  const result = await withSyncSession<
    | { status: 'found'; document: CollectionRemoteState | RosterRemoteState; etag?: string | null }
    | { status: 'missing' }
  >(cycle, (session) => read(session, key.id), signal);
  signal.throwIfAborted();
  return result.status === 'found'
    ? { remote: initialRemoteState(result.document), etag: result.etag ?? null }
    : null;
}

export async function scanInitialInventory(
  cycle: SyncCycleAuthorization,
  signal: AbortSignal,
  advance?: () => void
): Promise<'complete' | 'more'> {
  for (const kind of ['roster', 'collection'] as const) {
    const read = kind === 'roster' ? readRosterPage : readCollectionPage;
    let progress = await offlineStorage.getInitialInventory(cycle, kind, signal);
    while (!progress.done) {
      const cursor = progress.cursor;
      const page = await withSyncSession(cycle, (session) => read(session, cursor), signal).catch(
        async (error: unknown) => {
          if (
            cursor !== null &&
            !signal.aborted &&
            (error instanceof RosterReadError || error instanceof CollectionReadError) &&
            error.code === 'invalid_response'
          ) {
            await offlineStorage.resetInitialInventory(cycle, kind, signal);
            return null;
          }
          throw error;
        }
      );
      if (!page) return 'more';
      if (page.nextCursor !== null && progress.visited.includes(page.nextCursor)) {
        await offlineStorage.resetInitialInventory(cycle, kind, signal);
        throw new RosterReadError('invalid_response');
      }
      for (const id of page.ids) {
        const key = { kind, id };
        const etag = page.etags?.[id];
        if (etag && (await offlineStorage.getInitialDocument(cycle, key, signal))?.etag === etag)
          continue;
        const result = await readInitialDocument(cycle, key, signal);
        if (!result) throw new RosterReadError('invalid_remote_document');
        await offlineStorage.saveInitialDocument(cycle, { ...key, ...result }, signal);
        if (result.etag && result.etag === etag) advance?.();
      }
      progress = {
        cursor: page.nextCursor,
        done: page.nextCursor === null,
        visited: page.nextCursor === null ? [] : [...progress.visited, page.nextCursor]
      };
      await offlineStorage.advanceInitialInventory(cycle, kind, progress, signal);
      advance?.();
    }
  }
  return 'complete';
}

export async function applyInitialReconciliation(
  cycle: SyncCycleAuthorization,
  signal: AbortSignal,
  advance?: () => void
): Promise<'complete' | 'more' | 'choice'> {
  const entries = await offlineStorage.listInitialDocuments(cycle, signal);
  let choices = false;
  let more = false;
  let refused = false;
  for (const entry of entries) {
    signal.throwIfAborted();
    if (entry.done) continue;
    if (entry.conflict && !entry.choice) {
      choices = true;
      continue;
    }
    const fresh = (await readInitialDocument(cycle, entry, signal)) ?? {
      remote: { kind: 'absent' as const, revision: null },
      etag: null
    };
    const outcome = await offlineStorage.reconcileInitialDocument(cycle, entry, fresh, signal);
    if (outcome === 'done' || outcome === 'applied' || outcome === 'choice') advance?.();
    if (outcome === 'applied' && entry.kind === 'collection')
      notifySyncState('collection-refresh', cycle.scope);
    if (outcome === 'refused') refused = true;
    if (outcome === 'choice') choices = true;
    if (outcome === 'deferred') more = true;
    if (outcome !== 'write') continue;

    const result =
      entry.kind === 'roster'
        ? await pushRostersInCycle(cycle, [entry.id], signal, undefined, true)
        : await pushCollectionsInCycle(cycle, [entry.id], signal);
    signal.throwIfAborted();
    if (result.stop === 'connection_required') throw new Error('connection_required');
    if (result.stop === 'offline') throw new Error('offline');
    if (result.stop === 'retry' || result.stop === 'deadline')
      throw new RosterReadError('unavailable');

    // A failed condition or a replay of old work needs a fresh comparison.
    const current = await offlineStorage.getInitialDocument(cycle, entry, signal);
    if (!current?.done) {
      const record =
        entry.kind === 'roster'
          ? await offlineStorage.getRosterSync(entry.id, cycle.scope)
          : await offlineStorage.getCollectionTransfer(entry.id, cycle.scope);
      if (
        record?.refused ||
        record?.rejection ||
        (!result.confirmed && !record?.pending && !record?.blocked)
      )
        refused = true;
      else more = true;
    }
  }
  if (refused) throw new SyncTransferError('stale_base');
  if (await offlineStorage.completeInitialReconciliation(cycle, signal)) return 'complete';
  return more ? 'more' : choices ? 'choice' : 'more';
}
