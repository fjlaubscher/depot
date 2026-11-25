import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  sdk: {
    init: vi.fn(),
    login: vi.fn(),
    updateToken: vi.fn(),
    clearToken: vi.fn(),
    createLogoutUrl: vi.fn(),
    authenticated: true,
    token: 'access-only',
    onTokenExpired: undefined as (() => void) | undefined
  },
  construct: vi.fn(),
  pushQueuedRosters: vi.fn(),
  hasPendingCollectionTransfers: vi.fn(),
  getSettings: vi.fn(),
  getSyncAvailability: vi.fn(),
  setSyncEnabled: vi.fn(),
  changePersonalAccount: vi.fn(),
  fetch: vi.fn()
}));
vi.mock('keycloak-js', () => ({
  default: class {
    constructor(config: unknown) {
      mocks.construct(config);
      return mocks.sdk;
    }
  }
}));
vi.mock('@/data/sync/roster-write', () => ({ pushQueuedRosters: mocks.pushQueuedRosters }));
vi.mock('@/data/offline-storage', () => ({ offlineStorage: mocks }));
const local = vi.hoisted(() => ({
  status: 'ready',
  permitValid: true,
  scope: { accountId: null as string | null, generation: 0 },
  listener: undefined as (() => void) | undefined,
  syncListener: undefined as (() => void) | undefined
}));
vi.mock('@/data/personal-session', () => ({
  subscribeSyncState: (fn: () => void) => {
    local.syncListener = fn;
    return () => {};
  },
  isDisconnectPermitValid: () => local.permitValid,
  initializePersonalSession: async () => {},
  getPersonalSession: () => ({ scope: local.scope, status: local.status }),
  isCurrentPersonalScope: (scope: { generation: number }) =>
    scope.generation === local.scope.generation,
  subscribePersonalSession: (fn: () => void) => {
    local.listener = fn;
    return () => {};
  },
  changePersonalAccount: mocks.changePersonalAccount
}));
let auth: typeof import('./keycloak');
const identity = { accountId: 'a'.repeat(64) };
beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  local.status = 'ready';
  local.permitValid = true;
  local.scope = { accountId: null, generation: 0 };
  vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', 'keycloak');
  vi.stubEnv('VITE_KEYCLOAK_URL', 'http://localhost:8080');
  vi.stubEnv('VITE_KEYCLOAK_REALM', 'muster-dev');
  vi.stubEnv('VITE_KEYCLOAK_CLIENT_ID', 'muster-web');
  vi.stubGlobal('fetch', mocks.fetch);
  window.history.replaceState(null, '', '/settings');
  mocks.getSettings.mockResolvedValue(null);
  mocks.setSyncEnabled.mockResolvedValue(undefined);
  mocks.changePersonalAccount.mockImplementation((accountId, provider) =>
    accountId ? mocks.setSyncEnabled(true, provider) : mocks.setSyncEnabled(false)
  );
  mocks.sdk.init.mockResolvedValue(true);
  mocks.sdk.updateToken.mockResolvedValue(false);
  mocks.sdk.authenticated = true;
  mocks.sdk.login.mockResolvedValue(undefined);
  mocks.sdk.token = 'access-only';
  mocks.sdk.clearToken.mockImplementation(() => {
    mocks.sdk.token = '';
  });
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => identity });
  auth = await import('./keycloak');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each([undefined, '', 'other', 'Keycloak', ' keycloak '])(
  'disables authentication for provider %s even after activation',
  async (provider) => {
    vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', provider);
    mocks.getSettings.mockResolvedValue({ syncEnabled: true });
    vi.resetModules();
    auth = await import('./keycloak');
    await auth.initializeAuth();
    await auth.connect();
    expect(auth.getAuthState().status).toBe('unconfigured');
    expect(mocks.construct).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  }
);
it('keeps guest startup free of SDK and network', async () => {
  await Promise.all([auth.initializeAuth(), auth.initializeAuth()]);
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', enabled: false });
  expect(mocks.construct).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('does not resume a Google activation with Keycloak', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true, syncProvider: 'google' });
  await auth.initializeAuth();
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', enabled: false });
  expect(mocks.construct).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it.each(['', 'http://example.com', 'https://user:password@example.com'])(
  'rejects unsafe configuration %s',
  async (url) => {
    vi.stubEnv('VITE_KEYCLOAK_URL', url);
    vi.resetModules();
    auth = await import('./keycloak');
    await auth.connect();
    expect(auth.getAuthState().status).toBe('unconfigured');
    expect(mocks.construct).not.toHaveBeenCalled();
  }
);
it('validates callback even before preference confirmation and waits for storage commit', async () => {
  window.history.replaceState(null, '', '/auth/callback#state=correlated&code=code');
  let commit!: () => void;
  mocks.setSyncEnabled.mockReturnValue(
    new Promise<void>((r) => {
      commit = r;
    })
  );
  const pending = auth.initializeAuth();
  await vi.waitFor(() => expect(mocks.setSyncEnabled).toHaveBeenCalledWith(true, 'keycloak'));
  expect(auth.getAuthState().status).toBe('connecting');
  commit();
  await pending;
  expect(auth.getAuthState()).toEqual({
    status: 'connected',
    enabled: true,
    identity,
    error: null
  });
  expect(window.location.pathname + window.location.hash).toBe('/settings');
  expect(mocks.fetch).toHaveBeenCalledWith(
    '/api/sync/me',
    expect.objectContaining({
      cache: 'no-store',
      headers: { Authorization: 'Bearer access-only' },
      signal: expect.any(AbortSignal)
    })
  );
  expect(mocks.sdk.init).toHaveBeenCalledWith(
    expect.objectContaining({
      flow: 'standard',
      pkceMethod: 'S256',
      responseMode: 'fragment',
      checkLoginIframe: false,
      silentCheckSsoFallback: false
    })
  );
});
it('initializes and logs in once on concurrent explicit activation', async () => {
  mocks.sdk.init.mockResolvedValue(false);
  mocks.sdk.authenticated = false;
  mocks.sdk.token = '';
  await Promise.all([auth.connect(), auth.connect()]);
  expect(mocks.construct).toHaveBeenCalledOnce();
  expect(mocks.sdk.init).toHaveBeenCalledOnce();
  expect(mocks.sdk.login).toHaveBeenCalledOnce();
  expect(mocks.setSyncEnabled).not.toHaveBeenCalled();
});
it.each([401, 503, 'json', 'bad-id', 'uppercase', 'storage', 'correlation'])(
  'refuses failed activation: %s',
  async (failure) => {
    window.history.replaceState(null, '', '/auth/callback#error=access_denied&state=s');
    if (typeof failure === 'number') mocks.fetch.mockResolvedValue({ ok: false, status: failure });
    if (failure === 'json')
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => {
          throw Error();
        }
      });
    if (failure === 'bad-id' || failure === 'uppercase')
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ accountId: failure === 'bad-id' ? 'x' : 'A'.repeat(64) })
      });
    if (failure === 'storage') mocks.setSyncEnabled.mockRejectedValue(Error());
    if (failure === 'correlation') mocks.sdk.init.mockResolvedValue(false);
    await auth.initializeAuth();
    expect(auth.getAuthState()).toMatchObject({ status: 'error', enabled: false, identity: null });
    expect(window.location.hash).toBe('');
    expect(mocks.sdk.token).toBe('');
  }
);
it('resumes silently only after confirmed activation and renews without a sync timer', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  await auth.initializeAuth();
  expect(auth.getAuthState().status).toBe('connected');
  expect(mocks.sdk.init).toHaveBeenCalledWith(
    expect.objectContaining({
      onLoad: 'check-sso',
      silentCheckSsoRedirectUri: 'http://localhost:3000/silent-check-sso.html'
    })
  );
  mocks.sdk.onTokenExpired?.();
  await vi.waitFor(() => expect(mocks.sdk.updateToken).toHaveBeenCalledTimes(2));
  mocks.sdk.updateToken.mockRejectedValue(Error());
  mocks.sdk.onTokenExpired?.();
  await vi.waitFor(() =>
    expect(auth.getAuthState()).toMatchObject({ status: 'required', enabled: true, identity: null })
  );
});
it('does not try silent recovery offline', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValueOnce(false);
  await auth.initializeAuth();
  expect(auth.getAuthState().status).toBe('required');
  expect(mocks.construct).not.toHaveBeenCalled();
});
it.each(['disable', 'disconnect'] as const)(
  'ignores late identity after %s, including storage failure',
  async (command) => {
    let respond!: (value: unknown) => void;
    mocks.fetch.mockReturnValue(
      new Promise((r) => {
        respond = r;
      })
    );
    const pending = auth.connect();
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    mocks.setSyncEnabled.mockRejectedValue(Error());
    await auth[command]();
    respond({ ok: true, json: async () => identity });
    await pending;
    expect(auth.getAuthState()).toMatchObject({
      status: 'disabled',
      enabled: false,
      identity: null,
      error: 'storage'
    });
    expect(mocks.sdk.token).toBe('');
    expect(mocks.setSyncEnabled).not.toHaveBeenCalledWith(true);
  }
);
it('clears tokens even if remote logout URL preparation fails', async () => {
  await auth.connect();
  mocks.sdk.createLogoutUrl.mockImplementation(() => {
    throw Error();
  });
  await auth.disconnect();
  expect(auth.getAuthState()).toMatchObject({
    status: 'disabled',
    identity: null,
    error: 'logout'
  });
  expect(mocks.sdk.token).toBe('');
});
it('bounds blocked silent recovery and clears late SDK tokens', async () => {
  vi.useFakeTimers();
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  let finish!: (value: boolean) => void;
  mocks.sdk.init.mockReturnValue(
    new Promise<boolean>((r) => {
      finish = r;
    })
  );
  const pending = auth.initializeAuth();
  await vi.advanceTimersByTimeAsync(5001);
  await pending;
  expect(auth.getAuthState()).toMatchObject({ status: 'required', enabled: true });
  mocks.sdk.token = 'late';
  finish(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.sdk.token).toBe('');
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('cancels SDK loading and refresh results when disabled', async () => {
  let finish!: (value: boolean) => void;
  mocks.sdk.init.mockReturnValue(
    new Promise<boolean>((r) => {
      finish = r;
    })
  );
  const pending = auth.connect();
  await vi.waitFor(() => expect(mocks.sdk.init).toHaveBeenCalledOnce());
  await auth.disable();
  finish(true);
  await pending;
  expect(auth.getAuthState().status).toBe('disabled');
  expect(mocks.sdk.token).toBe('');
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('allows manual retry after SDK initialization failed', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  mocks.sdk.init.mockRejectedValueOnce(Error('network')).mockResolvedValue(false);
  await auth.initializeAuth();
  expect(auth.getAuthState().status).toBe('required');
  mocks.sdk.authenticated = false;
  await auth.connect();
  expect(mocks.sdk.login).toHaveBeenCalledOnce();
});
it.each(['expired', 'identity'] as const)(
  'clears tokens installed after a timed out %s refresh',
  async (stage) => {
    if (stage === 'expired') await auth.connect();
    let finish!: (value: boolean) => void;
    mocks.sdk.updateToken.mockImplementation(
      () =>
        new Promise<boolean>((r) => {
          finish = r;
        })
    );
    vi.useFakeTimers();
    const pending =
      stage === 'identity' ? auth.connect() : Promise.resolve(mocks.sdk.onTokenExpired?.());
    await vi.advanceTimersByTimeAsync(5001);
    await pending;
    expect(auth.getAuthState().identity).toBeNull();
    mocks.sdk.token = 'late-refresh';
    finish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.sdk.token).toBe('');
  }
);
it('does not consume OIDC parameters outside the callback route during silent recovery', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  window.history.replaceState(null, '', '/settings#code=untrusted&state=unknown');
  await auth.initializeAuth();
  expect(mocks.construct).not.toHaveBeenCalled();
  expect(auth.getAuthState().status).toBe('required');
  expect(location.hash).toBe('#code=untrusted&state=unknown');
});
it('does not restart an earlier connect after disable while settings are still loading', async () => {
  let load!: (value: unknown) => void;
  mocks.getSettings.mockReturnValue(
    new Promise((r) => {
      load = r;
    })
  );
  const pending = auth.connect();
  await auth.disable();
  load({ syncEnabled: true });
  await pending;
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', enabled: false, identity: null });
  expect(mocks.sdk.init).not.toHaveBeenCalled();
  expect(mocks.sdk.login).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('keeps offline logout local and warns that provider session may remain open', async () => {
  await auth.connect();
  mocks.sdk.createLogoutUrl.mockReturnValue('http://localhost:8080/logout');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValueOnce(false);
  await auth.disconnect();
  expect(auth.getAuthState()).toMatchObject({
    status: 'disabled',
    enabled: false,
    identity: null,
    error: 'logout'
  });
  expect(mocks.sdk.token).toBe('');
  expect(location.pathname).toBe('/settings');
});
it('aborts a timed out identity request without confirming activation', async () => {
  vi.useFakeTimers();
  mocks.fetch.mockReturnValue(new Promise(() => {}));
  const pending = auth.connect();
  await vi.advanceTimersByTimeAsync(5001);
  await pending;
  expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(auth.getAuthState()).toMatchObject({ status: 'error', identity: null, enabled: false });
  expect(mocks.setSyncEnabled).not.toHaveBeenCalledWith(true);
});
it('blocked third-party cookies require manual login without a redirect fallback', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true });
  mocks.sdk.init.mockResolvedValue(false);
  mocks.sdk.authenticated = false;
  mocks.sdk.token = '';
  await auth.initializeAuth();
  expect(auth.getAuthState()).toMatchObject({ status: 'required', enabled: true });
  expect(mocks.sdk.login).not.toHaveBeenCalled();
  await auth.connect();
  expect(mocks.sdk.login).toHaveBeenCalledOnce();
});

