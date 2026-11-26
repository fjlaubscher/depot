import { abortable, withRosterSyncLock } from './roster-cycle';
import {
  parseRosterWriteRequest,
  parseRosterRemoteState,
  toSyncStoredRoster
} from '@depot/core/utils/sync';
import { withSyncSession } from '@/auth';
import { offlineStorage, type PersonalScope } from '../offline-storage';
import {
  runPersonalTask,
  getPersonalSession,
  isCurrentPersonalScope,
  isDisconnectPermitValid
} from '../personal-session';
import { readRemoteRoster } from './roster-read';
import {
  SyncTransferError,
  type SyncAvailability,
  type SyncCycleAuthorization,
  type DisconnectPermit,
  type RosterSyncRecord,
  type SyncTransferAttempt
} from './types';

export type RosterTransferResult = {
  status: 'confirmed' | 'rejected' | 'conflict' | 'uncertain' | 'connection_required';
  availability: SyncAvailability;
};
export type RosterPushSummary = {
  confirmed: number;
  remaining: number;
  blocked: number;
  stop:
    | 'complete'
    | 'partial'
    | 'offline'
    | 'connection_required'
    | 'disabled'
    | 'limit'
    | 'deadline'
    | 'cancelled'
    | 'storage';
};

async function bodyFor(id: string, record: RosterSyncRecord | null): Promise<string> {
  if (record?.pending) {
    parseRosterWriteRequest(JSON.parse(record.pending.body));
    return record.pending.body;
  }
  const change = record?.queued;
  const roster =
    change?.kind === 'delete'
      ? null
      : (change?.roster ?? (await offlineStorage.getRosterStrict(id)));
  if (!change && !roster) throw new SyncTransferError('storage');
  let body: string;
  try {
    body = JSON.stringify(
      parseRosterWriteRequest({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        operationId: crypto.randomUUID(),
        expectedRevision: record?.revision ?? null,
        ...(change?.kind === 'delete'
          ? { id, deleted: true, updatedAt: change.updatedAt }
          : { roster: toSyncStoredRoster(roster!) })
      })
    );
  } catch {
    throw new SyncTransferError('stale_base');
  }
  if (new TextEncoder().encode(body).byteLength > 262144) throw new SyncTransferError('stale_base');
  return body;
}
async function send(
  id: string,
  record: RosterSyncRecord | null,
  body: string,
  cycle: SyncCycleAuthorization,
  disconnect?: DisconnectPermit
): Promise<RosterTransferResult['status']> {
  const signal = cycle.signal;
  const attempt = await offlineStorage.prepareRosterTransfer(
    id,
    body,
    cycle.scope,
    Date.now(),
    cycle
  );
  try {
    if (record?.pending) {
      const remote = await abortable(
        withSyncSession(cycle, (session) => readRemoteRoster(session, id), signal, disconnect),
        signal
      );
      signal.throwIfAborted();
      const request = parseRosterWriteRequest(JSON.parse(attempt.body));
      if (remote.status === 'found' && remote.document.revision === attempt.operationId) {
        const document = parseRosterRemoteState({
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          revision: attempt.operationId,
          ...('roster' in request
            ? { roster: request.roster }
            : { id: request.id, deleted: true, updatedAt: request.updatedAt })
        });
        const matches = JSON.stringify(document) === JSON.stringify(remote.document);
        await offlineStorage.settleRosterTransfer(
          attempt,
          matches
            ? { kind: 'confirmed', revision: attempt.operationId }
            : { kind: 'operation_reused' },
          signal,
          disconnect
        );
        return matches ? 'confirmed' : 'rejected';
      }
      if (
        remote.status === 'missing'
          ? request.expectedRevision !== null
          : remote.document.revision !== request.expectedRevision
      ) {
        await offlineStorage.settleRosterTransfer(
          attempt,
          { kind: 'conflict' },
          signal,
          disconnect
        );
        return 'conflict';
      }
    }
    return await abortable(
      withSyncSession(
        attempt,
        (session) => writeResponse(id, attempt, session, disconnect),
        signal,
        disconnect
      ),
      signal
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SyncTransferError) throw error;
    if (error instanceof Error && error.message === 'connection_required')
      return 'connection_required';
    return 'uncertain';
  }
}
export async function clarifyRosterConflictInCycle(
  id: string,
  cycle: SyncCycleAuthorization
): Promise<'confirmed' | 'rejected' | 'uncertain' | 'anomaly' | 'unchanged'> {
  const record = await offlineStorage.getRosterSync(id, cycle.scope);
  if (record?.rejection) return 'anomaly';
  if (!record?.blocked || !record.pending) return 'unchanged';
  try {
    const remote = await abortable(
      withSyncSession(cycle, (session) => readRemoteRoster(session, id), cycle.signal),
      cycle.signal
    );
    cycle.signal.throwIfAborted();
    if (remote.status !== 'found') return 'uncertain';
    await offlineStorage.receiveRemoteRoster(remote.document, remote.etag, cycle);
    const current = await offlineStorage.getRosterSync(id, cycle.scope);
    if (current?.rejection) return 'anomaly';
    if (!current?.pending)
      return remote.document.revision === record.pending.operationId ? 'confirmed' : 'rejected';
    const request = parseRosterWriteRequest(JSON.parse(record.pending.body));
    if (remote.document.revision !== request.expectedRevision) return 'uncertain';
    const attempt = await offlineStorage.prepareRosterConflictReplay(id, record.pending, cycle);
    const status = await abortable(
      withSyncSession(attempt, (session) => writeResponse(id, attempt, session), cycle.signal),
      cycle.signal
    );
    if ((await offlineStorage.getRosterSync(id, cycle.scope))?.rejection) return 'anomaly';
    return status === 'confirmed' ? 'confirmed' : status === 'rejected' ? 'rejected' : 'uncertain';
  } catch (error) {
    cycle.signal.throwIfAborted();
    if (error instanceof SyncTransferError) throw error;
    return 'uncertain';
  }
}

