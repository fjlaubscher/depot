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
  isDisconnectPermitValid,
  notifySyncState
} from '../personal-session';
import { readRemoteRoster, RosterReadError } from './roster-read';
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
    | 'retry'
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
  disconnect?: DisconnectPermit,
  signal = cycle.signal
): Promise<RosterTransferResult['status']> {
  const attempt = await offlineStorage.prepareRosterTransfer(
    id,
    body,
    cycle.scope,
    Date.now(),
    cycle,
    signal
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
          disconnect,
          cycle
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
        (session) => writeResponse(id, attempt, session, cycle, disconnect),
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
  const result = await clarifyRosterConflict(id, cycle, cycle.signal);
  return result === 'connection_required' || result === 'unresolved' ? 'uncertain' : result;
}

async function clarifyRosterConflict(
  id: string,
  cycle: SyncCycleAuthorization,
  signal: AbortSignal
): Promise<
  | 'confirmed'
  | 'rejected'
  | 'uncertain'
  | 'anomaly'
  | 'unchanged'
  | 'connection_required'
  | 'unresolved'
> {
  const record = await offlineStorage.getRosterSync(id, cycle.scope);
  if (record?.rejection) return 'anomaly';
  if (!record?.blocked || !record.pending) return 'unchanged';
  try {
    const remote = await abortable(
      withSyncSession(cycle, (session) => readRemoteRoster(session, id), signal),
      signal
    );
    signal.throwIfAborted();
    if (remote.status !== 'found') return 'unresolved';
    await offlineStorage.receiveRemoteRoster(remote.document, remote.etag, cycle, signal);
    const current = await offlineStorage.getRosterSync(id, cycle.scope);
    if (current?.rejection) return 'anomaly';
    if (!current?.pending)
      return remote.document.revision === record.pending.operationId ? 'confirmed' : 'rejected';
    const request = parseRosterWriteRequest(JSON.parse(record.pending.body));
    if (remote.document.revision !== request.expectedRevision) return 'uncertain';
    const attempt = await offlineStorage.prepareRosterConflictReplay(
      id,
      record.pending,
      cycle,
      signal
    );
    const status = await abortable(
      withSyncSession(attempt, (session) => writeResponse(id, attempt, session, cycle), signal),
      signal
    );
    if ((await offlineStorage.getRosterSync(id, cycle.scope))?.rejection) return 'anomaly';
    return status === 'conflict' ? 'unresolved' : status;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SyncTransferError) throw error;
    if (error instanceof Error && error.message === 'connection_required')
      return 'connection_required';
    return error instanceof RosterReadError && error.code !== 'unavailable'
      ? 'unresolved'
      : 'uncertain';
  }
}

