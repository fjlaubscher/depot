import { expect, test } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const collection = {
  id: 'c',
  name: 'Before PUT',
  factionId: 'SM',
  items: [],
  points: { current: 42 }
};
for (const lost of [false, true])
  test(`preserves_local_edits_during_${lost ? 'lost' : 'confirmed'}_put`, async ({ page }) => {
    // Keep the transport and IndexedDB real; session invalidation is covered by auth tests.
    await page.route('**/src/auth/index.ts', (route) =>
      route.fulfill({
        contentType: 'application/javascript',
        body: `export async function withSyncSession(attempt, work, signal) {
      return work({ signal, putCollection: (id, body) => fetch('/api/sync/collections/' + id, { method: 'PUT', body, signal }), requireConnection() { throw Error('connection_required'); } });
    }`
      })
    );
    await page.goto('/data/index.json');
    const first = await page.evaluate(
      async ({ path, collection }) => {
        const { offlineStorage: s } = await import(path);
        const initial = await s.getPersonalState();
        await s.beginPersonalTransition(initial, 'attach');
        const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
        const syncFixtures = '/e2e/sync-fixtures.ts';
        await (await import(syncFixtures)).markReconciled(scope);
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('depot-offline');
          r.onsuccess = () => resolve(r.result);
        });
        await new Promise<void>((resolve) => {
          const tx = db.transaction('collections', 'readwrite');
          tx.objectStore('collections').put(collection);
          tx.oncomplete = () => resolve();
        });
        db.close();
        return s.prepareCollectionTransfer('c', scope, new AbortController().signal);
      },
      { path, collection }
    );
    const received = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const bodies: string[] = [];
    await page.route('**/api/sync/collections/c', async (route) => {
      const body = route.request().postData()!;
      bodies.push(body);
      received.resolve(body);
      await release.promise;
      if (lost && bodies.length === 1) await route.abort('failed');
      else
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            id: first.id,
            operationId: first.operationId,
            revision: first.operationId
          })
        });
    });
    const send = () =>
      page.evaluate(async (attempt) => {
        const transportPath = '/src/data/sync/collection-write.ts';
        const { writeRemoteCollection } = await import(transportPath);
        return writeRemoteCollection(attempt, new AbortController().signal);
      }, first);
    const sending = send();
    expect(await received.promise).toBe(first.body);
    await page.evaluate(async (collection) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('collections', 'readwrite');
        tx.objectStore('collections').put({ ...collection, name: 'Edited during PUT' });
        tx.oncomplete = () => resolve();
      });
      db.close();
    }, collection);
    release.resolve();
    expect(await sending).toBe(lost ? 'uncertain' : 'confirmed');
    const after = await page.evaluate(
      async ({ path, first }) => {
        const { offlineStorage: s } = await import(path);
        return {
          local: await s.getCollection('c'),
          record: await s.getCollectionTransfer('c', first.scope),
          replay: await s.prepareCollectionTransfer('c', first.scope, new AbortController().signal)
        };
      },
      { path, first }
    );
    expect(after.local).toEqual({ ...collection, name: 'Edited during PUT' });
    if (lost) {
      expect(after.record.pending).toEqual({ operationId: first.operationId, body: first.body });
      expect(after.replay).toEqual(first);
      expect(await send()).toBe('confirmed');
      expect(bodies).toEqual([first.body, first.body]);
    } else {
      expect(after.record).toEqual({ revision: first.operationId, pending: null, blocked: false });
      expect(JSON.parse(after.replay.body).collection).toEqual(after.local);
      expect(JSON.parse(after.replay.body).expectedRevision).toBe(first.operationId);
    }
    expect(
      await page.evaluate(
        async (path) => (await import(path)).offlineStorage.getCollection('c'),
        path
      )
    ).toEqual(after.local);
  });

test('queues a save across reload and cancels an unsent creation on deletion', async ({ page }) => {
  await page.goto('/data/index.json');
  const scope = await page.evaluate(
    async ({ path, collection }) => {
      const { offlineStorage: storage } = await import(path);
      const initial = await storage.getPersonalState();
      await storage.beginPersonalTransition(initial, 'attach');
      const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      await storage.saveCollection(collection, scope);
      return scope;
    },
    { path, collection }
  );
  await page.reload();
  expect(
    await page.evaluate(
      async ({ path, scope }) => {
        const { offlineStorage: storage } = await import(path);
        return storage.listQueuedCollectionIds(scope, new AbortController().signal);
      },
      { path, scope }
    )
  ).toEqual(['c']);
  await page.evaluate(
    async ({ path, scope }) => {
      const { offlineStorage: storage } = await import(path);
      await storage.deleteCollection('c', scope);
    },
    { path, scope }
  );
  expect(
    await page.evaluate(
      async ({ path, scope }) => {
        const { offlineStorage: storage } = await import(path);
        return storage.listQueuedCollectionIds(scope, new AbortController().signal);
      },
      { path, scope }
    )
  ).toEqual([]);
});

test('unblocks a newer deletion when a 412 replay is then confirmed', async ({ page }) => {
  await page.goto('/data/index.json');
  const state = await page.evaluate(
    async ({ path, collection }) => {
      const { offlineStorage: storage } = await import(path);
      const initial = await storage.getPersonalState();
      await storage.beginPersonalTransition(initial, 'attach');
      const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const signal = new AbortController().signal;
      await storage.saveCollection(collection, scope);
      const first = await storage.prepareCollectionTransfer('c', scope, signal);
      await storage.deleteCollection('c', scope);
      await storage.settleCollectionTransfer(first, { kind: 'conflict' }, signal);
      await storage.settleCollectionTransfer(
        first,
        { kind: 'confirmed', revision: first.operationId },
        signal
      );
      const record = await storage.getCollectionTransfer('c', scope);
      return { record, revision: first.operationId };
    },
    { path, collection }
  );
  expect(state.record).toMatchObject({
    revision: state.revision,
    pending: null,
    queued: { kind: 'delete' },
    blocked: false
  });
});

test('keeps oversized local work and rolls back a save when tracking fails', async ({ page }) => {
  await page.goto('/data/index.json');
  const state = await page.evaluate(
    async ({ path, collection }) => {
      const { offlineStorage: storage } = await import(path);
      const initial = await storage.getPersonalState();
      await storage.beginPersonalTransition(initial, 'attach');
      const scope = await storage.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const signal = new AbortController().signal;
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'collectionTransfers') throw Error('tracking unavailable');
        return original.apply(this, args);
      };
      try {
        await storage.saveCollection(collection, scope).then(
          () => {
            throw Error('Expected storage failure');
          },
          () => {}
        );
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      const rolledBack = await storage.getCollection('c');
      const items = Array.from({ length: 700 }, (_, i) => ({
        id: 'u-' + i,
        datasheet: {
          id: 'captain',
          slug: 'captain',
          name: 'Captain',
          factionSlug: 'space-marines'
        },
        modelCost: { datasheetId: 'captain', line: '1', description: 'x'.repeat(300), cost: '1' },
        selectedWargear: [],
        selectedWargearAbilities: [],
        state: 'sprue'
      }));
      await storage.saveCollection({ ...collection, items }, scope);
      const code = await storage.prepareCollectionTransfer('c', scope, signal).then(
        () => 'sent',
        (error) => error.code
      );
      const record = await storage.getCollectionTransfer('c', scope);
      return {
        rolledBack,
        code,
        refused: record.refused,
        items: (await storage.getCollection('c')).items.length
      };
    },
    { path, collection }
  );
  expect(state).toEqual({ rolledBack: null, code: 'stale_base', refused: true, items: 700 });
});