it('rejects a different bound account without publishing connected', async () => {
  mocks.changePersonalAccount.mockRejectedValue(
    Object.assign(new Error('account'), { code: 'account' })
  );
  await auth.connect();
  expect(auth.getAuthState()).toMatchObject({ identity: null, error: 'account' });
});
it('disconnects to anonymous and retains disabled state after detach commit failure', async () => {
  mocks.changePersonalAccount.mockRejectedValueOnce(
    Object.assign(new Error('storage'), { code: 'storage' })
  );
  await auth.disconnect();
  expect(mocks.changePersonalAccount).toHaveBeenCalledWith(
    null,
    undefined,
    undefined,
    expect.any(Function)
  );
  expect(mocks.setSyncEnabled).toHaveBeenCalledWith(false);
  expect(auth.getAuthState()).toMatchObject({ enabled: false, identity: null, error: 'storage' });
});

it('invalidates this tab session when another tab detaches', async () => {
  await auth.connect();
  expect(auth.getAuthState().status).toBe('connected');
  local.scope = { accountId: null, generation: 2 };
  local.listener!();
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', enabled: false, identity: null });
});
it('does not restore binding after a late identity response from an earlier generation', async () => {
  const response = Promise.withResolvers<unknown>();
  mocks.fetch.mockReturnValueOnce(response.promise);
  const pending = auth.connect();
  await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  local.scope = { accountId: null, generation: 2 };
  response.resolve({ ok: true, json: async () => identity });
  await pending;
  expect(mocks.changePersonalAccount).not.toHaveBeenCalled();
  expect(auth.getAuthState().identity).toBeNull();
});

