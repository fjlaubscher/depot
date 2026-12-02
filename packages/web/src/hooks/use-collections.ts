import { usePersonalSession } from '@/contexts/personal/context';
import { useEffect } from 'react';
import {
  runPersonalTask,
  isCurrentPersonalScope,
  subscribeSyncState
} from '@/data/personal-session';
import type { depot } from '@depot/core';

import { offlineStorage, samePersonalScope } from '@/data/offline-storage';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateCollection } from '@/utils/refresh-user-data';
import useAsync from './use-async';

export const useCollections = (): {
  collections: depot.Collection[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} => {
  const { scope } = usePersonalSession();
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { data, loading, error, refresh, refreshSilently } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const stored = await offlineStorage.getCollections();
        const collections = await Promise.all(
          stored.map((collection) =>
            hydrateCollection(collection, { getDatasheet, getFactionManifest })
          )
        );
        return { collections, scope: scope! };
      }),
    [getDatasheet, getFactionManifest, scope]
  );
  useEffect(
    () =>
      subscribeSyncState((reason) => {
        if (reason === 'collection-refresh' && scope && isCurrentPersonalScope(scope))
          void refreshSilently();
      }),
    [refreshSilently, scope]
  );

  const collections = data && scope && samePersonalScope(data.scope, scope) ? data.collections : [];
  return { collections, loading, error, refresh };
};

export default useCollections;
