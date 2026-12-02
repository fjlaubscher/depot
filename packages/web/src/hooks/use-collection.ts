import { usePersonalSession } from '@/contexts/personal/context';
import {
  runPersonalTask,
  isCurrentPersonalScope,
  subscribeSyncState
} from '@/data/personal-session';
import { useCallback, useEffect } from 'react';
import type { depot } from '@depot/core';
import { offlineStorage, samePersonalScope } from '@/data/offline-storage';
import { calculateCollectionPoints } from '@depot/core/utils/collection';
import { useFactionsContext } from '@/contexts/factions/context';
import { hydrateCollection } from '@/utils/refresh-user-data';
import useAsync from './use-async';

export const useCollection = (collectionId?: string) => {
  const { scope } = usePersonalSession();
  const { getDatasheet, getFactionManifest } = useFactionsContext();
  const { data, loading, error, refreshSilently } = useAsync(
    () =>
      runPersonalTask(scope!, async () => {
        const stored = collectionId ? await offlineStorage.getCollection(collectionId) : null;
        const collection = stored
          ? await hydrateCollection(stored, { getDatasheet, getFactionManifest })
          : null;
        return { collection, stored, scope: scope!, collectionId };
      }),
    [collectionId, getDatasheet, getFactionManifest, scope]
  );

  useEffect(
    () =>
      subscribeSyncState((reason) => {
        if (reason === 'collection-refresh' && scope && isCurrentPersonalScope(scope))
          void refreshSilently();
      }),
    [refreshSilently, scope]
  );

  const current =
    data && scope && samePersonalScope(data.scope, scope) && data.collectionId === collectionId
      ? data
      : null;
  const save = useCallback(
    (updated: depot.Collection) =>
      runPersonalTask(scope!, async () => {
        const withPoints = {
          ...updated,
          dataVersion: updated.dataVersion ?? null,
          points: { current: calculateCollectionPoints(updated) }
        };
        if (!current?.stored || updated.id !== current.stored.id)
          throw new Error('Obsolete collection editor');
        await offlineStorage.saveCollection(withPoints, scope!, current.stored);
      }),
    [current, scope]
  );

  return { collection: current?.collection ?? null, loading, error, save };
};

export default useCollection;
