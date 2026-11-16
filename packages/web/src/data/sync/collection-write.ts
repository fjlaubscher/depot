import { withSyncSession } from '@/auth';
import { offlineStorage } from '../offline-storage';
import type { CollectionTransferAttempt } from './types';

export async function writeRemoteCollection(
  attempt: CollectionTransferAttempt,
  signal: AbortSignal
): Promise<'confirmed' | 'rejected' | 'conflict' | 'uncertain' | 'connection_required'> {
  try {
    return await withSyncSession(
      attempt,
      async (session) => {
        const response = await session.putCollection(attempt.id, attempt.body);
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
        if (!codes[response.status] || result.error !== codes[response.status]) return 'uncertain';
        if (response.status === 401) session.requireConnection();
        const kind = response.status === 412 ? 'conflict' : 'rejected';
        await offlineStorage.settleCollectionTransfer(attempt, { kind }, session.signal);
        return kind;
      },
      signal
    );
  } catch (error) {
    return error instanceof Error && error.message === 'connection_required'
      ? 'connection_required'
      : 'uncertain';
  }
}
