import { expect, test } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const operationId = '12345678-1234-4123-8123-123456789abc';
const roster = {
  id: 'r',
  name: 'Local',
  factionId: 'SM',
  units: [],
  detachments: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  createdAt: '2026-11-14T00:00:00.000Z'
};
const body = JSON.stringify({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null,
  roster
});
test('migration, immutable pending bytes, shared limits, rollback and disconnect preserve local data', async ({
  page,
  context
}) => {
  await page.goto('/data/index.json');
  await page.evaluate(async (roster) => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('depot-offline', 12);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('rosters', { keyPath: 'id' });
        for (const name of ['settings', 'personalState', 'userData'])
          open.result.createObjectStore(name);
      };
      open.onsuccess = () => resolve(open.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction(['rosters', 'settings', 'personalState', 'userData'], 'readwrite');
      tx.objectStore('rosters').put(roster);
      tx.objectStore('settings').put({ syncEnabled: true, language: 'en' }, 'settings');
      tx.objectStore('personalState').put(
        { accountId: 'a', generation: 1, transitionId: null },
        'current'
      );
      tx.objectStore('userData').put(['bookmark'], 'bookmarks');
      tx.oncomplete = () => resolve();
    });
    db.close();
  }, roster);
  await page.evaluate(async (path) => {
    const { offlineStorage } = await import(path);
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(await offlineStorage.getPersonalState());
  }, path);
  const admit = (target = page, now = Date.UTC(2026, 10, 14), bytes = body) =>
    target.evaluate(
      async ({ path, now, body }) => {
        const { offlineStorage: s } = await import(path);
        return s.prepareRosterTransfer('r', body, { accountId: 'a', generation: 1 }, now);
      },
      { path, now, body: bytes }
    );
  const first = await admit();
  expect(first.body).toBe(body);
  const other = await context.newPage();
  await other.goto('/data/index.json');
  await expect(admit(other)).rejects.toThrow('limit');
  const second = await admit(other, Date.UTC(2026, 10, 14, 0, 20), body.replace('Local', 'Edited'));
  expect(second.body).toBe(body);
  await page.close();
  await other.reload();
  for (const minute of [40, 60, 80]) await admit(other, Date.UTC(2026, 10, 14, 0, minute));
  await expect(admit(other, Date.UTC(2026, 10, 14, 1, 40))).rejects.toThrow('limit');
  await expect(admit(other, Date.UTC(2026, 10, 13))).rejects.toThrow('limit');
  await other.evaluate(
    async ({ path, first }) => {
      const { offlineStorage: s } = await import(path);
      const scope = first.scope;
      const old = await s.getRosterSync('r', scope);
      await s.setSyncEnabled(false);
      await s.setSyncEnabled(true);
      try {
        await s.settleRosterTransfer(
          first,
          { kind: 'confirmed', revision: first.operationId },
          new AbortController().signal
        );
        throw Error('accepted');
      } catch (e) {
        if ((e as Error).message === 'accepted') throw e;
      }
      if (JSON.stringify(await s.getRosterSync('r', scope)) !== JSON.stringify(old))
        throw Error('changed');
      await s.beginPersonalTransition(scope, 'detach');
      await s.finishPersonalTransition(scope, 'detach', null);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const r = indexedDB.open('depot-offline');
        r.onsuccess = () => resolve(r.result);
      });
      const read = (store: string, key?: string) =>
        new Promise<unknown>((resolve) => {
          const s = db.transaction(store).objectStore(store);
          const r = key ? s.get(key) : s.getAll();
          r.onsuccess = () => resolve(r.result);
        });
      if (((await read('rosterSync')) as unknown[]).length) throw Error('pending survived');
      if (
        JSON.stringify(await read('rosters', 'r')) !==
        JSON.stringify(first ? JSON.parse(first.body).roster : null)
      )
        throw Error('roster changed');
      if (JSON.stringify(await read('userData', 'bookmarks')) !== '["bookmark"]')
        throw Error('bookmarks changed');
      await s.beginPersonalTransition({ accountId: null, generation: 2 }, 'attach');
      const bound = await s.finishPersonalTransition(
        { accountId: null, generation: 2 },
        'attach',
        'a',
        'google'
      );
      if ((await s.getSyncAvailability(bound, Date.UTC(2026, 10, 14, 2))).remaining !== 0)
        throw Error('quota reset');
      db.close();
    },
    { path, first }
  );
});

test('real transaction abort rolls back both admission and settlement; midnight and concurrent slots are enforced', async ({
  page
}) => {
  await page.goto('/data/index.json');
  await page.evaluate(
    async ({ path, body }) => {
      const { offlineStorage: s } = await import(path);
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const open = indexedDB.open('depot-offline');
        open.onsuccess = () => resolve(open.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('rosters', 'readwrite');
        tx.objectStore('rosters').put(JSON.parse(body).roster);
        tx.oncomplete = () => resolve();
      });
      db.close();
      const start = Date.UTC(2026, 10, 14, 23, 50);
      const first = await s.prepareRosterTransfer('r', body, scope, start);
      const old = await s.getRosterSync('r', scope);
      const controller = new AbortController();
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        const result = original.apply(this, args);
        if (this.name === 'rosterSync') queueMicrotask(() => controller.abort());
        return result;
      };
      try {
        let rejected = false;
        try {
          await s.settleRosterTransfer(
            first,
            { kind: 'confirmed', revision: first.operationId },
            controller.signal
          );
        } catch {
          rejected = true;
        }
        if (!rejected) throw Error('aborted settlement committed');
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      if (JSON.stringify(await s.getRosterSync('r', scope)) !== JSON.stringify(old))
        throw Error('pending lost');
      const midnight = Date.UTC(2026, 10, 15);
      try {
        await s.prepareRosterTransfer('r', body, scope, midnight);
        throw Error('accepted');
      } catch (e) {
        if ((e as Error).message === 'accepted') throw e;
      }
      const next = start + 1200000;
      const before = await s.getSyncAvailability(scope, next);
      IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        const result = original.apply(this, args);
        if (this.name === 'rosterSync') this.transaction.abort();
        return result;
      };
      try {
        await s.prepareRosterTransfer('r', body, scope, next);
        throw Error('accepted');
      } catch (e) {
        if ((e as Error).message === 'accepted') throw e;
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      if (JSON.stringify(await s.getSyncAvailability(scope, next)) !== JSON.stringify(before))
        throw Error('aborted cycle retained');
      const outcomes = await Promise.allSettled([
        s.prepareRosterTransfer('r', body, scope, next),
        s.prepareRosterTransfer('r', body, scope, next)
      ]);
      if (outcomes.filter((r) => r.status === 'fulfilled').length !== 1) throw Error('shared slot');
      const admitted = (
        outcomes.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<typeof first>
      ).value;
      const committed = new AbortController();
      await s.settleRosterTransfer(
        admitted,
        { kind: 'confirmed', revision: admitted.operationId },
        committed.signal
      );
      committed.abort();
      const confirmed = await s.getRosterSync('r', scope);
      if (confirmed.revision !== admitted.operationId || confirmed.pending !== null)
        throw Error('commit undone');
      const remaining = (await s.getSyncAvailability(scope, next)).remaining;
      if (remaining !== 4) throw Error('midnight did not reset day');
      if ((await s.getSyncAvailability(scope, start)).remaining !== remaining)
        throw Error('clock rollback reset count');
    },
    { path, body }
  );
});