async function writeResponse(
  id: string,
  attempt: SyncTransferAttempt,
  session: import('@/auth/keycloak').PrivateSyncSession,
  disconnect?: DisconnectPermit
): Promise<RosterTransferResult['status']> {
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
      session.signal,
      disconnect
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
  const kind =
    response.status === 412
      ? 'conflict'
      : response.status === 409
        ? 'operation_reused'
        : 'rejected';
  await offlineStorage.settleRosterTransfer(attempt, { kind }, session.signal, disconnect);
  return kind === 'operation_reused' ? 'rejected' : kind;
}

export async function transferRoster(
  id: string,
  expected: PersonalScope,
  flush: () => Promise<void>,
  signal: AbortSignal
): Promise<RosterTransferResult> {
  let availability: SyncAvailability = { transferGeneration: 0, remaining: 0, nextAllowedAt: 0 };
  try {
    return await withRosterSyncLock(expected, signal, undefined, async (combined) => {
      await abortable(runPersonalTask(expected, flush), combined);
      if (!navigator.onLine) throw new SyncTransferError('disabled');
      const record = await offlineStorage.getRosterSync(id, expected);
      availability = await offlineStorage.getSyncAvailability(expected, Date.now());
      if (record?.rejection) return { status: 'rejected', availability };
      if (record?.blocked) throw new SyncTransferError('conflict');
      const body = await bodyFor(id, record);
      const cycle = await offlineStorage.beginRosterSyncCycle(expected, Date.now(), combined);
      try {
        const status = await send(id, record, body, cycle);
        combined.throwIfAborted();
        availability = await offlineStorage.getSyncAvailability(expected, Date.now());
        return { status, availability };
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name))
    )
      return { status: 'uncertain', availability };
    if (error instanceof SyncTransferError && error.code === 'scope')
      return { status: 'uncertain', availability };
    throw error;
  }
}

