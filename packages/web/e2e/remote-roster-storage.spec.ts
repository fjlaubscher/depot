import { expect, test, type Page } from '@playwright/test';
const path = '/src/data/offline-storage.ts';
const document = {
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  roster: {
    id: 'remote',
    name: 'Remote',
    factionId: 'SM',
    dataVersion: 'old-catalogue',
    collectionId: 'remote-collection',
    detachments: [],
    points: { current: 80, max: 2000 },
    units: [
      {
        id: 'unit',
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
    warlordUnitId: 'unit',
    enhancements: [
      {
        unitId: 'unit',
        enhancement: { id: 'enh', name: 'Enhancement', cost: '10', detachment: 'D' }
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
        return s.applyRemoteRoster(document, authorization, new AbortController().signal);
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
      const stored = await s.getRoster('remote');
      const record = await s.getRosterSync('remote', authorization.scope);
      const refreshPath = '/src/utils/refresh-user-data.ts';
      const { hydrateRoster, rebindRosterUnits } = await import(refreshPath);
      const getDatasheet = async () => null;
      const getFactionManifest = async () => null;
      const hydrated = await hydrateRoster(stored, { getDatasheet, getFactionManifest });
      const { summary } = await rebindRosterUnits(
        stored.units,
        'space-marines',
        getDatasheet,
        getFactionManifest
      );
      const replay = await s.applyRemoteRoster(
        { ...document, roster: { ...document.roster, name: 'Changed' } },
        authorization,
        new AbortController().signal
      );
      const undated = structuredClone(document);
      undated.roster.id = 'undated';
      delete (undated.roster as Partial<typeof undated.roster>).createdAt;
      delete (undated.roster as Partial<typeof undated.roster>).updatedAt;
      await s.applyRemoteRoster(undated, authorization, new AbortController().signal);
      return {
        stored,
        hydrated,
        summary,
        record,
        replay,
        after: await s.getRoster('remote'),
        undated: await s.getRoster('undated')
      };
    },
    { path, document, authorization }
  );
  expect(result.summary).toEqual({ ok: 0, partial: 0, missing: 1 });
  expect(result.hydrated.dataVersion).toBe(document.roster.dataVersion);
  expect(result.hydrated.units[0].datasheet.name).toBe('Missing');
  expect(result.stored).toEqual(document.roster);
  expect(result.after).toEqual(document.roster);
  expect(result.replay).toBe('already_present');
  expect(result.record).toEqual({
    revision: document.revision,
    pending: null,
    blocked: false,
    queued: null,
    rejection: null
  });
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
        s.applyRemoteRoster(doc, auth, signal);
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
        if (this.name === 'rosterSync')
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
        roster: await s.getRoster('remote'),
        record: await s.getRosterSync('remote', authorization.scope)
      };
      const conflicts = [];
      for (const record of [
        { revision: null, pending: { operationId: document.revision, body: '{}' }, blocked: false },
        { revision: null, pending: null, blocked: true },
        { revision: document.revision, pending: null, blocked: false }
      ]) {
        await write('rosterSync', record, key);
        conflicts.push(await fails(apply()));
      }
      const tx = db.transaction('rosterSync', 'readwrite');
      tx.objectStore('rosterSync').delete(key);
      await new Promise<void>((resolve) => {
        tx.oncomplete = () => resolve();
      });
      const local = { ...document.roster, name: 'Local concurrent work' };
      const localWrite = write('rosters', local);
      const received = apply();
      await localWrite;
      const concurrent = await received;
      const stored = await s.getRoster('remote');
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
        after: await s.getRoster('remote')
      };
    },
    { path, document, authorization }
  );
  expect(result.rollback).toBe(true);
  expect(result.afterRollback).toEqual({ roster: null, record: null });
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
test('reads a remote deletion without removing a local roster or its dates', async ({ page }) => {
  const authorization = await initialize(page);
  const result = await page.evaluate(
    async ({ path, document, authorization }) => {
      const { offlineStorage: s } = await import(path);
      await s.applyRemoteRoster(document, authorization, new AbortController().signal);
      const before = await s.getRosterStrict('remote');
      const readPath = '/src/data/sync/roster-read.ts';
      const { readRemoteRoster } = await import(readPath);
      const marker = {
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: document.revision,
        id: 'remote',
        deleted: true,
        updatedAt: null
      };
      const found = await readRemoteRoster(
        { signal: new AbortController().signal, getRoster: async () => Response.json(marker) },
        'remote'
      );
      let rejected = false;
      try {
        await s.applyRemoteRoster(found.document, authorization, new AbortController().signal);
      } catch {
        rejected = true;
      }
      return { found, rejected, before, after: await s.getRosterStrict('remote') };
    },
    { path, document, authorization }
  );
  expect(result.found.status).toBe('found');
  expect(result.rejected).toBe(true);
  expect(result.after).toEqual(result.before);
});
