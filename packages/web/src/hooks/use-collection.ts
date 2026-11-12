import { usePersonalSession } from '@/contexts/personal/context';
import { runPersonalTask, isCurrentPersonalScope } from '@/data/personal-session';
import { useCallback } from 'react';
import type { depot } from '@depot/core';
import { offlineStorage } from '@/data/offline-storage';
import { calculateCollectionPoints } from '@depot/core/utils/collection';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateCollection } from '@/utils/refresh-user-data';
import useAsync from './use-async';

export const useCollection = (collectionId?: string) => {
  const { scope } = usePersonalSession();
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { data, setData, loading, error } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const stored = collectionId ? await offlineStorage.getCollection(collectionId) : null;
        return stored ? hydrateCollection(stored, { getDatasheet, getFactionManifest }) : null;
      }),
    [collectionId, getDatasheet, getFactionManifest, scope]
  );

  const save = useCallback(
    (updated: depot.Collection) =>
      runPersonalTask(scope!, async () => {
        const withPoints = {
          ...updated,
          dataVersion: updated.dataVersion ?? null,
          points: { current: calculateCollectionPoints(updated) }
        };
        await offlineStorage.saveCollection(withPoints, scope!);
        if (isCurrentPersonalScope(scope!)) setData(withPoints);
      }),
    [setData, scope]
  );

  return { collection: data ?? null, loading, error, save };
};

export default useCollection;
