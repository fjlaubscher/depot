import { expect, test, type Page } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const document = {
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  collection: {
    id: 'remote',
    name: 'Remote',
    factionId: 'SM',
    dataVersion: 'old-catalogue',
    points: { current: 80 },
    items: [
      {
        id: 'unit',
        state: 'battle-ready',
        datasheet: {
          id: 'missing',
          slug: 'missing',
          name: 'Missing',
          factionSlug: 'space-marines'
        },
        modelCost: { datasheetId: 'missing', line: '1', description: '1 model', cost: '80' },
        selectedWargear: [{ id: 'weapon', name: 'Weapon' }],
        selectedWargearAbilities: [{ id: 'ability', name: 'Ability', type: 'choice' }]
      }
    ],
    createdAt: '2026-10-01T00:00:00.123Z',
    updatedAt: '2026-11-15T00:00:00.456Z'
  }
};
const initialize = async (page: Page) => {
  await page.goto('/data/index.json');
  return page.evaluate(async (path) => {
    const { offlineStorage: s } = await import(path);
    const initial = await s.getPersonalState();
    await s.beginPersonalTransition(initial, 'attach');
    const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    const { transferGeneration } = await s.getSyncAvailability(scope, Date.now());
    return { kind: 'read' as const, scope, transferGeneration };
  }, path);
};
test('preserves_remote_identity_dates_and_revision_across_tabs', async ({ page, context }) => {
  const authorization = await initialize(page);
  const other = await context.newPage();
  await other.goto('/data/index.json');
  const apply = (target: Page) =>
    target.evaluate(
      async ({ path, document, authorization }) => {
        const { offlineStorage: s } = await import(path);
        return s.applyRemoteCollection(document, authorization, new AbortController().signal);
      },
      { path, document, authorization }
    );
  expect((await Promise.all([apply(page), apply(other)])).sort()).toEqual([
    'added',
    'already_present'
  ]);
  const result = await page.evaluate(
    async ({ path, document, authorization }) => {
      const { offlineStorage: s } = await import(path);
      const stored = await s.getCollection('remote');
      const record = await s.getCollectionTransfer('remote', authorization.scope);
      const refreshPath = '/src/utils/refresh-user-data.ts';
      const { hydrateCollection } = await import(refreshPath);
      const getDatasheet = async () => null;
      const getFactionManifest = async () => null;
      const hydrated = await hydrateCollection(stored, { getDatasheet, getFactionManifest });
      const updated = await hydrateCollection(stored, {
        getDatasheet: async () => ({ ...hydrated.items[0].datasheet, name: 'Changed catalogue' }),
        getFactionManifest
      });
      const replay = await s.applyRemoteCollection(
        { ...document, collection: { ...document.collection, name: 'Changed' } },
        authorization,
        new AbortController().signal
      );
      const undated = structuredClone(document);
      undated.collection.id = 'undated';
      delete (undated.collection as Partial<typeof undated.collection>).createdAt;
      delete (undated.collection as Partial<typeof undated.collection>).updatedAt;
      await s.applyRemoteCollection(undated, authorization, new AbortController().signal);
      return {
        stored,
        hydrated,
        updated,
        record,
        replay,
        after: await s.getCollection('remote'),
        undated: await s.getCollection('undated')
      };
    },
    { path, document, authorization }
  );
  expect(result.hydrated.dataVersion).toBe(document.collection.dataVersion);
  expect(result.hydrated.items[0].datasheet.name).toBe('Missing');
  expect(result.updated.items[0].datasheet.name).toBe('Changed catalogue');
  expect(result.stored).toEqual(document.collection);
  expect(result.after).toEqual(document.collection);
  expect(result.replay).toBe('already_present');
  expect(result.record).toEqual({ revision: document.revision, pending: null, blocked: false });
  expect(result.undated).not.toHaveProperty('createdAt');
  expect(result.undated).not.toHaveProperty('updatedAt');
});
test('rolls_back_and_preserves_local_work_and_session_boundaries', async ({ page }) => {
  const authorization = await initialize(page);
  const result = await page.evaluate(
    async ({ path, document, authorization }) => {
      const { offlineStorage: s } = await import(path);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      const write = (store: string, value: unknown, key?: IDBValidKey) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).put(value, key);
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      const apply = (doc = document, auth = authorization, signal = new AbortController().signal) =>
        s.applyRemoteCollection(doc, auth, signal);
      const fails = async (work: Promise<unknown>) => {
        try {
          await work;
          return false;
        } catch {
          return true;
        }
      };
      const key = [authorization.scope.accountId, authorization.scope.generation, 'remote'];
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        if (this.name === 'collectionTransfers')
          throw new DOMException('Injected write failure', 'QuotaExceededError');
        return original.apply(this, args);
      };
      let rollback;
      try {
        rollback = await fails(apply());
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      const afterRollback = {
        collection: await s.getCollection('remote'),
        record: await s.getCollectionTransfer('remote', authorization.scope)
      };
      const conflicts = [];
      for (const record of [
        { revision: null, pending: { operationId: document.revision, body: '{}' }, blocked: false },
        { revision: null, pending: null, blocked: true },
        { revision: document.revision, pending: null, blocked: false }
      ]) {
        await write('collectionTransfers', record, key);
        conflicts.push(await fails(apply()));
      }
      const tx = db.transaction('collectionTransfers', 'readwrite');
      tx.objectStore('collectionTransfers').delete(key);
      await new Promise<void>((resolve) => {
        tx.oncomplete = () => resolve();
      });
      const local = { ...document.collection, name: 'Local concurrent work' };
      const localWrite = write('collections', local);
      const received = apply();
      await localWrite;
      const concurrent = await received;
      const stored = await s.getCollection('remote');
      const cancelled = new AbortController();
      cancelled.abort();
      const abort = await fails(apply(document, authorization, cancelled.signal));
      const wrongOwner = await fails(
        apply(document, { ...authorization, scope: { ...authorization.scope, accountId: 'b' } })
      );
      const wrongGeneration = await fails(
        apply(document, { ...authorization, scope: { ...authorization.scope, generation: 99 } })
      );
      const invalid = await fails(apply({ ...document, schemaVersion: 2 }));
      await s.setSyncEnabled(false);
      const disabled = await fails(apply());
      await s.setSyncEnabled(true);
      const stale = await fails(apply());
      db.close();
      return {
        rollback,
        afterRollback,
        conflicts,
        concurrent,
        stored,
        local,
        abort,
        wrongOwner,
        wrongGeneration,
        invalid,
        disabled,
        stale,
        after: await s.getCollection('remote')
      };
    },
    { path, document, authorization }
  );
  expect(result.rollback).toBe(true);
  expect(result.afterRollback).toEqual({ collection: null, record: null });
  expect(result.conflicts).toEqual([true, true, true]);
  expect(result.concurrent).toBe('already_present');
  expect(result.stored).toEqual(result.local);
  expect(result.after).toEqual(result.local);
  for (const key of [
    'abort',
    'wrongOwner',
    'wrongGeneration',
    'invalid',
    'disabled',
    'stale'
  ] as const)
    expect(result[key]).toBe(true);
});