it('blocks_disabled_expired_or_other_scope', async () => {
  const attempt = {
    scope: { accountId: identity.accountId, generation: 0 },
    transferGeneration: 0,
    id: 'r',
    operationId: 'op',
    body: '{}'
  };
  await expect(
    auth.withSyncSession(
      attempt,
      async (session) => session.putRoster('r', '{}'),
      new AbortController().signal
    )
  ).rejects.toThrow();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('cancels_inflight_and_pending_commit_on_invalidation', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  let sessionSignal!: AbortSignal;
  let release!: () => void;
  const pending = auth.withSyncSession(
    { scope: local.scope, transferGeneration: 0, id: 'r', operationId: 'op', body: '{}' },
    async (session) => {
      sessionSignal = session.signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      session.signal.throwIfAborted();
    },
    new AbortController().signal
  );
  const rejected = expect(pending).rejects.toBeDefined();
  await vi.waitFor(() => expect(sessionSignal).toBeDefined());
  await auth.disable();
  expect(sessionSignal.aborted).toBe(true);
  release();
  await rejected;
});
it('leaves_proxy_401_for_contract_validation', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  mocks.fetch.mockResolvedValue(new Response('<html>proxy</html>', { status: 401 }));
  const response = await auth.withSyncSession(
    { scope: local.scope, transferGeneration: 0, id: 'r', operationId: 'op', body: '{}' },
    (session) => session.putRoster('r', '{}'),
    new AbortController().signal
  );
  expect(response.status).toBe(401);
  expect(auth.getAuthState().status).toBe('connected');
});

