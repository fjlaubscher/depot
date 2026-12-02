import { withSyncSession } from '@/auth';
import { offlineStorage } from '../offline-storage';
import {
  SyncTransferError,
  type CollectionTransferAttempt,
  type CollectionTransferRecord,
  type DisconnectPermit,
  type SyncCycleAuthorization
} from './types';
import { parseCollectionRemoteState, parseCollectionWriteRequest } from '@depot/core/utils/sync';
import { abortable } from './roster-cycle';
import { readRemoteCollection } from './collection-read';
import type { RosterPushSummary } from './roster-write';
import type { PersonalScope } from '../offline-storage';

type CollectionWriteOutcome =
  'confirmed' | 'rejected' | 'conflict' | 'uncertain' | 'connection_required';

export async function writeRemoteCollection(
  attempt: CollectionTransferAttempt,
  signal: AbortSignal,
  cycle?: SyncCycleAuthorization,
  disconnect?: DisconnectPermit
): Promise<CollectionWriteOutcome> {
  try {
    return await abortable(
      withSyncSession(
        attempt,
        async (session) => {
          const response = await session.putCollection(attempt.id, attempt.body);
          signal.throwIfAborted();
          const reader = response.body?.getReader();
          if (!reader) return 'uncertain';
          const cancel = () => {
            void reader.cancel().catch(() => {});
          };
          session.signal.addEventListener('abort', cancel, { once: true });
          let bytes = 0;
          let text = '';
          const decoder = new TextDecoder('utf-8', { fatal: true });
          try {
            while (true) {
              session.signal.throwIfAborted();
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > 262144) {
                await reader.cancel();
                return 'uncertain';
              }
              text += decoder.decode(chunk.value, { stream: true });
            }
            text += decoder.decode();
          } finally {
            session.signal.removeEventListener('abort', cancel);
            reader.releaseLock();
          }
          session.signal.throwIfAborted();
          const value: unknown = JSON.parse(text);
          if (!value || typeof value !== 'object' || Array.isArray(value)) return 'uncertain';
          const result = value as Record<string, unknown>;
          if (
            response.status === 200 &&
            Object.keys(result).length === 3 &&
            result.id === attempt.id &&
            result.operationId === attempt.operationId &&
            result.revision === attempt.operationId
          ) {
            await offlineStorage.settleCollectionTransfer(
              attempt,
              { kind: 'confirmed', revision: attempt.operationId },
              session.signal,
              cycle
            );
            return 'confirmed';
          }
          if (Object.keys(result).length !== 1) return 'uncertain';
          const codes: Record<number, string> = {
            400: 'invalid_request',
            415: 'unsupported_media_type',
            409: 'operation_reused',
            413: 'too_large',
            412: 'revision_conflict',
            401: 'unauthorized'
          };
          if (!codes[response.status] || result.error !== codes[response.status])
            return 'uncertain';
          if (response.status === 401) session.requireConnection();
          const kind =
            response.status === 412
              ? 'conflict'
              : response.status === 409
                ? 'operation_reused'
                : 'rejected';
          await offlineStorage.settleCollectionTransfer(attempt, { kind }, session.signal, cycle);
          return kind === 'operation_reused' ? 'rejected' : kind;
        },
        signal,
        disconnect
      ),
      signal
    );
  } catch (error) {
    if (cycle) {
      signal.throwIfAborted();
      if (error instanceof SyncTransferError) throw error;
    }
    return error instanceof Error && error.message === 'connection_required'
      ? 'connection_required'
      : 'uncertain';
  }
}

function executable(record: CollectionTransferRecord | null): boolean {
  return (
    !!record &&
    !record.rejection &&
    !record.refused &&
    (!!record.pending || (!record.blocked && !!record.queued))
  );
}

