import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const storagePath = '/src/data/offline-storage.ts';
const sessionPath = '/src/data/personal-session.ts';
const enginePath = '/src/data/sync/roster-sync-engine.ts';
const authPath = '/src/auth/index.ts';
const minute = 60000;
const roster = {
  id: 'a',
  name: 'Local army',
  factionId: 'SM',
  factionSlug: 'space-marines',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  createdAt: '2026-11-01T00:00:00.123Z'
};

test.use({ locale: 'en-GB' });

async function controlAuth(context: BrowserContext) {
  await context.route('**/src/auth/index.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        import { markReconciled } from '/e2e/sync-fixtures.ts';
        import { offlineStorage } from '${storagePath}';
        import { changePersonalAccount, initializePersonalSession } from '${sessionPath}';
        export const authProvider = 'google';
        export const isAuthCallback = () => false;
        let state = { status: 'disabled', enabled: false, identity: null, error: null };
        const listeners = new Set();
        const publish = (next) => {
          state = { ...state, ...next };
          listeners.forEach(fn => fn());
        };
        export const getAuthState = () => state;
        export const subscribeAuth = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
        export async function initializeAuth() {
          await initializePersonalSession();
          const { accountId } = await offlineStorage.getPersonalState();
          const settings = await offlineStorage.getSettings();
          if (accountId && settings?.syncEnabled) publish({ status: 'connected', enabled: true, identity: { accountId } });
        }
        export async function connect(accountId = 'a') {
          await changePersonalAccount(accountId, 'google');
          await markReconciled();
          publish({ status: 'connected', enabled: true, identity: { accountId } });
        }
        export async function disable() {
          publish({ status: 'disabled', enabled: false, identity: null });
          await offlineStorage.setSyncEnabled(false);
        }
        export async function disconnect() {
          const { pushQueuedDocuments } = await import('/src/data/sync/roster-sync-run.ts');
          await changePersonalAccount(null, undefined, undefined, async (permit) => {
            await pushQueuedDocuments(permit.scope, permit.signal, permit);
          });
          publish({ status: 'disabled', enabled: false, identity: null });
        }
        export async function withSyncSession(cycle, work, signal) {
          signal.throwIfAborted();
          if (state.identity?.accountId !== cycle.scope.accountId) throw Error('connection_required');
          return work({
            signal,
            listCollections: () => Promise.resolve(Response.json({ ids: [], nextCursor: null })),
            listRosters: cursor => fetch('/api/sync/rosters' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { signal }),
            getRoster: id => fetch('/api/sync/rosters/' + id, { signal }),
            putRoster: (id, body) => fetch('/api/sync/rosters/' + id, { method: 'PUT', body, signal }),
            requireConnection() { throw Error('connection_required'); }
          });
        }
      `
    })
  );
}

async function startEngine(page: Page) {
  await page.evaluate(
    async ({ authPath, enginePath }) => {
      const auth = await import(authPath);
      await auth.initializeAuth();
      const { startRosterSync } = await import(enginePath);
      startRosterSync();
    },
    { authPath, enginePath }
  );
}

const readSnapshot = (page: Page) =>
  page.evaluate(async (path) => {
    const { getRosterSyncSnapshot } = await import(path);
    return getRosterSyncSnapshot();
  }, enginePath);

const wake = async (page: Page, now: number) => {
  await page.clock.setFixedTime(now);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
};

test('starts automatically and shares the quota across tabs', async ({
  page,
  context,
  browser
}) => {
  const start = Date.parse('2026-11-26T23:50:00Z');
  await controlAuth(context);
  let lists = 0;
  const firstList = Promise.withResolvers<void>();
  await context.route('**/api/sync/rosters', async (route) => {
    lists++;
    if (lists === 1) await firstList.promise;
    return route.fulfill({ json: { ids: [], nextCursor: null } });
  });
  await page.goto('/data/index.json');
  await page.clock.setFixedTime(start);
  await startEngine(page);
  await expect.poll(async () => (await readSnapshot(page)).status).toBe('disabled');
  expect(lists).toBe(0);

  const other = await context.newPage();
  await other.goto('/data/index.json');
  await other.clock.setFixedTime(start);
  await startEngine(other);
  await page.evaluate(async (path) => (await import(path)).connect(), authPath);
  await other.evaluate(async (path) => (await import(path)).initializeAuth(), authPath);
  for (const tab of [page, other])
    await expect.poll(async () => (await readSnapshot(tab)).remaining).toBe(4);
  await expect.poll(() => lists).toBe(1);
  firstList.resolve();
  await expect
    .poll(() => readSnapshot(page))
    .toMatchObject({
      status: 'synced',
      lastExchangeAt: start
    });
  await other.close();

  await page.reload();
  await startEngine(page);
  await wake(page, start + 10 * minute);
  await expect
    .poll(() => readSnapshot(page))
    .toMatchObject({
      remaining: 5,
      nextAllowedAt: start + 20 * minute,
      status: 'waiting'
    });
  expect(lists).toBe(1);
  for (let count = 1; count <= 5; count++) {
    await wake(page, start + count * 20 * minute);
    await expect.poll(async () => (await readSnapshot(page)).remaining).toBe(5 - count);
    await expect.poll(() => lists).toBe(count + 1);
  }
  await wake(page, start + 6 * 20 * minute);
  await expect.poll(() => readSnapshot(page)).toMatchObject({ remaining: 0, status: 'waiting' });
  expect(lists).toBe(6);

  const separate = await browser.newContext();
  try {
    await controlAuth(separate);
    await separate.route('**/api/sync/rosters', (route) =>
      route.fulfill({ json: { ids: [], nextCursor: null } })
    );
    const fresh = await separate.newPage();
    await fresh.goto(page.url());
    await fresh.clock.setFixedTime(start + 6 * 20 * minute);
    await startEngine(fresh);
    await fresh.evaluate(async (path) => (await import(path)).connect(), authPath);
    await expect.poll(async () => (await readSnapshot(fresh)).remaining).toBe(4);
  } finally {
    await separate.close();
  }
});

test('ignores a late reply and resumes safely', async ({ page, context }) => {
  await controlAuth(context);
  const start = Date.parse('2026-11-27T08:00:00Z');
  await page.clock.setFixedTime(start);
  await context.route('**/api/sync/rosters', (route) =>
    route.fulfill({ json: { ids: [], nextCursor: null } })
  );
  let puts = 0;
  let gets = 0;
  let remote: object;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await context.route('**/api/sync/rosters/a', async (route) => {
    if (route.request().method() === 'GET') {
      gets++;
      return route.fulfill({ json: remote });
    }
    puts++;
    const { operationId, expectedRevision: _, ...body } = route.request().postDataJSON();
    remote = { ...body, revision: operationId };
    if (puts === 1) await held;
    await route.fulfill({ json: { id: 'a', operationId, revision: operationId } }).catch(() => {});
  });
  await page.goto('/settings');
  const command = (name: 'connect' | 'disable' | 'disconnect', account?: string) =>
    page.evaluate(async ({ authPath, name, account }) => (await import(authPath))[name](account), {
      authPath,
      name,
      account
    });
  const save = (name: string) =>
    page.evaluate(
      async ({ storagePath, roster, name }) => {
        const { offlineStorage } = await import(storagePath);
        await offlineStorage.saveRoster(
          { ...roster, name },
          await offlineStorage.getPersonalState()
        );
      },
      { storagePath, roster, name }
    );
  const state = () =>
    page.evaluate(
      async ({ storagePath }) => {
        const { offlineStorage } = await import(storagePath);
        const scope = await offlineStorage.getPersonalState();
        return {
          scope,
          record: scope.accountId ? await offlineStorage.getRosterSync('a', scope) : null,
          roster: await offlineStorage.getRosterStrict('a')
        };
      },
      { storagePath }
    );
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByTestId('sync-status')).toHaveText('Connected.');
  await expect.poll(async () => (await readSnapshot(page)).status).toBe('synced');
  await save(roster.name);
  await wake(page, start + 20 * minute);
  await expect.poll(() => puts).toBe(1);
  await command('disable');
  expect((await state()).record.pending).toBeTruthy();
  expect((await readSnapshot(page)).lastExchangeAt).toBe(start);
  await page.clock.setFixedTime(start + 40 * minute);
  await command('connect');
  await expect.poll(async () => (await state()).record.pending).toBeNull();
  expect(gets).toBe(1);
  expect(puts).toBe(1);

  await save('Waiting for disconnect');
  await page.evaluate(async () => {
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    void navigator.locks.request(
      'depot-sync-manual',
      () =>
        new Promise<void>((resolve) => {
          Object.assign(window, { releaseTestLock: resolve });
          acquired();
        })
    );
    await ready;
  });
  await page.clock.setFixedTime(start + 80 * minute);
  await command('disconnect');
  expect((await state()).scope.accountId).toBeNull();
  await command('connect', 'b');
  release();
  await page.evaluate(() =>
    (window as unknown as { releaseTestLock: () => void }).releaseTestLock()
  );
  expect(await state()).toMatchObject({
    scope: { accountId: 'b' },
    record: null,
    roster: { name: 'Waiting for disconnect', createdAt: roster.createdAt }
  });
  expect(puts).toBe(1);
});

test('shows sync status without manual controls', async ({ page, context }) => {
  await controlAuth(context);
  await page.goto('/data/index.json');
  await page.evaluate(
    async ({ storagePath, authPath, roster }) => {
      const { offlineStorage } = await import(storagePath);
      await (await import(authPath)).connect();
      const scope = await offlineStorage.getPersonalState();
      await offlineStorage.saveRoster(roster, scope);
      const cycle = await offlineStorage.beginRosterSyncCycle(
        scope,
        Date.now(),
        new AbortController().signal
      );
      await offlineStorage.receiveRemoteRoster(
        {
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          revision: '12345678-1234-4123-8123-123456789abc',
          roster: { ...roster, name: 'Server army' }
        },
        '"remote"',
        cycle
      );
      offlineStorage.finishRosterSyncCycle(cycle);
    },
    { storagePath, roster, authPath }
  );

  for (const [width, language] of [
    [1280, 'en'],
    [390, 'fr']
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/settings');
    const select = page.getByLabel(/Interface language|Langue de l’interface/);
    await select.focus();
    await expect(select).toBeFocused();
    await select.selectOption(language);
    await expect(page.getByTestId('roster-sync-status')).toContainText(
      language === 'en'
        ? '4 cycles remaining in this browser'
        : '4 créneaux restants dans ce navigateur'
    );
    await page.goto('/rosters');
    await expect(page.getByTestId('roster-sync-status')).toBeVisible();
    const examine = page.getByRole('button', { name: /Examine conflict|Examiner le conflit/ });
    await examine.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('roster-conflict-sheet')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
    await page.keyboard.press('Escape');
    await page.goto('/rosters/a');
    await expect(page.getByTestId('export-button')).toBeVisible();
    await expect(page.getByTestId('backup-roster-button')).toHaveCount(0);
  }
});