export async function pushQueuedRosters(
  expected: PersonalScope,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<RosterPushSummary> {
  let confirmed = 0;
  let stop: RosterPushSummary['stop'] = 'complete';
  let lastCounts: { remaining: number; blocked: number } | undefined;
  try {
    if (disconnect) {
      const waiting = await offlineStorage.listQueuedRosterIds(expected, signal, disconnect);
      lastCounts = { remaining: waiting.length, blocked: 0 };
      for (const id of waiting) {
        const record = await offlineStorage.getRosterSync(id, expected, disconnect);
        if (record?.blocked || record?.rejection) lastCounts.blocked++;
      }
      if (lastCounts.remaining === lastCounts.blocked)
        return { confirmed, ...lastCounts, stop: lastCounts.remaining ? 'partial' : 'complete' };
    }
    await withRosterSyncLock(expected, signal, disconnect, async (combined) => {
      const ids = await offlineStorage.listQueuedRosterIds(expected, combined, disconnect);
      const executable: string[] = [];
      lastCounts = { remaining: ids.length, blocked: 0 };
      for (const id of ids) {
        const record = await offlineStorage.getRosterSync(id, expected, disconnect);
        if (record?.blocked || record?.rejection) lastCounts.blocked++;
        if (
          record &&
          !record.rejection &&
          (record.pending || (!record.blocked && record.queued)) &&
          (!record.blocked || !disconnect)
        )
          executable.push(id);
      }
      if (!executable.length) return;
      if (!navigator.onLine) {
        stop = 'offline';
        return;
      }
      const cycle = await offlineStorage.beginRosterSyncCycle(
        expected,
        Date.now(),
        combined,
        disconnect
      );
      try {
        for (const id of executable) {
          combined.throwIfAborted();
          if (!navigator.onLine) {
            stop = 'offline';
            break;
          }
          let record = await offlineStorage.getRosterSync(id, expected, disconnect);
          if (record?.blocked) {
            await clarifyRosterConflictInCycle(id, cycle);
            continue;
          }
          const max = record?.pending ? 2 : 1;
          for (let i = 0; i < max; i++) {
            combined.throwIfAborted();
            if (
              !record ||
              record.blocked ||
              record.rejection ||
              (!record.pending && !record.queued)
            )
              break;
            let status: RosterTransferResult['status'];
            try {
              const body = await bodyFor(id, record);
              status = await send(id, record, body, cycle, disconnect);
            } catch (error) {
              if (
                error instanceof SyncTransferError &&
                ['stale_base', 'conflict'].includes(error.code)
              ) {
                stop = 'partial';
                break;
              }
              throw error;
            }
            if (status === 'confirmed') confirmed++;
            else if (status === 'connection_required') {
              stop = status;
              return;
            } else if (status === 'uncertain') {
              stop = navigator.onLine ? 'partial' : 'offline';
              return;
            } else {
              const refused = await offlineStorage.getRosterSync(id, expected, disconnect);
              if (refused?.blocked || refused?.rejection) lastCounts!.blocked++;
              break;
            }
            record = await offlineStorage.getRosterSync(id, expected, disconnect);
            if (!record?.pending && !record?.queued) lastCounts!.remaining--;
          }
        }
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    if (error instanceof SyncTransferError) {
      stop =
        error.code === 'limit'
          ? 'limit'
          : error.code === 'disabled'
            ? 'disabled'
            : error.code === 'scope'
              ? 'cancelled'
              : 'storage';
    } else if (
      (error instanceof DOMException && error.name === 'TimeoutError') ||
      disconnect?.signal.aborted
    )
      stop = 'deadline';
    else if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError'))
      stop = 'cancelled';
    else throw error;
  }
  if (
    (signal.aborted ||
      (disconnect
        ? !isDisconnectPermitValid(disconnect, expected)
        : getPersonalSession().status !== 'ready' || !isCurrentPersonalScope(expected))) &&
    lastCounts
  )
    return {
      confirmed,
      ...lastCounts,
      stop: stop === 'complete' && lastCounts.remaining ? 'partial' : stop
    };
  const summarySignal = signal.aborted ? new AbortController().signal : signal;
  const ids = await offlineStorage.listQueuedRosterIds(expected, summarySignal, disconnect);
  let blocked = 0;
  for (const id of ids) {
    const record = await offlineStorage.getRosterSync(id, expected, disconnect);
    if (record?.blocked || record?.rejection) blocked++;
  }
  return {
    confirmed,
    remaining: ids.length,
    blocked,
    stop: stop === 'complete' && ids.length ? 'partial' : stop
  };
}
