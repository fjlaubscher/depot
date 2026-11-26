import type { PersonalScope } from '../offline-storage';
import {
  subscribePersonalSession,
  getPersonalSession,
  isCurrentPersonalScope,
  isDisconnectPermitValid
} from '../personal-session';
import { SyncTransferError, type DisconnectPermit } from './types';

export const ROSTER_SYNC_LOCK = 'depot-sync-manual';

// Network promises may ignore abort; observe them without retaining the transfer lock.
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
export async function withRosterSyncLock<T>(
  expected: PersonalScope,
  signal: AbortSignal,
  disconnect: DisconnectPermit | undefined,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (!navigator.locks) throw new SyncTransferError('disabled');
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new DOMException('deadline', 'TimeoutError')),
    25000
  );
  const combined = AbortSignal.any([
    signal,
    timeout.signal,
    ...(disconnect ? [disconnect.signal] : [])
  ]);
  const unsubscribe = subscribePersonalSession(() => {
    if (
      (!disconnect || !isDisconnectPermitValid(disconnect, expected)) &&
      (getPersonalSession().status !== 'ready' || !isCurrentPersonalScope(expected))
    )
      timeout.abort();
  });
  try {
    return await navigator.locks.request(ROSTER_SYNC_LOCK, { signal: combined }, async () => {
      combined.throwIfAborted();
      return abortable(work(combined), combined);
    });
  } finally {
    timeout.abort();
    clearTimeout(timer);
    unsubscribe();
  }
}
