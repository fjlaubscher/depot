import type { depot } from '@depot/core';
import { mergeSettingsWithDefaults } from '@/constants/settings';
import { normalizeDatasheetWargear } from '@depot/core/utils/wargear';
import { normalizeUnit } from '@/contexts/roster/reducer';
import { toStoredCollection, toStoredRoster } from '@depot/core/utils/saved';
import type { CachedFaction } from '@/types/offline';

// Database configuration constants
const DB_CONFIG = {
  NAME: 'depot-offline',
  VERSION: 12
} as const;

const STORES = {
  FACTION_INDEX: 'factionIndex',
  FACTION_MANIFESTS: 'factionManifests',
  DATASHEETS: 'datasheets',
  SETTINGS: 'settings',
  USER_DATA: 'userData',
  ROSTERS: 'rosters',
  PERSONAL_STATE: 'personalState',
  COLLECTIONS: 'collections'
} as const;

const KEYS = {
  SETTINGS: 'settings',
  DATA_VERSION: 'data-version',
  BOOKMARKS: 'bookmarks'
} as const;

export type PersonalScope = Readonly<{ accountId: string | null; generation: number }>;
export type PersonalState = PersonalScope & { transitionId: string | null };
const initialPersonalState: PersonalState = { accountId: null, generation: 0, transitionId: null };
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

        request.onupgradeneeded = () => {
          const db = request.result;
          const upgradeTransaction = request.transaction;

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

  private async personalTransaction<T>(
    stores: string[],
    work: (transaction: IDBTransaction, state: PersonalState, done: (value: T) => void) => void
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
          work(tx, read.result ?? { ...initialPersonalState }, (value) => {
            result = value;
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
    return this.personalTransaction([STORES.SETTINGS], (tx, state, done) => {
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

  async saveCollection(collection: depot.Collection, expected: PersonalScope): Promise<void> {
    return this.writePersonal(STORES.COLLECTIONS, expected, (store) => {
      store.put(stampTimestamps(toStoredCollection(normalizeCollection(collection))));
    });
  }

  async deleteCollection(id: string, expected: PersonalScope): Promise<void> {
    return this.writePersonal(STORES.COLLECTIONS, expected, (store) => {
      store.delete(id);
    });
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
      const transaction = db.transaction([STORES.SETTINGS], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () =>
        reject(transaction.error ?? new Error('Settings transaction aborted'));
      const store = transaction.objectStore(STORES.SETTINGS);
      const read = store.get(KEYS.SETTINGS);
      read.onsuccess = () => {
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

  // Roster Operations
  async saveRoster(roster: depot.Roster, expected: PersonalScope): Promise<void> {
    return this.writePersonal(STORES.ROSTERS, expected, (store) => {
      store.put(stampTimestamps(toStoredRoster(normalizeRoster(roster))));
    });
  }

  async getRoster(rosterId: string): Promise<depot.StoredRoster | null> {
    try {
      const store = await this.store(STORES.ROSTERS);
      return ((await req(store.get(rosterId))) as depot.StoredRoster | undefined) ?? null;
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
    return this.writePersonal(STORES.ROSTERS, expected, (store) => {
      store.delete(rosterId);
    });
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
