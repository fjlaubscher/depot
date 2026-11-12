import { usePersonalSession } from '@/contexts/personal/context';
import { runPersonalTask } from '@/data/personal-session';
import type { depot } from '@depot/core';

import { offlineStorage } from '@/data/offline-storage';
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
  const { data, loading, error, refresh } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const stored = await offlineStorage.getCollections();
        return Promise.all(
          stored.map((collection) =>
            hydrateCollection(collection, { getDatasheet, getFactionManifest })
          )
        );
      }),
    [getDatasheet, getFactionManifest, scope]
  );
  return { collections: data ?? [], loading, error, refresh };
};

export default useCollections;
