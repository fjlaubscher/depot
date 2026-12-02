import { notifySyncState, isDisconnectPermitValid } from './personal-session';
import { classifyInitialDocument, sameInitialValue } from './sync/initial-document';
import {
  parseCollectionBackupDocument,
  parseCollectionRemoteState,
  parseCollectionWriteRequest,
  toSyncStoredCollection,
  parseRosterBackupDocument,
  toSyncStoredRoster,
  parseRosterWriteRequest,
  parseRosterRemoteState,
  parseSyncEtag,
  classifyRosterReception
} from '@depot/core/utils/sync';
import {
  SyncTransferError,
  type SyncReadAuthorization,
  type SyncCycleAuthorization,
  type DisconnectPermit,
  type SyncTransferRecord,
  type RosterSyncRecord,
  type RosterSyncProgress,
  type RosterConflictSnapshot,
  type RosterConflictChoice,
  type RosterConflictResolution,
  type RosterReceptionResult,
  type RosterSyncChange,
  type RosterTransferSettlement,
  type CollectionTransferRecord,
  type CollectionSyncChange,
  type CollectionConflictSnapshot,
  type CollectionTransferAttempt,
  type CollectionTransferSettlement,
  type SyncAvailability,
  type SyncTransferAttempt,
  type ReconciliationPhase,
  type ReconciliationDocumentKey,
  type InitialInventoryProgress,
  type InitialReconciliation,
  type InitialDocument,
  type InitialLocalState,
  type InitialConflict
} from './sync/types';
import type {
  depot,
  SyncStoredRoster,
  RosterBackupDocument,
  RosterRemoteState,
  CollectionBackupDocument,
  CollectionRemoteState
} from '@depot/core';
import { mergeSettingsWithDefaults } from '@/constants/settings';
import { normalizeDatasheetWargear } from '@depot/core/utils/wargear';
import { normalizeUnit } from '@/contexts/roster/reducer';
import { toStoredCollection, toStoredRoster } from '@depot/core/utils/saved';
import { copyStoredRosterForConflict, getRosterDetachments } from '@depot/core/utils/roster';
import type { CachedFaction } from '@/types/offline';

// Database configuration constants
const DB_CONFIG = {
  NAME: 'depot-offline',
  VERSION: 15
} as const;

const STORES = {
  FACTION_INDEX: 'factionIndex',
  FACTION_MANIFESTS: 'factionManifests',
  DATASHEETS: 'datasheets',
  SETTINGS: 'settings',
  USER_DATA: 'userData',
  ROSTERS: 'rosters',
  PERSONAL_STATE: 'personalState',
  SYNC_CONTROL: 'syncControl',
  SYNC_CYCLES: 'syncCycles',
  ROSTER_SYNC: 'rosterSync',
  COLLECTION_TRANSFERS: 'collectionTransfers',
  COLLECTIONS: 'collections'
} as const;

const initialStores = {
  roster: [STORES.ROSTERS, STORES.ROSTER_SYNC],
  collection: [STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS]
} as const;
type InitialTracking = (RosterSyncRecord | CollectionTransferRecord) & {
  deletion?: { revision: string; updatedAt: string | null };
};
const parseInitialWrite = (kind: ReconciliationDocumentKey['kind'], body: string) =>
  kind === 'roster'
    ? parseRosterWriteRequest(JSON.parse(body))
    : parseCollectionWriteRequest(JSON.parse(body));
const initialBase = ({ remote, etag }: Pick<InitialDocument, 'remote' | 'etag'>) => ({
  revision: remote.revision,
  pending: null,
  queued: null,
  blocked: false,
  rejection: null,
  ...(remote.revision && etag ? { remote: { revision: remote.revision, etag } } : {}),
  ...(remote.revision && remote.kind === 'marker'
    ? { deletion: { revision: remote.revision, updatedAt: remote.updatedAt } }
    : {})
});
const absentInitial = { remote: { kind: 'absent' as const, revision: null }, etag: null };

const KEYS = {
  SETTINGS: 'settings',
  DATA_VERSION: 'data-version',
  BOOKMARKS: 'bookmarks'
} as const;

export type PersonalScope = Readonly<{ accountId: string | null; generation: number }>;
export type PersonalState = PersonalScope & { transitionId: string | null };
const rosterCycles = new WeakMap<SyncCycleAuthorization, { disconnect?: DisconnectPermit }>();
const initialPersonalState: PersonalState = { accountId: null, generation: 0, transitionId: null };
const reconciliationKey = (scope: PersonalScope) => [
  'initial-reconciliation',
  scope.accountId!,
  scope.generation
];
const initialDocumentPrefix = (scope: PersonalScope, kind?: 'roster' | 'collection') => [
  'initial-reconciliation-document',
  scope.accountId!,
  scope.generation,
  ...(kind ? [kind] : [])
];
const initialDocumentKey = (scope: PersonalScope, { kind, id }: ReconciliationDocumentKey) => [
  ...initialDocumentPrefix(scope, kind),
  id
];
const initialInventoryProgress: InitialInventoryProgress = {
  cursor: null,
  visited: [],
  done: false
};
const prefixRange = (prefix: IDBValidKey[]) => IDBKeyRange.bound(prefix, [...prefix, []]);
const rosterProgressKey = (scope: PersonalScope, kind: 'roster' | 'collection' = 'roster') => [
  `${kind}-progress`,
  scope.accountId!,
  scope.generation
];
const initialRosterProgress: RosterSyncProgress = {
  cursor: null,
  visitedCursors: [],
  lastExchangeAt: null,
  lastCycle: null
};
export const samePersonalScope = (a: PersonalScope, b: PersonalScope) =>
  a.accountId === b.accountId && a.generation === b.generation;

