import { initializePersonalSession } from '@/data/personal-session';
import * as keycloak from './keycloak';
import * as google from './google';
import { buildAbsoluteUrl } from '@/utils/paths';
export type { AuthState, AuthStatus } from './keycloak';

const configured = import.meta.env.VITE_SYNC_AUTH_PROVIDER;
export const authProvider =
  configured === 'google' || configured === 'keycloak' ? configured : null;
const client = authProvider === 'google' ? google : keycloak;
export const { getAuthState, subscribeAuth, connect, disable, disconnect, withSyncSession } =
  client;
export const isAuthCallback = keycloak.isAuthCallback;
export async function initializeAuth(): Promise<void> {
  await initializePersonalSession();
  if (isAuthCallback() && authProvider !== 'keycloak') {
    history.replaceState(history.state, '', buildAbsoluteUrl('/settings'));
    return;
  }
  if (authProvider) await client.initializeAuth();
}