async function writeResponse(
  id: string,
  attempt: SyncTransferAttempt,
  session: import('@/auth/keycloak').PrivateSyncSession,
  cycle: SyncCycleAuthorization,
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
      disconnect,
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
      if ((await offlineStorage.getReconciliationPhase(expected)) !== 'complete')
        throw new SyncTransferError('stale_base');
      await abortable(runPersonalTask(expected, flush), combined);
      if (!navigator.onLine) throw new SyncTransferError('disabled');
      const record = await offlineStorage.getRosterSync(id, expected);
      availability = await offlineStorage.getSyncAvailability(expected, Date.now());
      if (record?.rejection || record?.refused) return { status: 'rejected', availability };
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

async function inspectQueue(
  scope: PersonalScope,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
) {
  const queued = await offlineStorage.listQueuedRosterIds(scope, signal, disconnect);
  const executable: string[] = [];
  let blocked = 0;
  for (const id of queued) {
    signal.throwIfAborted();
    const record = await offlineStorage.getRosterSync(id, scope, disconnect);
    if (record?.blocked || record?.rejection || record?.refused) blocked++;
    if (
      record &&
      !record.rejection &&
      !record.refused &&
      (record.pending || (!record.blocked && record.queued)) &&
      (!record.blocked || !disconnect)
    )
      executable.push(id);
  }
  return { executable, remaining: queued.length, blocked };
}

export async function listExecutableRosterIds(
  scope: PersonalScope,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<string[]> {
  return (await inspectQueue(scope, signal, disconnect)).executable;
}

export async function pushRostersInCycle(
  cycle: SyncCycleAuthorization,
  ids: string[],
  signal: AbortSignal,
  disconnect?: DisconnectPermit,
  initial = false
): Promise<RosterPushSummary> {
  signal = AbortSignal.any([signal, cycle.signal]);
  const { scope } = cycle;
  const result: RosterPushSummary = {
    confirmed: 0,
    remaining: ids.length,
    blocked: 0,
    stop: 'complete'
  };
  let retry = false;
  const stopped = () => result.stop === 'connection_required' || result.stop === 'offline';
  async function clarify(id: string) {
    if (!navigator.onLine) {
      result.stop = 'offline';
      return;
    }
    const status = await clarifyRosterConflict(id, cycle, signal);
    if (status === 'confirmed') result.confirmed++;
    else if (status === 'connection_required') result.stop = status;
    else if (status === 'uncertain') retry = true;
    else if (status === 'unresolved' || status === 'anomaly') result.stop = 'partial';
  }
  try {
    for (const id of ids) {
      signal.throwIfAborted();
      if (!navigator.onLine) {
        result.stop = 'offline';
        break;
      }
      let record = await offlineStorage.getRosterSync(id, scope, disconnect);
      signal.throwIfAborted();
      try {
        if (record?.blocked && !disconnect && !initial) {
          await clarify(id);
          if (stopped()) break;
          continue;
        }
        const max = record?.pending ? 2 : 1;
        for (let i = 0; i < max; i++) {
          signal.throwIfAborted();
          if (
            !record ||
            record.blocked ||
            record.rejection ||
            record.refused ||
            (!record.pending && !record.queued)
          )
            break;
          if (!navigator.onLine) {
            result.stop = 'offline';
            return result;
          }
          const body = await bodyFor(id, record);
          signal.throwIfAborted();
          const status = await send(id, record, body, cycle, disconnect, signal);
          if (status === 'connection_required' || !navigator.onLine) {
            result.stop = navigator.onLine ? 'connection_required' : 'offline';
            return result;
          }
          if (status === 'uncertain') {
            retry = true;
            break;
          }
          if (status !== 'confirmed') {
            result.stop = 'partial';
            if (status === 'conflict' && !disconnect && !initial) await clarify(id);
            break;
          }
          result.confirmed++;
          record = await offlineStorage.getRosterSync(id, scope, disconnect);
        }
      } catch (error) {
        if (
          !(error instanceof SyncTransferError) ||
          !['stale_base', 'conflict'].includes(error.code)
        )
          throw error;
        result.stop = 'partial';
      }
      if (stopped()) break;
    }
    if (retry && !stopped()) result.stop = 'retry';
    const { remaining, blocked } = await inspectQueue(scope, signal, disconnect);
    result.remaining = remaining;
    result.blocked = blocked;
  } catch (error) {
    if (!signal.aborted) throw error;
    result.stop =
      signal.reason?.name === 'TimeoutError' || disconnect?.signal.aborted
        ? 'deadline'
        : 'cancelled';
  }
  return result;
}

export async function pushQueuedRosters(
  expected: PersonalScope,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<RosterPushSummary> {
  let counts: RosterPushSummary = { confirmed: 0, remaining: 0, blocked: 0, stop: 'complete' };
  const inspect = async (signal: AbortSignal) => {
    const queue = await inspectQueue(expected, signal, disconnect);
    if ((await offlineStorage.getReconciliationPhase(expected)) === 'complete') return queue;
    const executable = disconnect
      ? (await offlineStorage.listAuthorizedInitialWrites(expected, signal, disconnect)).rosters
      : [];
    return { executable, remaining: queue.remaining, blocked: queue.remaining - executable.length };
  };
  try {
    if (disconnect) {
      const { executable, ...queued } = await inspect(signal);
      counts = { ...counts, ...queued };
      if (!executable.length) return { ...counts, stop: queued.remaining ? 'partial' : 'complete' };
    }
    await withRosterSyncLock(expected, signal, disconnect, async (combined) => {
      const { executable, ...queued } = await inspect(combined);
      counts = { ...counts, ...queued };
      if (!executable.length) return;
      if (!navigator.onLine) {
        counts.stop = 'offline';
        return;
      }
      const cycle = await offlineStorage.beginRosterSyncCycle(
        expected,
        Date.now(),
        combined,
        disconnect
      );
      try {
        counts = await pushRostersInCycle(cycle, executable, combined, disconnect);
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    });
  } catch (error) {
    if (error instanceof SyncTransferError) {
      counts.stop =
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
      counts.stop = 'deadline';
    else if (
      signal.aborted ||
      (error instanceof DOMException && error.name === 'AbortError') ||
      (!disconnect &&
        (getPersonalSession().status !== 'ready' || !isCurrentPersonalScope(expected))) ||
      (disconnect && !isDisconnectPermitValid(disconnect, expected))
    )
      counts.stop = 'cancelled';
    else throw error;
  } finally {
    notifySyncState();
  }
  if (counts.stop === 'retry' || (counts.stop === 'complete' && counts.remaining))
    counts.stop = 'partial';
  return counts;
}
