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
    factionSlug: 'space-marines',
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
        putRoster: (id, body) => fetch('/api/sync/rosters/' + id, { method: 'PUT', body, signal }),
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
test('clarifies only a frozen blocked attempt durably under real IndexedDB', async ({ page }) => {
  const scope = await initialize(page);
  let puts = 0;
  const remote = { ...document, revision: '32345678-1234-4123-8123-123456789abc' };
  await page.route('**/api/sync/rosters/r', (route) => {
    if (route.request().method() === 'PUT') puts++;
    return route.fulfill({ json: remote });
  });
  await page.evaluate(
    async ({ storagePath, scope, document }) => {
      const { offlineStorage: s } = await import(storagePath);
      await s.saveRoster({ ...document.roster, name: 'Local' }, scope);
      const record = await s.getRosterSync('r', scope);
      const body = JSON.stringify({
        schemaVersion: 1,
        kind: 'roster',
        edition: 'wh40k11ed',
        operationId: document.revision,
        expectedRevision: null,
        roster: record.queued.roster
      });
      const cycle = await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
      await s.prepareRosterTransfer('r', body, scope, Date.now(), cycle);
      const attempt = {
        scope,
        transferGeneration: cycle.transferGeneration,
        id: 'r',
        operationId: document.revision,
        body
      };
      await s.settleRosterTransfer(attempt, { kind: 'conflict' }, cycle.signal);
      s.finishRosterSyncCycle(cycle);
      await s.saveRoster({ ...document.roster, name: 'Following edit' }, scope);
    },
    { storagePath, scope, document }
  );
  await page.clock.setFixedTime(Date.now() + 1200001);
  await page.evaluate(async (scope) => {
    const { pushQueuedRosters } = await import('/src/data/sync/roster-write.ts');
    await pushQueuedRosters(scope, new AbortController().signal);
  }, scope);
  await page.reload();
  const result = await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      return { local: await s.getRosterStrict('r'), record: await s.getRosterSync('r', scope) };
    },
    { storagePath, scope }
  );
  expect(result.local.name).toBe('Following edit');
  expect(result.record).toMatchObject({
    pending: null,
    blocked: true,
    revision: null,
    queued: { kind: 'upsert', roster: { name: 'Following edit' } },
    conflict: remote
  });
  expect(puts).toBe(0);
});

async function conflict(page: Page, scope: any) {
  return page.evaluate(
    async ({ storagePath, scope, document }) => {
      const { offlineStorage: s } = await import(storagePath);
      await s.saveRoster(
        { ...document.roster, name: 'Local', updatedAt: '2021-01-01T00:00:00Z' },
        scope
      );
      const cycle = await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
      await s.receiveRemoteRoster(document, '"remote"', cycle);
      s.finishRosterSyncCycle(cycle);
      return s.getRosterConflict('r', scope);
    },
    { storagePath, scope, document }
  );
}

test('two tabs consume one snapshot once, preserve copies on reload and protect stale editors', async ({
  page,
  context
}) => {
  const scope = await initialize(page);
  const shown = await conflict(page, scope);
  const editor = await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      return s.getRosterEditorSnapshot('r', scope);
    },
    { storagePath, scope }
  );
  const other = await context.newPage();
  await other.goto('/data/index.json');
  const resolve = (tab: Page) =>
    tab.evaluate(
      async ({ storagePath, shown }) => {
        const { offlineStorage: s } = await import(storagePath);
        return s.resolveRosterConflict(shown, { kind: 'both', copyName: 'Local (conflict)' });
      },
      { storagePath, shown }
    );
  const results = await Promise.all([resolve(page), resolve(other)]);
  expect(results.map((r) => r.kind).sort()).toEqual(['resolved', 'stale']);
  await page.reload();
  const after = await page.evaluate(
    async ({ storagePath, scope, editor, document }) => {
      const { offlineStorage: s } = await import(storagePath);
      let stale = false;
      try {
        await s.saveRoster({ ...document.roster, name: 'Stale editor' }, scope, editor);
      } catch {
        stale = true;
      }
      const rosters = await s.getAllRosters();
      const copy = rosters.find((r: any) => r.id !== 'r');
      return {
        stale,
        rosters,
        copyRecord: await s.getRosterSync(copy.id, scope),
        conflicts: await s.getRosterConflicts(scope)
      };
    },
    { storagePath, scope, editor, document }
  );
  expect(after.stale).toBe(false);
  expect(after.rosters.map((r: any) => r.name).sort()).toEqual([
    'Local (conflict)',
    'Stale editor'
  ]);
  expect(after.copyRecord).toMatchObject({
    revision: null,
    pending: null,
    blocked: false,
    queued: { kind: 'upsert' }
  });
  expect(after.conflicts).toEqual([{ id: 'r', document }]);
});

