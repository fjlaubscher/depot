import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Loader } from '@/components/ui';
import { offlineStorage, samePersonalScope, type PersonalScope } from '@/data/offline-storage';
import {
  getPersonalSession,
  subscribeSyncState,
  subscribePersonalSession,
  initializePersonalSession
} from '@/data/personal-session';

const ReconciledScope = createContext<PersonalScope | null>(null);
const useSession = () => useSyncExternalStore(subscribePersonalSession, getPersonalSession);

export function usePersonalSession() {
  const session = useSession();
  const reconciled = useContext(ReconciledScope);
  return {
    ...session,
    canEditDocuments:
      session.status === 'ready' &&
      (!session.scope?.accountId || (!!reconciled && samePersonalScope(reconciled, session.scope)))
  };
}

export function DocumentEditingPaused() {
  const { t } = useTranslation('settings');
  return (
    <Alert variant="info" title={t('reconciliation.editingTitle')}>
      {t('reconciliation.editingPaused')}
    </Alert>
  );
}

export function PersonalProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const scope = session.scope;
  const [reconciled, setReconciled] = useState<PersonalScope | null>(null);
  useEffect(() => {
    if (!scope?.accountId || session.status !== 'ready') return;
    let read = 0;
    const refresh = () => {
      const current = ++read;
      void offlineStorage.getReconciliationPhase(scope).then(
        (phase) => {
          if (current === read) setReconciled(phase === 'complete' ? scope : null);
        },
        () => {
          if (current === read) setReconciled(null);
        }
      );
    };
    const unsubscribe = subscribeSyncState(refresh);
    refresh();
    return () => {
      read++;
      unsubscribe();
    };
  }, [scope, session.status]);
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
      {session.scope && (
        <ReconciledScope.Provider value={reconciled}>{children}</ReconciledScope.Provider>
      )}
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