test('preserves_roster_links_in_both_orders', async ({ page }) => {
  const authorization = await initialize(page);
  const result = await page.evaluate(
    async ({ path, document, authorization }) => {
      const { offlineStorage: s } = await import(path);
      const signal = new AbortController().signal;
      const outcomes = [];
      for (const collectionFirst of [false, true]) {
        const id = collectionFirst ? 'collection-first' : 'roster-first';
        const c = { ...document, collection: { ...document.collection, id } };
        const roster = {
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          revision: document.revision,
          roster: {
            id,
            name: 'Linked',
            factionId: 'SM',
            collectionId: id,
            units: [],
            detachments: [],
            enhancements: [],
            points: { current: 7, max: 2000 }
          }
        };
        if (collectionFirst) await s.applyRemoteCollection(c, authorization, signal);
        await s.applyRemoteRoster(roster, authorization, signal);
        const before = JSON.stringify(await s.getRoster(id));
        await s.applyRemoteCollection(c, authorization, signal);
        const after = JSON.stringify(await s.getRoster(id));
        const replay = await s.applyRemoteCollection(
          { ...c, collection: { ...c.collection, name: 'Other' } },
          authorization,
          signal
        );
        outcomes.push({
          before,
          after,
          link: (await s.getRoster(id)).collectionId,
          target: (await s.getCollection(id)).id,
          replay
        });
      }
      return outcomes;
    },
    { path, document, authorization }
  );
  for (const outcome of result) {
    expect(outcome.before).toBe(outcome.after);
    expect(outcome.link).toBe(outcome.target);
    expect(outcome.replay).toBe('already_present');
  }
});

test('a collection deletion rejects a stale editor in another tab', async ({ page, context }) => {
  await page.goto('/data/index.json');
  const data = await page.evaluate(async () => {
    const storagePath = '/src/data/offline-storage.ts';
    const { offlineStorage: storage } = await import(storagePath);
    const initial = await storage.getPersonalState();
    await storage.beginPersonalTransition(initial, 'attach');
    const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    const signal = new AbortController().signal;
    const { transferGeneration } = await storage.getSyncAvailability(scope, Date.now());
    const remote = {
      schemaVersion: 1,
      kind: 'collection',
      edition: 'wh40k11ed',
      revision: crypto.randomUUID(),
      collection: {
        id: 'editable',
        name: 'Army',
        factionId: 'SM',
        items: [],
        points: { current: 0 }
      }
    };
    await storage.applyRemoteCollection(
      remote,
      { kind: 'read', scope, transferGeneration },
      signal
    );
    return { scope, editor: await storage.getCollection('editable') };
  });
  const other = await context.newPage();
  await other.goto('/data/index.json');
  expect(
    await other.evaluate(async (scope) => {
      const storagePath = '/src/data/offline-storage.ts';
      const { offlineStorage: storage } = await import(storagePath);
      const signal = new AbortController().signal;
      const cycle = await storage.beginRosterSyncCycle(scope, Date.now(), signal);
      return storage.receiveRemoteCollection(
        {
          schemaVersion: 1,
          kind: 'collection',
          edition: 'wh40k11ed',
          revision: crypto.randomUUID(),
          id: 'editable',
          deleted: true,
          updatedAt: null
        },
        cycle,
        signal
      );
    }, data.scope)
  ).toBe('applied');
  expect(
    await page.evaluate(async ({ scope, editor }) => {
      const storagePath = '/src/data/offline-storage.ts';
      const { offlineStorage: storage } = await import(storagePath);
      try {
        await storage.saveCollection({ ...editor, name: 'Stale' }, scope, editor);
        return 'saved';
      } catch {
        return storage.getCollection('editable');
      }
    }, data)
  ).toBeNull();
});