test('rolls back copy and original together and resolves locally while disabled', async ({
  page
}) => {
  const scope = await initialize(page);
  const shown = await conflict(page, scope);
  const result = await page.evaluate(
    async ({ storagePath, scope, shown }) => {
      const { offlineStorage: s } = await import(storagePath);
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
        if (this.name === 'rosterSync') throw new DOMException('Injected', 'QuotaExceededError');
        return add.apply(this, args);
      };
      let failed = false;
      try {
        await s.resolveRosterConflict(shown, { kind: 'both', copyName: 'Copy' });
      } catch {
        failed = true;
      } finally {
        IDBObjectStore.prototype.add = add;
      }
      const before = {
        rosters: await s.getAllRosters(),
        conflict: await s.getRosterConflict('r', scope)
      };
      await s.setSyncEnabled(false);
      const resolved = await s.resolveRosterConflict(shown, { kind: 'local' });
      return { failed, before, resolved, record: await s.getRosterSync('r', scope) };
    },
    { storagePath, scope, shown }
  );
  expect(result.failed).toBe(true);
  expect(result.before.rosters.map((r: any) => r.name)).toEqual(['Local']);
  expect(result.before.conflict).toEqual(shown);
  expect(result.resolved).toEqual({ kind: 'resolved', queued: true, copyId: null });
  expect(result.record).toMatchObject({
    revision: document.revision,
    queued: { kind: 'upsert', roster: { name: 'Local' } },
    blocked: false
  });
});

test('keeps stored orphan references in a durable independent copy', async ({ page }) => {
  const scope = await initialize(page);
  const shown = await conflict(page, scope);
  const result = await page.evaluate(
    async ({ storagePath, scope, shown }) => {
      const { offlineStorage: s } = await import(storagePath);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open('depot-offline');
        request.onsuccess = () => resolve(request.result);
      });
      const local = {
        ...shown.local,
        warlordUnitId: 'missing-unit',
        enhancements: [
          {
            unitId: 'missing-unit',
            enhancement: { id: 'missing-enhancement', name: 'Old', cost: '25', detachment: 'Old' }
          }
        ],
        points: { current: 937, max: 2000 }
      };
      await new Promise<void>((resolve) => {
        const tx = db.transaction('rosters', 'readwrite');
        tx.objectStore('rosters').put(local);
        tx.oncomplete = () => resolve();
      });
      const current = await s.getRosterConflict('r', scope);
      const resolution = await s.resolveRosterConflict(current, {
        kind: 'both',
        copyName: 'Local (conflict)'
      });
      return { resolution, copy: await s.getRosterStrict(resolution.copyId) };
    },
    { storagePath, scope, shown }
  );
  expect(result.copy).toMatchObject({
    name: 'Local (conflict)',
    warlordUnitId: 'missing-unit',
    enhancements: [{ unitId: 'missing-unit' }],
    points: { current: 937, max: 2000 }
  });
});

