import type { FC, ReactNode } from 'react';
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback
} from 'react';
import { offlineStorage, type RosterEditorSnapshot } from '@/data/offline-storage';
import { useToast } from '@/contexts/toast/context';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateRoster } from '@/utils/refresh-user-data';
import { usePersonalSession } from '@/contexts/personal/context';
import {
  runPersonalTask,
  registerPersonalEditor,
  subscribeSyncState,
  isCurrentPersonalScope,
  getPersonalSession,
  PersonalSessionError
} from '@/data/personal-session';
import type { RosterAction, RosterContextValue } from './types';
import { rosterReducer } from './reducer';
import { initialState } from './constants';
import i18n from '@/i18n';
import { useTranslation } from 'react-i18next';

export const RosterContext = createContext<RosterContextValue | undefined>(undefined);

interface RosterProviderProps {
  children: ReactNode;
  rosterId?: string;
}

export const RosterProvider: FC<RosterProviderProps> = ({ children, rosterId }) => {
  useTranslation('rosters');
  const [state, setState] = useState(initialState);
  const { showToast } = useToast();
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { scope } = usePersonalSession();
  const latest = useRef(state);
  const editor = useRef<RosterEditorSnapshot>({ roster: null, revision: null });
  const deletedRemotely = useRef(false);
  const editVersion = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const enqueueSave = useCallback(
    (roster: typeof state) => {
      if (!scope) return;
      const previous = saveQueueRef.current;
      const pending = runPersonalTask(scope, async () => {
        await previous.catch(() => {});
        if (editor.current.roster?.id !== roster.id)
          editor.current = { roster: null, revision: null };
        await offlineStorage.saveRoster(roster, scope, editor.current);
      });
      saveQueueRef.current = pending;
      void pending.catch((error) => {
        console.error(`Failed to auto-save roster ${roster.id}:`, error);
        if (isCurrentPersonalScope(scope))
          showToast({
            type: 'error',
            title: i18n.t('rosters:notifications.saveFailed'),
            message: i18n.t('rosters:notifications.saveError')
          });
      });
    },
    [scope, showToast]
  );
  const dispatch = useCallback(
    (action: RosterAction) => {
      if (!scope || !isCurrentPersonalScope(scope) || getPersonalSession().status !== 'ready')
        throw new PersonalSessionError('transition');
      if (deletedRemotely.current && action.type !== 'CREATE_ROSTER')
        throw new PersonalSessionError('transition');
      deletedRemotely.current = false;
      editVersion.current++;
      latest.current = rosterReducer(latest.current, action);
      setState(latest.current);
      if (latest.current.id) enqueueSave(latest.current);
    },
    [scope, enqueueSave]
  );
  useEffect(() => {
    let failed = false;
    return registerPersonalEditor(async () => {
      // Retry a previously reported disk failure without losing the editor's content.
      if (failed && latest.current.id && scope) {
        saveQueueRef.current = offlineStorage.saveRoster(latest.current, scope, editor.current);
      }
      try {
        await saveQueueRef.current;
      } catch (error) {
        failed = true;
        throw error;
      }
    });
  }, [scope]);

  useEffect(() => {
    let active = true;
    let request = 0;
    deletedRemotely.current = false;
    const load = (remote: boolean) => {
      const currentRequest = ++request;
      const version = editVersion.current;
      if (!rosterId || !scope) return;
      void runPersonalTask(scope, async () => {
        await saveQueueRef.current;
        const snapshot = await offlineStorage.getRosterEditorSnapshot(rosterId, scope);
        const stored = snapshot.roster;
        const roster = stored
          ? await hydrateRoster(stored, { getDatasheet, getFactionManifest })
          : null;
        if (
          !active ||
          currentRequest !== request ||
          version !== editVersion.current ||
          !isCurrentPersonalScope(scope)
        )
          return;
        editor.current = snapshot;
        if (roster) {
          latest.current = rosterReducer(initialState, { type: 'SET_ROSTER', payload: roster });
          deletedRemotely.current = false;
          setState(latest.current);
        } else if (remote) {
          deletedRemotely.current = true;
          latest.current = initialState;
          setState(initialState);
        }
      }).catch((err) => console.error('Failed to load roster:', err));
    };
    load(false);
    const unsubscribe = subscribeSyncState(() => load(true));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [rosterId, getDatasheet, getFactionManifest, scope]);

  const actions = useMemo<Omit<RosterContextValue, 'state'>>(
    () => ({
      flushRoster: () => saveQueueRef.current,
      createRoster: (payload) => {
        const id = crypto.randomUUID();
        dispatch({ type: 'CREATE_ROSTER', payload: { ...payload, id } });
        return id;
      },
      updateRosterDetails: (payload) => dispatch({ type: 'UPDATE_DETAILS', payload }),
      setRoster: (payload) => dispatch({ type: 'SET_ROSTER', payload }),
      addUnit: (datasheet, modelCost) =>
        dispatch({ type: 'ADD_UNIT', payload: { datasheet, modelCost } }),
      duplicateUnit: (unit) => dispatch({ type: 'DUPLICATE_UNIT', payload: { unit } }),
      removeUnit: (rosterUnitId) => dispatch({ type: 'REMOVE_UNIT', payload: { rosterUnitId } }),
      updateUnitWargear: (rosterUnitId, wargear) =>
        dispatch({ type: 'UPDATE_UNIT_WARGEAR', payload: { rosterUnitId, wargear } }),
      updateUnitWargearAbilities: (rosterUnitId, abilities) =>
        dispatch({ type: 'UPDATE_UNIT_WARGEAR_ABILITIES', payload: { rosterUnitId, abilities } }),
      updateUnitModelCost: (rosterUnitId, modelCost) =>
        dispatch({ type: 'UPDATE_UNIT_MODEL_COST', payload: { rosterUnitId, modelCost } }),
      applyEnhancement: (enhancement, targetUnitId) =>
        dispatch({ type: 'APPLY_ENHANCEMENT', payload: { enhancement, targetUnitId } }),
      removeEnhancement: (enhancementId) =>
        dispatch({ type: 'REMOVE_ENHANCEMENT', payload: { enhancementId } }),
      setWarlord: (unitId) => dispatch({ type: 'SET_WARLORD', payload: { unitId } })
    }),
    [dispatch]
  );

  return <RosterContext.Provider value={{ state, ...actions }}>{children}</RosterContext.Provider>;
};

export const useRoster = (): RosterContextValue => {
  const context = useContext(RosterContext);
  if (!context) {
    throw new Error('useRoster must be used within a RosterProvider');
  }
  return context;
};
