import { offlineStorage, type PersonalScope } from '../offline-storage';
import { readCollectionPage, readRemoteCollection } from './collection-read';
import { receiveCycle, type RosterPullSummary } from './roster-pull';
import type { SyncCycleAuthorization } from './types';

export function pullCollectionsInCycle(
  cycle: SyncCycleAuthorization,
  reconciledScope: PersonalScope | null,
  signal: AbortSignal,
  advance?: () => void
): Promise<RosterPullSummary> {
  return receiveCycle(
    {
      kind: 'collection',
      readPage: readCollectionPage,
      readDocument: readRemoteCollection,
      getRecord: (id, scope) => offlineStorage.getCollectionTransfer(id, scope),
      receive: (state, etag, cycle, signal) =>
        offlineStorage.receiveRemoteCollection(
          state,
          cycle,
          signal ?? cycle.signal,
          etag ?? undefined
        )
    },
    cycle,
    reconciledScope,
    advance,
    signal
  );
}
