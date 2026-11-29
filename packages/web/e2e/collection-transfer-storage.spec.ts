import { expect, test } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const collection = { id: 'c', name: 'Local', factionId: 'SM', items: [], points: { current: 42 } };
test('upgrades_v13_without_data_loss_and_snapshots_pending_attempts', async ({ page, context }) => {
  await page.goto('/data/index.json');
  await page.evaluate(async (collection) => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open('depot-offline', 13);
      r.onupgradeneeded = () => {
        for (const name of ['factionIndex', 'rosters', 'collections'])
          r.result.createObjectStore(name, { keyPath: name === 'factionIndex' ? 'slug' : 'id' });
        for (const name of [
          'factionManifests',
          'datasheets',
          'settings',
          'userData',
          'personalState',
          'syncControl',
          'syncCycles',
          'manualBackups'
        ])
          r.result.createObjectStore(name);
      };
      r.onsuccess = () => resolve(r.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
      tx.objectStore('collections').put(collection);
      tx.objectStore('rosters').put({
        id: 'c',
        name: 'Army',
        factionId: 'SM',
        units: [],
        detachments: [],
        enhancements: [],
        points: { current: 0, max: 2000 }
      });
      tx.objectStore('factionIndex').put({ slug: 'sm', name: 'SM' });
      tx.objectStore('datasheets').put({ id: 'ds' }, 'ds');
      tx.objectStore('factionManifests').put({ name: 'SM' }, 'sm');
      tx.objectStore('userData').put('v1', 'data-version');
      tx.objectStore('userData').put(['b'], 'bookmarks');
      tx.objectStore('manualBackups').put({ revision: null, pending: null, blocked: true }, [
        'a',
        1,
        'c'
      ]);
      tx.objectStore('personalState').put(
        { accountId: 'a', generation: 1, transitionId: null },
        'current'
      );
      tx.objectStore('settings').put({ syncEnabled: true, language: 'en' }, 'settings');
      tx.oncomplete = () => resolve();
    });
    db.close();
  }, collection);
  const first = await page.evaluate(async (path) => {
    const { offlineStorage: s } = await import(path);
    const scope = { accountId: 'a', generation: 1 };
    if ((await s.getCollectionTransfer('c', scope)) !== null) throw Error('unexpected transfer');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    return s.prepareCollectionTransfer('c', scope, new AbortController().signal);
  }, path);
  expect(JSON.parse(first.body).collection).toEqual(collection);
  const other = await context.newPage();
  await other.goto('/data/index.json');
  const result = await other.evaluate(
    async ({ path, first }) => {
      const { offlineStorage: s } = await import(path);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      const read = (store: string, key: IDBValidKey) =>
        new Promise<any>((resolve) => {
          const r = db.transaction(store).objectStore(store).get(key);
          r.onsuccess = () => resolve(r.result);
        });
      const snapshots = await Promise.all([
        read('factionIndex', 'sm'),
        read('datasheets', 'ds'),
        read('factionManifests', 'sm'),
        read('userData', 'data-version'),
        read('userData', 'bookmarks'),
        read('rosters', 'c'),
        read('rosterSync', ['a', 1, 'c'])
      ]);
      await new Promise<void>((resolve) => {
        const tx = db.transaction('collections', 'readwrite');
        tx.objectStore('collections').put({ ...JSON.parse(first.body).collection, name: 'Edited' });
        tx.oncomplete = () => resolve();
      });
      const signal = new AbortController().signal;
      const replay = await s.prepareCollectionTransfer('c', first.scope, signal);
      const fails = async (work: Promise<unknown>) => {
        try {
          await work;
          return false;
        } catch {
          return true;
        }
      };
      const forged = await fails(
        s.settleCollectionTransfer({ ...first, body: '{}' }, { kind: 'rejected' }, signal)
      );
      const wrongType = await fails(
        s.settleCollectionTransfer({ ...first, kind: undefined }, { kind: 'rejected' }, signal)
      );
      const wrongRevision = await fails(
        s.settleCollectionTransfer(first, { kind: 'confirmed', revision: 'wrong' }, signal)
      );
      await s.settleCollectionTransfer(
        first,
        { kind: 'confirmed', revision: first.operationId },
        signal
      );
      const confirmed = await s.getCollectionTransfer('c', first.scope);
      const next = await s.prepareCollectionTransfer('c', first.scope, signal);
      await s.setSyncEnabled(false);
      await s.setSyncEnabled(true);
      const stale = await fails(s.settleCollectionTransfer(next, { kind: 'rejected' }, signal));
      const pending = await s.getCollectionTransfer('c', first.scope);
      const fresh = await s.prepareCollectionTransfer('c', first.scope, signal);
      await s.settleCollectionTransfer(fresh, { kind: 'conflict' }, signal);
      const blocked = await fails(s.prepareCollectionTransfer('c', first.scope, signal));
      const availability = await s.getSyncAvailability(first.scope, Date.now());
      const prototype = IDBObjectStore.prototype;
      const remove = prototype.delete;
      prototype.delete = function (...args) {
        if (this.name === 'collectionTransfers') throw Error('forced');
        return remove.apply(this, args);
      };
      await s.beginPersonalTransition(first.scope, 'detach');
      const rollback = await fails(s.finishPersonalTransition(first.scope, 'detach', null));
      prototype.delete = remove;
      const retained = await read('collectionTransfers', ['a', 1, 'c']);
      const owner = await s.getPersonalState();
      await s.finishPersonalTransition(first.scope, 'detach', null);
      const cleared = await read('collectionTransfers', ['a', 1, 'c']);
      const local = await read('collections', 'c');
      const version = db.version;
      db.close();
      return {
        replay,
        snapshots,
        forged,
        wrongType,
        wrongRevision,
        confirmed,
        next,
        stale,
        pending,
        blocked,
        availability,
        rollback,
        retained,
        owner,
        cleared,
        local,
        version
      };
    },
    { path, first }
  );
  expect(result.version).toBe(15);
  expect(result.snapshots).toEqual([
    { slug: 'sm', name: 'SM' },
    { id: 'ds' },
    { name: 'SM' },
    'v1',
    ['b'],
    {
      id: 'c',
      name: 'Army',
      factionId: 'SM',
      units: [],
      detachments: [],
      enhancements: [],
      points: { current: 0, max: 2000 }
    },
    {
      revision: null,
      pending: null,
      blocked: true,
      rejection: null,
      queued: {
        kind: 'upsert',
        roster: {
          id: 'c',
          name: 'Army',
          factionId: 'SM',
          units: [],
          detachments: [],
          enhancements: [],
          points: { current: 0, max: 2000 }
        }
      }
    }
  ]);
  expect(result.replay).toEqual(first);
  for (const key of [
    'forged',
    'wrongType',
    'wrongRevision',
    'stale',
    'blocked',
    'rollback'
  ] as const)
    expect(result[key]).toBe(true);
  expect(result.confirmed).toEqual({ revision: first.operationId, pending: null, blocked: false });
  expect(JSON.parse(result.next.body).collection.name).toBe('Edited');
  expect(result.pending.pending.body).toBe(result.next.body);
  expect(result.availability.remaining).toBe(5);
  expect(result.retained.blocked).toBe(true);
  expect(result.owner.accountId).toBe('a');
  expect(result.cleared).toBeUndefined();
  expect(result.local).toEqual({ ...collection, name: 'Edited' });
});

