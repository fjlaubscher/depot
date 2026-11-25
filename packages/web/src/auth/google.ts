import {
  parseCollectionBackupRequest,
  parseCollectionListPage,
  parseRosterListPage
} from '@depot/core/utils/sync';
import type {
  SyncTransferAttempt,
  CollectionTransferAttempt,
  SyncReadAuthorization,
  DisconnectPermit
} from '@/data/sync/types';
import {
  isDisconnectPermitValid,
  subscribeSyncState,
  changePersonalAccount,
  initializePersonalSession,
  getPersonalSession,
  subscribePersonalSession,
  isCurrentPersonalScope
} from '@/data/personal-session';
import { offlineStorage } from '@/data/offline-storage';
import type { AuthState, PrivateSyncSession } from './keycloak';

type GoogleIdentity = {
  initialize(options: {
    client_id: string;
    nonce: string;
    auto_select: boolean;
    callback: (response: unknown) => Promise<void>;
  }): void;
  prompt(): void;
  cancel(): void;
  disableAutoSelect(): void;
  renderButton(container: HTMLElement, options: { type: string; theme: string }): void;
};
declare global {
  interface Window {
    google?: { accounts: { id: GoogleIdentity } };
  }
}
const clientId =
  import.meta.env.VITE_SYNC_AUTH_PROVIDER === 'google'
    ? import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim()
    : undefined;
let state: AuthState = {
  status: clientId ? 'disabled' : 'unconfigured',
  enabled: false,
  identity: null,
  error: null
};
const listeners = new Set<() => void>();
export const getAuthState = () => state;
export const subscribeAuth = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const publish = (next: Partial<AuthState>) => {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
};
let sdk: Promise<GoogleIdentity> | undefined;
let initialization: Promise<void> | undefined;
let connection: Promise<void> | undefined;
let generation = 0;
const transfers = new Set<AbortController>();
const finalTransfers = new WeakMap<AbortController, DisconnectPermit>();
const abortTransfers = (preserveFinal = false) => {
  transfers.forEach((controller) => {
    const permit = finalTransfers.get(controller);
    if (!preserveFinal || !permit || !isDisconnectPermitValid(permit, permit.scope))
      controller.abort();
  });
};
let privateProof: { value: string; expiresAt: number } | undefined;
let manual = false;
let buttonMounts = 0;
let committing = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let request: AbortController | undefined;
let binding: Promise<void> | undefined;
let bindingController: AbortController | undefined;
let localGeneration: number | undefined;
subscribePersonalSession(() => {
  if (getPersonalSession().status === 'pausing' || getPersonalSession().status === 'error')
    abortTransfers(getPersonalSession().status === 'pausing');
  const scope = getPersonalSession().scope;
  if (state.identity && scope?.generation !== localGeneration) {
    invalidate();
    publish({ status: 'disabled', enabled: false, identity: null, error: null });
  }
});
const personalError = (error: unknown): AuthState['error'] => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  return code === 'account' || code === 'transition' ? code : 'storage';
};