test('resolves a collection conflict at most once', async ({ page, context }) => {
  await page.goto('/data/index.json');
  const conflict = await page.evaluate(async () => {
    const storagePath = '/src/data/offline-storage.ts';
    const { offlineStorage: storage } = await import(storagePath);
    const initial = await storage.getPersonalState();
    await storage.beginPersonalTransition(initial, 'attach');
    const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    const signal = new AbortController().signal;
    const cycle = await storage.beginRosterSyncCycle(scope, Date.now(), signal);
    const local = { id: 'c', name: 'Local', factionId: 'SM', items: [], points: { current: 0 } };
    await storage.saveCollection(local, scope);
    await storage.receiveRemoteCollection(
      {
        schemaVersion: 1,
        kind: 'collection',
        edition: 'wh40k11ed',
        revision: crypto.randomUUID(),
        id: local.id,
        deleted: true,
        updatedAt: null
      },
      cycle,
      signal
    );
    return (await storage.getCollectionConflicts(scope))[0];
  });
  const other = await context.newPage();
  await other.goto('/data/index.json');
  const choose = (tab: typeof page) =>
    tab.evaluate(async (snapshot) => {
      const storagePath = '/src/data/offline-storage.ts';
      const { offlineStorage: storage } = await import(storagePath);
      return storage.resolveCollectionConflict(
        snapshot,
        { kind: 'both', copyName: 'Local (conflict)' },
        new AbortController().signal
      );
    }, conflict);
  const outcomes = await Promise.all([choose(page), choose(other)]);
  expect(outcomes.map(({ kind }: { kind: string }) => kind).sort()).toEqual(['resolved', 'stale']);
  const result = await page.evaluate(async (scope) => {
    const storagePath = '/src/data/offline-storage.ts';
    const { offlineStorage: storage } = await import(storagePath);
    return {
      collections: await storage.getCollections(),
      queued: await storage.listQueuedCollectionIds(scope, new AbortController().signal)
    };
  }, conflict.scope);
  expect(result.collections).toEqual([expect.objectContaining({ name: 'Local (conflict)' })]);
  expect(result.queued).toEqual([result.collections[0].id]);
});

test('keeps the local version conditional on the revision displayed', async ({ page }) => {
  await page.goto('/data/index.json');
  const result = await page.evaluate(async () => {
    const path = '/src/data/offline-storage.ts';
    const { offlineStorage: storage } = await import(path);
    const initial = await storage.getPersonalState();
    await storage.beginPersonalTransition(initial, 'attach');
    const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    const signal = new AbortController().signal;
    const cycle = await storage.beginRosterSyncCycle(scope, Date.now(), signal);
    const collection = {
      id: 'c',
      name: 'Local',
      factionId: 'SM',
      items: [],
      points: { current: 0 }
    };
    const remote = {
      schemaVersion: 1,
      kind: 'collection',
      edition: 'wh40k11ed',
      revision: crypto.randomUUID(),
      collection: { ...collection, name: 'Original' }
    };
    await storage.receiveRemoteCollection(remote, cycle, signal);
    await storage.saveCollection(collection, scope);
    const first = { ...remote, revision: crypto.randomUUID() };
    await storage.receiveRemoteCollection(first, cycle, signal);
    const [snapshot] = await storage.getCollectionConflicts(scope);
    const resolution = await storage.resolveCollectionConflict(snapshot, { kind: 'local' }, signal);
    const later = {
      ...remote,
      revision: crypto.randomUUID(),
      collection: { ...collection, name: 'Changed again' }
    };
    await storage.receiveRemoteCollection(later, cycle, signal);
    const [next] = await storage.getCollectionConflicts(scope);
    const stale = await storage.resolveCollectionConflict(snapshot, { kind: 'server' }, signal);
    const local = await storage.getCollection('c');
    const record = await storage.getCollectionTransfer('c', scope);
    return {
      resolution,
      stale,
      local,
      remote: next.record.conflict,
      base: record.revision,
      revision: first.revision
    };
  });
  expect(result.resolution).toEqual({ kind: 'resolved', copyId: null, queued: true });
  expect(result.stale).toEqual({ kind: 'stale' });
  expect(result.base).toBe(result.revision);
  expect(result.local).toMatchObject({ name: 'Local' });
  expect(result.remote).toMatchObject({ collection: { name: 'Changed again' } });
});
