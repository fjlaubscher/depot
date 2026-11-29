import { expect, test } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const operationId = '12345678-1234-4123-8123-123456789abc';
const roster = {
  id: 'r',
  name: 'Latest',
  factionId: 'SM',
  units: [],
  detachments: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  createdAt: '2026-11-14T00:00:00.000Z',
  updatedAt: '2026-11-15T00:00:00.000Z'
};
for (const version of [12, 13, 14]) {
  test(`migrates v${version} tracking without losing uncertain bytes or newer local work`, async ({
    page
  }) => {
    await page.goto('/data/index.json');
    const result = await page.evaluate(
      async ({ path, version, roster, operationId }) => {
        const request = <T>(r: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
        const open = indexedDB.open('depot-offline', version);
        open.onupgradeneeded = () => {
          for (const n of ['rosters', 'collections'])
            open.result.createObjectStore(n, { keyPath: 'id' });
          for (const n of [
            'settings',
            'personalState',
            'userData',
            'manualBackups',
            'syncControl',
            'syncCycles',
            'factionIndex',
            'factionManifests',
            'datasheets',
            ...(version === 14 ? ['collectionTransfers'] : [])
          ])
            open.result.createObjectStore(n);
        };
        const db = await request(open);
        const tx = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
        const body = JSON.stringify(
          {
            schemaVersion: 1,
            kind: 'roster',
            edition: 'wh40k11ed',
            operationId,
            expectedRevision: null,
            roster: { ...roster, name: 'Old' }
          },
          null,
          2
        );
        const legacy = { revision: null, pending: { operationId, body }, blocked: false };
        for (const id of ['r', 'confirmed', 'conflict', 'untracked'])
          tx.objectStore('rosters').put({ ...roster, id });
        tx.objectStore('manualBackups').put(legacy, ['a', 1, 'r']);
        tx.objectStore('manualBackups').put(
          { revision: operationId, pending: null, blocked: false },
          ['a', 1, 'confirmed']
        );
        tx.objectStore('manualBackups').put({ ...legacy, blocked: true }, ['a', 1, 'conflict']);
        tx.objectStore('manualBackups').put(legacy, ['a', 1, 'deleted']);
        tx.objectStore('manualBackups').put(legacy, ['b', 1, 'r']);
        tx.objectStore('personalState').put(
          { accountId: 'a', generation: 1, transitionId: null },
          'current'
        );
        tx.objectStore('settings').put({ syncEnabled: true }, 'settings');
        tx.objectStore('syncCycles').put({ day: '2026-11-14', count: 3, last: 1 }, 'a');
        tx.objectStore('factionManifests').put('cached', 'sm');
        tx.objectStore('userData').put('v1', 'data-version');
        if (version === 14) tx.objectStore('collectionTransfers').put(legacy, ['a', 1, 'r']);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        db.close();
        const { offlineStorage: s } = await import(path);
        await s.getPersonalState();
        const upgraded = await request(indexedDB.open('depot-offline'));
        const read = (store: string, key: IDBValidKey) =>
          request(upgraded.transaction(store).objectStore(store).get(key));
        const records = await Promise.all(
          ['r', 'confirmed', 'conflict', 'deleted', 'untracked'].map((id) =>
            read('rosterSync', ['a', 1, id])
          )
        );
        const result = {
          version: upgraded.version,
          oldStore: upgraded.objectStoreNames.contains('manualBackups'),
          records,
          foreign: await read('rosterSync', ['b', 1, 'r']),
          cycle: await read('syncCycles', 'a'),
          cached: await read('factionManifests', 'sm'),
          dataVersion: await read('userData', 'data-version'),
          collection: await read('collectionTransfers', ['a', 1, 'r']),
          body
        };
        upgraded.close();
        return result;
      },
      { path, version, roster, operationId }
    );
    expect(result.version).toBe(15);
    expect(result.oldStore).toBe(false);
    expect(result.records[0]).toEqual({
      revision: null,
      pending: { operationId, body: result.body },
      blocked: false,
      queued: {
        kind: 'upsert',
        roster: roster
      },
      rejection: null
    });
    expect(result.records[1]).toMatchObject({
      revision: operationId,
      pending: null,
      queued: { roster: { id: 'confirmed', name: 'Latest' } }
    });
    expect(result.records[2]).toMatchObject({
      blocked: true,
      queued: { roster: { name: 'Latest' } }
    });
    expect(result.records[3].queued).toEqual({ kind: 'delete', updatedAt: null });
    expect(result.records[4]).toBeUndefined();
    expect(result.foreign.queued).toBeNull();
    expect(result.cycle).toEqual({ day: '2026-11-14', count: 3, last: 1 });
    if (version === 14) {
      expect(result.cached).toBe('cached');
      expect(result.dataVersion).toBe('v1');
      expect(result.collection).toEqual({
        revision: null,
        pending: { operationId, body: result.body },
        blocked: false
      });
    }
  });
}

test('failed migration rolls back version, old tracking and local data', async ({ page }) => {
  await page.goto('/data/index.json');
  const result = await page.evaluate(
    async ({ path, roster }) => {
      const request = <T>(r: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
      const open = indexedDB.open('depot-offline', 14);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('rosters', { keyPath: 'id' });
        for (const n of ['personalState', 'manualBackups', 'collectionTransfers'])
          open.result.createObjectStore(n);
      };
      const db = await request(open);
      const tx = db.transaction(['rosters', 'personalState', 'manualBackups'], 'readwrite');
      tx.objectStore('rosters').put(roster);
      tx.objectStore('personalState').put({ accountId: 'a', generation: 1 }, 'current');
      tx.objectStore('manualBackups').put({ revision: null, pending: null, blocked: false }, [
        'a',
        1,
        'r'
      ]);
      await new Promise<void>((resolve) => {
        tx.oncomplete = () => resolve();
      });
      db.close();
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'rosterSync') throw Error('copy failed');
        return original.apply(this, args);
      };
      let failed = false;
      try {
        const { offlineStorage: s } = await import(path);
        await s.getPersonalState();
      } catch {
        failed = true;
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      const reopened = await request(indexedDB.open('depot-offline'));
      const result = {
        failed,
        version: reopened.version,
        old: reopened.objectStoreNames.contains('manualBackups'),
        roster: await request(reopened.transaction('rosters').objectStore('rosters').get('r'))
      };
      reopened.close();
      return result;
    },
    { path, roster }
  );
  expect(result).toEqual({ failed: true, version: 14, old: true, roster });
});

