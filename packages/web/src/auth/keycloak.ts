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
import type Keycloak from 'keycloak-js';
import type { SyncIdentity } from '@depot/core';
import { offlineStorage } from '@/data/offline-storage';
import { buildAbsoluteUrl } from '@/utils/paths';

export type PrivateSyncSession = {
  signal: AbortSignal;
  listRosters(cursor: string | null): Promise<Response>;
  getRoster(id: string): Promise<Response>;
  requireConnection(): never;
  putRoster(id: string, body: string): Promise<Response>;
  listCollections(cursor: string | null): Promise<Response>;
  getCollection(id: string): Promise<Response>;
  putCollection(id: string, body: string): Promise<Response>;
};

export type AuthStatus =
  'unconfigured' | 'disabled' | 'connecting' | 'connected' | 'required' | 'error';
export type AuthState = {
  status: AuthStatus;
  enabled: boolean;
  identity: SyncIdentity | null;
  disconnectUnconfirmed?: boolean;
  error: 'login' | 'identity' | 'storage' | 'logout' | 'account' | 'transition' | null;
};
const configuration = (() => {
  if (import.meta.env.VITE_SYNC_AUTH_PROVIDER !== 'keycloak') return null;
  const {
    VITE_KEYCLOAK_URL: url,
    VITE_KEYCLOAK_REALM: realm,
    VITE_KEYCLOAK_CLIENT_ID: clientId
  } = import.meta.env;
  try {
    const parsed = new URL(url ?? '');
    if (
      !realm?.trim() ||
      !clientId?.trim() ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !(parsed.protocol === 'https:' || url === 'http://localhost:8080')
    )
      return null;
    return { url: parsed.href.replace(/\/$/, ''), realm, clientId };
  } catch {
    return null;
  }
})();
let state: AuthState = {
  status: configuration ? 'disabled' : 'unconfigured',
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
export const isAuthCallback = () =>
  location.pathname === new URL(buildAbsoluteUrl('/auth/callback')).pathname;
let sdk: Keycloak | undefined;
let sdkInitialization: Promise<boolean> | undefined;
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
let request: AbortController | undefined;
let binding: Promise<void> | undefined;
let bindingController: AbortController | undefined;
let localGeneration: number | undefined;
subscribePersonalSession(() => {
  if (getPersonalSession().status === 'pausing' || getPersonalSession().status === 'error')
    abortTransfers(getPersonalSession().status === 'pausing');
  const scope = getPersonalSession().scope;
  if (state.identity && scope?.generation !== localGeneration) {
    ++generation;
    abortTransfers();
    request?.abort();
    sdk?.clearToken();
    publish({ status: 'disabled', enabled: false, identity: null, error: null });
  }
});
const personalError = (error: unknown): AuthState['error'] => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  return code === 'account' || code === 'transition' ? code : 'storage';
};

