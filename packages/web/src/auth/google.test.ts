import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  pushQueuedRosters: vi.fn(),
  hasPendingCollectionTransfers: vi.fn(),
  getSettings: vi.fn(),
  getSyncAvailability: vi.fn(),
  setSyncEnabled: vi.fn(),
  changePersonalAccount: vi.fn(),
  fetch: vi.fn(),
  initialize: vi.fn(),
  prompt: vi.fn(),
  cancel: vi.fn(),
  disableAutoSelect: vi.fn(),
  renderButton: vi.fn()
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
let auth: typeof import('./google');
const identity = { accountId: 'a'.repeat(64) };
const script = () =>
  document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
const credential = (change = {}) =>
  `header.${btoa(
    JSON.stringify({
      nonce: mocks.initialize.mock.lastCall?.[0].nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...change
    })
  )}.signature`;
const receive = async (value: unknown = { credential: credential() }) => {
  await mocks.initialize.mock.lastCall![0].callback(value);
};
async function start(automatic = false) {
  const pending = automatic ? auth.initializeAuth() : auth.connect();
  await vi.waitFor(() => expect(script()).not.toBeNull());
  Object.assign(window, { google: { accounts: { id: mocks } } });
  script()!.dispatchEvent(new Event('load'));
  await pending;
}
beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  local.status = 'ready';
  local.permitValid = true;
  local.scope = { accountId: null, generation: 0 };
  vi.useFakeTimers();
  vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', 'google');
  vi.stubEnv('VITE_GOOGLE_CLIENT_ID', 'google-web');
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.getSettings.mockResolvedValue(null);
  mocks.setSyncEnabled.mockResolvedValue(undefined);
  mocks.changePersonalAccount.mockImplementation((accountId, provider) =>
    accountId ? mocks.setSyncEnabled(true, provider) : mocks.setSyncEnabled(false)
  );
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => identity });
  auth = await import('./google');
});
afterEach(async () => {
  await auth.disable();
  document
    .querySelectorAll('script[src="https://accounts.google.com/gsi/client"]')
    .forEach((s) => s.remove());
  Reflect.deleteProperty(window, 'google');
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each([undefined, '', 'other', 'Google', ' google '])(
  'disables provider %s without SDK/network',
  async (provider) => {
    vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', provider);
    vi.resetModules();
    auth = await import('./google');
    mocks.getSettings.mockResolvedValue({ syncEnabled: true, syncProvider: 'google' });
    await auth.initializeAuth();
    await auth.connect();
    expect(auth.getAuthState().status).toBe('unconfigured');
    expect(script()).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  }
);
it('requires a configured client ID', async () => {
  vi.stubEnv('VITE_GOOGLE_CLIENT_ID', '');
  vi.resetModules();
  auth = await import('./google');
  await auth.connect();
  expect(auth.getAuthState().status).toBe('unconfigured');
  expect(script()).toBeNull();
});
it.each([
  null,
  { syncEnabled: true },
  { syncEnabled: true, syncProvider: 'keycloak' },
  { syncEnabled: 'true', syncProvider: 'google' }
])('keeps guest and other-provider startup free of Google requests (%j)', async (settings) => {
  mocks.getSettings.mockResolvedValue(settings);
  const pending = auth.initializeAuth();
  await Promise.resolve();
  expect(script()).toBeNull();
  await pending;
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('deduplicates connection and waits for identity and activation commit', async () => {
  vi.setSystemTime(new Date('2026-11-10T00:00:00.900Z'));
  const pending = start();
  const duplicate = auth.connect();
  await pending;
  await duplicate;
  expect(mocks.initialize).toHaveBeenCalledOnce();
  const commit = Promise.withResolvers<void>();
  mocks.setSyncEnabled.mockReturnValueOnce(commit.promise);
  const proof = credential();
  const response = receive({ credential: proof });
  await vi.waitFor(() => expect(mocks.setSyncEnabled).toHaveBeenCalledWith(true, 'google'));
  expect(auth.getAuthState().status).toBe('connecting');
  await vi.advanceTimersByTimeAsync(1000);
  commit.resolve();
  await response;
  expect(auth.getAuthState()).toMatchObject({ status: 'connected', enabled: true, identity });
  expect(mocks.fetch).toHaveBeenCalledWith(
    '/api/sync/me',
    expect.objectContaining({
      cache: 'no-store',
      credentials: 'omit',
      headers: { Authorization: `Bearer ${proof}` }
    })
  );
  expect(JSON.stringify(auth.getAuthState())).not.toContain('signature');
});
it('attempts recovery only once, then expires without polling', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true, syncProvider: 'google' });
  await start(true);
  await auth.initializeAuth();
  expect(mocks.prompt).toHaveBeenCalledOnce();
  expect(mocks.initialize.mock.lastCall![0].auto_select).toBe(true);
  const node = document.createElement('div');
  auth.renderGoogleButton(node);
  await Promise.resolve();
  expect(mocks.renderButton).not.toHaveBeenCalled();
  await receive({ credential: credential({ exp: Math.floor(Date.now() / 1000) + 1 }) });
  await vi.advanceTimersByTimeAsync(1001);
  expect(auth.getAuthState()).toMatchObject({ status: 'required', enabled: true, identity: null });
  expect(mocks.prompt).toHaveBeenCalledOnce();
});
it('does not attempt recovery offline', async () => {
  mocks.getSettings.mockResolvedValue({ syncEnabled: true, syncProvider: 'google' });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValueOnce(false);
  await auth.initializeAuth();
  expect(auth.getAuthState().status).toBe('required');
  expect(script()).toBeNull();
});
it.each([null, {}, { credential: 'malformed' }, 'bad-nonce', 'expired'])(
  'rejects malformed or uncorrelated response %j',
  async (value) => {
    await start();
    await receive(
      value === 'bad-nonce'
        ? { credential: credential({ nonce: 'other' }) }
        : value === 'expired'
          ? { credential: credential({ exp: 1 }) }
          : value
    );
    expect(auth.getAuthState()).toMatchObject({
      status: value === 'bad-nonce' ? 'connecting' : 'error',
      identity: null,
      enabled: false
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.setSyncEnabled).not.toHaveBeenCalled();
  }
);
it.each(['api', 'json', 'identity', 'storage'])(
  'refuses failed validation: %s',
  async (failure) => {
    await start();
    if (failure === 'api') mocks.fetch.mockResolvedValue({ ok: false, status: 503 });
    if (failure === 'json')
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => {
          throw Error();
        }
      });
    if (failure === 'identity')
      mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ accountId: 'bad' }) });
    if (failure === 'storage') mocks.setSyncEnabled.mockRejectedValueOnce(Error());
    await receive();
    expect(auth.getAuthState()).toMatchObject({ status: 'error', identity: null, enabled: false });
  }
);
it('bounds an unanswered prompt and rejects its late credential', async () => {
  await start();
  const late = credential();
  await vi.advanceTimersByTimeAsync(60001);
  expect(auth.getAuthState().status).toBe('error');
  await receive({ credential: late });
  expect(mocks.fetch).not.toHaveBeenCalled();
  await auth.connect();
  expect(mocks.initialize).toHaveBeenCalledTimes(2);
  await receive({ credential: late });
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(auth.getAuthState().status).toBe('connecting');
  await receive();
  expect(auth.getAuthState().status).toBe('connected');
});
it.each(['sdk', 'credential', 'identity', 'storage'])(
  'abandons a manual attempt when its last button unmounts during %s',
  async (stage) => {
    const deferred = Promise.withResolvers<unknown>();
    let pending: Promise<unknown>;
    const container = document.createElement('div');
    if (stage === 'sdk') {
      pending = auth.connect();
      await vi.waitFor(() => expect(script()).not.toBeNull());
    } else {
      await start();
      if (stage === 'identity') mocks.fetch.mockReturnValueOnce(deferred.promise);
      if (stage === 'storage') mocks.setSyncEnabled.mockReturnValueOnce(deferred.promise);
      pending = stage === 'credential' ? Promise.resolve() : receive();
      if (stage !== 'credential')
        await vi.waitFor(() =>
          expect(stage === 'identity' ? mocks.fetch : mocks.setSyncEnabled).toHaveBeenCalled()
        );
    }
    const cleanup = auth.renderGoogleButton(container);
    cleanup();
    await Promise.resolve();
    if (stage === 'sdk') {
      Object.assign(window, { google: { accounts: { id: mocks } } });
      script()!.dispatchEvent(new Event('load'));
    } else if (stage === 'credential') await receive();
    else deferred.resolve({ ok: true, json: async () => identity });
    await pending;
    expect(auth.getAuthState()).toMatchObject({
      status: 'disabled',
      enabled: false,
      identity: null
    });
    if (stage === 'storage') expect(mocks.setSyncEnabled).toHaveBeenLastCalledWith(false);
    else expect(mocks.setSyncEnabled).not.toHaveBeenCalledWith(true, 'google');
  }
);
it('bounds a blocked identity request and aborts it', async () => {
  await start();
  mocks.fetch.mockReturnValue(new Promise(() => {}));
  const response = receive();
  await vi.advanceTimersByTimeAsync(5001);
  await response;
  expect(auth.getAuthState().status).toBe('error');
  expect(mocks.fetch.mock.lastCall![1].signal.aborted).toBe(true);
});
it.each(['error', 'timeout'])('allows retry after SDK loading %s', async (failure) => {
  const pending = auth.connect();
  await vi.waitFor(() => expect(script()).not.toBeNull());
  if (failure === 'error') script()!.dispatchEvent(new Event('error'));
  else await vi.advanceTimersByTimeAsync(5001);
  await pending;
  expect(auth.getAuthState().status).toBe('error');
  await start();
  expect(mocks.initialize).toHaveBeenCalledOnce();
});
it.each(['sdk', 'identity', 'storage'])(
  'ignores responses after disconnect during %s',
  async (stage) => {
    const deferred = Promise.withResolvers<unknown>();
    let pending: Promise<unknown>;
    if (stage === 'sdk') {
      pending = auth.connect();
      await vi.waitFor(() => expect(script()).not.toBeNull());
    } else {
      await start();
      if (stage === 'identity') mocks.fetch.mockReturnValueOnce(deferred.promise);
      else mocks.setSyncEnabled.mockReturnValueOnce(deferred.promise);
      pending = receive();
      await vi.waitFor(() =>
        expect(stage === 'identity' ? mocks.fetch : mocks.setSyncEnabled).toHaveBeenCalled()
      );
    }
    const stopping = auth.disconnect();
    if (stage === 'sdk') {
      Object.assign(window, { google: { accounts: { id: mocks } } });
      script()!.dispatchEvent(new Event('load'));
    } else deferred.resolve({ ok: true, json: async () => identity });
    await pending;
    await stopping;
    expect(auth.getAuthState()).toMatchObject({
      status: 'disabled',
      enabled: false,
      identity: null
    });
  }
);
it('stays locally disconnected if Google logout control throws', async () => {
  await start();
  await receive();
  mocks.disableAutoSelect.mockImplementationOnce(() => {
    throw Error();
  });
  await auth.disconnect();
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', identity: null });
  expect(mocks.setSyncEnabled).toHaveBeenLastCalledWith(false);
});
it('cleans up delayed button rendering without cancelling the active attempt', async () => {
  const pending = auth.connect();
  await vi.waitFor(() => expect(script()).not.toBeNull());
  const old = document.createElement('div');
  const active = document.createElement('div');
  const cleanup = auth.renderGoogleButton(old);
  cleanup();
  auth.renderGoogleButton(active);
  Object.assign(window, { google: { accounts: { id: mocks } } });
  script()!.dispatchEvent(new Event('load'));
  await pending;
  await Promise.resolve();
  expect(mocks.renderButton).toHaveBeenCalledOnce();
  expect(mocks.renderButton.mock.lastCall![0]).toBe(active);
});