function loadSdk() {
  sdk ??= new Promise<GoogleIdentity>((resolve, reject) => {
    const script = document.createElement('script');
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      script.onload = script.onerror = null;
      if (error) {
        script.remove();
        reject(error);
      } else resolve(window.google!.accounts.id);
    };
    const timeout = setTimeout(() => finish(new Error('SDK timeout')), 5000);
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () =>
      finish(window.google?.accounts?.id ? undefined : new Error('SDK unavailable'));
    script.onerror = () => finish(new Error('SDK unavailable'));
    document.head.append(script);
  }).catch((error) => {
    sdk = undefined;
    throw error;
  });
  return sdk;
}
function invalidate() {
  privateProof = undefined;
  ++generation;
  abortTransfers();
  manual = false;
  buttonMounts = 0;
  committing = false;
  clearTimeout(timer);
  request?.abort();
  bindingController?.abort();
  request = undefined;
  try {
    window.google?.accounts.id.cancel();
  } catch {
    /* Late results are invalidated locally. */
  }
}
function fail(id: number, error: AuthState['error']) {
  if (id !== generation) return;
  invalidate();
  publish({ status: state.enabled ? 'required' : 'error', identity: null, error });
}
async function begin(automatic: boolean) {
  invalidate();
  const id = generation;
  const scope = getPersonalSession().scope;
  manual = !automatic;
  publish({ status: 'connecting', error: null });
  try {
    const api = await loadSdk();
    if (id !== generation) return;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
      n.toString(16).padStart(2, '0')
    ).join('');
    let received = false;
    api.initialize({
      client_id: clientId!,
      nonce,
      auto_select: automatic,
      callback: async (response) => {
        if (id !== generation || received) return;
        let error: AuthState['error'] = 'login';
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          if (
            !response ||
            typeof response !== 'object' ||
            !('credential' in response) ||
            typeof response.credential !== 'string'
          )
            throw Error();
          const proof = response.credential;
          const parts = proof.split('.');
          if (parts.length !== 3) throw Error();
          const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
          if (!payload || payload.nonce !== nonce) return;
          if (
            typeof payload.exp !== 'number' ||
            !Number.isFinite(payload.exp) ||
            payload.exp * 1000 <= Date.now()
          )
            throw Error();
          received = true;
          clearTimeout(timer);
          error = 'identity';
          const controller = new AbortController();
          request = controller;
          const value: unknown = await Promise.race([
            (async () => {
              const result = await fetch('/api/sync/me', {
                cache: 'no-store',
                credentials: 'omit',
                signal: controller.signal,
                headers: { Authorization: `Bearer ${proof}` }
              });
              if (!result.ok) throw Error();
              return result.json();
            })(),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                controller.abort();
                reject(Error('Identity timeout'));
              }, 5000);
            })
          ]);
          clearTimeout(timeout);
          if (id !== generation) return;
          if (
            !value ||
            typeof value !== 'object' ||
            !('accountId' in value) ||
            typeof value.accountId !== 'string' ||
            !/^[a-f0-9]{64}$/.test(value.accountId)
          )
            throw Error();
          if (!scope || !isCurrentPersonalScope(scope)) {
            fail(id, 'transition');
            return;
          }
          error = 'storage';
          committing = true;
          bindingController = new AbortController();
          binding = changePersonalAccount(value.accountId, 'google', bindingController.signal);
          try {
            await binding;
          } catch (cause) {
            error = personalError(cause);
            throw cause;
          }
          localGeneration = getPersonalSession().scope?.generation;
          if (id !== generation) return;
          committing = false;
          publish({ enabled: true });
          if (payload.exp * 1000 <= Date.now()) {
            fail(id, 'login');
            return;
          }
          privateProof = { value: proof, expiresAt: payload.exp * 1000 };
          publish({ status: 'connected', identity: { accountId: value.accountId }, error: null });
          timer = setTimeout(
            () => fail(id, 'login'),
            Math.min(payload.exp * 1000 - Date.now(), 2147483647)
          );
        } catch {
          fail(id, error);
        } finally {
          clearTimeout(timeout);
        }
      }
    });
    timer = setTimeout(() => fail(id, 'login'), 60000);
    if (automatic) api.prompt();
  } catch {
    fail(id, 'login');
  }
}
export function initializeAuth(): Promise<void> {
  initialization ??= (async () => {
    await initializePersonalSession();
    if (!clientId) return;
    const id = generation;
    try {
      const settings = await offlineStorage.getSettings();
      if (id !== generation) return;
      if (settings?.syncEnabled !== true || settings.syncProvider !== 'google') return;
      publish({ enabled: true, status: 'required' });
      if (navigator.onLine) await begin(true);
    } catch {
      fail(id, 'storage');
    }
  })();
  return initialization;
}
export function connect(): Promise<void> {
  if (!clientId) return Promise.resolve();
  connection ??= (async () => {
    const id = generation;
    await initializeAuth();
    if (id !== generation || state.status === 'connected' || state.status === 'connecting') return;
    await begin(false);
  })().finally(() => {
    connection = undefined;
  });
  return connection;
}
async function stop(logout: boolean) {
  let detachError: AuthState['error'] = null;
  let disconnectUnconfirmed = false;
  if (logout) {
    request?.abort();
    bindingController?.abort();
    try {
      await binding?.catch(() => {});
      await changePersonalAccount(null, undefined, undefined, async (permit) => {
        disconnectUnconfirmed = true;
        const legacy = await offlineStorage.hasPendingCollectionTransfers(
          permit.scope,
          permit.signal,
          permit
        );
        const { pushQueuedRosters } = await import('@/data/sync/roster-write');
        const summary = await pushQueuedRosters(permit.scope, permit.signal, permit);
        if (isDisconnectPermitValid(permit, permit.scope))
          disconnectUnconfirmed = legacy || summary.remaining > 0 || summary.stop !== 'complete';
      });
    } catch (error) {
      detachError = personalError(error);
    }
  }
  invalidate();
  publish({
    status: clientId ? 'disabled' : 'unconfigured',
    enabled: false,
    identity: null,
    error: detachError,
    disconnectUnconfirmed
  });
  if (logout) {
    try {
      window.google?.accounts.id.disableAutoSelect();
    } catch {
      publish({ error: 'logout' });
    }
  }
  try {
    await binding?.catch(() => {});
    await offlineStorage.setSyncEnabled(false);
  } catch (error) {
    publish({ error: personalError(error) });
  }
}
export const disable = () => stop(false);
export const disconnect = () => stop(true);
export function renderGoogleButton(container: HTMLElement): () => void {
  let mounted = true;
  const id = generation;
  const participates = manual && sdk !== undefined;
  if (participates) ++buttonMounts;
  if (participates && sdk)
    void sdk
      .then((api) => {
        if (mounted && id === generation && manual)
          api.renderButton(container, { type: 'standard', theme: 'outline' });
      })
      .catch(() => {});
  return () => {
    mounted = false;
    container.replaceChildren();
    if (participates && id === generation) --buttonMounts;
    // StrictMode remounts synchronously; navigation leaves no owner for the attempt.
    void Promise.resolve().then(() => {
      if (
        !participates ||
        id !== generation ||
        buttonMounts ||
        !manual ||
        state.status !== 'connecting'
      )
        return;
      const restore = committing;
      const enabled = state.enabled;
      invalidate();
      const stopped = generation;
      publish({ status: enabled ? 'required' : 'disabled', identity: null, error: null });
      if (restore)
        void Promise.resolve(binding)
          .catch(() => {})
          .then(() => offlineStorage.setSyncEnabled(enabled))
          .catch(() => {
            if (stopped === generation) publish({ error: 'storage' });
          });
    });
  };
}