export async function listExecutableCollectionIds(
  scope: PersonalScope,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<string[]> {
  const ids = await offlineStorage.listQueuedCollectionIds(scope, signal, disconnect);
  const eligible: string[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    if (executable(await offlineStorage.getCollectionTransfer(id, scope, disconnect)))
      eligible.push(id);
  }
  return eligible;
}

async function clarify(
  attempt: CollectionTransferAttempt,
  cycle: SyncCycleAuthorization,
  signal: AbortSignal,
  blocked: boolean,
  disconnect?: DisconnectPermit
): Promise<'confirmed' | 'conflict' | 'rejected' | 'uncertain' | 'send'> {
  return abortable(
    withSyncSession(
      cycle,
      async (session) => {
        const remote = await readRemoteCollection(session, attempt.id);
        session.signal.throwIfAborted();
        signal.throwIfAborted();
        const request = parseCollectionWriteRequest(JSON.parse(attempt.body));
        if (remote.status === 'missing')
          return request.expectedRevision === null && !blocked ? 'send' : 'uncertain';
        const state = remote.document;
        if (state.revision === attempt.operationId) {
          const sent = parseCollectionRemoteState({
            schemaVersion: 1,
            kind: 'collection',
            edition: 'wh40k11ed',
            revision: attempt.operationId,
            ...('collection' in request
              ? { collection: request.collection }
              : { id: request.id, deleted: true, updatedAt: request.updatedAt })
          });
          const matches = JSON.stringify(sent) === JSON.stringify(state);
          await offlineStorage.settleCollectionTransfer(
            attempt,
            matches
              ? { kind: 'confirmed', revision: state.revision }
              : { kind: 'operation_reused' },
            session.signal,
            cycle
          );
          return matches ? 'confirmed' : 'rejected';
        }
        if (state.revision === request.expectedRevision) return 'send';
        await offlineStorage.settleCollectionTransfer(
          attempt,
          { kind: 'conflict', remote: state },
          session.signal,
          cycle
        );
        return 'conflict';
      },
      signal,
      disconnect
    ),
    signal
  );
}

export async function pushCollectionsInCycle(
  cycle: SyncCycleAuthorization,
  ids: string[],
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<RosterPushSummary> {
  signal = AbortSignal.any([cycle.signal, signal]);
  const { scope } = cycle;
  const summary: RosterPushSummary = {
    confirmed: 0,
    remaining: ids.length,
    blocked: 0,
    stop: 'complete'
  };
  try {
    for (const id of ids) {
      signal.throwIfAborted();
      if (!navigator.onLine) {
        summary.stop = 'offline';
        return summary;
      }
      const current = await offlineStorage.getCollectionTransfer(id, scope, disconnect);
      let record = current;
      try {
        for (let i = 0; i < (current?.pending ? 2 : 1) && executable(record); i++) {
          signal.throwIfAborted();
          const attempt = await offlineStorage.prepareCollectionTransfer(id, scope, signal, cycle);
          let outcome: CollectionWriteOutcome | 'send' = record?.pending
            ? await clarify(attempt, cycle, signal, record.blocked, disconnect)
            : 'send';
          if (outcome === 'send') {
            outcome = await writeRemoteCollection(attempt, signal, cycle, disconnect);
            if (outcome === 'conflict') {
              const clarification = await clarify(attempt, cycle, signal, true, disconnect);
              outcome = clarification === 'send' ? 'uncertain' : clarification;
            }
          }
          if (outcome === 'connection_required' || !navigator.onLine) {
            summary.stop = !navigator.onLine ? 'offline' : 'connection_required';
            return summary;
          }
          if (outcome !== 'confirmed') {
            if (outcome === 'uncertain') summary.stop = 'retry';
            else if (summary.stop === 'complete') summary.stop = 'partial';
            break;
          }
          summary.confirmed++;
          record = await offlineStorage.getCollectionTransfer(id, scope, disconnect);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SyncTransferError) {
          if (error.code !== 'stale_base' && error.code !== 'conflict') throw error;
          if (summary.stop === 'complete') summary.stop = 'partial';
        } else if (error instanceof Error && error.message === 'connection_required') {
          summary.stop = 'connection_required';
          return summary;
        } else summary.stop = 'retry';
      }
    }
    const waiting = await offlineStorage.listQueuedCollectionIds(scope, signal, disconnect);
    summary.remaining = waiting.length;
    for (const id of waiting) {
      if (!executable(await offlineStorage.getCollectionTransfer(id, scope, disconnect)))
        summary.blocked++;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    summary.stop = signal.reason?.name === 'TimeoutError' ? 'deadline' : 'cancelled';
  }
  return summary;
}
