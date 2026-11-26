import { PersonalProvider, PersonalBoundary } from './personal/context';
import type { FC, ReactNode } from 'react';
import { useEffect } from 'react';
import { FactionsProvider } from './factions/context';
import { SettingsProvider } from './settings/context';
import { AuthProvider } from './auth/context';
import { ToastProvider } from './toast/context';
import { startRosterSync } from '@/data/sync/roster-sync-engine';

function RosterSync() {
  useEffect(() => startRosterSync(() => null), []);
  return null;
}

/** Factions + Settings + Toast. Roster is mounted separately (it needs Toast). */
export const AppProvider: FC<{ children: ReactNode }> = ({ children }) => (
  <FactionsProvider>
    <SettingsProvider>
      <PersonalProvider>
        <AuthProvider>
          <RosterSync />
          <PersonalBoundary>
            <ToastProvider>{children}</ToastProvider>
          </PersonalBoundary>
        </AuthProvider>
      </PersonalProvider>
    </SettingsProvider>
  </FactionsProvider>
);

export default AppProvider;