it('rejects a different bound account without publishing connected', async () => {
  mocks.changePersonalAccount.mockRejectedValue(
    Object.assign(new Error('account'), { code: 'account' })
  );
  await start();
  await receive();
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
  await start();
  await receive();
  expect(auth.getAuthState().status).toBe('connected');
  local.scope = { accountId: null, generation: 2 };
  local.listener!();
  expect(auth.getAuthState()).toMatchObject({ status: 'disabled', enabled: false, identity: null });
});
it('does not restore binding after a late identity response from an earlier generation', async () => {
  const response = Promise.withResolvers<unknown>();
  mocks.fetch.mockReturnValueOnce(response.promise);
  await start();
  const pending = receive();
  await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  local.scope = { accountId: null, generation: 2 };
  response.resolve({ ok: true, json: async () => identity });
  await pending;
  expect(mocks.changePersonalAccount).not.toHaveBeenCalled();
  expect(auth.getAuthState().identity).toBeNull();
});

it('blocks_disabled_expired_or_other_scope', async () => {
  await expect(
    auth.withSyncSession(
      {
        scope: { accountId: identity.accountId, generation: 0 },
        transferGeneration: 0,
        id: 'r',
        operationId: 'op',
        body: '{}'
      },
      async (session) => session.putRoster('r', '{}'),
      new AbortController().signal
    )
  ).rejects.toThrow();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
it('cancels_inflight_and_pending_commit_on_invalidation', async () => {
  await start();
  await receive();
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

it('reads_with_current_private_session_and_rejects_capability_mismatch', async () => {
  await start();
  await receive();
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
  await start();
  await receive();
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
    await vi.advanceTimersByTimeAsync(300001);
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
  await start();
  await receive();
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
  await start();
  await receive();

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

it('preservesOnlyAValidFinalTransferAcrossRepeatedPauseNotifications', async () => {
  await start();
  await receive();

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
});

it('warns when the final roster transfer is unconfirmed', async () => {
  await start();
  await receive();
  local.scope = { accountId: identity.accountId, generation: 1 };
  mocks.hasPendingCollectionTransfers.mockResolvedValue(false);
  mocks.pushQueuedRosters.mockResolvedValue({
    confirmed: 0,
    remaining: 1,
    blocked: 0,
    stop: 'deadline'
  });
  mocks.changePersonalAccount.mockImplementation(async (_account, _provider, _signal, callback) => {
    await callback({ scope: local.scope, transitionId: 't', signal: new AbortController().signal });
  });
  await auth.disconnect();
  expect(auth.getAuthState()).toMatchObject({
    enabled: false,
    identity: null,
    disconnectUnconfirmed: true
  });
});