it('reads_with_current_private_session_and_rejects_capability_mismatch', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  mocks.fetch.mockResolvedValue(Response.json({ ids: [], nextCursor: null }));
  const signal = new AbortController().signal;
  const read = { kind: 'read' as const, scope: local.scope, transferGeneration: 0 };
  await auth.withSyncSession(
    read,
    async (session) => {
      await session.listRosters('&+/');
      await session.getRoster('r');
      await expect(session.putRoster('r', '{}')).rejects.toThrow();
      await expect(session.getRoster('../r')).rejects.toThrow();
      await expect(session.listRosters('')).rejects.toThrow();
    },
    signal
  );
  const calls = mocks.fetch.mock.calls.slice(-2);
  expect(calls[0][0]).toBe('/api/sync/rosters?cursor=%26%2B%2F');
  expect(calls[1][0]).toBe('/api/sync/rosters/r');
  expect(calls[1][1]).toMatchObject({
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error'
  });
  await auth.withSyncSession(
    { scope: local.scope, transferGeneration: 0, id: 'r', operationId: 'op', body: '{}' },
    async (session) => {
      await expect(session.listRosters(null)).rejects.toThrow();
      await expect(session.getRoster('r')).rejects.toThrow();
      await session.putRoster('r', '{}');
      await expect(session.putRoster('r', '{}')).rejects.toThrow();
    },
    signal
  );
});
it.each(
  (['disable', 'disconnect', 'expiry', 'account', 'persistent'] as const).flatMap((cause) =>
    (['roster', 'collection', 'collection-write'] as const).map((mode) => [cause, mode] as const)
  )
)('invalidates_collection_capabilities_through_consumption: %s %s', async (cause, mode) => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  const gate = Promise.withResolvers<void>();
  let active!: AbortSignal;
  mocks.fetch.mockResolvedValue(new Response('body'));
  const operationId = '12345678-1234-4123-8123-123456789abc';
  const body = JSON.stringify({
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    operationId,
    expectedRevision: null,
    collection: { id: 'r', name: 'C', factionId: 'SM', items: [], points: { current: 0 } }
  });
  const pending = auth.withSyncSession(
    mode === 'collection-write'
      ? {
          kind: 'collection-write',
          scope: local.scope,
          transferGeneration: 0,
          id: 'r',
          operationId,
          body
        }
      : { kind: 'read', scope: local.scope, transferGeneration: 0 },
    async (session) => {
      if (mode === 'collection-write') await session.putCollection('r', body);
      else if (mode === 'collection') await session.getCollection('r');
      else await session.getRoster('r');
      active = session.signal;
      await gate.promise;
      session.signal.throwIfAborted();
    },
    new AbortController().signal
  );
  const rejected = expect(pending).rejects.toBeDefined();
  await vi.waitFor(() => expect(active).toBeDefined());
  if (cause === 'expiry') {
    mocks.sdk.onTokenExpired?.();
  } else if (cause === 'account') {
    local.scope = { accountId: null, generation: 2 };
    local.listener!();
  } else if (cause === 'persistent') {
    mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 2 });
    local.syncListener!();
  } else await auth[cause]();
  await vi.waitFor(() => expect(active.aborted).toBe(true));
  gate.resolve();
  await rejected;
});

