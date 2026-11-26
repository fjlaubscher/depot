import { usePersonalSession } from '@/contexts/personal/context';
import { useCallback, useEffect } from 'react';
import {
  runPersonalTask,
  drainPersonalEditors,
  isCurrentPersonalScope,
  subscribeSyncState
} from '@/data/personal-session';
import type {
  RosterConflictSnapshot,
  RosterConflictChoice,
  RosterConflictResolution
} from '@/data/sync/types';
import type { depot, RosterRemoteState } from '@depot/core';
import { offlineStorage } from '@/data/offline-storage';
import { createRosterDuplicate } from '@depot/core/utils/roster';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateRoster } from '@/utils/refresh-user-data';
import useAsync from './use-async';
import { useTranslation } from 'react-i18next';

interface UseRosters {
  rosters: depot.Roster[];
  conflicts: Array<{ id: string; document: RosterRemoteState }>;
  loading: boolean;
  error: string | null;
  deleteRoster: (rosterId: string) => Promise<void>;
  duplicateRoster: (roster: depot.Roster, dataVersion?: string | null) => Promise<depot.Roster>;
  getConflict: (id: string) => Promise<RosterConflictSnapshot | null>;
  resolveConflict: (
    snapshot: RosterConflictSnapshot,
    choice: RosterConflictChoice
  ) => Promise<RosterConflictResolution>;
  refresh: () => Promise<void>;
}

function useRosters(): UseRosters {
  const { scope } = usePersonalSession();
  const { t } = useTranslation('rosters');
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { data, loading, error, refresh } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const [stored, conflicts] = await Promise.all([
          offlineStorage.getAllRosters(),
          scope?.accountId ? offlineStorage.getRosterConflicts(scope) : Promise.resolve([])
        ]);
        const rosters = await Promise.all(
          stored.map((roster) => hydrateRoster(roster, { getDatasheet, getFactionManifest }))
        );
        return { rosters, conflicts, scope };
      }),
    [getDatasheet, getFactionManifest, scope]
  );

  useEffect(
    () =>
      subscribeSyncState(() => {
        void refresh();
      }),
    [refresh]
  );

  const deleteRoster = (rosterId: string) =>
    runPersonalTask(scope!, async () => {
      await offlineStorage.deleteRoster(rosterId, scope!);
      if (isCurrentPersonalScope(scope!)) await refresh();
    });

  const duplicateRoster = (roster: depot.Roster, dataVersion?: string | null) =>
    runPersonalTask(scope!, async () => {
      const duplicatedRoster = createRosterDuplicate(roster, {
        dataVersion,
        name: t('copyName', { name: roster.name })
      });
      await offlineStorage.saveRoster(duplicatedRoster, scope!);
      await refresh();
      return duplicatedRoster;
    });

  const getConflict = useCallback(
    (id: string) => runPersonalTask(scope!, () => offlineStorage.getRosterConflict(id, scope!)),
    [scope]
  );

  const resolveConflict = useCallback(
    async (snapshot: RosterConflictSnapshot, choice: RosterConflictChoice) => {
      await drainPersonalEditors();
      return runPersonalTask(scope!, async () => {
        const result = await offlineStorage.resolveRosterConflict(snapshot, choice);
        if (result.kind === 'resolved' && isCurrentPersonalScope(scope!)) await refresh();
        return result;
      });
    },
    [scope, refresh]
  );

  return {
    rosters: data?.rosters ?? [],
    conflicts: data && data.scope === scope ? data.conflicts : [],
    loading,
    error,
    deleteRoster,
    duplicateRoster,
    getConflict,
    resolveConflict,
    refresh
  };
}

export default useRosters;
