import { parseRosterBackupRequest, toSyncStoredRoster } from '@depot/core/utils/sync';
import { withSyncSession } from '@/auth';
import { offlineStorage, samePersonalScope, type PersonalScope } from '../offline-storage';
import {
  runPersonalTask,
  getPersonalSession,
  isCurrentPersonalScope,
  subscribePersonalSession
} from '../personal-session';
import { SyncTransferError, type SyncAvailability } from './types';

export type RosterTransferResult = {
  status: 'confirmed' | 'rejected' | 'conflict' | 'uncertain' | 'connection_required';
  availability: SyncAvailability;
};
export async function transferRoster(
  id: string,
  expected: PersonalScope,
  flush: () => Promise<void>,
  signal: AbortSignal
): Promise<RosterTransferResult> {
  return runPersonalTask(expected, async () => {
    if (!navigator.locks || !navigator.onLine) throw new SyncTransferError('disabled');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 25000);
    const combined = AbortSignal.any([signal, timeout.signal]);
    let lastAvailability: SyncAvailability = {
      transferGeneration: 0,
      remaining: 0,
      nextAllowedAt: 0
    };
    const unsubscribe = subscribePersonalSession(() => {
      if (getPersonalSession().status !== 'ready' || !isCurrentPersonalScope(expected))
        timeout.abort();
    });
    try {
      return await navigator.locks.request('depot-sync-manual', { signal: combined }, async () => {
        combined.throwIfAborted();
        let abortFlush: () => void = () => {};
        try {
          await Promise.race([
            flush(),
            new Promise<never>((_, reject) => {
              abortFlush = () => reject(combined.reason);
              combined.addEventListener('abort', abortFlush, { once: true });
              if (combined.aborted) abortFlush();
            })
          ]);
        } finally {
          combined.removeEventListener('abort', abortFlush);
        }
        combined.throwIfAborted();
        const record = await offlineStorage.getRosterSync(id, expected);
        if (record?.rejection)
          return {
            status: 'rejected',
            availability: await offlineStorage.getSyncAvailability(expected, Date.now())
          };
        if (record?.blocked) throw new SyncTransferError('conflict');
        let body = record?.pending?.body;
        if (body) parseRosterBackupRequest(JSON.parse(body));
        else {
          if (record?.queued?.kind === 'delete') throw new SyncTransferError('storage');
          const roster = record?.queued?.roster ?? (await offlineStorage.getRosterStrict(id));
          if (!roster) throw new SyncTransferError('storage');
          body = JSON.stringify(
            parseRosterBackupRequest({
              schemaVersion: 1,
              kind: 'roster',
              edition: 'wh40k11ed',
              operationId: crypto.randomUUID(),
              expectedRevision: record?.revision ?? null,
              roster: toSyncStoredRoster(roster)
            })
          );
        }
        if (new TextEncoder().encode(body).byteLength > 262144)
          throw new SyncTransferError('storage');
        combined.throwIfAborted();
        const previousAvailability = await offlineStorage.getSyncAvailability(expected, Date.now());
        lastAvailability = previousAvailability;
        const attempt = await offlineStorage.prepareRosterTransfer(id, body, expected, Date.now());
        let status: RosterTransferResult['status'] = 'uncertain';
        try {
          status = await withSyncSession(
            attempt,
            async (session) => {
              const response = await session.putRoster(id, attempt.body);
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
                result.id === id &&
                result.operationId === attempt.operationId &&
                result.revision === attempt.operationId
              ) {
                await offlineStorage.settleRosterTransfer(
                  attempt,
                  { kind: 'confirmed', revision: attempt.operationId },
                  session.signal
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
              await offlineStorage.settleRosterTransfer(attempt, { kind }, session.signal);
              return kind === 'operation_reused' ? 'rejected' : kind;
            },
            combined
          );
        } catch (error) {
          if (error instanceof Error && error.message === 'connection_required')
            status = 'connection_required';
        }
        try {
          return {
            status,
            availability: await offlineStorage.getSyncAvailability(expected, Date.now())
          };
        } catch (error) {
          const state = await offlineStorage.getPersonalState();
          // A cancelled transfer must drain without vetoing an account transition.
          if (state.transitionId || !samePersonalScope(state, expected))
            return { status: 'uncertain', availability: previousAvailability };
          throw error;
        }
      });
    } catch (error) {
      if (combined.aborted) return { status: 'uncertain', availability: lastAvailability };
      throw error;
    } finally {
      unsubscribe();
      clearTimeout(timer);
    }
  });
}