const stampTimestamps = <T extends { createdAt?: string; updatedAt?: string }>(
  entity: T
): T & { createdAt: string; updatedAt: string } => {
  const now = new Date().toISOString();
  return {
    ...entity,
    createdAt: entity.createdAt ?? now,
    updatedAt: now
  };
};

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise<T>((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

const normalizeRoster = (roster: depot.Roster): depot.Roster => {
  const factionSlug = roster.factionSlug ?? roster.faction?.slug ?? roster.factionId;

  return {
    ...roster,
    dataVersion: roster.dataVersion ?? null,
    factionSlug,
    faction: roster.faction
      ? { ...roster.faction, slug: roster.faction.slug ?? factionSlug }
      : roster.faction,
    warlordUnitId: roster.warlordUnitId ?? null,
    units: roster.units.map(normalizeUnit)
  };
};

// Queue the saved shape without protocol validation: oversized local work must survive.
const queuedRoster = (roster: depot.StoredRoster): SyncStoredRoster => {
  const {
    faction: _faction,
    detachment: _detachment,
    ...stored
  } = toStoredRoster({ ...roster, detachments: getRosterDetachments(roster) } as depot.Roster);
  return stored;
};

const normalizeCollection = (collection: depot.Collection): depot.Collection => {
  const factionSlug = collection.factionSlug ?? collection.faction?.slug ?? collection.factionId;

  return {
    ...collection,
    dataVersion: collection.dataVersion ?? null,
    factionSlug,
    faction: collection.faction
      ? { ...collection.faction, slug: collection.faction.slug ?? factionSlug }
      : collection.faction,
    items: collection.items.map(normalizeUnit),
    points: {
      current:
        collection.points?.current ??
        collection.items.reduce(
          (total, item) => total + (parseInt(item.modelCost.cost, 10) || 0),
          0
        )
    }
  };
};

// Database connection with proper error handling
export type RosterEditorSnapshot = {
  roster: depot.StoredRoster | null;
  revision: string | null;
  reconciliationPending?: true;
};

class OfflineStorage {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private async getDB(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_CONFIG.NAME, DB_CONFIG.VERSION);

        let failed = false;
        const fail = (error: unknown) => {
          failed = true;
          this.dbPromise = null;
          reject(error);
        };
        request.onerror = () => fail(request.error);
        request.onblocked = () => fail(new Error('Close other Muster tabs and retry'));
        request.onsuccess = () => {
          if (failed) {
            request.result.close();
            return;
          }
          request.result.onversionchange = () => {
            request.result.close();
            this.dbPromise = null;
          };
          resolve(request.result);
        };

        request.onupgradeneeded = (event) => {
          const db = request.result;
          const upgradeTransaction = request.transaction;
          if (!db.objectStoreNames.contains(STORES.COLLECTION_TRANSFERS))
            db.createObjectStore(STORES.COLLECTION_TRANSFERS);
          db.createObjectStore(STORES.ROSTER_SYNC);
          if (db.objectStoreNames.contains('manualBackups') && upgradeTransaction) {
            const tx = upgradeTransaction;
            const owner = tx.objectStore(STORES.PERSONAL_STATE).get('current');
            owner.onsuccess = () => {
              const cursor = tx.objectStore('manualBackups').openCursor();
              cursor.onsuccess = () => {
                try {
                  const entry = cursor.result;
                  if (!entry) {
                    db.deleteObjectStore('manualBackups');
                    return;
                  }
                  const key = entry.key as [string, number, string];
                  const record: RosterSyncRecord = {
                    ...entry.value,
                    queued: null,
                    rejection: null
                  };
                  const copy = () => {
                    tx.objectStore(STORES.ROSTER_SYNC).put(record, entry.key);
                    entry.continue();
                  };
                  if (owner.result?.accountId === key[0] && owner.result?.generation === key[1]) {
                    const roster = tx.objectStore(STORES.ROSTERS).get(key[2]);
                    roster.onsuccess = () => {
                      try {
                        record.queued = roster.result
                          ? { kind: 'upsert', roster: queuedRoster(roster.result) }
                          : { kind: 'delete', updatedAt: null };
                        copy();
                      } catch {
                        tx.abort();
                      }
                    };
                  } else copy();
                } catch {
                  tx.abort();
                }
              };
            };
          }
          if (event.oldVersion >= 13) return;
          for (const name of [STORES.SYNC_CONTROL, STORES.SYNC_CYCLES, STORES.ROSTER_SYNC]) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          }

          // Create or reset faction index store
          if (db.objectStoreNames.contains(STORES.FACTION_INDEX)) {
            db.deleteObjectStore(STORES.FACTION_INDEX);
          }
          db.createObjectStore(STORES.FACTION_INDEX, { keyPath: 'slug' });

          // Create or reset faction manifests store keyed by slug
          if (!db.objectStoreNames.contains(STORES.FACTION_MANIFESTS)) {
            db.createObjectStore(STORES.FACTION_MANIFESTS);
          } else {
            upgradeTransaction?.objectStore(STORES.FACTION_MANIFESTS).clear();
          }

          // Create or reset datasheets store keyed by datasheet id
          if (!db.objectStoreNames.contains(STORES.DATASHEETS)) {
            db.createObjectStore(STORES.DATASHEETS);
          } else {
            upgradeTransaction?.objectStore(STORES.DATASHEETS).clear();
          }

          // Drop legacy factions store when upgrading
          if (db.objectStoreNames.contains('factions')) {
            db.deleteObjectStore('factions');
          }

          // Create settings store (preserve existing data)
          if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
            db.createObjectStore(STORES.SETTINGS);
          }

          // Preserve bookmarks while invalidating the public catalog version.
          if (!db.objectStoreNames.contains(STORES.USER_DATA)) {
            db.createObjectStore(STORES.USER_DATA);
          } else {
            upgradeTransaction?.objectStore(STORES.USER_DATA).delete(KEYS.DATA_VERSION);
          }

          if (!db.objectStoreNames.contains(STORES.PERSONAL_STATE)) {
            db.createObjectStore(STORES.PERSONAL_STATE);
          }

          // Saves survive upgrades: they hold ids and selections, and load
          // rehydrates them against whatever catalog is cached.
          if (!db.objectStoreNames.contains(STORES.ROSTERS)) {
            db.createObjectStore(STORES.ROSTERS, { keyPath: 'id' });
          }

          if (!db.objectStoreNames.contains(STORES.COLLECTIONS)) {
            db.createObjectStore(STORES.COLLECTIONS, { keyPath: 'id' });
          }
        };
      });
    }

    return this.dbPromise.catch((error) => {
      this.dbPromise = null;
      throw error;
    });
  }

  private async store(
    storeName: (typeof STORES)[keyof typeof STORES],
    mode: IDBTransactionMode = 'readonly'
  ): Promise<IDBObjectStore> {
    const db = await this.getDB();
    return db.transaction([storeName], mode).objectStore(storeName);
  }

  async getPersonalState(): Promise<PersonalState> {
    const store = await this.store(STORES.PERSONAL_STATE);
    return (await req(store.get('current'))) ?? { ...initialPersonalState };
  }

  async getReconciliationPhase(scope: PersonalScope): Promise<ReconciliationPhase | null> {
    if (!scope.accountId) return null;
    const store = await this.store(STORES.SYNC_CONTROL);
    return (await req(store.get(reconciliationKey(scope))))?.phase ?? 'inventory';
  }

  private async requireDocumentEditing(tx: IDBTransaction, scope: PersonalScope): Promise<void> {
    if (!scope.accountId) return;
    const state = await req(tx.objectStore(STORES.SYNC_CONTROL).get(reconciliationKey(scope)));
    if (state?.phase !== 'complete') throw new SyncTransferError('disabled');
  }

  private async personalTransaction<T>(
    stores: string[],
    work: (
      transaction: IDBTransaction,
      state: PersonalState,
      done: (value: T) => void
    ) => void | Promise<void>
  ): Promise<T> {
    const db = await this.getDB();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction([STORES.PERSONAL_STATE, ...stores], 'readwrite');
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () =>
        reject(failure ?? tx.error ?? new Error('Personal transaction aborted'));
      const read = tx.objectStore(STORES.PERSONAL_STATE).get('current');
      read.onsuccess = () => {
        try {
          Promise.resolve(
            work(tx, read.result ?? { ...initialPersonalState }, (value) => {
              result = value;
            })
          ).catch((error) => {
            failure = error;
            tx.abort();
          });
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  }

  async beginPersonalTransition(expected: PersonalScope, transitionId: string): Promise<void> {
    return this.personalTransaction([], (tx, state) => {
      if (!samePersonalScope(state, expected) || state.transitionId)
        throw new Error('Obsolete personal scope');
      tx.objectStore(STORES.PERSONAL_STATE).put({ ...state, transitionId }, 'current');
    });
  }

  async finishPersonalTransition(
    expected: PersonalScope,
    transitionId: string,
    accountId: string | null,
    provider?: depot.Settings['syncProvider']
  ): Promise<PersonalScope> {
    return this.personalTransaction<PersonalScope>(
      [STORES.SETTINGS, STORES.SYNC_CONTROL, STORES.ROSTER_SYNC, STORES.COLLECTION_TRANSFERS],
      (tx, state, done) => {
        if (!samePersonalScope(state, expected) || state.transitionId !== transitionId)
          throw new Error('Obsolete personal transition');
        if (state.accountId && accountId && state.accountId !== accountId)
          throw new Error('Sign out before using another account');
        if (accountId && !provider) throw new Error('Missing provider');
        const scope = {
          accountId,
          generation: state.generation + Number(accountId !== state.accountId)
        };
        const settings = tx.objectStore(STORES.SETTINGS);
        const read = settings.get(KEYS.SETTINGS);
        read.onsuccess = () => {
          if (state.accountId !== accountId || !!read.result?.syncEnabled !== (accountId !== null))
            this.bumpTransferGeneration(tx);
          if (state.accountId && state.accountId !== accountId) {
            const sync = tx.objectStore(STORES.SYNC_CONTROL);
            sync.delete(reconciliationKey(state));
            sync.delete(prefixRange(initialDocumentPrefix(state)));
            sync.delete(rosterProgressKey(state));
            sync.delete(rosterProgressKey(state, 'collection'));
          }
          if (state.accountId && state.accountId !== accountId)
            tx.objectStore(STORES.ROSTER_SYNC).delete(
              IDBKeyRange.bound(
                [state.accountId, state.generation, ''],
                [state.accountId, state.generation, '\uffff']
              )
            );
          if (state.accountId && state.accountId !== accountId)
            tx.objectStore(STORES.COLLECTION_TRANSFERS).delete(
              IDBKeyRange.bound(
                [state.accountId, state.generation, ''],
                [state.accountId, state.generation, '\uffff']
              )
            );
          if (accountId && state.accountId !== accountId)
            tx.objectStore(STORES.SYNC_CONTROL).put(
              { phase: 'inventory' },
              reconciliationKey(scope)
            );
          settings.put(
            mergeSettingsWithDefaults({
              ...read.result,
              syncEnabled: accountId !== null,
              ...(provider ? { syncProvider: provider } : {})
            }),
            KEYS.SETTINGS
          );
          tx.objectStore(STORES.PERSONAL_STATE).put({ ...scope, transitionId: null }, 'current');
          done(scope);
        };
      }
    ).then((scope) => {
      notifySyncState();
      return scope;
    });
  }

  async cancelPersonalTransition(transitionId: string): Promise<void> {
    return this.personalTransaction([], (tx, state) => {
      if (state.transitionId === transitionId)
        tx.objectStore(STORES.PERSONAL_STATE).put({ ...state, transitionId: null }, 'current');
    });
  }

  private writePersonal<T>(
    store: string,
    expected: PersonalScope,
    work: (store: IDBObjectStore, done: (value: T) => void) => void
  ): Promise<T> {
    return this.personalTransaction([store], (tx, state, done) => {
      if (!samePersonalScope(state, expected)) throw new Error('Obsolete personal scope');
      work(tx.objectStore(store), done);
    });
  }

  private bumpTransferGeneration(tx: IDBTransaction): void {
    const store = tx.objectStore(STORES.SYNC_CONTROL);
    const read = store.get('current');
    read.onsuccess = () =>
      store.put({ transferGeneration: (read.result?.transferGeneration ?? 0) + 1 }, 'current');
  }

  private async syncTransaction<T>(
    expected: PersonalScope,
    work: (tx: IDBTransaction, transferGeneration: number) => Promise<T>,
    signal?: AbortSignal,
    additionalStores: string[] = [],
    disconnect?: DisconnectPermit,
    requireEnabled = true
  ): Promise<T> {
    signal?.throwIfAborted();
    try {
      const db = await this.getDB();
      signal?.throwIfAborted();
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(
          [
            STORES.PERSONAL_STATE,
            STORES.SETTINGS,
            STORES.SYNC_CONTROL,
            STORES.SYNC_CYCLES,
            STORES.ROSTER_SYNC,
            ...additionalStores
          ],
          'readwrite'
        );
        let result: T;
        let failure: unknown;
        const abort = () => {
          try {
            tx.abort();
          } catch {
            /* A committed transaction stays committed. */
          }
        };
        const cleanup = () => signal?.removeEventListener('abort', abort);
        tx.oncomplete = () => {
          cleanup();
          resolve(result);
        };
        tx.onerror = tx.onabort = () => {
          cleanup();
          reject(failure ?? new SyncTransferError('storage'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        void (async () => {
          const [state, settings, control] = await Promise.all([
            req(tx.objectStore(STORES.PERSONAL_STATE).get('current')),
            req(tx.objectStore(STORES.SETTINGS).get(KEYS.SETTINGS)),
            req(tx.objectStore(STORES.SYNC_CONTROL).get('current'))
          ]);
          if (
            !expected.accountId ||
            !state ||
            (state.transitionId &&
              (!disconnect ||
                !isDisconnectPermitValid(disconnect, expected, state.transitionId))) ||
            (disconnect && !isDisconnectPermitValid(disconnect, expected, state.transitionId)) ||
            !samePersonalScope(state, expected)
          )
            throw new SyncTransferError('scope');
          if (requireEnabled && !settings?.syncEnabled) throw new SyncTransferError('disabled');
          result = await work(tx, control?.transferGeneration ?? 0);
        })().catch((error) => {
          failure = error;
          abort();
        });
      });
    } catch (error) {
      throw error instanceof SyncTransferError ? error : new SyncTransferError('storage');
    }
  }

  private initialTransaction<T>(
    cycle: SyncCycleAuthorization,
    signal: AbortSignal,
    work: (store: IDBObjectStore, state: InitialReconciliation, tx: IDBTransaction) => Promise<T>,
    additionalStores: string[] = []
  ): Promise<T> {
    if (this.checkRosterSyncCycle(cycle, cycle.scope)) throw new SyncTransferError('scope');
    return this.syncTransaction(
      cycle.scope,
      async (tx, generation) => {
        this.checkRosterSyncCycle(cycle, cycle.scope, generation);
        const store = tx.objectStore(STORES.SYNC_CONTROL);
        const state: InitialReconciliation = (await req(
          store.get(reconciliationKey(cycle.scope))
        )) ?? { phase: 'inventory' };
        return work(store, state, tx);
      },
      AbortSignal.any([signal, cycle.signal]),
      additionalStores
    );
  }

  getInitialInventory(
    cycle: SyncCycleAuthorization,
    kind: ReconciliationDocumentKey['kind'],
    signal: AbortSignal
  ) {
    return this.initialTransaction(
      cycle,
      signal,
      async (_store, state) => state.inventory?.[kind] ?? initialInventoryProgress
    );
  }

  getInitialDocument(
    cycle: SyncCycleAuthorization,
    key: ReconciliationDocumentKey,
    signal: AbortSignal
  ) {
    return this.initialTransaction(
      cycle,
      signal,
      (store) =>
        req(store.get(initialDocumentKey(cycle.scope, key))) as Promise<InitialDocument | undefined>
    );
  }

  saveInitialDocument(
    cycle: SyncCycleAuthorization,
    document: InitialDocument,
    signal: AbortSignal
  ) {
    return this.initialTransaction(cycle, signal, async (store, state) => {
      if (state.phase !== 'inventory') throw new SyncTransferError('scope');
      store.put(document, initialDocumentKey(cycle.scope, document));
    });
  }

  resetInitialInventory(
    cycle: SyncCycleAuthorization,
    kind: ReconciliationDocumentKey['kind'],
    signal: AbortSignal
  ) {
    return this.initialTransaction(cycle, signal, async (store, state) => {
      if (state.phase !== 'inventory') throw new SyncTransferError('scope');
      store.delete(prefixRange(initialDocumentPrefix(cycle.scope, kind)));
      store.put(
        {
          ...state,
          inventory: { ...state.inventory, [kind]: initialInventoryProgress }
        },
        reconciliationKey(cycle.scope)
      );
    });
  }

  advanceInitialInventory(
    cycle: SyncCycleAuthorization,
    kind: ReconciliationDocumentKey['kind'],
    progress: InitialInventoryProgress,
    signal: AbortSignal
  ) {
    return this.initialTransaction(
      cycle,
      signal,
      async (store, state, tx) => {
        if (state.phase !== 'inventory') throw new SyncTransferError('scope');
        const inventory = { ...state.inventory, [kind]: progress };
        const phase = inventory.roster?.done && inventory.collection?.done ? 'apply' : 'inventory';
        if (phase === 'apply') {
          for (const type of ['roster', 'collection'] as const) {
            const [documents, tracking] = initialStores[type];
            const [local, tracked, remote] = await Promise.all([
              req(tx.objectStore(documents).getAllKeys()),
              req(
                tx
                  .objectStore(tracking)
                  .getAllKeys(prefixRange([cycle.scope.accountId!, cycle.scope.generation]))
              ),
              req(store.getAllKeys(prefixRange(initialDocumentPrefix(cycle.scope, type))))
            ]);
            const listed = new Set(remote.map((key) => (key as IDBValidKey[])[4]));
            for (const id of new Set([
              ...local,
              ...tracked.map((key) => (key as IDBValidKey[])[2])
            ])) {
              if (typeof id !== 'string' || listed.has(id)) continue;
              const key = { kind: type, id };
              store.put({ ...key, ...absentInitial }, initialDocumentKey(cycle.scope, key));
            }
          }
        }
        store.put({ phase, inventory }, reconciliationKey(cycle.scope));
      },
      [STORES.ROSTERS, STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS]
    );
  }

  private initialEntries(store: IDBObjectStore, scope: PersonalScope): Promise<InitialDocument[]> {
    return req(store.getAll(prefixRange(initialDocumentPrefix(scope))));
  }

  listInitialDocuments(cycle: SyncCycleAuthorization, signal: AbortSignal) {
    return this.initialTransaction(cycle, signal, (store) =>
      this.initialEntries(store, cycle.scope)
    );
  }

  async getInitialWork(scope: PersonalScope): Promise<{ runnable: boolean; conflicts: number }> {
    if (!scope.accountId) return { runnable: false, conflicts: 0 };
    return this.syncTransaction(
      scope,
      async (tx) => {
        const store = tx.objectStore(STORES.SYNC_CONTROL);
        const state: InitialReconciliation | undefined = await req(
          store.get(reconciliationKey(scope))
        );
        if (state?.phase !== 'apply')
          return { runnable: state?.phase !== 'complete', conflicts: 0 };
        const entries = await this.initialEntries(store, scope);
        return {
          runnable:
            entries.every(({ done }) => done) ||
            entries.some(({ done, conflict, choice }) => !done && (!conflict || !!choice)),
          conflicts: entries.filter(({ done, conflict, choice }) => !done && conflict && !choice)
            .length
        };
      },
      undefined,
      [],
      undefined,
      false
    );
  }

  async getInitialConflicts(scope: PersonalScope): Promise<InitialConflict[]> {
    if (!scope.accountId) return [];
    return this.syncTransaction(
      scope,
      async (tx) => {
        const entries = await this.initialEntries(tx.objectStore(STORES.SYNC_CONTROL), scope);
        return entries.flatMap(({ kind, id, conflict, remote, choice, done }) =>
          conflict && !choice && !done ? [{ scope, key: { kind, id }, ...conflict, remote }] : []
        );
      },
      undefined,
      [],
      undefined,
      false
    );
  }

  private async initialLocal(
    tx: IDBTransaction,
    scope: PersonalScope,
    key: ReconciliationDocumentKey
  ) {
    const [documents, tracking] = initialStores[key.kind].map((store) => tx.objectStore(store));
    const trackingKey = [scope.accountId!, scope.generation, key.id];
    const [document, record] = await Promise.all([
      req(documents.get(key.id)) as Promise<
        depot.StoredRoster | depot.StoredCollection | undefined
      >,
      req(tracking.get(trackingKey)) as Promise<InitialTracking | undefined>
    ]);
    let local: InitialLocalState = { kind: 'absent' };
    if (document) {
      local =
        'units' in document
          ? { kind: 'document', roster: toSyncStoredRoster(document) }
          : { kind: 'document', collection: toSyncStoredCollection(document) };
    } else if (record?.queued?.kind === 'delete') {
      local = { kind: 'marker', updatedAt: record.queued.updatedAt };
    } else if (record?.pending) {
      const request = parseInitialWrite(key.kind, record.pending.body);
      if ('deleted' in request) local = { kind: 'marker', updatedAt: request.updatedAt };
      else if (record.revision)
        local = { kind: 'marker', updatedAt: record.deletion?.updatedAt ?? null };
    } else if (record?.revision) {
      local = { kind: 'marker', updatedAt: record.deletion?.updatedAt ?? null };
    }
    return { documents, tracking, trackingKey, record, local };
  }

  async chooseInitialVersion(
    snapshot: InitialConflict,
    choice: 'local' | 'server'
  ): Promise<'saved' | 'stale'> {
    const { scope, key } = snapshot;
    const result = await this.personalTransaction<'saved' | 'stale'>(
      [STORES.SYNC_CONTROL, ...initialStores[key.kind]],
      async (tx, state, done) => {
        if (state.transitionId || !scope.accountId || !samePersonalScope(state, scope))
          return done('stale');
        const store = tx.objectStore(STORES.SYNC_CONTROL);
        const id = initialDocumentKey(scope, key);
        const entry: InitialDocument | undefined = await req(store.get(id));
        if (
          !entry?.conflict ||
          entry.done ||
          entry.choice ||
          entry.conflict.version !== snapshot.version ||
          !sameInitialValue(entry.conflict.local, snapshot.local) ||
          !sameInitialValue(entry.remote, snapshot.remote)
        )
          return done('stale');
        const { local } = await this.initialLocal(tx, scope, key);
        if (!sameInitialValue(local, snapshot.local)) return done('stale');
        store.put({ ...entry, choice }, id);
        done('saved');
      }
    );
    if (result === 'saved') notifySyncState('local-work', scope);
    return result;
  }

  reconcileInitialDocument(
    cycle: SyncCycleAuthorization,
    expected: InitialDocument,
    fresh: Pick<InitialDocument, 'remote' | 'etag'>,
    signal: AbortSignal
  ) {
    const { scope } = cycle;
    return this.initialTransaction(
      cycle,
      signal,
      async (store, state, tx) => {
        if (state.phase !== 'apply') throw new SyncTransferError('scope');
        const key = initialDocumentKey(scope, expected);
        const entry: InitialDocument | undefined = await req(store.get(key));
        if (
          !entry ||
          entry.done ||
          entry.choice !== expected.choice ||
          entry.conflict?.version !== expected.conflict?.version
        )
          return 'deferred';
        const { documents, tracking, trackingKey, record, local } = await this.initialLocal(
          tx,
          scope,
          entry
        );
        const { remote, etag } = fresh;
        const freshEntry = { kind: entry.kind, id: entry.id, remote, etag };
        if (record?.rejection || (entry.write && record?.refused)) return 'refused';

        if (record?.pending) {
          const request = parseInitialWrite(entry.kind, record.pending.body);
          if (remote.revision === request.expectedRevision) {
            tracking.put({ ...record, blocked: false, conflict: undefined }, trackingKey);
            store.put(
              {
                ...entry,
                write:
                  entry.write?.kind === 'upload'
                    ? entry.write
                    : { kind: 'replay', operationId: record.pending.operationId }
              },
              key
            );
            return 'write';
          }
          if (remote.revision === record.pending.operationId) {
            const sent: InitialLocalState =
              'deleted' in request
                ? { kind: 'marker', updatedAt: request.updatedAt }
                : 'roster' in request
                  ? { kind: 'document', roster: request.roster }
                  : { kind: 'document', collection: request.collection };
            const { revision: _revision, ...content } = remote;
            if (!sameInitialValue(sent, content)) return 'refused';
            if (entry.write?.kind === 'upload') {
              tracking.put(initialBase(fresh), trackingKey);
              store.put({ ...freshEntry, done: true }, key);
              return 'done';
            }
          }
          // A newer local change survives clarification of the frozen attempt.
          const queued =
            local.kind === 'marker'
              ? ({ kind: 'delete', updatedAt: local.updatedAt } as const)
              : record.queued;
          tracking.put({ ...initialBase(fresh), queued }, trackingKey);
        }

        const choice =
          entry.conflict &&
          sameInitialValue(entry.remote, remote) &&
          sameInitialValue(entry.conflict.local, local)
            ? entry.choice
            : undefined;
        const action = classifyInitialDocument(local, remote);
        if (action === 'choice' && !choice) {
          store.put({ ...freshEntry, conflict: { local, version: crypto.randomUUID() } }, key);
          return 'choice';
        }

        const base = initialBase(fresh);
        if (action === 'upload' || (action === 'choice' && choice === 'local')) {
          const queued =
            local.kind === 'marker'
              ? ({ kind: 'delete', updatedAt: local.updatedAt } as const)
              : 'roster' in local
                ? ({ kind: 'upsert', roster: local.roster } as const)
                : 'collection' in local
                  ? ({ kind: 'upsert', collection: local.collection } as const)
                  : null;
          if (!queued) throw new SyncTransferError('storage');
          tracking.put({ ...base, queued }, trackingKey);
          store.put(
            {
              ...freshEntry,
              ...(choice ? { conflict: entry.conflict, choice } : {}),
              write: { kind: 'upload' }
            },
            key
          );
          return 'write';
        }
        const applied = action === 'download' || (action === 'choice' && choice === 'server');
        if (applied) {
          if ('roster' in remote) documents.put(remote.roster);
          else if ('collection' in remote) documents.put(remote.collection);
          else if (remote.kind === 'marker') documents.delete(entry.id);
        }
        if (action === 'ignore') tracking.delete(trackingKey);
        else tracking.put(base, trackingKey);
        store.put({ ...freshEntry, done: true }, key);
        return applied ? 'applied' : 'done';
      },
      initialStores[expected.kind].filter((name) => name !== STORES.ROSTER_SYNC)
    );
  }

  completeInitialReconciliation(cycle: SyncCycleAuthorization, signal: AbortSignal) {
    return this.initialTransaction(cycle, signal, async (store, state, tx) => {
      if (state.phase !== 'apply') throw new SyncTransferError('scope');
      const entries = await this.initialEntries(store, cycle.scope);
      if (entries.some(({ done }) => !done)) return false;
      for (const kind of ['roster', 'collection'] as const)
        await this.patchRosterProgress(
          tx, cycle, cycle.transferGeneration, { lastCycle: 'incomplete' }, kind
        );
      store.put({ phase: 'complete' }, reconciliationKey(cycle.scope));
      store.delete(prefixRange(initialDocumentPrefix(cycle.scope)));
      return true;
    });
  }

  listAuthorizedInitialWrites(
    scope: PersonalScope,
    signal: AbortSignal,
    permit?: DisconnectPermit
  ) {
    return this.syncTransaction(
      scope,
      async (tx) => {
        const store = tx.objectStore(STORES.SYNC_CONTROL);
        const entries = await this.initialEntries(store, scope);
        const rosters: string[] = [];
        const collections: string[] = [];
        for (const entry of entries) {
          if (!entry.write || entry.done) continue;
          const record: InitialTracking | undefined = await req(
            tx
              .objectStore(initialStores[entry.kind][1])
              .get([scope.accountId!, scope.generation, entry.id])
          );
          if (
            !record ||
            record.blocked ||
            record.refused ||
            record.rejection ||
            !this.initialWriteAllowed(entry, record)
          )
            continue;
          (entry.kind === 'roster' ? rosters : collections).push(entry.id);
        }
        return { rosters, collections };
      },
      signal,
      [STORES.COLLECTION_TRANSFERS],
      permit,
      false
    );
  }

  private initialWriteAllowed(entry: InitialDocument | undefined, record: InitialTracking) {
    if (entry?.done) return false;
    if (entry?.write?.kind === 'upload') return !!(record.pending || record.queued);
    return (
      entry?.write?.kind === 'replay' && record.pending?.operationId === entry.write.operationId
    );
  }

  private async requireInitialWrite(
    tx: IDBTransaction,
    scope: PersonalScope,
    key: ReconciliationDocumentKey,
    record: InitialTracking,
    cycle?: SyncCycleAuthorization
  ) {
    const store = tx.objectStore(STORES.SYNC_CONTROL);
    if ((await req(store.get(reconciliationKey(scope))))?.phase === 'complete') return;
    const entry: InitialDocument | undefined = await req(store.get(initialDocumentKey(scope, key)));
    if (!cycle || !this.initialWriteAllowed(entry, record))
      throw new SyncTransferError('stale_base');
  }

  private async confirmInitialWrite(
    tx: IDBTransaction,
    scope: PersonalScope,
    key: ReconciliationDocumentKey
  ) {
    const store = tx.objectStore(STORES.SYNC_CONTROL);
    const id = initialDocumentKey(scope, key);
    const entry: InitialDocument | undefined = await req(store.get(id));
    if (entry?.write?.kind === 'upload') store.put({ ...entry, write: undefined, done: true }, id);
  }

  async applyRemoteRoster(
    document: RosterBackupDocument,
    authorization: SyncReadAuthorization,
    signal: AbortSignal
  ): Promise<'added' | 'already_present'> {
    signal.throwIfAborted();
    const validated = parseRosterBackupDocument(document);
    return this.syncTransaction<'added' | 'already_present'>(
      authorization.scope,
      async (tx, generation) => {
        if (authorization.kind !== 'read' || generation !== authorization.transferGeneration)
          throw new SyncTransferError('scope');
        await this.requireDocumentEditing(tx, authorization.scope);
        const rosters = tx.objectStore(STORES.ROSTERS);
        if (await req(rosters.get(validated.roster.id))) return 'already_present';
        const backups = tx.objectStore(STORES.ROSTER_SYNC);
        const key = [
          authorization.scope.accountId!,
          authorization.scope.generation,
          validated.roster.id
        ];
        const current: RosterSyncRecord | undefined = await req(backups.get(key));
        if (
          current &&
          (current.pending || current.queued || current.blocked || current.revision !== null)
        )
          throw new SyncTransferError('conflict');
        rosters.add(validated.roster);
        backups.put(
          {
            revision: validated.revision,
            pending: null,
            blocked: false,
            queued: null,
            rejection: null
          },
          key
        );
        return 'added';
      },
      signal,
      [STORES.ROSTERS]
    ).then((result) => {
      notifySyncState();
      return result;
    });
  }

  async receiveRemoteRoster(
    document: RosterRemoteState,
    etag: string | null,
    cycle: SyncCycleAuthorization,
    signal = cycle.signal
  ): Promise<RosterReceptionResult> {
    const validated = parseRosterRemoteState(document);
    if (etag !== null) parseSyncEtag(etag);
    if (this.checkRosterSyncCycle(cycle, cycle.scope)) throw new SyncTransferError('scope');
    const id = 'roster' in validated ? validated.roster.id : validated.id;
    return this.syncTransaction<RosterReceptionResult>(
      cycle.scope,
      async (tx, generation) => {
        this.checkRosterSyncCycle(cycle, cycle.scope, generation);
        await this.requireDocumentEditing(tx, cycle.scope);
        const rosters = tx.objectStore(STORES.ROSTERS);
        const store = tx.objectStore(STORES.ROSTER_SYNC);
        const key = [cycle.scope.accountId!, cycle.scope.generation, id];
        const local = await req(rosters.get(id));
        const current: RosterSyncRecord = (await req(store.get(key))) ?? {
          revision: null,
          pending: null,
          queued: null,
          blocked: false,
          rejection: null
        };
        let decision: RosterReceptionResult;
        if (current.pending) {
          const request = parseRosterWriteRequest(JSON.parse(current.pending.body));
          if (validated.revision === current.pending.operationId) {
            const sent = parseRosterRemoteState({
              schemaVersion: 1,
              kind: 'roster',
              edition: 'wh40k11ed',
              revision: request.operationId,
              ...('roster' in request
                ? { roster: request.roster }
                : { id: request.id, deleted: true, updatedAt: request.updatedAt })
            });
            if (JSON.stringify(sent) === JSON.stringify(validated)) {
              current.revision = validated.revision;
              current.pending = null;
              await this.patchRosterProgress(tx, cycle, generation, { lastExchangeAt: Date.now() });
              // An earlier blocking anomaly still requires explicit resolution.
              decision = current.blocked || current.rejection ? 'conflict' : 'unchanged';
            } else {
              current.rejection = 'operation_reused';
              decision = 'conflict';
            }
          } else if (validated.revision !== request.expectedRevision) {
            if (current.blocked && !current.rejection) {
              current.queued ??=
                'roster' in request
                  ? { kind: 'upsert', roster: request.roster }
                  : { kind: 'delete', updatedAt: request.updatedAt };
              current.pending = null;
            }
            decision = 'conflict';
          } else {
            decision = current.blocked || current.rejection ? 'conflict' : 'uncertain';
          }
        } else {
          const classified = classifyRosterReception({
            localExists: !!local,
            baseRevision: current.revision,
            remoteRevision: validated.revision,
            dirty: !!(current.queued || current.rejection),
            blocked: current.blocked
          });
          decision = classified === 'apply' ? 'applied' : classified;
        }
        if (decision === 'applied') {
          if ('roster' in validated) rosters.put(validated.roster);
          else rosters.delete(id);
          current.revision = validated.revision;
        }
        if (current.revision === validated.revision) {
          if ('roster' in validated) delete current.deletion;
          else current.deletion = { revision: validated.revision, updatedAt: validated.updatedAt };
        }
        if (decision === 'conflict' || decision === 'unbased') {
          current.blocked = true;
          current.conflict = validated;
        }
        if (etag === null) delete current.remote;
        else current.remote = { etag, revision: validated.revision };
        store.put(current, key);
        return decision;
      },
      signal,
      [STORES.ROSTERS]
    ).then((result) => {
      notifySyncState();
      return result;
    });
  }

  async getRosterConflict(
    id: string,
    expected: PersonalScope
  ): Promise<RosterConflictSnapshot | null> {
    return this.personalTransaction(
      [STORES.ROSTERS, STORES.ROSTER_SYNC],
      async (tx, state, done) => {
        if (!expected.accountId || !samePersonalScope(state, expected) || state.transitionId)
          throw new Error('Obsolete personal scope');
        const [local, record] = await Promise.all([
          req(tx.objectStore(STORES.ROSTERS).get(id)),
          req(tx.objectStore(STORES.ROSTER_SYNC).get([expected.accountId, expected.generation, id]))
        ]);
        done(record?.conflict ? { scope: expected, id, local: local ?? null, record } : null);
      }
    );
  }

  async resolveRosterConflict(
    snapshot: RosterConflictSnapshot,
    choice: RosterConflictChoice
  ): Promise<RosterConflictResolution> {
    const result = await this.personalTransaction<RosterConflictResolution>(
      [STORES.ROSTERS, STORES.ROSTER_SYNC, STORES.SYNC_CONTROL],
      async (tx, state, done) => {
        const { scope, id } = snapshot;
        if (!scope.accountId || !samePersonalScope(state, scope) || state.transitionId)
          throw new Error('Obsolete personal scope');
        await this.requireDocumentEditing(tx, state);
        const rosters = tx.objectStore(STORES.ROSTERS);
        const tracking = tx.objectStore(STORES.ROSTER_SYNC);
        const key = [scope.accountId, scope.generation, id];
        const [local, current] = await Promise.all([req(rosters.get(id)), req(tracking.get(key))]);
        if (
          !current?.conflict ||
          JSON.stringify(local ?? null) !== JSON.stringify(snapshot.local) ||
          JSON.stringify(current) !== JSON.stringify(snapshot.record)
        ) {
          done({ kind: 'stale' });
          return;
        }
        if (current.rejection) {
          done({ kind: 'anomaly' });
          return;
        }
        if (current.pending) {
          done({ kind: 'clarification_required' });
          return;
        }
        if (choice.kind === 'both' && !local) {
          done({ kind: 'stale' });
          return;
        }
        const remote = current.conflict as RosterRemoteState;
        const record: RosterSyncRecord = {
          revision: remote.revision,
          pending: null,
          queued: null,
          blocked: false,
          rejection: null,
          ...(!('roster' in remote)
            ? { deletion: { revision: remote.revision, updatedAt: remote.updatedAt } }
            : {}),
          ...(current.remote?.revision === remote.revision ? { remote: current.remote } : {})
        };
        let copyId: string | null = null;
        if (choice.kind === 'local') {
          record.queued = local
            ? { kind: 'upsert', roster: queuedRoster(local) }
            : {
                kind: 'delete',
                updatedAt:
                  current.queued?.kind === 'delete'
                    ? current.queued.updatedAt
                    : (current.deletion?.updatedAt ?? null)
              };
        } else {
          if (choice.kind === 'both') {
            const copy = copyStoredRosterForConflict(
              local,
              choice.copyName,
              new Date().toISOString()
            );
            copyId = copy.id;
            rosters.add(copy);
            tracking.add(
              {
                revision: null,
                pending: null,
                blocked: false,
                rejection: null,
                queued: { kind: 'upsert', roster: queuedRoster(copy) }
              },
              [scope.accountId, scope.generation, copy.id]
            );
          }
          if ('roster' in remote) rosters.put(remote.roster);
          else rosters.delete(id);
        }
        tracking.put(record, key);
        done({ kind: 'resolved', copyId, queued: choice.kind !== 'server' });
      }
    );
    if (result.kind === 'resolved')
      notifySyncState(result.queued ? 'local-work' : 'refresh', snapshot.scope);
    return result;
  }

  async getRosterConflicts(
    expected: PersonalScope
  ): Promise<Array<{ id: string; document: RosterRemoteState }>> {
    return this.syncTransaction(
      expected,
      async (tx) =>
        new Promise((resolve, reject) => {
          const conflicts: Array<{ id: string; document: RosterRemoteState }> = [];
          const cursor = tx.objectStore(STORES.ROSTER_SYNC).openCursor();
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) {
              resolve(conflicts);
              return;
            }
            const [account, generation, id] = row.key as [string, number, string];
            const record = row.value as RosterSyncRecord;
            if (
              account === expected.accountId &&
              generation === expected.generation &&
              record.conflict
            )
              conflicts.push({ id, document: record.conflict });
            row.continue();
          };
        }),
      undefined,
      [],
      undefined,
      false
    );
  }

  async applyRemoteCollection(
    document: CollectionBackupDocument,
    authorization: SyncReadAuthorization,
    signal: AbortSignal
  ): Promise<'added' | 'already_present'> {
    signal.throwIfAborted();
    const validated = parseCollectionBackupDocument(document);
    return this.syncTransaction<'added' | 'already_present'>(
      authorization.scope,
      async (tx, generation) => {
        if (authorization.kind !== 'read' || generation !== authorization.transferGeneration)
          throw new SyncTransferError('scope');
        await this.requireDocumentEditing(tx, authorization.scope);
        const collections = tx.objectStore(STORES.COLLECTIONS);
        if (await req(collections.get(validated.collection.id))) return 'already_present';
        const backups = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [
          authorization.scope.accountId!,
          authorization.scope.generation,
          validated.collection.id
        ];
        const current: SyncTransferRecord | undefined = await req(backups.get(key));
        if (current && (current.pending || current.blocked || current.revision !== null))
          throw new SyncTransferError('conflict');
        collections.add(validated.collection);
        backups.put({ revision: validated.revision, pending: null, blocked: false }, key);
        return 'added';
      },
      signal,
      [STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS]
    ).then((result) => {
      if (result === 'added') notifySyncState('collection-refresh', authorization.scope);
      return result;
    });
  }

  async receiveRemoteCollection(
    state: CollectionRemoteState,
    cycle: SyncCycleAuthorization,
    signal: AbortSignal,
    etag?: string
  ): Promise<RosterReceptionResult> {
    const remote = parseCollectionRemoteState(state);
    if (etag !== undefined) parseSyncEtag(etag);
    if (this.checkRosterSyncCycle(cycle, cycle.scope)) throw new SyncTransferError('scope');
    const id = 'collection' in remote ? remote.collection.id : remote.id;
    const result = await this.syncTransaction<RosterReceptionResult>(
      cycle.scope,
      async (tx, generation) => {
        this.checkRosterSyncCycle(cycle, cycle.scope, generation);
        await this.requireDocumentEditing(tx, cycle.scope);
        const collections = tx.objectStore(STORES.COLLECTIONS);
        const store = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [cycle.scope.accountId!, cycle.scope.generation, id];
        const [local, record] = await Promise.all([req(collections.get(id)), req(store.get(key))]);
        const current: CollectionTransferRecord = record ?? {
          revision: null,
          pending: null,
          blocked: false
        };
        let decision: RosterReceptionResult;
        if (current.pending) {
          const request = parseCollectionWriteRequest(JSON.parse(current.pending.body));
          decision =
            remote.revision === request.expectedRevision ||
            remote.revision === current.pending.operationId
              ? 'uncertain'
              : 'conflict';
        } else {
          const classified = classifyRosterReception({
            localExists: !!local,
            baseRevision: current.revision,
            remoteRevision: remote.revision,
            dirty: !!(current.queued || current.rejection),
            blocked: current.blocked
          });
          decision = classified === 'apply' ? 'applied' : classified;
        }
        if (decision === 'applied') {
          if ('collection' in remote) {
            collections.put(remote.collection);
            delete current.deletion;
          } else {
            collections.delete(id);
            current.deletion = { revision: remote.revision, updatedAt: remote.updatedAt };
          }
          current.revision = remote.revision;
        }
        if (decision === 'conflict' || decision === 'unbased') {
          current.blocked = true;
          current.conflict = remote;
        }
        if (etag === undefined) delete current.remote;
        else current.remote = { etag, revision: remote.revision };
        store.put(current, key);
        await this.patchRosterProgress(tx, cycle, generation, { lastExchangeAt: Date.now() });
        return decision;
      },
      AbortSignal.any([signal, cycle.signal]),
      [STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS]
    );
    notifySyncState(result === 'applied' ? 'collection-refresh' : 'refresh', cycle.scope);
    return result;
  }

  async getCollectionConflicts(scope: PersonalScope): Promise<CollectionConflictSnapshot[]> {
    if (!scope.accountId) return [];
    return this.syncTransaction(
      scope,
      async (tx) => {
        const store = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const collections = tx.objectStore(STORES.COLLECTIONS);
        const range = IDBKeyRange.bound(
          [scope.accountId!, scope.generation, ''],
          [scope.accountId!, scope.generation, '\uffff']
        );
        const records = (await req(store.getAll(range))) as CollectionTransferRecord[];
        return Promise.all(
          records.flatMap((record) => {
            const conflict = record.conflict;
            if (!conflict) return [];
            const id = 'collection' in conflict ? conflict.collection.id : conflict.id;
            return [
              req(collections.get(id)).then((local) => ({
                scope,
                id,
                local: local ?? null,
                record: { ...record, conflict }
              }))
            ];
          })
        );
      },
      undefined,
      [STORES.COLLECTION_TRANSFERS, STORES.COLLECTIONS],
      undefined,
      false
    );
  }

  async resolveCollectionConflict(
    snapshot: CollectionConflictSnapshot,
    choice: RosterConflictChoice,
    signal: AbortSignal
  ): Promise<RosterConflictResolution> {
    const { scope, id } = snapshot;
    const result = await this.syncTransaction<RosterConflictResolution>(
      scope,
      async (tx) => {
        await this.requireDocumentEditing(tx, scope);
        const collections = tx.objectStore(STORES.COLLECTIONS);
        const tracking = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [scope.accountId!, scope.generation, id];
        const [local, current] = await Promise.all([
          req(collections.get(id)) as Promise<depot.StoredCollection | undefined>,
          req(tracking.get(key)) as Promise<CollectionTransferRecord | undefined>
        ]);
        if (
          !current?.conflict ||
          JSON.stringify(local ?? null) !== JSON.stringify(snapshot.local) ||
          JSON.stringify(current) !== JSON.stringify(snapshot.record)
        )
          return { kind: 'stale' };
        if (current.rejection) return { kind: 'anomaly' };
        if (current.pending) return { kind: 'clarification_required' };
        if (choice.kind === 'both' && !local) return { kind: 'stale' };
        const remote = current.conflict;
        const record: CollectionTransferRecord = {
          revision: remote.revision,
          ...('deleted' in remote
            ? { deletion: { revision: remote.revision, updatedAt: remote.updatedAt } }
            : {}),
          pending: null,
          blocked: false,
          ...(current.remote?.revision === remote.revision ? { remote: current.remote } : {})
        };
        let copyId: string | null = null;
        if (choice.kind === 'local') {
          record.queued = local
            ? { kind: 'upsert', collection: local }
            : {
                kind: 'delete',
                updatedAt: current.queued?.kind === 'delete' ? current.queued.updatedAt : null
              };
        } else {
          if (choice.kind === 'both' && local) {
            const now = new Date().toISOString();
            const copy: depot.StoredCollection = {
              ...local,
              id: crypto.randomUUID(),
              name: choice.copyName,
              items: local.items.map((item) => ({
                ...item,
                id: crypto.randomUUID()
              })),
              createdAt: now,
              updatedAt: now
            };
            copyId = copy.id;
            collections.add(copy);
            tracking.add(
              {
                revision: null,
                pending: null,
                blocked: false,
                queued: { kind: 'upsert', collection: copy }
              } satisfies CollectionTransferRecord,
              [scope.accountId!, scope.generation, copy.id]
            );
          }
          if ('collection' in remote) collections.put(remote.collection);
          else collections.delete(id);
        }
        tracking.put(record, key);
        return { kind: 'resolved', copyId, queued: choice.kind !== 'server' };
      },
      signal,
      [STORES.COLLECTION_TRANSFERS, STORES.COLLECTIONS],
      undefined,
      false
    );
    if (result.kind === 'resolved') {
      notifySyncState('collection-refresh', scope);
      if (result.queued) notifySyncState('local-work', scope);
    }
    return result;
  }

  async getRosterSync(
    id: string,
    expected: PersonalScope,
    disconnect?: DisconnectPermit
  ): Promise<RosterSyncRecord | null> {
    return this.syncTransaction(
      expected,
      async (tx) =>
        (await req(
          tx.objectStore(STORES.ROSTER_SYNC).get([expected.accountId!, expected.generation, id])
        )) ?? null,
      disconnect?.signal,
      [],
      disconnect,
      false
    );
  }

  private availability(
    cycle: { day: string; count: number; last: number } | undefined,
    transferGeneration: number,
    nowMs: number
  ): SyncAvailability {
    if (!Number.isFinite(nowMs)) throw new SyncTransferError('storage');
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const count = cycle && today <= cycle.day ? cycle.count : 0;
    const remaining = Math.max(0, 5 - count);
    const nextDay = cycle ? Date.parse(cycle.day + 'T00:00:00.000Z') + 86400000 : 0;
    return {
      transferGeneration,
      remaining,
      nextAllowedAt: Math.max(cycle ? cycle.last + 1200000 : 0, remaining ? 0 : nextDay)
    };
  }

  async getSyncAvailability(
    expected: PersonalScope,
    nowMs: number,
    disconnect?: DisconnectPermit,
    requireEnabled = true
  ): Promise<SyncAvailability> {
    return this.syncTransaction(
      expected,
      async (tx, generation) =>
        this.availability(
          await req(tx.objectStore(STORES.SYNC_CYCLES).get(expected.accountId!)),
          generation,
          nowMs
        ),
      disconnect?.signal,
      [],
      disconnect,
      requireEnabled
    );
  }

  async getRosterSyncProgress(
    scope: PersonalScope,
    kind: 'roster' | 'collection' = 'roster'
  ): Promise<RosterSyncProgress> {
    return this.syncTransaction(
      scope,
      async (tx) =>
        (await req(tx.objectStore(STORES.SYNC_CONTROL).get(rosterProgressKey(scope, kind)))) ?? {
          ...initialRosterProgress,
          visitedCursors: []
        },
      undefined,
      [],
      undefined,
      false
    );
  }

  async updateRosterSyncProgress(
    cycle: SyncCycleAuthorization,
    patch: Partial<RosterSyncProgress>,
    signal = cycle.signal,
    kind: 'roster' | 'collection' = 'roster'
  ): Promise<void> {
    const disconnect = this.checkRosterSyncCycle(cycle, cycle.scope);
    await this.syncTransaction(
      cycle.scope,
      (tx, generation) => this.patchRosterProgress(tx, cycle, generation, patch, kind),
      AbortSignal.any([signal, cycle.signal]),
      [],
      disconnect
    );
    notifySyncState();
  }

  private async patchRosterProgress(
    tx: IDBTransaction,
    cycle: SyncCycleAuthorization,
    generation: number,
    patch: Partial<RosterSyncProgress>,
    kind: 'roster' | 'collection' = 'roster'
  ): Promise<void> {
    const store = tx.objectStore(STORES.SYNC_CONTROL);
    const key = rosterProgressKey(cycle.scope, kind);
    const current = await req(store.get(key));
    this.checkRosterSyncCycle(cycle, cycle.scope, generation);
    store.put({ ...initialRosterProgress, ...current, ...patch }, key);
  }

  checkRosterSyncCycle(
    cycle: SyncCycleAuthorization,
    expected: PersonalScope,
    generation?: number
  ): DisconnectPermit | undefined {
    const admitted = rosterCycles.get(cycle);
    if (
      !admitted ||
      cycle.signal.aborted ||
      !samePersonalScope(cycle.scope, expected) ||
      (generation !== undefined && cycle.transferGeneration !== generation)
    )
      throw new SyncTransferError('scope');
    return admitted.disconnect;
  }

  async listQueuedRosterIds(
    expected: PersonalScope,
    signal: AbortSignal,
    disconnect?: DisconnectPermit
  ): Promise<string[]> {
    return this.listQueuedIds(STORES.ROSTER_SYNC, expected, signal, disconnect);
  }

  async listQueuedCollectionIds(
    expected: PersonalScope,
    signal: AbortSignal,
    disconnect?: DisconnectPermit
  ): Promise<string[]> {
    return this.listQueuedIds(STORES.COLLECTION_TRANSFERS, expected, signal, disconnect);
  }

  private async listQueuedIds(
    storeName: typeof STORES.ROSTER_SYNC | typeof STORES.COLLECTION_TRANSFERS,
    expected: PersonalScope,
    signal: AbortSignal,
    disconnect?: DisconnectPermit
  ): Promise<string[]> {
    return this.syncTransaction(
      expected,
      async (tx) => {
        const store = tx.objectStore(storeName);
        return new Promise<string[]>((resolve, reject) => {
          const ids: string[] = [];
          const cursor = store.openCursor();
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) {
              resolve(ids.sort());
              return;
            }
            const [account, generation, id] = row.key as [string, number, string];
            const value = row.value as CollectionTransferRecord | RosterSyncRecord;
            if (
              account === expected.accountId &&
              generation === expected.generation &&
              (value.pending || value.queued)
            )
              ids.push(id);
            row.continue();
          };
        });
      },
      signal,
      storeName === STORES.ROSTER_SYNC ? [] : [storeName],
      disconnect,
      false
    );
  }

  async beginRosterSyncCycle(
    expected: PersonalScope,
    nowMs: number,
    signal: AbortSignal,
    disconnect?: DisconnectPermit
  ): Promise<SyncCycleAuthorization> {
    const cycle = await this.syncTransaction(
      expected,
      async (tx, generation) => {
        const store = tx.objectStore(STORES.SYNC_CYCLES);
        const available = this.availability(
          await req(store.get(expected.accountId!)),
          generation,
          nowMs
        );
        if (!available.remaining || nowMs < available.nextAllowedAt)
          throw new SyncTransferError('limit');
        store.put(
          {
            day: new Date(nowMs).toISOString().slice(0, 10),
            count: 6 - available.remaining,
            last: nowMs
          },
          expected.accountId!
        );
        return Object.freeze({
          kind: 'read' as const,
          scope: Object.freeze({ ...expected }),
          transferGeneration: generation,
          cycleId: crypto.randomUUID(),
          signal
        });
      },
      signal,
      [],
      disconnect
    );
    if (!signal.aborted) rosterCycles.set(cycle, { disconnect });
    notifySyncState();
    signal.throwIfAborted();
    return cycle;
  }

  finishRosterSyncCycle(cycle: SyncCycleAuthorization): void {
    rosterCycles.delete(cycle);
  }

  async prepareRosterTransfer(
    id: string,
    body: string,
    expected: PersonalScope,
    nowMs: number,
    authorization?: SyncCycleAuthorization,
    signal = authorization?.signal
  ): Promise<SyncTransferAttempt> {
    const disconnect = authorization
      ? this.checkRosterSyncCycle(authorization, expected)
      : undefined;
    return this.syncTransaction(
      expected,
      async (tx, generation) => {
        if (authorization) this.checkRosterSyncCycle(authorization, expected, generation);
        const backups = tx.objectStore(STORES.ROSTER_SYNC);
        const cycles = tx.objectStore(STORES.SYNC_CYCLES);
        const key = [expected.accountId!, expected.generation, id];
        const [record, cycle] = await Promise.all([
          req(backups.get(key)),
          req(cycles.get(expected.accountId!))
        ]);
        const current: RosterSyncRecord = record ?? {
          revision: null,
          pending: null,
          blocked: false,
          queued: null,
          rejection: null
        };
        await this.requireInitialWrite(
          tx,
          expected,
          { kind: 'roster', id },
          current,
          authorization
        );
        if (current.rejection) throw new SyncTransferError('stale_base');
        if (current.blocked) throw new SyncTransferError('conflict');
        const bytes = current.pending?.body ?? body;
        if (new TextEncoder().encode(bytes).byteLength > 262144)
          throw new SyncTransferError('storage');
        const request = parseRosterWriteRequest(JSON.parse(bytes));
        if (!current.pending) {
          if (current.queued?.kind === 'delete') {
            if ('roster' in request || request.updatedAt !== current.queued.updatedAt)
              throw new SyncTransferError('stale_base');
          } else {
            if (!('roster' in request)) throw new SyncTransferError('stale_base');
            const roster =
              current.queued?.roster ?? (await req(tx.objectStore(STORES.ROSTERS).get(id)));
            if (!roster) throw new SyncTransferError('storage');
            if (JSON.stringify(request.roster) !== JSON.stringify(toSyncStoredRoster(roster)))
              throw new SyncTransferError('stale_base');
          }
        }
        if (
          ('roster' in request ? request.roster.id : request.id) !== id ||
          request.expectedRevision !== current.revision ||
          (current.pending && request.operationId !== current.pending.operationId)
        )
          throw new SyncTransferError('stale_base');
        if (!authorization) {
          const available = this.availability(cycle, generation, nowMs);
          if (!available.remaining || nowMs < available.nextAllowedAt)
            throw new SyncTransferError('limit');
          const today = new Date(nowMs).toISOString().slice(0, 10);
          cycles.put(
            { day: today, count: 6 - available.remaining, last: nowMs },
            expected.accountId!
          );
        }
        backups.put(
          {
            ...current,
            queued: current.pending ? current.queued : null,
            pending: { operationId: request.operationId, body: bytes }
          },
          key
        );
        return {
          scope: expected,
          transferGeneration: generation,
          id,
          operationId: request.operationId,
          body: bytes
        };
      },
      signal,
      [STORES.ROSTERS],
      disconnect
    ).then((attempt) => {
      notifySyncState();
      return attempt;
    });
  }

  async prepareRosterConflictReplay(
    id: string,
    pending: NonNullable<RosterSyncRecord['pending']>,
    cycle: SyncCycleAuthorization,
    signal = cycle.signal
  ): Promise<SyncTransferAttempt> {
    if (this.checkRosterSyncCycle(cycle, cycle.scope)) throw new SyncTransferError('scope');
    return this.syncTransaction(
      cycle.scope,
      async (tx, generation) => {
        this.checkRosterSyncCycle(cycle, cycle.scope, generation);
        const current: RosterSyncRecord | undefined = await req(
          tx
            .objectStore(STORES.ROSTER_SYNC)
            .get([cycle.scope.accountId!, cycle.scope.generation, id])
        );
        if (
          !current?.blocked ||
          !current.conflict ||
          current.rejection ||
          current.pending?.operationId !== pending.operationId ||
          current.pending.body !== pending.body
        )
          throw new SyncTransferError('stale_base');
        await this.requireDocumentEditing(tx, cycle.scope);
        const request = parseRosterWriteRequest(JSON.parse(pending.body));
        if (
          request.operationId !== pending.operationId ||
          ('roster' in request ? request.roster.id : request.id) !== id ||
          current.conflict.revision !== request.expectedRevision
        )
          throw new SyncTransferError('stale_base');
        return { scope: cycle.scope, transferGeneration: generation, id, ...pending };
      },
      signal
    );
  }

  async settleRosterTransfer(
    attempt: SyncTransferAttempt,
    result: RosterTransferSettlement,
    signal: AbortSignal,
    disconnect?: DisconnectPermit,
    cycle?: SyncCycleAuthorization
  ): Promise<void> {
    signal.throwIfAborted();
    return this.syncTransaction(
      attempt.scope,
      async (tx, generation) => {
        const store = tx.objectStore(STORES.ROSTER_SYNC);
        const key = [attempt.scope.accountId!, attempt.scope.generation, attempt.id];
        const current: RosterSyncRecord | undefined = await req(store.get(key));
        if (
          generation !== attempt.transferGeneration ||
          current?.pending?.operationId !== attempt.operationId ||
          current.pending.body !== attempt.body
        )
          throw new SyncTransferError('scope');
        if (result.kind === 'confirmed' && result.revision !== attempt.operationId)
          throw new SyncTransferError('stale_base');
        if (result.kind === 'operation_reused' || result.kind === 'conflict') {
          store.put(
            {
              ...current,
              ...(result.kind === 'conflict'
                ? { blocked: true }
                : { rejection: 'operation_reused' })
            },
            key
          );
          return;
        }
        const request = parseRosterWriteRequest(JSON.parse(attempt.body));
        if (result.kind === 'confirmed' && current.remote?.revision !== result.revision)
          delete current.remote;
        if (result.kind === 'confirmed') {
          if (cycle) {
            this.checkRosterSyncCycle(cycle, attempt.scope, generation);
            await this.patchRosterProgress(tx, cycle, generation, { lastExchangeAt: Date.now() });
          }
          await this.confirmInitialWrite(tx, attempt.scope, { kind: 'roster', id: attempt.id });
          if ('roster' in request) delete current.deletion;
          else current.deletion = { revision: result.revision, updatedAt: request.updatedAt };
        }
        store.put(
          {
            ...current,
            revision: result.kind === 'confirmed' ? result.revision : current.revision,
            pending: null,
            queued:
              current.queued ??
              (result.kind === 'confirmed'
                ? null
                : 'roster' in request
                  ? { kind: 'upsert', roster: request.roster }
                  : { kind: 'delete', updatedAt: request.updatedAt }),
            blocked: !!current.conflict || current.blocked,
            ...(result.kind === 'rejected' && !current.queued ? { refused: true } : {})
          },
          key
        );
      },
      signal,
      [],
      disconnect
    ).then(() => {
      notifySyncState();
    });
  }

  async getCollectionTransfer(
    id: string,
    expected: PersonalScope,
    disconnect?: DisconnectPermit
  ): Promise<CollectionTransferRecord | null> {
    return this.syncTransaction(
      expected,
      async (tx) =>
        (await req(
          tx
            .objectStore(STORES.COLLECTION_TRANSFERS)
            .get([expected.accountId!, expected.generation, id])
        )) ?? null,
      disconnect?.signal,
      [STORES.COLLECTION_TRANSFERS],
      disconnect,
      false
    );
  }

  async prepareCollectionTransfer(
    id: string,
    expected: PersonalScope,
    signal: AbortSignal,
    cycle?: SyncCycleAuthorization
  ): Promise<CollectionTransferAttempt> {
    const disconnect = cycle && this.checkRosterSyncCycle(cycle, expected);
    return this.syncTransaction<CollectionTransferAttempt | null>(
      expected,
      async (tx, generation) => {
        if (cycle) this.checkRosterSyncCycle(cycle, expected, generation);
        const store = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [expected.accountId!, expected.generation, id];
        const current: CollectionTransferRecord = (await req(store.get(key))) ?? {
          revision: null,
          pending: null,
          blocked: false
        };
        await this.requireInitialWrite(tx, expected, { kind: 'collection', id }, current, cycle);
        if (current.blocked && !(cycle && current.pending)) throw new SyncTransferError('conflict');
        if (current.rejection || current.refused) throw new SyncTransferError('stale_base');
        let body = current.pending?.body;
        if (!body) {
          const change = current.queued;
          const collection =
            change?.kind === 'delete'
              ? null
              : (change?.collection ?? (await req(tx.objectStore(STORES.COLLECTIONS).get(id))));
          if (!change && (cycle || !collection)) throw new SyncTransferError('stale_base');
          try {
            body = JSON.stringify(
              parseCollectionWriteRequest({
                schemaVersion: 1,
                kind: 'collection',
                edition: 'wh40k11ed',
                operationId: crypto.randomUUID(),
                expectedRevision: current.revision,
                ...(change?.kind === 'delete'
                  ? { id, deleted: true, updatedAt: change.updatedAt }
                  : { collection: toSyncStoredCollection(collection!) })
              })
            );
            if (new TextEncoder().encode(body).byteLength > 262144) throw new Error('too_large');
          } catch {
            if (!change) throw new SyncTransferError('stale_base');
            store.put({ ...current, refused: true }, key);
            return null;
          }
        }
        if (new TextEncoder().encode(body).byteLength > 262144)
          throw new SyncTransferError('storage');
        const request = parseCollectionWriteRequest(JSON.parse(body));
        if (
          ('collection' in request ? request.collection.id : request.id) !== id ||
          request.expectedRevision !== current.revision ||
          (current.pending && current.pending.operationId !== request.operationId)
        )
          throw new SyncTransferError('stale_base');
        const pending = { operationId: request.operationId, body };
        if (!current.pending) delete current.queued;
        store.put({ ...current, pending }, key);
        return {
          kind: 'collection-write',
          scope: expected,
          transferGeneration: generation,
          id,
          operationId: request.operationId,
          body
        };
      },
      signal,
      [STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS],
      disconnect
    ).then((attempt) => {
      notifySyncState();
      if (!attempt) throw new SyncTransferError('stale_base');
      return attempt;
    });
  }

  async settleCollectionTransfer(
    attempt: CollectionTransferAttempt,
    result: CollectionTransferSettlement,
    signal: AbortSignal,
    cycle?: SyncCycleAuthorization
  ): Promise<void> {
    const disconnect = cycle && this.checkRosterSyncCycle(cycle, attempt.scope);
    signal.throwIfAborted();
    return this.syncTransaction(
      attempt.scope,
      async (tx, generation) => {
        const store = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [attempt.scope.accountId!, attempt.scope.generation, attempt.id];
        if (cycle) this.checkRosterSyncCycle(cycle, attempt.scope, generation);
        const current: CollectionTransferRecord | undefined = await req(store.get(key));
        if (
          attempt.kind !== 'collection-write' ||
          generation !== attempt.transferGeneration ||
          current?.pending?.operationId !== attempt.operationId ||
          current.pending.body !== attempt.body
        )
          throw new SyncTransferError('scope');
        if (result.kind === 'confirmed' && result.revision !== attempt.operationId)
          throw new SyncTransferError('stale_base');
        if (result.kind === 'operation_reused') {
          store.put({ ...current, rejection: 'operation_reused' }, key);
          return;
        }
        const request = parseCollectionWriteRequest(JSON.parse(attempt.body));
        const change: CollectionSyncChange =
          'collection' in request
            ? { kind: 'upsert', collection: request.collection }
            : { kind: 'delete', updatedAt: request.updatedAt };
        if (result.kind === 'conflict') {
          const { remote } = result;
          store.put(
            {
              ...current,
              blocked: true,
              ...(remote
                ? { conflict: remote, pending: null, queued: current.queued ?? change }
                : {})
            },
            key
          );
          return;
        }
        const next = { ...current, pending: null };
        if (result.kind === 'confirmed') {
          await this.confirmInitialWrite(tx, attempt.scope, { kind: 'collection', id: attempt.id });
          next.revision = result.revision;
          if ('deleted' in request)
            next.deletion = { revision: result.revision, updatedAt: request.updatedAt };
          else delete next.deletion;
          if (next.conflict?.revision === result.revision) delete next.conflict;
          next.blocked = !!next.conflict;
          if (next.remote?.revision !== result.revision) delete next.remote;
          if (cycle)
            await this.patchRosterProgress(tx, cycle, generation, { lastExchangeAt: Date.now() });
        } else if (!next.queued) {
          next.queued = change;
          next.refused = true;
        } else if (current.revision === null && next.queued.kind === 'delete') {
          delete next.queued;
        }
        store.put(next, key);
      },
      signal,
      [STORES.COLLECTION_TRANSFERS],
      disconnect
    ).then(() => {
      notifySyncState();
    });
  }

  // Faction Index Operations
  async getFactionIndex(): Promise<depot.Index[] | null> {
    try {
      const store = await this.store(STORES.FACTION_INDEX);
      const result = (await req(store.getAll())) as depot.Index[] | undefined;
      return result && result.length > 0 ? result : null;
    } catch (error) {
      console.error('Failed to get faction index from IndexedDB:', error);
      return null;
    }
  }

  async setFactionIndex(index: depot.Index[]): Promise<void> {
    const store = await this.store(STORES.FACTION_INDEX, 'readwrite');
    await req(store.clear());
    await Promise.all(index.map((faction) => req(store.put(faction))));
  }

  // Faction Data Operations
  async getFactionManifest(factionSlug: string): Promise<depot.FactionManifest | null> {
    try {
      const store = await this.store(STORES.FACTION_MANIFESTS);
      return ((await req(store.get(factionSlug))) as depot.FactionManifest | undefined) ?? null;
    } catch (error) {
      console.error(`Failed to get manifest for ${factionSlug} from IndexedDB:`, error);
      return null;
    }
  }

  async setFactionManifest(factionSlug: string, manifest: depot.FactionManifest): Promise<void> {
    const store = await this.store(STORES.FACTION_MANIFESTS, 'readwrite');
    await req(store.put(manifest, factionSlug));
  }

  async getDatasheet(datasheetId: string): Promise<depot.Datasheet | null> {
    try {
      const store = await this.store(STORES.DATASHEETS);
      return ((await req(store.get(datasheetId))) as depot.Datasheet | undefined) ?? null;
    } catch (error) {
      console.error(`Failed to get datasheet ${datasheetId} from IndexedDB:`, error);
      return null;
    }
  }

  async setDatasheet(datasheet: depot.Datasheet): Promise<void> {
    const store = await this.store(STORES.DATASHEETS, 'readwrite');
    await req(store.put(normalizeDatasheetWargear(datasheet), datasheet.id));
  }

  // Collections
  async getCollections(): Promise<depot.StoredCollection[]> {
    try {
      const store = await this.store(STORES.COLLECTIONS);
      return ((await req(store.getAll())) as depot.StoredCollection[] | undefined) ?? [];
    } catch (error) {
      console.error('Failed to get collections from IndexedDB:', error);
      return [];
    }
  }

  async getCollection(id: string): Promise<depot.StoredCollection | null> {
    try {
      const store = await this.store(STORES.COLLECTIONS);
      return ((await req(store.get(id))) as depot.StoredCollection | undefined) ?? null;
    } catch (error) {
      console.error(`Failed to get collection ${id} from IndexedDB:`, error);
      return null;
    }
  }

  async saveCollection(
    collection: depot.Collection,
    expected: PersonalScope,
    editor?: depot.StoredCollection
  ): Promise<void> {
    const stored = stampTimestamps(toStoredCollection(normalizeCollection(collection)));
    await this.writeCollection(stored.id, expected, { kind: 'upsert', collection: stored }, editor);
  }

  async deleteCollection(id: string, expected: PersonalScope): Promise<void> {
    await this.writeCollection(id, expected, {
      kind: 'delete',
      updatedAt: new Date().toISOString()
    });
  }

  private async writeCollection(
    id: string,
    expected: PersonalScope,
    change: CollectionSyncChange,
    editor?: depot.StoredCollection
  ): Promise<void> {
    const queued = await this.personalTransaction<boolean>(
      [STORES.COLLECTIONS, STORES.COLLECTION_TRANSFERS, STORES.SYNC_CONTROL],
      async (tx, state, done) => {
        if (!samePersonalScope(state, expected)) throw new Error('Obsolete personal scope');
        if (state.accountId) await this.requireDocumentEditing(tx, state);
        const collections = tx.objectStore(STORES.COLLECTIONS);
        if (editor && JSON.stringify(await req(collections.get(id))) !== JSON.stringify(editor))
          throw new Error('Obsolete collection editor');
        if (change.kind === 'upsert') collections.put(change.collection);
        else collections.delete(id);
        if (!state.accountId) return done(false);
        const store = tx.objectStore(STORES.COLLECTION_TRANSFERS);
        const key = [state.accountId, state.generation, id];
        const current: CollectionTransferRecord = (await req(store.get(key))) ?? {
          revision: null,
          pending: null,
          blocked: false
        };
        if (change.kind === 'delete' && !current.pending && !current.revision && !current.blocked) {
          store.delete(key);
          return done(false);
        }
        delete current.refused;
        store.put({ ...current, queued: change }, key);
        done(true);
      }
    );
    notifySyncState('collection-refresh', expected);
    if (queued) notifySyncState('local-work', expected);
  }

  async getAllCachedFactions(): Promise<CachedFaction[]> {
    try {
      const [manifests, datasheets] = await Promise.all([
        this.store(STORES.FACTION_MANIFESTS).then(
          (store) => req(store.getAll()) as Promise<depot.FactionManifest[]>
        ),
        this.store(STORES.DATASHEETS).then(
          (store) => req(store.getAll()) as Promise<depot.Datasheet[]>
        )
      ]);

      const datasheetCountByFaction = (datasheets ?? []).reduce<Record<string, number>>(
        (acc, sheet) => {
          const factionSlug = sheet.factionSlug || sheet.factionId;
          if (!factionSlug) {
            return acc;
          }
          acc[factionSlug] = (acc[factionSlug] ?? 0) + 1;
          return acc;
        },
        {}
      );

      return (manifests ?? []).map((manifest) => ({
        id: manifest.id,
        slug: manifest.slug,
        name: manifest.name,
        cachedDatasheets: datasheetCountByFaction[manifest.slug] ?? 0
      }));
    } catch (error) {
      console.error('Failed to get all cached factions:', error);
      return [];
    }
  }

  // Settings Operations
  async getSettings(): Promise<depot.Settings | null> {
    try {
      const store = await this.store(STORES.SETTINGS);
      const storedSettings = (await req(store.get(KEYS.SETTINGS))) as depot.Settings | undefined;
      return storedSettings ? mergeSettingsWithDefaults(storedSettings) : null;
    } catch (error) {
      console.error('Failed to get settings from IndexedDB:', error);
      return null;
    }
  }

  async setSettings(settings: depot.Settings): Promise<void> {
    const store = await this.store(STORES.SETTINGS, 'readwrite');
    const current = (await req(store.get(KEYS.SETTINGS))) as depot.Settings | undefined;
    await req(
      store.put(
        mergeSettingsWithDefaults({
          ...settings,
          syncEnabled: current?.syncEnabled ?? false,
          syncProvider: current?.syncProvider ?? 'keycloak'
        }),
        KEYS.SETTINGS
      )
    );
  }

  async setSyncEnabled(enabled: boolean, provider?: depot.Settings['syncProvider']): Promise<void> {
    const db = await this.getDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(
        [STORES.PERSONAL_STATE, STORES.SETTINGS, STORES.SYNC_CONTROL],
        'readwrite'
      );
      transaction.oncomplete = () => {
        notifySyncState();
        resolve();
      };
      transaction.onerror = transaction.onabort = () =>
        reject(transaction.error ?? new Error('Settings transaction aborted'));
      const store = transaction.objectStore(STORES.SETTINGS);
      const read = store.get(KEYS.SETTINGS);
      read.onsuccess = () => {
        if (!!read.result?.syncEnabled !== enabled) this.bumpTransferGeneration(transaction);
        store.put(
          mergeSettingsWithDefaults({
            ...read.result,
            syncEnabled: enabled,
            ...(provider ? { syncProvider: provider } : {})
          }),
          KEYS.SETTINGS
        );
      };
    });
  }

  async getDataVersion(): Promise<string | null> {
    try {
      const store = await this.store(STORES.USER_DATA);
      return ((await req(store.get(KEYS.DATA_VERSION))) as string | undefined) ?? null;
    } catch (error) {
      console.error('Failed to get data version from IndexedDB:', error);
      return null;
    }
  }

  async setDataVersion(version: string): Promise<void> {
    const store = await this.store(STORES.USER_DATA, 'readwrite');
    await req(store.put(version, KEYS.DATA_VERSION));
  }

  // Bookmark Operations (USER_DATA key-value)
  async getBookmarks(): Promise<depot.Bookmark[]> {
    try {
      const store = await this.store(STORES.USER_DATA);
      const stored = (await req(store.get(KEYS.BOOKMARKS))) as depot.Bookmark[] | undefined;
      return Array.isArray(stored) ? stored : [];
    } catch (error) {
      console.error('Failed to get bookmarks from IndexedDB:', error);
      return [];
    }
  }

  async setBookmarks(bookmarks: depot.Bookmark[], expected: PersonalScope): Promise<void> {
    return this.writePersonal(STORES.USER_DATA, expected, (store) => {
      store.put(bookmarks, KEYS.BOOKMARKS);
    });
  }

  /** Returns true when the bookmark is present after the toggle. */
  async toggleBookmark(bookmark: depot.Bookmark, expected: PersonalScope): Promise<boolean> {
    return this.writePersonal(STORES.USER_DATA, expected, (store, done) => {
      const read = store.get(KEYS.BOOKMARKS);
      read.onsuccess = () => {
        const existing: depot.Bookmark[] = read.result ?? [];
        const present = existing.some((entry) => entry.id === bookmark.id);
        store.put(
          present ? existing.filter((entry) => entry.id !== bookmark.id) : [bookmark, ...existing],
          KEYS.BOOKMARKS
        );
        done(!present);
      };
    });
  }

  private writeRoster(
    id: string,
    expected: PersonalScope,
    change: RosterSyncChange,
    write: (store: IDBObjectStore) => void,
    editor?: RosterEditorSnapshot
  ): Promise<void> {
    return this.personalTransaction<void>(
      [STORES.ROSTERS, STORES.ROSTER_SYNC, STORES.SYNC_CONTROL],
      async (tx, state) => {
        if (!samePersonalScope(state, expected)) throw new Error('Obsolete personal scope');
        if (state.accountId) await this.requireDocumentEditing(tx, state);
        if (editor?.reconciliationPending) throw new Error('Obsolete roster editor');
        const rosters = tx.objectStore(STORES.ROSTERS);
        if (!editor && !state.accountId) {
          write(rosters);
          return;
        }
        const store = tx.objectStore(STORES.ROSTER_SYNC);
        const key = [state.accountId!, state.generation, id];
        const [present, record] = await Promise.all([
          editor ? req(rosters.get(id)) : Promise.resolve(undefined),
          state.accountId ? req(store.get(key)) : Promise.resolve(undefined)
        ]);
        const current: RosterSyncRecord = record ?? {
          revision: null,
          pending: null,
          blocked: false,
          queued: null,
          rejection: null
        };
        if (
          editor &&
          (current.revision !== editor.revision ||
            JSON.stringify(present ?? null) !== JSON.stringify(editor.roster))
        ) {
          if (
            !state.accountId ||
            !current.revision ||
            current.pending ||
            current.queued ||
            current.blocked ||
            current.rejection
          )
            throw new Error('Obsolete roster editor');
          // Preserve the edit against its original base when reception committed first.
          current.conflict = parseRosterRemoteState({
            schemaVersion: 1,
            kind: 'roster',
            edition: 'wh40k11ed',
            revision: current.revision,
            ...(present
              ? { roster: toSyncStoredRoster(present) }
              : {
                  id,
                  deleted: true,
                  updatedAt: current.deletion?.updatedAt ?? null
                })
          });
          current.revision = editor.revision;
          current.blocked = true;
          delete current.deletion;
        }
        write(rosters);
        delete current.refused;
        if (state.accountId) store.put({ ...current, queued: change }, key);
      }
    ).then(() => notifySyncState(expected.accountId ? 'local-work' : 'refresh', expected));
  }

  async getRosterEditorSnapshot(
    id: string,
    expected: PersonalScope
  ): Promise<RosterEditorSnapshot> {
    return this.personalTransaction(
      [STORES.ROSTERS, STORES.ROSTER_SYNC, STORES.SYNC_CONTROL],
      (tx, state, done) => {
        if (!samePersonalScope(state, expected)) throw new Error('Obsolete personal scope');
        void Promise.all([
          req(tx.objectStore(STORES.ROSTERS).get(id)),
          state.accountId
            ? req(tx.objectStore(STORES.ROSTER_SYNC).get([state.accountId, state.generation, id]))
            : Promise.resolve(undefined),
          state.accountId
            ? req(tx.objectStore(STORES.SYNC_CONTROL).get(reconciliationKey(state)))
            : Promise.resolve(undefined)
        ])
          .then(([roster, record, reconciliation]) =>
            done({
              roster: roster ?? null,
              revision: record?.revision ?? null,
              ...(state.accountId && reconciliation?.phase !== 'complete'
                ? { reconciliationPending: true as const }
                : {})
            })
          )
          .catch(() => tx.abort());
      }
    );
  }

  // Roster Operations
  async saveRoster(
    roster: depot.Roster,
    expected: PersonalScope,
    editor?: RosterEditorSnapshot
  ): Promise<void> {
    const stored = stampTimestamps(toStoredRoster(normalizeRoster(roster)));
    await this.writeRoster(
      stored.id,
      expected,
      { kind: 'upsert', roster: queuedRoster(stored) },
      (store) => {
        store.put(stored);
      },
      editor
    );
    if (editor) editor.roster = stored;
  }

  async getRosterStrict(rosterId: string): Promise<depot.StoredRoster | null> {
    const store = await this.store(STORES.ROSTERS);
    return (await req(store.get(rosterId))) ?? null;
  }

  async getRoster(rosterId: string): Promise<depot.StoredRoster | null> {
    try {
      return await this.getRosterStrict(rosterId);
    } catch (error) {
      console.error(`Failed to get roster ${rosterId} from IndexedDB:`, error);
      return null;
    }
  }

  async getAllRosters(): Promise<depot.StoredRoster[]> {
    try {
      const store = await this.store(STORES.ROSTERS);
      return ((await req(store.getAll())) as depot.StoredRoster[] | undefined) ?? [];
    } catch (error) {
      console.error('Failed to get all rosters from IndexedDB:', error);
      return [];
    }
  }

  async deleteRoster(rosterId: string, expected: PersonalScope): Promise<void> {
    return this.writeRoster(
      rosterId,
      expected,
      { kind: 'delete', updatedAt: new Date().toISOString() },
      (store) => {
        store.delete(rosterId);
      }
    );
  }

  // Database Management
  async clearFactionData(): Promise<void> {
    const db = await this.getDB();
    const stores = [STORES.FACTION_INDEX, STORES.FACTION_MANIFESTS, STORES.DATASHEETS];
    const transaction = db.transaction(stores, 'readwrite');
    await Promise.all(stores.map((storeName) => req(transaction.objectStore(storeName).clear())));
  }

  async destroy(): Promise<void> {
    // Close existing connections
    if (this.dbPromise) {
      const db = await this.dbPromise;
      db.close();
      this.dbPromise = null;
    }

    // Delete the database
    const request = indexedDB.deleteDatabase(DB_CONFIG.NAME);

    // Some mocks may not return a real request; guard accordingly
    if (!request) {
      return;
    }

    await req(request);
  }
}

// Export a singleton instance
export const offlineStorage = new OfflineStorage();
