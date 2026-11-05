import type { FC, ReactNode } from 'react';
import { FactionsProvider } from './factions/context';
import { SettingsProvider } from './settings/context';
import { AuthProvider } from './auth/context';
import { ToastProvider } from './toast/context';

/** Factions + Settings + Toast. Roster is mounted separately (it needs Toast). */
export const AppProvider: FC<{ children: ReactNode }> = ({ children }) => (
  <FactionsProvider>
    <SettingsProvider>
      <AuthProvider>
        <ToastProvider>{children}</ToastProvider>
      </AuthProvider>
    </SettingsProvider>
  </FactionsProvider>
);

export default AppProvider;