test('refuses_invalid_missing_and_uncertain_snapshots_and_rolls_back_preparation', async ({
  page
}) => {
  await page.goto('/data/index.json');
  const result = await page.evaluate(
    async ({ path, collection }) => {
      const { offlineStorage: s } = await import(path);
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const signal = new AbortController().signal;
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      const write = (store: string, value: unknown, key?: IDBValidKey) =>
        new Promise<void>((resolve) => {
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).put(value, key);
          tx.oncomplete = () => resolve();
        });
      const fails = async (work: Promise<unknown>) => {
        try {
          await work;
          return false;
        } catch {
          return true;
        }
      };
      const missing = await fails(s.prepareCollectionTransfer('c', scope, signal));
      await write('collections', { ...collection, points: { current: -1 } });
      const invalid = await fails(s.prepareCollectionTransfer('c', scope, signal));
      await write('collections', collection);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'collectionTransfers') throw Error('forced');
        return put.apply(this, args);
      };
      let rollback;
      try {
        rollback = await fails(s.prepareCollectionTransfer('c', scope, signal));
      } finally {
        IDBObjectStore.prototype.put = put;
      }
      const empty = await s.getCollectionTransfer('c', scope);
      const attempt = await s.prepareCollectionTransfer('c', scope, signal);
      await s.settleCollectionTransfer(attempt, { kind: 'rejected' }, signal);
      const rejected = await s.getCollectionTransfer('c', scope);
      const controller = new AbortController();
      controller.abort();
      const aborted = await fails(s.prepareCollectionTransfer('c', scope, controller.signal));
      await write(
        'collectionTransfers',
        {
          revision: null,
          blocked: false,
          pending: {
            operationId: attempt.operationId,
            body: attempt.body.replace('"id":"c"', '"id":"other"')
          }
        },
        ['a', scope.generation, 'c']
      );
      const incompatible = await fails(s.prepareCollectionTransfer('c', scope, signal));
      db.close();
      return {
        missing,
        invalid,
        rollback,
        empty,
        rejected,
        aborted,
        incompatible,
        local: await s.getCollection('c')
      };
    },
    { path, collection }
  );
  for (const key of ['missing', 'invalid', 'rollback', 'aborted', 'incompatible'] as const)
    expect(result[key]).toBe(true);
  expect(result.empty).toBeNull();
  expect(result.rejected).toEqual({
    revision: null,
    pending: null,
    blocked: false,
    queued: { kind: 'upsert', collection },
    refused: true
  });
  expect(result.local).toEqual(collection);
});
