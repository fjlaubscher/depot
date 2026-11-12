import { usePersonalSession } from '@/contexts/personal/context';
import { runPersonalTask, isCurrentPersonalScope } from '@/data/personal-session';
import type { depot } from '@depot/core';
import { offlineStorage } from '@/data/offline-storage';
import { createRosterDuplicate } from '@depot/core/utils/roster';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateRoster } from '@/utils/refresh-user-data';
import useAsync from './use-async';
import { useTranslation } from 'react-i18next';

interface UseRosters {
  rosters: depot.Roster[];
  loading: boolean;
  error: string | null;
  deleteRoster: (rosterId: string) => Promise<void>;
  duplicateRoster: (roster: depot.Roster, dataVersion?: string | null) => Promise<depot.Roster>;
  refresh: () => Promise<void>;
}

function useRosters(): UseRosters {
  const { scope } = usePersonalSession();
  const { t } = useTranslation('rosters');
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { data, loading, error, refresh } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const stored = await offlineStorage.getAllRosters();
        return Promise.all(
          stored.map((roster) => hydrateRoster(roster, { getDatasheet, getFactionManifest }))
        );
      }),
    [getDatasheet, getFactionManifest, scope]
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

  return {
    rosters: data ?? [],
    loading,
    error,
    deleteRoster,
    duplicateRoster,
    refresh
  };
}

export default useRosters;
