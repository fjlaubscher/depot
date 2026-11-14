import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => {
  const client = () => ({
    getAuthState: vi.fn(),
    subscribeAuth: vi.fn(),
    initializeAuth: vi.fn(),
    connect: vi.fn(),
    disable: vi.fn(),
    withSyncSession: vi.fn(),
    disconnect: vi.fn()
  });
  return { keycloak: { ...client(), isAuthCallback: vi.fn() }, google: client() };
});
vi.mock('./keycloak', () => mocks.keycloak);
vi.mock('./google', () => mocks.google);
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  history.replaceState(null, '', '/settings');
});
afterEach(() => vi.unstubAllEnvs());
it.each(['google', 'keycloak'] as const)('delegates only to %s', async (provider) => {
  vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', provider);
  const auth = await import('./index');
  const other = provider === 'google' ? 'keycloak' : 'google';
  expect(auth.authProvider).toBe(provider);
  await auth.initializeAuth();
  await auth.connect();
  auth.getAuthState();
  expect(mocks[provider].initializeAuth).toHaveBeenCalledOnce();
  expect(mocks[provider].connect).toHaveBeenCalledOnce();
  expect(mocks[other].initializeAuth).not.toHaveBeenCalled();
  expect(mocks[other].connect).not.toHaveBeenCalled();
});
it.each([undefined, '', 'invalid'])(
  'does not initialize either provider for %s',
  async (provider) => {
    vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', provider);
    const auth = await import('./index');
    expect(auth.authProvider).toBeNull();
    await auth.initializeAuth();
    expect(mocks.keycloak.initializeAuth).not.toHaveBeenCalled();
    expect(mocks.google.initializeAuth).not.toHaveBeenCalled();
  }
);
it.each(['google', undefined])(
  'cleans stale callback without SDK when provider is %s',
  async (provider) => {
    vi.stubEnv('VITE_SYNC_AUTH_PROVIDER', provider);
    history.replaceState(null, '', '/auth/callback#code=old&state=old');
    mocks.keycloak.isAuthCallback.mockReturnValue(true);
    const auth = await import('./index');
    await auth.initializeAuth();
    expect(location.pathname + location.hash).toBe('/settings');
    expect(mocks.keycloak.initializeAuth).not.toHaveBeenCalled();
    expect(mocks.google.initializeAuth).not.toHaveBeenCalled();
  }
);