test('records choices offline, refuses obsolete generations and preserves a refused conditional replacement', async ({
  page,
  context
}) => {
  const scope = await initialize(page);
  const shown = await conflict(page, scope);
  await context.setOffline(true);
  expect(
    await page.evaluate(
      async ({ storagePath, shown }) => {
        const { offlineStorage: s } = await import(storagePath);
        return s.resolveRosterConflict(shown, { kind: 'local' });
      },
      { storagePath, shown }
    )
  ).toMatchObject({ kind: 'resolved', queued: true });
  await context.setOffline(false);
  let expectedRevision: string | null = null;
  await page.route('**/api/sync/rosters/r', (route) => {
    if (route.request().method() === 'PUT') {
      expectedRevision = route.request().postDataJSON().expectedRevision;
      return route.fulfill({ status: 412, json: { error: 'revision_conflict' } });
    }
    return route.fulfill({
      json: { ...document, revision: '42345678-1234-4123-8123-123456789abc' }
    });
  });
  await page.clock.setFixedTime(Date.now() + 1200001);
  const result = await page.evaluate(
    async ({ storagePath, scope, shown }) => {
      const { offlineStorage: s } = await import(storagePath);
      const { pushQueuedRosters } = await import('/src/data/sync/roster-write.ts');
      await pushQueuedRosters(scope, new AbortController().signal);
      const local = await s.getRosterStrict('r');
      const record = await s.getRosterSync('r', scope);
      await s.beginPersonalTransition(scope, 'leave');
      await s.finishPersonalTransition(scope, 'leave', null);
      let obsolete = false;
      try {
        await s.resolveRosterConflict(shown, { kind: 'server' });
      } catch {
        obsolete = true;
      }
      return { local, record, obsolete, remaining: await s.getRosterStrict('r') };
    },
    { storagePath, scope, shown }
  );
  expect(expectedRevision).toBe(document.revision);
  expect(result.record).toMatchObject({ revision: document.revision, blocked: true });
  expect(result.local.name).toBe('Local');
  expect(result.obsolete).toBe(true);
  expect(result.remaining).toEqual(result.local);
});

test('comparison supports keyboard, both languages, themes and widths without transferring', async ({
  page
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  const scope = await initialize(page);
  await conflict(page, scope);
  let transfers = 0;
  await page.route('**/api/sync/rosters**', (route) => {
    transfers++;
    return route.abort();
  });
  await page.goto('/rosters');
  const examine = page.getByRole('button', { name: /Examine conflict/ });
  await examine.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByTestId('roster-conflict-sheet');
  await expect(
    sheet.getByRole('heading', { name: 'Received server version', exact: true })
  ).toBeVisible();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((theme) => {
        document.documentElement.setAttribute('data-theme', theme);
        document.documentElement.classList.toggle('dark', theme === 'dark');
      }, theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
      await expect(sheet.getByRole('button', { name: 'Keep both' })).toBeVisible();
      await page.screenshot({ path: `/tmp/muster-t11-${width}-${theme}.png` });
    }
  }
  await sheet.getByRole('button', { name: 'Close', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(sheet.getByRole('button', { name: 'Keep server version' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).not.toBeVisible();
  await expect(examine).toBeFocused();
  await page.goto('/settings');
  await page.getByLabel('Interface language').selectOption('fr');
  await page.goto('/rosters');
  await page.getByRole('button', { name: /Examiner le conflit/ }).click();
  await expect(
    sheet.getByRole('heading', { name: 'Version du serveur reçue', exact: true })
  ).toBeVisible();
  await sheet.getByRole('button', { name: 'Conserver les deux' }).focus();
  await page.keyboard.press('Enter');
  await expect(sheet).not.toBeVisible();
  await expect(page.getByRole('heading', { name: 'Local (conflit)' })).toBeVisible();
  await expect(page.getByTestId('import-roster-button')).toBeFocused();
  expect(transfers).toBe(0);
  expect(errors).toEqual([]);
});
