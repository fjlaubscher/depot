import { expect, test, type Page } from '@playwright/test';
const storagePath = '/src/data/offline-storage.ts';
const runtimePath = '/src/data/personal-session.ts';
const pullPath = '/src/data/sync/roster-pull.ts';
const document = {
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  revision: '12345678-1234-4123-8123-123456789abc',
  roster: {
    id: 'r',
    name: 'Remote',
    factionId: 'SM',
    detachments: [],
    units: [],
    enhancements: [],
    points: { current: 0, max: 2000 },
    createdAt: '2020-01-01T00:00:00.000Z'
  }
};
async function initialize(page: Page) {
  await page.route('**/src/auth/index.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
    const state = { status: 'connected', enabled: true, identity: { accountId: 'a' }, error: null };
    export const getAuthState = () => state;
    export const subscribeAuth = () => () => {};
    export const authProvider = null;
    export const isAuthCallback = () => false;
    export const initializeAuth = async () => {};
    export const connect = async () => {};
    export const disable = async () => {};
    export const disconnect = async () => {};
    export async function withSyncSession(cycle, work, signal) {
      return work({ signal,
        listRosters: cursor => fetch('/api/sync/rosters' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { signal }),
        getRoster: id => fetch('/api/sync/rosters/' + id, { signal }),
        requireConnection() { throw Error('connection_required'); }
      });
    }
  `
    })
  );
  await page.goto('/data/index.json');
  return page.evaluate(
    async ({ storagePath, runtimePath }) => {
      const { offlineStorage: s } = await import(storagePath);
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      const { initializePersonalSession } = await import(runtimePath);
      await initializePersonalSession();
      return scope;
    },
    { storagePath, runtimePath }
  );
}
async function pull(page: Page, scope: any) {
  return page.evaluate(
    async ({ scope, pullPath }) => {
      const { pullRosters } = await import(pullPath);
      return pullRosters(scope, scope, new AbortController().signal);
    },
    { scope, pullPath }
  );
}
test('receives without sending and reuses a durable GET validator across reloads', async ({
  page
}) => {
  const scope = await initialize(page);
  let lists = 0,
    gets = 0,
    writes = 0;
  await page.route('**/api/sync/rosters**', (route) => {
    if (route.request().method() !== 'GET') writes++;
    if (route.request().url().endsWith('/rosters')) {
      lists++;
      return route.fulfill({ json: { ids: ['r'], nextCursor: null, etags: { r: '"get"' } } });
    }
    gets++;
    return route.fulfill({ json: document, headers: { ETag: '"get"' } });
  });
  expect(await pull(page, scope)).toMatchObject({ applied: 1, stop: 'complete' });
  const before = await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      return { roster: await s.getRosterStrict('r'), record: await s.getRosterSync('r', scope) };
    },
    { storagePath, scope }
  );
  expect(before.roster).toEqual(document.roster);
  expect(before.record).toMatchObject({
    revision: document.revision,
    queued: null,
    pending: null,
    remote: { etag: '"get"', revision: document.revision }
  });
  await page.reload();
  await page.clock.setFixedTime(Date.now() + 1200001);
  expect(await pull(page, scope)).toMatchObject({ unchanged: 1, stop: 'complete' });
  expect({ lists, gets, writes }).toEqual({ lists: 2, gets: 1, writes: 0 });
});

test('persists a conflict against local deletion and displays it in French and English on mobile', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const scope = await initialize(page);
  let current = document;
  await page.route('**/api/sync/rosters**', (route) =>
    route.fulfill(
      route.request().url().endsWith('/rosters')
        ? { json: { ids: ['r'], nextCursor: null } }
        : { json: current, headers: { ETag: '"current"' } }
    )
  );
  await pull(page, scope);
  await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      await s.deleteRoster('r', scope);
    },
    { storagePath, scope }
  );
  current = {
    ...document,
    revision: '22345678-1234-4123-8123-123456789abc',
    roster: { ...document.roster, name: 'Other device' }
  };
  await page.clock.setFixedTime(Date.now() + 1200001);
  expect(await pull(page, scope)).toMatchObject({ conflicts: 1, stop: 'complete' });
  await page.goto('/rosters');
  const notice = page.getByTestId('roster-conflicts-notice');
  await expect(notice).toHaveText(
    /Some lists have changes that conflict with the server. Your local work is preserved./
  );
  await expect(page.getByTestId('empty-rosters')).toBeVisible();
  await expect(notice.getByRole('button', { name: /Examine conflict/ })).toHaveCount(1);
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
  await page.goto('/settings');
  await page.getByLabel('Interface language').selectOption('fr');
  await page.goto('/rosters');
  await expect(notice).toContainText(
    'Certaines listes ont des modifications en conflit avec le serveur. Votre travail local est conservé.'
  );
  await page.reload();
  await expect(notice).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(notice).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('rolls back document and validator together and purges only tracking on disconnect', async ({
  page
}) => {
  const scope = await initialize(page);
  const result = await page.evaluate(
    async ({ storagePath, document, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      const cycle = await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        if (this.name === 'rosterSync') throw new DOMException('Injected', 'QuotaExceededError');
        return original.apply(this, args);
      };
      let rolledBack = false;
      try {
        await s.receiveRemoteRoster(document, '"get"', cycle);
      } catch {
        rolledBack = true;
      } finally {
        IDBObjectStore.prototype.put = original;
      }
      const rollback = {
        roster: await s.getRosterStrict('r'),
        record: await s.getRosterSync('r', scope)
      };
      await s.receiveRemoteRoster(document, '"get"', cycle);
      await s.saveRoster({ ...document.roster, name: 'Local' }, scope);
      const marker = {
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        revision: '22345678-1234-4123-8123-123456789abc',
        id: 'r',
        deleted: true,
        updatedAt: null
      };
      const conflicted = await s.receiveRemoteRoster(marker, '"marker"', cycle);
      await s.setSyncEnabled(false);
      const disabledConflicts = await s.getRosterConflicts(scope);
      await s.setSyncEnabled(true);
      let staleRejected = false;
      try {
        await s.receiveRemoteRoster(marker, '"marker"', cycle);
      } catch {
        staleRejected = true;
      }
      s.finishRosterSyncCycle(cycle);
      await s.beginPersonalTransition(scope, 'detach');
      const anonymous = await s.finishPersonalTransition(scope, 'detach', null);
      await s.beginPersonalTransition(anonymous, 'new');
      const other = await s.finishPersonalTransition(anonymous, 'new', 'b', 'google');
      return {
        rolledBack,
        rollback,
        conflicted,
        disabledConflicts,
        staleRejected,
        roster: await s.getRosterStrict('r'),
        foreignConflicts: await s.getRosterConflicts(other),
        foreignRecord: await s.getRosterSync('r', other)
      };
    },
    { storagePath, document, scope }
  );
  expect(result.rolledBack).toBe(true);
  expect(result.rollback).toEqual({ roster: null, record: null });
  expect(result.conflicted).toBe('conflict');
  expect(result.disabledConflicts).toHaveLength(1);
  expect(result.staleRejected).toBe(true);
  expect(result.roster.name).toBe('Local');
  expect(result.foreignConflicts).toEqual([]);
  expect(result.foreignRecord).toBeNull();
});

test('persists an old editor save as a conflict after remote replacement or deletion in another tab', async ({
  page,
  context
}) => {
  const scope = await initialize(page);
  const prepare = await page.evaluate(
    async ({ storagePath, scope, document }) => {
      const { offlineStorage: s } = await import(storagePath);
      const cycle = await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
      await s.receiveRemoteRoster(document, '"first"', cycle);
      s.finishRosterSyncCycle(cycle);
      return s.getRosterEditorSnapshot('r', scope);
    },
    { storagePath, scope, document }
  );
  const other = await context.newPage();
  await other.goto('/data/index.json');
  for (const deleted of [false, true]) {
    await other.evaluate(
      async ({ storagePath, scope, document, deleted }) => {
        const { offlineStorage: s } = await import(storagePath);
        const open = indexedDB.open('depot-offline');
        const db = await new Promise<IDBDatabase>((resolve) => {
          open.onsuccess = () => resolve(open.result);
        });
        const tx = db.transaction(['syncCycles', 'rosterSync', 'rosters'], 'readwrite');
        tx.objectStore('syncCycles').clear();
        tx.objectStore('rosters').put(document.roster);
        tx.objectStore('rosterSync').put(
          {
            revision: document.revision,
            pending: null,
            queued: null,
            blocked: false,
            rejection: null
          },
          [scope.accountId, scope.generation, 'r']
        );
        await new Promise<void>((resolve) => {
          tx.oncomplete = () => resolve();
        });
        db.close();
        const cycle = await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
        const revision = deleted
          ? '32345678-1234-4123-8123-123456789abc'
          : '22345678-1234-4123-8123-123456789abc';
        await s.receiveRemoteRoster(
          deleted
            ? {
                schemaVersion: 1,
                kind: 'roster',
                edition: 'wh40k11ed',
                revision,
                id: 'r',
                deleted: true,
                updatedAt: '2019-01-01T00:00:00.000Z'
              }
            : { ...document, revision, roster: document.roster },
          '"new"',
          cycle
        );
        s.finishRosterSyncCycle(cycle);
      },
      { storagePath, scope, document, deleted }
    );
    const result = await page.evaluate(
      async ({ storagePath, scope, prepare }) => {
        const { offlineStorage: s } = await import(storagePath);
        let rejected = false;
        try {
          await s.saveRoster({ ...prepare.roster, name: 'Stale editor' }, scope, prepare);
        } catch {
          rejected = true;
        }
        return {
          rejected,
          local: await s.getRosterStrict('r'),
          tracking: await s.getRosterSync('r', scope)
        };
      },
      { storagePath, scope, prepare }
    );
    expect(result.rejected).toBe(false);
    expect(result.local.name).toBe('Stale editor');
    expect(result.tracking.blocked).toBe(true);
    expect(result.tracking.revision).toBe(document.revision);
    expect(result.tracking.queued.roster.name).toBe('Stale editor');
    if (deleted) {
      expect(result.tracking.conflict.deleted).toBe(true);
      expect(result.tracking.conflict).toMatchObject({
        revision: '32345678-1234-4123-8123-123456789abc',
        updatedAt: '2019-01-01T00:00:00.000Z'
      });
    } else expect(result.tracking.conflict.roster.name).toBe('Remote');
  }
});

test('preserves an edit made during GET and caches only the validator of that GET', async ({
  page
}) => {
  const scope = await initialize(page);
  await page.evaluate(
    async ({ storagePath, scope, document }) => {
      const { offlineStorage: s } = await import(storagePath);
      const { transferGeneration } = await s.getSyncAvailability(scope, Date.now());
      await s.applyRemoteRoster(
        document,
        { kind: 'read', scope, transferGeneration },
        new AbortController().signal
      );
    },
    { storagePath, scope, document }
  );
  const changed = { ...document, revision: '22345678-1234-4123-8123-123456789abc' };
  await page.route('**/api/sync/rosters**', async (route) => {
    if (route.request().url().endsWith('/rosters')) {
      await route.fulfill({ json: { ids: ['r'], nextCursor: null, etags: { r: '"listed"' } } });
      return;
    }
    await page.evaluate(
      async ({ storagePath, scope, document }) => {
        const { offlineStorage: s } = await import(storagePath);
        await s.saveRoster({ ...document.roster, name: 'Edited during GET' }, scope);
      },
      { storagePath, scope, document }
    );
    await route.fulfill({ json: changed, headers: { ETag: '"received"' } });
  });
  expect(await pull(page, scope)).toMatchObject({ conflicts: 1, applied: 0, stop: 'complete' });
  const result = await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      return { roster: await s.getRosterStrict('r'), tracking: await s.getRosterSync('r', scope) };
    },
    { storagePath, scope }
  );
  expect(result.roster.name).toBe('Edited during GET');
  expect(result.tracking).toMatchObject({
    revision: document.revision,
    blocked: true,
    conflict: changed,
    remote: { etag: '"received"', revision: changed.revision }
  });
});

test('resumes the unfinished page and its validators after reopening IndexedDB', async ({
  page
}) => {
  const scope = await initialize(page);
  const second = { ...document, roster: { ...document.roster, id: 's' } };
  const cursors: (string | null)[] = [];
  const reads: string[] = [];
  let interrupted = true;
  await page.route('**/api/sync/rosters**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/rosters')) {
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      return route.fulfill({
        json:
          cursor === null
            ? { ids: [], nextCursor: 'second' }
            : { ids: ['r', 's'], nextCursor: null, etags: { r: '"cached"' } }
      });
    }
    const id = url.pathname.split('/').pop()!;
    reads.push(id);
    if (id === 's' && interrupted)
      return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: id === 'r' ? document : second, headers: { ETag: '"cached"' } });
  });
  expect(await pull(page, scope)).toMatchObject({ applied: 1, stop: 'partial' });
  interrupted = false;
  await page.reload();
  await page.clock.setFixedTime(Date.now() + 1200001);
  expect(await pull(page, scope)).toMatchObject({ applied: 1, unchanged: 1, stop: 'complete' });
  expect(cursors).toEqual([null, 'second', 'second']);
  expect(reads).toEqual(['r', 's', 's']);
});