const bounded = async <T>(operation: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Authentication timeout')), 5000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const current = (id: number, client = sdk) => {
  if (id === generation) return true;
  client?.clearToken();
  return false;
};
const fail = (id: number, error: AuthState['error'], client = sdk) => {
  if (!current(id, client)) return;
  ++generation;
  abortTransfers();
  request?.abort();
  sdk?.clearToken();
  publish({ status: state.enabled ? 'required' : 'error', identity: null, error });
};
async function initializeSdk(silent: boolean, id: number) {
  sdkInitialization ??= (async () => {
    const { default: Keycloak } = await import('keycloak-js');
    if (!current(id)) return false;
    const client = new Keycloak(configuration!);
    sdk = client;
    client.onTokenExpired = () => {
      abortTransfers();
      if (sdk !== client || state.status !== 'connected') return;
      const active = generation;
      void bounded(
        client.updateToken(30).then((result) => {
          current(active, client);
          return result;
        })
      ).then(
        () => {
          current(active, client);
        },
        () => fail(active, 'login', client)
      );
    };
    const authenticated = await client.init({
      flow: 'standard',
      pkceMethod: 'S256',
      responseMode: 'fragment',
      checkLoginIframe: false,
      silentCheckSsoFallback: false,
      messageReceiveTimeout: 5000,
      ...(silent
        ? {
            onLoad: 'check-sso',
            silentCheckSsoRedirectUri: buildAbsoluteUrl('/silent-check-sso.html')
          }
        : {})
    });
    return current(id, client) && authenticated;
  })();
  const pending = sdkInitialization;
  try {
    return await bounded(pending);
  } catch (error) {
    if (sdkInitialization === pending) sdkInitialization = undefined;
    throw error;
  }
}
async function validateIdentity(id: number) {
  const client = sdk!;
  const scope = getPersonalSession().scope;
  try {
    await bounded(
      client.updateToken(30).then((result) => {
        current(id, client);
        return result;
      })
    );
    if (!current(id)) return;
    if (!sdk!.token) throw new Error('No access token');
    const controller = new AbortController();
    request = controller;
    const value: unknown = await bounded(
      (async () => {
        const response = await fetch('/api/sync/me', {
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal,
          headers: { Authorization: `Bearer ${sdk!.token}` }
        });
        if (!response.ok) throw new Error('Identity rejected');
        return response.json();
      })()
    ).finally(() => {
      controller.abort();
      if (request === controller) request = undefined;
    });
    if (!current(id)) return;
    if (
      !value ||
      typeof value !== 'object' ||
      !('accountId' in value) ||
      typeof value.accountId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.accountId)
    )
      throw new Error('Invalid identity');
    if (!scope || !isCurrentPersonalScope(scope)) {
      fail(id, 'transition');
      return;
    }
    try {
      bindingController = new AbortController();
      binding = changePersonalAccount(value.accountId, 'keycloak', bindingController.signal);
      await binding;
      localGeneration = getPersonalSession().scope?.generation;
    } catch (error) {
      fail(id, personalError(error));
      return;
    }
    if (current(id))
      publish({
        status: 'connected',
        enabled: true,
        identity: { accountId: value.accountId },
        error: null
      });
  } catch {
    fail(id, 'identity');
  }
}
export function initializeAuth(): Promise<void> {
  initialization ??= (async () => {
    const callback = isAuthCallback();
    const id = generation;
    try {
      await initializePersonalSession();
      if (!configuration) return;
      const settings = await offlineStorage.getSettings();
      if (!current(id)) return;
      publish({
        enabled:
          settings?.syncEnabled === true && (settings.syncProvider ?? 'keycloak') === 'keycloak'
      });
      if (!callback && !state.enabled) return;
      if (
        !callback &&
        (!navigator.onLine ||
          [location.search, location.hash.slice(1)].some((params) =>
            ['state', 'code', 'error', 'access_token', 'id_token'].some((key) =>
              new URLSearchParams(params).has(key)
            )
          ))
      ) {
        publish({ status: 'required' });
        return;
      }
      publish({ status: 'connecting' });
      if (await initializeSdk(!callback, id)) await validateIdentity(id);
      else fail(id, 'login');
    } catch {
      fail(id, 'login');
    } finally {
      if (callback) history.replaceState(history.state, '', buildAbsoluteUrl('/settings'));
    }
  })();
  return initialization;
}
export function connect(): Promise<void> {
  if (!configuration) return Promise.resolve();
  connection ??= (async () => {
    const id = generation;
    await initializeAuth();
    if (!current(id) || state.status === 'connected') return;
    publish({ status: 'connecting', error: null });
    try {
      await initializeSdk(false, id);
      if (!current(id)) return;
      if (sdk?.authenticated || sdk?.token) await validateIdentity(id);
      else await sdk!.login({ redirectUri: buildAbsoluteUrl('/auth/callback') });
    } catch {
      fail(id, 'login');
    }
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
  ++generation;
  abortTransfers();
  request?.abort();
  bindingController?.abort();
  publish({
    status: configuration ? 'disabled' : 'unconfigured',
    enabled: false,
    identity: null,
    error: detachError,
    disconnectUnconfirmed
  });
  let logoutUrl: string | undefined;
  try {
    if (logout && sdk)
      logoutUrl = sdk.createLogoutUrl({ redirectUri: buildAbsoluteUrl('/settings') });
  } catch {
    publish({ error: 'logout' });
  }
  sdk?.clearToken();
  try {
    await binding?.catch(() => {});
    await offlineStorage.setSyncEnabled(false);
  } catch (error) {
    publish({ error: personalError(error) });
    return;
  }
  if (detachError) return;
  if (logoutUrl) {
    if (disconnectUnconfirmed) {
      try {
        sessionStorage.setItem('depot-sync-disconnect-unconfirmed', '1');
      } catch {
        publish({ error: 'logout' });
        return;
      }
    }
    if (!navigator.onLine) {
      publish({ error: 'logout' });
      return;
    }
    try {
      location.assign(logoutUrl);
    } catch {
      publish({ error: 'logout' });
    }
  }
}
export const disable = () => stop(false);
export const disconnect = () => stop(true);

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
    try {
      if (disconnect) {
        if (
          !sdk?.authenticated ||
          !sdk.token ||
          !sdk.tokenParsed?.exp ||
          (sdk.tokenParsed.exp + (sdk.timeSkew ?? 0)) * 1000 <= Date.now()
        )
          throw new Error('connection_required');
      } else await bounded(sdk!.updateToken(30));
    } catch {
      fail(id, 'login');
      throw new Error('connection_required');
    }
    if (sdk?.tokenParsed?.exp)
      expiry = setTimeout(
        () => controller.abort(),
        Math.max(0, (sdk.tokenParsed.exp + (sdk.timeSkew ?? 0)) * 1000 - Date.now())
      );
    check();
    const read = async (path: string) => {
      if (!('kind' in attempt) || attempt.kind !== 'read') throw new Error('Invalid transfer');
      await persistent();
      const credential = sdk?.token;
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
        const credential = sdk?.token;
        if (!credential) throw new Error('connection_required');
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
        const credential = sdk?.token;
        if (!credential) throw new Error('connection_required');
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
