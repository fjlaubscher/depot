import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Loader } from '@/components/ui';
import {
  getPersonalSession,
  subscribePersonalSession,
  initializePersonalSession
} from '@/data/personal-session';

export const usePersonalSession = () =>
  useSyncExternalStore(subscribePersonalSession, getPersonalSession);
export function PersonalProvider({ children }: { children: ReactNode }) {
  const session = usePersonalSession();
  const { t } = useTranslation('settings');
  const initialize = () => {
    void initializePersonalSession().catch(() => {});
  };
  useEffect(initialize, []);
  if (!session.scope && session.status !== 'error') return <Loader />;
  return (
    <>
      {session.status === 'error' && (
        <div role="alert">
          <p>{t('sync.loadError')}</p>
          <Button onClick={initialize}>{t('sync.retry')}</Button>
        </div>
      )}
      {session.scope && children}
    </>
  );
}

export function PersonalBoundary({ children }: { children: ReactNode }) {
  const { scope, status } = usePersonalSession();
  const location = useLocation();
  const navigate = useNavigate();
  const previous = useRef(scope?.generation);
  useEffect(() => {
    if (previous.current === scope?.generation) return;
    previous.current = scope?.generation;
    // Drop detail editors whenever their generation changes, including history restores.
    if (/^\/(rosters|collections)\/.+/.test(location.pathname))
      navigate('/' + location.pathname.split('/')[1], { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope?.generation]);
  return (
    <div
      inert={status !== 'ready'}
      key={location.pathname === '/settings' ? 'settings' : scope?.generation}
    >
      {children}
    </div>
  );
}
