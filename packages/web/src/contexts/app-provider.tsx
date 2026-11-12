import { PersonalProvider, PersonalBoundary } from './personal/context';
import type { FC, ReactNode } from 'react';
import { FactionsProvider } from './factions/context';
import { SettingsProvider } from './settings/context';
import { AuthProvider } from './auth/context';
import { ToastProvider } from './toast/context';

/** Factions + Settings + Toast. Roster is mounted separately (it needs Toast). */
export const AppProvider: FC<{ children: ReactNode }> = ({ children }) => (
  <FactionsProvider>
    <SettingsProvider>
      <PersonalProvider>
        <AuthProvider>
          <PersonalBoundary>
            <ToastProvider>{children}</ToastProvider>
          </PersonalBoundary>
        </AuthProvider>
      </PersonalProvider>
    </SettingsProvider>
  </FactionsProvider>
);

export default AppProvider;
