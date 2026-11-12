import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';

import { AppProvider } from './contexts/app-provider';
import { RosterProvider } from './contexts/roster/context';
import { ErrorBoundary } from './components/shared';
import { Loader, ToastContainer } from './components/ui';
import Routes from './routes';
import { getRouterBasePath } from './utils/paths';
import { initPwaInstall } from './hooks/use-pwa-install';

import './styles/main.css';
import { initializeAuth, isAuthCallback } from './auth';
import './i18n';

if (isAuthCallback()) await initializeAuth().catch(() => {});
void import('./sentry');

initPwaInstall();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <BrowserRouter basename={getRouterBasePath()}>
      <AppProvider>
        <RosterProvider>
          <React.Suspense fallback={<Loader />}>
            <ErrorBoundary>
              <Routes />
            </ErrorBoundary>
            <ToastContainer />
          </React.Suspense>
        </RosterProvider>
      </AppProvider>
    </BrowserRouter>
  </React.StrictMode>
);