export async function withSyncSession<T>(
  attempt: SyncTransferAttempt | CollectionTransferAttempt | SyncReadAuthorization,
  work: (session: PrivateSyncSession) => Promise<T>,
  signal: AbortSignal,
  disconnect?: DisconnectPermit
): Promise<T> {
  const id = generation;
  const controller = new AbortController();
  const combined = AbortSignal.any([
    signal,
    controller.signal,
    ...(disconnect ? [disconnect.signal] : [])
  ]);
  const check = () => {
    combined.throwIfAborted();
    if (
      id !== generation ||
      !state.enabled ||
      state.status !== 'connected' ||
      state.identity?.accountId !== attempt.scope.accountId ||
      !isCurrentPersonalScope(attempt.scope) ||
      (getPersonalSession().status === 'pausing' &&
        (!disconnect || !isDisconnectPermitValid(disconnect, attempt.scope))) ||
      (disconnect && !isDisconnectPermitValid(disconnect, attempt.scope))
    )
      throw new Error('connection_required');
  };
  const persistent = async () => {
    check();
    if ('cycleId' in attempt)
      offlineStorage.checkRosterSyncCycle(
        attempt as import('@/data/sync/types').SyncCycleAuthorization,
        attempt.scope
      );
    const available = await offlineStorage.getSyncAvailability(
      attempt.scope,
      Date.now(),
      disconnect
    );
    if (available.transferGeneration !== attempt.transferGeneration)
      throw new Error('connection_required');
    check();
  };
  const unsubscribe = subscribeSyncState(() => {
    void persistent().catch(() => controller.abort());
  });
  transfers.add(controller);
  if (disconnect) finalTransfers.set(controller, disconnect);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  try {
    await persistent();
    if (!privateProof || privateProof.expiresAt <= Date.now()) {
      fail(id, 'login');
      throw new Error('connection_required');
    }
    expiry = setTimeout(() => controller.abort(), Math.max(0, privateProof.expiresAt - Date.now()));
    check();
    const read = async (path: string) => {
      if (!('kind' in attempt) || attempt.kind !== 'read') throw new Error('Invalid transfer');
      await persistent();
      const credential = privateProof?.value;
      if (!credential) throw new Error('connection_required');
      check();
      const response = await fetch(path, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: combined,
        headers: { Authorization: `Bearer ${credential}` }
      });
      await persistent();
      return response;
    };
    let used = false;
    const value = await work({
      signal: combined,
      listRosters: async (cursor) => {
        parseRosterListPage({ ids: [], nextCursor: cursor });
        return read(
          '/api/sync/rosters' + (cursor === null ? '' : '?' + new URLSearchParams({ cursor }))
        );
      },
      getRoster: async (rosterId) => {
        parseRosterListPage({ ids: [rosterId], nextCursor: null });
        return read(`/api/sync/rosters/${rosterId}`);
      },
      listCollections: async (cursor) => {
        parseCollectionListPage({ ids: [], nextCursor: cursor });
        return read(
          '/api/sync/collections' + (cursor === null ? '' : '?' + new URLSearchParams({ cursor }))
        );
      },
      getCollection: async (collectionId) => {
        parseCollectionListPage({ ids: [collectionId], nextCursor: null });
        return read(`/api/sync/collections/${collectionId}`);
      },
      requireConnection: () => {
        check();
        fail(id, 'identity');
        throw new Error('connection_required');
      },
      putRoster: async (rosterId, body) => {
        if (
          'kind' in attempt ||
          used ||
          rosterId !== attempt.id ||
          body !== attempt.body ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(rosterId)
        )
          throw new Error('Invalid transfer');
        if (JSON.parse(body)?.kind === 'collection') throw new Error('Invalid transfer');
        used = true;
        await persistent();
        const credential = privateProof?.value;
        if (!credential || privateProof!.expiresAt <= Date.now()) {
          fail(id, 'login');
          throw new Error('connection_required');
        }
        check();
        const response = await fetch(`/api/sync/rosters/${rosterId}`, {
          method: 'PUT',
          body,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: combined,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` }
        });
        check();
        return response;
      },
      putCollection: async (collectionId, body) => {
        if (
          !('kind' in attempt) ||
          attempt.kind !== 'collection-write' ||
          used ||
          collectionId !== attempt.id ||
          body !== attempt.body ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(collectionId)
        )
          throw new Error('Invalid transfer');
        const request = parseCollectionBackupRequest(JSON.parse(body));
        if (request.collection.id !== attempt.id || request.operationId !== attempt.operationId)
          throw new Error('Invalid transfer');
        used = true;
        await persistent();
        const credential = privateProof?.value;
        if (!credential || privateProof!.expiresAt <= Date.now()) {
          fail(id, 'login');
          throw new Error('connection_required');
        }
        check();
        const response = await fetch(`/api/sync/collections/${collectionId}`, {
          method: 'PUT',
          body,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: combined,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` }
        });
        check();
        return response;
      }
    });
    await persistent();
    return value;
  } finally {
    if ('kind' in attempt) controller.abort();
    clearTimeout(expiry);
    unsubscribe();
    transfers.delete(controller);
  }
}