it('restricts_collection_capabilities', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  mocks.fetch.mockResolvedValue(Response.json({ ids: [], nextCursor: null }));
  const operationId = '12345678-1234-4123-8123-123456789abc';
  const body = JSON.stringify({
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    operationId,
    expectedRevision: null,
    collection: { id: 'r', name: 'C', factionId: 'SM', items: [], points: { current: 0 } }
  });
  const signal = new AbortController().signal;
  const read = { kind: 'read' as const, scope: local.scope, transferGeneration: 0 };
  await auth.withSyncSession(
    read,
    async (session) => {
      await session.listCollections('&+/');
      await session.getCollection('r');
      await expect(session.putCollection('r', body)).rejects.toThrow();
      await expect(session.getCollection('../r')).rejects.toThrow();
      await expect(session.listCollections('')).rejects.toThrow();
    },
    signal
  );
  const calls = mocks.fetch.mock.calls.slice(-2);
  expect(calls[0][0]).toBe('/api/sync/collections?cursor=%26%2B%2F');
  expect(calls[1][0]).toBe('/api/sync/collections/r');
  expect(calls[1][1]).toMatchObject({
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error'
  });
  await auth.withSyncSession(
    {
      kind: 'collection-write',
      scope: local.scope,
      transferGeneration: 0,
      id: 'r',
      operationId,
      body
    },
    async (session) => {
      await expect(session.listCollections(null)).rejects.toThrow();
      await expect(session.getCollection('r')).rejects.toThrow();
      await expect(session.putRoster('r', body)).rejects.toThrow();
      await expect(session.putCollection('other', body)).rejects.toThrow();
      await expect(session.putCollection('r', 'other')).rejects.toThrow();
      await session.putCollection('r', body);
      await expect(session.putCollection('r', body)).rejects.toThrow();
    },
    signal
  );
  const attempt = {
    kind: 'collection-write' as const,
    scope: local.scope,
    transferGeneration: 0,
    id: 'r',
    operationId,
    body
  };
  for (const forged of [
    { ...attempt, body: body.replace('"collection"', '"roster"') },
    { ...attempt, operationId: 'other' }
  ])
    await expect(
      auth.withSyncSession(forged, (session) => session.putCollection('r', forged.body), signal)
    ).rejects.toThrow();
  const { kind: _kind, ...kindless } = attempt;
  await expect(
    auth.withSyncSession(kindless, (session) => session.putRoster('r', body), signal)
  ).rejects.toThrow();
});