test('new database queues only owned mutations and keeps newer edits through every settlement', async ({
  page,
  context
}) => {
  await page.clock.setFixedTime(new Date('2026-11-25T12:00:00.000Z'));
  await page.goto('/data/index.json');
  await page.evaluate(
    async ({ path, roster, operationId }) => {
      const { offlineStorage: s } = await import(path);
      const assert = (condition: unknown, message: string) => {
        if (!condition) throw Error(message);
      };
      const initial = await s.getPersonalState();
      await s.saveRoster(roster, initial);
      const open = indexedDB.open('depot-offline');
      const db = await new Promise<IDBDatabase>((resolve) => {
        open.onsuccess = () => resolve(open.result);
      });
      const read = <T = any>(store: string, key: IDBValidKey) =>
        new Promise<T>((resolve, reject) => {
          const r = db.transaction(store).objectStore(store).get(key);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
      assert(!(await read('rosterSync', ['a', 1, 'r'])), 'anonymous mutation queued');
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      assert(!(await s.getRosterSync('r', scope)), 'attachment invented work');
      await s.saveRoster({ ...roster, name: 'A' }, scope);
      await s.saveRoster({ ...roster, name: 'B' }, scope);
      let current = await s.getRosterSync('r', scope);
      assert(current.queued.roster.name === 'B', 'did not coalesce');
      const body = () =>
        JSON.stringify({
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          operationId,
          expectedRevision: current.revision,
          roster: current.queued.roster
        });
      const now = Date.now();
      const a = await s.prepareRosterTransfer('r', body(), scope, now);
      assert((await s.getRosterSync('r', scope)).queued === null, 'queue not moved');
      await s.saveRoster({ ...roster, name: 'C' }, scope);
      await s.settleRosterTransfer(
        a,
        { kind: 'confirmed', revision: operationId },
        new AbortController().signal
      );
      current = await s.getRosterSync('r', scope);
      assert(
        current.revision === operationId && current.queued.roster.name === 'C' && !current.pending,
        'confirmation erased C'
      );
      const b = await s.prepareRosterTransfer('r', body(), scope, now + 1200000);
      await s.deleteRoster('r', scope);
      const deletion = (await s.getRosterSync('r', scope)).queued;
      assert(
        deletion.kind === 'delete' &&
          new Date(deletion.updatedAt).toISOString() === deletion.updatedAt,
        'missing deletion date'
      );
      await s.settleRosterTransfer(b, { kind: 'rejected' }, new AbortController().signal);
      assert((await s.getRosterSync('r', scope)).queued.kind === 'delete', 'refusal erased delete');
      await s.saveRoster({ ...roster, name: 'Recreated' }, scope);
      current = await s.getRosterSync('r', scope);
      const c = await s.prepareRosterTransfer('r', body(), scope, now + 2400000);
      await s.settleRosterTransfer(c, { kind: 'rejected' }, new AbortController().signal);
      current = await s.getRosterSync('r', scope);
      assert(current.queued.roster.name === 'Recreated', 'refused work lost');
      const d = await s.prepareRosterTransfer('r', body(), scope, now + 3600000);
      await s.saveRoster({ ...roster, name: 'Newer' }, scope);
      await s.settleRosterTransfer(d, { kind: 'operation_reused' }, new AbortController().signal);
      current = await s.getRosterSync('r', scope);
      assert(
        current.rejection === 'operation_reused' &&
          current.pending.body === d.body &&
          current.queued.roster.name === 'Newer',
        'reused operation lost'
      );
      const before = await s.getSyncAvailability(scope, now + 4800000);
      let refused = false;
      try {
        await s.prepareRosterTransfer('r', body(), scope, now + 4800000);
      } catch {
        refused = true;
      }
      assert(
        refused &&
          JSON.stringify(await s.getSyncAvailability(scope, now + 4800000)) ===
            JSON.stringify(before),
        'reused operation retried'
      );
      await s.setSyncEnabled(false);
      await s.saveRoster({ ...roster, name: 'Offline' }, scope);
      await s.deleteRoster('deleted', scope);
      assert(
        (await read('rosterSync', ['a', 1, 'r'])).queued.roster.name === 'Offline',
        'disabled sync lost edit'
      );
      assert((await read('syncCycles', 'a')).count === 4, 'local mutation consumed cycle');
      db.close();
    },
    { path, roster, operationId }
  );
  const other = await context.newPage();
  await other.goto('/data/index.json');
  const persisted = await other.evaluate(async (path) => {
    const { offlineStorage: s } = await import(path);
    await s.setSyncEnabled(true);
    return s.getRosterSync('r', { accountId: 'a', generation: 1 });
  }, path);
  expect(persisted).toMatchObject({
    rejection: 'operation_reused',
    pending: { operationId },
    queued: { roster: { name: 'Offline' } }
  });
});

test('mutations wait for commit, roll back together, reject stale preparation and keep oversized work', async ({
  page
}) => {
  await page.goto('/data/index.json');
  await page.evaluate(
    async ({ path, roster, operationId }) => {
      const { offlineStorage: s } = await import(path);
      const assert = (ok: unknown, why: string) => {
        if (!ok) throw Error(why);
      };
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const original = IDBObjectStore.prototype.put;
      let committed = false;
      IDBObjectStore.prototype.put = function (...args) {
        const r = original.apply(this, args);
        if (this.name === 'rosterSync') {
          const complete = this.transaction.oncomplete;
          this.transaction.oncomplete = function (event) {
            committed = true;
            complete?.call(this, event);
          };
        }
        return r;
      };
      try {
        await s.saveRoster(roster, scope);
        assert(committed, 'promise resolved before commit');
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      const before = await s.getRosterSync('r', scope);
      for (const action of ['save', 'delete']) {
        IDBObjectStore.prototype.put = function (...args) {
          const r = original.apply(this, args);
          if (this.name === 'rosterSync') this.transaction.abort();
          return r;
        };
        let failed = false;
        try {
          if (action === 'save') await s.saveRoster({ ...roster, name: 'Lost' }, scope);
          else await s.deleteRoster('r', scope);
        } catch {
          failed = true;
        } finally {
          IDBObjectStore.prototype.put = original;
        }
        assert(failed, 'partial mutation accepted');
        assert((await s.getRoster('r')).name === 'Latest', 'document partially changed');
        assert(
          JSON.stringify(await s.getRosterSync('r', scope)) === JSON.stringify(before),
          'queue partially changed'
        );
      }
      const body = JSON.stringify({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        operationId,
        expectedRevision: null,
        roster: before.queued.roster
      });
      await s.saveRoster({ ...roster, name: 'Newer' }, scope);
      let stale = false;
      try {
        await s.prepareRosterTransfer('r', body, scope, Date.now());
      } catch (e) {
        stale = e.code === 'stale_base';
      }
      assert(
        stale && (await s.getSyncAvailability(scope, Date.now())).remaining === 5,
        'stale proposal consumed cycle'
      );
      await s.saveRoster({ ...roster, name: 'x'.repeat(300000) }, scope);
      const large = await s.getRosterSync('r', scope);
      assert(
        large.queued.roster.name.length === 300000 &&
          (await s.getRoster('r')).name.length === 300000,
        'oversized save lost'
      );
      let failed = false;
      try {
        await s.prepareRosterTransfer(
          'r',
          JSON.stringify({ ...JSON.parse(body), roster: large.queued.roster }),
          scope,
          Date.now()
        );
      } catch {
        failed = true;
      }
      assert(
        failed && (await s.getRosterSync('r', scope)).queued.roster.name.length === 300000,
        'oversized preparation lost work'
      );
      assert(
        (await s.getSyncAvailability(scope, Date.now())).remaining === 5,
        'invalid body consumed cycle'
      );
      const originalGet = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (...args) {
        const r = originalGet.apply(this, args);
        if (this.name === 'rosters') this.transaction.abort();
        return r;
      };
      let readFailed = false;
      try {
        await s.getRosterStrict('r');
      } catch {
        readFailed = true;
      } finally {
        IDBObjectStore.prototype.get = originalGet;
      }
      assert(readFailed, 'transfer read failure became missing document');
    },
    { path, roster, operationId }
  );
});

test('two tabs preserve uncertain attempts, deletions and conflict work; disconnect purges atomically', async ({
  page,
  context
}) => {
  await page.goto('/data/index.json');
  const attempt = await page.evaluate(
    async ({ path, roster, operationId }) => {
      const { offlineStorage: s } = await import(path);
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      await s.saveRoster(roster, scope);
      const record = await s.getRosterSync('r', scope);
      const body = JSON.stringify({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        operationId,
        expectedRevision: null,
        roster: record.queued.roster
      });
      return s.prepareRosterTransfer('r', body, scope, Date.now());
    },
    { path, roster, operationId }
  );
  const other = await context.newPage();
  await other.goto('/data/index.json');
  await other.evaluate(
    async ({ path, roster, scope }) => {
      const { offlineStorage: s } = await import(path);
      await s.saveRoster({ ...roster, name: 'Other tab' }, scope);
    },
    { path, roster, scope: attempt.scope }
  );
  await page.reload();
  const replay = await page.evaluate(
    async ({ path, attempt }) => {
      const { offlineStorage: s } = await import(path);
      const record = await s.getRosterSync('r', attempt.scope);
      if (record.queued.roster.name !== 'Other tab') throw Error('other tab edit lost');
      return s.prepareRosterTransfer('r', '{}', attempt.scope, Date.now() + 1200000);
    },
    { path, attempt }
  );
  expect(replay.body).toBe(attempt.body);
  await other.evaluate(
    async ({ path, scope }) => {
      const { offlineStorage: s } = await import(path);
      await s.deleteRoster('r', scope);
    },
    { path, scope: attempt.scope }
  );
  await page.evaluate(
    async ({ path, attempt, roster }) => {
      const { offlineStorage: s } = await import(path);
      const assert = (ok: unknown, why: string) => {
        if (!ok) throw Error(why);
      };
      const fails = async (work: Promise<unknown>) => {
        try {
          await work;
          return false;
        } catch {
          return true;
        }
      };
      const signal = new AbortController().signal;
      const scope = attempt.scope;
      await s.setSyncEnabled(false);
      assert(
        await fails(
          s.settleRosterTransfer(
            attempt,
            { kind: 'confirmed', revision: attempt.operationId },
            signal
          )
        ),
        'disabled response accepted'
      );
      await s.setSyncEnabled(true);
      assert(
        await fails(
          s.settleRosterTransfer(
            attempt,
            { kind: 'confirmed', revision: attempt.operationId },
            signal
          )
        ),
        'stale transfer generation accepted'
      );
      const fresh = await s.prepareRosterTransfer('r', '{}', scope, Date.now() + 2400000);
      await s.settleRosterTransfer(
        fresh,
        { kind: 'confirmed', revision: fresh.operationId },
        signal
      );
      assert(
        (await s.getRosterSync('r', scope)).queued.kind === 'delete',
        'confirmation lost deletion'
      );
      await s.saveRoster(roster, scope);
      const record = await s.getRosterSync('r', scope);
      const body = JSON.stringify({
        ...JSON.parse(attempt.body),
        operationId: crypto.randomUUID(),
        expectedRevision: record.revision,
        roster: record.queued.roster
      });
      const next = await s.prepareRosterTransfer('r', body, scope, Date.now() + 3600000);
      await s.saveRoster({ ...roster, name: 'Conflict work' }, scope);
      await s.settleRosterTransfer(next, { kind: 'conflict' }, signal);
      const before = await s.getRosterSync('r', scope);
      assert(
        before.blocked && before.queued.roster.name === 'Conflict work',
        'conflict lost newer work'
      );
      await s.beginPersonalTransition(scope, 'cancel');
      await s.cancelPersonalTransition('cancel');
      assert(
        JSON.stringify(await s.getRosterSync('r', scope)) === JSON.stringify(before),
        'cancel purged work'
      );
      await s.beginPersonalTransition(scope, 'fail');
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const r = original.apply(this, args);
        if (this.name === 'personalState' && args[0].accountId === null) this.transaction.abort();
        return r;
      };
      try {
        assert(
          await fails(s.finishPersonalTransition(scope, 'fail', null)),
          'partial disconnect accepted'
        );
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      await s.cancelPersonalTransition('fail');
      assert(
        (await s.getPersonalState()).accountId === 'a' &&
          JSON.stringify(await s.getRosterSync('r', scope)) === JSON.stringify(before),
        'failed disconnect lost attachment or queue'
      );
      const available = await s.getSyncAvailability(scope, Date.now() + 4800000);
      await s.beginPersonalTransition(scope, 'disconnect');
      const anonymous = await s.finishPersonalTransition(scope, 'disconnect', null);
      assert((await s.getRoster('r')).name === 'Conflict work', 'disconnect erased document');
      await s.beginPersonalTransition(anonymous, 'reattach');
      const bound = await s.finishPersonalTransition(anonymous, 'reattach', 'a', 'google');
      assert((await s.getRosterSync('r', bound)) === null, 'old work reattached');
      assert(
        (await s.getSyncAvailability(bound, Date.now() + 4800000)).remaining ===
          available.remaining,
        'disconnect reset cycles'
      );
      assert(
        await fails(
          s.settleRosterTransfer(next, { kind: 'confirmed', revision: next.operationId }, signal)
        ),
        'old response accepted'
      );
      assert(await fails(s.saveRoster(roster, scope)), 'old save accepted');
      await s.beginPersonalTransition(bound, 'off');
      const off = await s.finishPersonalTransition(bound, 'off', null);
      await s.beginPersonalTransition(off, 'other');
      const different = await s.finishPersonalTransition(off, 'other', 'b', 'google');
      assert(
        (await s.getRosterSync('r', different)) === null,
        'old work leaked to another account'
      );
    },
    { path, attempt, roster }
  );
});

for (const mode of ['save', 'stored', 'legacy']) {
  test(`preserves selected weapons, abilities and detachments in ${mode} queue projection`, async ({
    page
  }) => {
    await page.goto('/data/index.json');
    const result = await page.evaluate(
      async ({ path, roster, operationId, mode }) => {
        const weapon = { id: 'pistol', name: 'Pistol' };
        const ability = { id: 'shield', name: 'Shield', type: 'Wargear', parameter: '' };
        const detachment = { id: 'd', slug: 'd', name: 'Detachment' };
        const unit = {
          id: 'u',
          datasheet: { id: 'ds', slug: 'ds', name: 'Unit', factionSlug: 'sm' },
          modelCost: { datasheetId: 'ds', line: '1', description: 'One model', cost: '100' },
          selectedWargear: [weapon],
          selectedWargearAbilities: [ability]
        };
        const local: any = { ...roster, detachments: [detachment], units: [unit] };
        if (mode !== 'save') {
          if (mode === 'legacy') {
            delete local.detachments;
            local.detachment = { ...detachment, legend: 'catalogue' };
          }
          const open = indexedDB.open('depot-offline', 14);
          open.onupgradeneeded = () => {
            open.result.createObjectStore('rosters', { keyPath: 'id' });
            for (const n of [
              'personalState',
              'settings',
              'manualBackups',
              'collectionTransfers',
              'syncCycles',
              'syncControl'
            ])
              open.result.createObjectStore(n);
          };
          const db = await new Promise<IDBDatabase>((resolve) => {
            open.onsuccess = () => resolve(open.result);
          });
          const tx = db.transaction(
            ['rosters', 'personalState', 'settings', 'manualBackups'],
            'readwrite'
          );
          tx.objectStore('rosters').put(local);
          tx.objectStore('personalState').put(
            { accountId: 'a', generation: 1, transitionId: null },
            'current'
          );
          tx.objectStore('settings').put({ syncEnabled: true }, 'settings');
          tx.objectStore('manualBackups').put({ revision: null, pending: null, blocked: false }, [
            'a',
            1,
            'r'
          ]);
          await new Promise<void>((resolve) => {
            tx.oncomplete = () => resolve();
          });
          db.close();
        }
        const { offlineStorage: s } = await import(path);
        let scope = { accountId: 'a', generation: 1 };
        if (mode === 'save') {
          const initial = await s.getPersonalState();
          await s.beginPersonalTransition(initial, 'attach');
          scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
          const syncFixtures = '/e2e/sync-fixtures.ts';
          await (await import(syncFixtures)).markReconciled(scope);
          local.units[0].datasheet = { ...unit.datasheet, wargear: [weapon], abilities: [ability] };
          await s.saveRoster(local, scope);
        } else {
          await s.getPersonalState();
          const syncFixtures = '/e2e/sync-fixtures.ts';
          await (await import(syncFixtures)).markReconciled(scope);
        }
        const record = await s.getRosterSync('r', scope);
        const body = JSON.stringify({
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          operationId,
          expectedRevision: null,
          roster: record.queued.roster
        });
        const attempt = await s.prepareRosterTransfer('r', body, scope, Date.now());
        return { queued: JSON.parse(attempt.body).roster, local: await s.getRoster('r') };
      },
      { path, roster, operationId, mode }
    );
    expect(result.queued.units[0].selectedWargear).toEqual([{ id: 'pistol', name: 'Pistol' }]);
    expect(result.queued.units[0].selectedWargearAbilities).toEqual([
      { id: 'shield', name: 'Shield', type: 'Wargear', parameter: '' }
    ]);
    expect(result.local.units[0].selectedWargear).toEqual(result.queued.units[0].selectedWargear);
    expect(result.queued.detachments).toEqual([{ id: 'd', slug: 'd', name: 'Detachment' }]);
    expect(result.queued).not.toHaveProperty('detachment');
    expect(result.queued.units[0].datasheet).not.toHaveProperty('wargear');
  });
}