it('disconnectPushesBeforeClearingCredentialsAndAlwaysDisablesOnPurgeFailure', async () => {
  await auth.connect();

  local.scope = { accountId: identity.accountId, generation: 1 };
  mocks.hasPendingCollectionTransfers.mockResolvedValue(false);
  let during: unknown;
  mocks.pushQueuedRosters.mockImplementation(async () => {
    during = auth.getAuthState();
    return { confirmed: 1, remaining: 0, blocked: 0, stop: 'complete' };
  });
  mocks.changePersonalAccount.mockImplementation(async (_account, _provider, _signal, callback) => {
    expect(callback).toBeTypeOf('function');
    await callback({ scope: local.scope, transitionId: 't', signal: new AbortController().signal });
    throw Object.assign(Error('purge'), { code: 'storage' });
  });
  await auth.disconnect();
  expect(mocks.pushQueuedRosters).toHaveBeenCalledOnce();
  expect(during).toMatchObject({ enabled: true, identity });
  expect(auth.getAuthState()).toMatchObject({ enabled: false, identity: null, error: 'storage' });
});
it('doesNotReconnectExpiredSessionDuringFinalDisconnect', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  Object.assign(mocks.sdk, { tokenParsed: { exp: Math.floor(Date.now() / 1000) - 1 } });
  const updates = mocks.sdk.updateToken.mock.calls.length;
  await expect(
    auth.withSyncSession(
      { kind: 'read', scope: local.scope, transferGeneration: 0 },
      (session) => session.getRoster('r'),
      new AbortController().signal,
      { scope: local.scope, transitionId: 't', signal: new AbortController().signal }
    )
  ).rejects.toThrow('connection_required');
  expect(mocks.sdk.updateToken).toHaveBeenCalledTimes(updates);
  Reflect.deleteProperty(mocks.sdk, 'tokenParsed');
});
it('keepsUnconfirmedWarningAndSkipsRedirectWhenSessionStorageIsUnavailable', async () => {
  await auth.connect();
  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.sdk.createLogoutUrl.mockReturnValue('http://localhost:8080/logout');
  mocks.hasPendingCollectionTransfers.mockResolvedValue(true);
  mocks.pushQueuedRosters.mockResolvedValue({
    confirmed: 0,
    remaining: 0,
    blocked: 0,
    stop: 'complete'
  });
  mocks.changePersonalAccount.mockImplementation(async (_account, _provider, _signal, callback) => {
    await callback({ scope: local.scope, transitionId: 't', signal: new AbortController().signal });
  });
  const store = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw Error('unavailable');
  });
  await auth.disconnect();
  expect(auth.getAuthState()).toMatchObject({
    enabled: false,
    identity: null,
    error: 'logout',
    disconnectUnconfirmed: true
  });
  expect(location.pathname).toBe('/settings');
  expect(mocks.sdk.token).toBe('');
  store.mockRestore();
});

it('preservesOnlyAValidFinalTransferAcrossRepeatedPauseNotifications', async () => {
  await auth.connect();
  Object.assign(mocks.sdk, { tokenParsed: { exp: Math.floor(Date.now() / 1000) + 300 } });

  local.scope = { accountId: identity.accountId, generation: 0 };
  mocks.getSyncAvailability.mockResolvedValue({ transferGeneration: 0 });
  const gate = Promise.withResolvers<void>();
  let active: AbortSignal | undefined;
  const pending = auth.withSyncSession(
    { kind: 'read', scope: local.scope, transferGeneration: 0 },
    async (session) => {
      active = session.signal;
      await gate.promise;
      session.signal.throwIfAborted();
    },
    new AbortController().signal,
    { scope: local.scope, transitionId: 't', signal: new AbortController().signal }
  );
  const rejected = expect(pending).rejects.toBeDefined();
  await vi.waitFor(() => expect(active).toBeDefined());
  local.status = 'pausing';
  local.listener!();
  const preserved = !active!.aborted;
  local.permitValid = false;
  local.listener!();
  expect(active!.aborted).toBe(true);
  gate.resolve();
  await rejected;
  expect(preserved).toBe(true);
  Reflect.deleteProperty(mocks.sdk, 'tokenParsed');
});
