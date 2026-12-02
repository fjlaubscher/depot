import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { CollectionRemoteState, CollectionWriteRequest, RosterRemoteState } from '@depot/core';

const storagePath = '/src/data/offline-storage.ts';
const sessionPath = '/src/data/personal-session.ts';
const cyclePath = '/src/data/sync/roster-sync-run.ts';
const i18nPath = '/src/i18n.ts';
const start = Date.parse('2026-11-27T08:00:00Z');
const interval = 20 * 60000;
const collection = {
  id: 'c',
  name: 'My collection',
  factionId: 'SM',
  factionSlug: 'space-marines',
  items: [
    {
      id: 'unit-a',
      datasheet: { id: 'captain', slug: 'captain', name: 'Captain', factionSlug: 'space-marines' },
      datasheetSlug: 'captain',
      modelCost: { datasheetId: 'captain', line: '1', description: '1 model', cost: '80' },
      selectedWargear: [],
      selectedWargearAbilities: [],
      state: 'sprue'
    }
  ],
  points: { current: 80 }
};
const saved = (overrides = {}): CollectionRemoteState => ({
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  revision: crypto.randomUUID(),
  collection: { ...collection, items: [], ...overrides }
});

async function privateTransport(context: BrowserContext) {
  await context.route(/\/src\/auth\/index\.ts(?:\?|$)/, (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        export const authProvider = 'google';
        export const isAuthCallback = () => false;
        export const initializeAuth = async () => {};
        const auth = { enabled: false, status: 'disabled', identity: null, error: null };
        export const getAuthState = () => auth;
        export const connect = async () => {};
        export const disable = async () => {};
        export const disconnect = async () => {};
        export const subscribeAuth = () => () => {};
        export async function withSyncSession(attempt, work, signal) {
          signal.throwIfAborted();
          if (attempt.scope.accountId !== 'test-account') throw Error('connection_required');
          const list = (type, cursor) => fetch('/api/sync/' + type + (cursor ? '?' + new URLSearchParams({ cursor }) : ''), { signal });
          const get = (type, id) => fetch('/api/sync/' + type + '/' + id, { signal });
          return work({
            signal,
            listRosters: cursor => list('rosters', cursor),
            getRoster: id => get('rosters', id),
            listCollections: cursor => list('collections', cursor),
            getCollection: id => get('collections', id),
            putCollection: (id, body) => fetch('/api/sync/collections/' + id, { method: 'PUT', body, signal }),
            requireConnection() { throw Error('connection_required'); }
          });
        }
      `
    })
  );
}

async function attach(page: Page) {
  await page.goto('/data/index.json');
  await page.clock.setFixedTime(start);
  await page.evaluate(async (path) => {
    const { changePersonalAccount } = await import(path);
    await changePersonalAccount('test-account', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled();
  }, sessionPath);
}

const cycle = (page: Page) =>
  page.evaluate(
    async ({ cyclePath, sessionPath }) => {
      const { initializePersonalSession, getPersonalSession } = await import(sessionPath);
      const { runRosterSyncCycle } = await import(cyclePath);
      await initializePersonalSession();
      const { scope } = getPersonalSession();
      return runRosterSyncCycle(scope, new AbortController().signal);
    },
    { cyclePath, sessionPath }
  );

const read = (page: Page) =>
  page.evaluate(
    async (path) => (await import(path)).offlineStorage.getCollection('c'),
    storagePath
  );

async function save(page: Page, state: string) {
  await page.evaluate(
    async ({ path, collection, state }) => {
      const { offlineStorage } = await import(path);
      const existing = await offlineStorage.getCollection(collection.id);
      const document = existing ?? collection;
      await offlineStorage.saveCollection(
        {
          ...document,
          items: document.items.map((item: object) => ({ ...item, state }))
        },
        await offlineStorage.getPersonalState()
      );
    },
    { path: storagePath, collection, state }
  );
}

test('sends an offline edit after reload and confirms a lost PUT before deleting', async ({
  page,
  context,
  browser
}) => {
  const otherDevice = await browser.newContext();
  try {
    let remote: CollectionRemoteState | null = null;
    let loseResponse = false;
    let reads = 0;
    const writes: CollectionWriteRequest[] = [];
    for (const device of [context, otherDevice]) {
      await privateTransport(device);
      await device.route('**/api/sync/rosters', (route) =>
        route.fulfill({ json: { ids: [], nextCursor: null } })
      );
      await device.route('**/api/sync/collections', (route) =>
        route.fulfill({
          json: {
            ids: remote ? ['c'] : [],
            nextCursor: null,
            ...(remote ? { etags: { c: `"${remote.revision}"` } } : {})
          }
        })
      );
      await device.route('**/api/sync/collections/c', async (route) => {
        if (route.request().method() === 'GET') {
          reads++;
          return remote
            ? route.fulfill({ json: remote, headers: { ETag: `"${remote.revision}"` } })
            : route.fulfill({ status: 404, json: { error: 'not_found' } });
        }
        const request = route.request().postDataJSON() as CollectionWriteRequest;
        writes.push(request);
        if ((remote?.revision ?? null) !== request.expectedRevision)
          return route.fulfill({ status: 412, json: { error: 'revision_conflict' } });
        const { operationId, expectedRevision: _base, ...state } = request;
        remote = { ...state, revision: operationId };
        if (loseResponse) return route.abort('failed');
        return route.fulfill({ json: { id: 'c', operationId, revision: operationId } });
      });
    }
    await attach(page);
    const other = await otherDevice.newPage();
    await attach(other);

    await page.evaluate((path) => import(path).then(() => {}), cyclePath);
    await context.setOffline(true);
    await save(page, 'battle-ready');
    const local = await read(page);
    expect(await cycle(page)).toBe('offline');
    await context.setOffline(false);
    await page.reload();
    expect(await cycle(page)).toBe('complete');
    expect(await cycle(other)).toBe('complete');
    expect(await read(other)).toMatchObject({
      createdAt: local.createdAt,
      updatedAt: local.updatedAt,
      items: [{ id: 'unit-a', state: 'battle-ready' }]
    });
    expect(writes).toHaveLength(1);

    await page.clock.setFixedTime(start + interval);
    await save(page, 'parade-ready');
    loseResponse = true;
    expect(await cycle(page)).toBe('retry');
    await page.evaluate(async (path) => {
      const { offlineStorage } = await import(path);
      await offlineStorage.deleteCollection('c', await offlineStorage.getPersonalState());
    }, storagePath);

    loseResponse = false;
    const readsBefore = reads;
    await page.clock.setFixedTime(start + 2 * interval);
    await cycle(page);
    // The cycle confirms the lost PUT, then discovers the deletion it just sent.
    expect(reads - readsBefore).toBe(2);
    expect(writes).toHaveLength(3);
    expect(writes[2]).toMatchObject({
      id: 'c',
      deleted: true,
      expectedRevision: writes[1].operationId
    });
    expect(writes[2]).not.toHaveProperty('collection');
    await other.clock.setFixedTime(start + 2 * interval);
    expect(await cycle(other)).toBe('complete');
    expect(await read(other)).toBeNull();
  } finally {
    await otherDevice.close();
  }
});

test('resumes an interrupted collection page without rereading the confirmed ETag', async ({
  page,
  context
}) => {
  await privateTransport(context);
  const first = saved();
  const second = saved({ id: 'd', name: 'Second' });
  const secondRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  await context.route('**/api/sync/collections', (route) =>
    route.fulfill({
      json: { ids: ['c', 'd'], nextCursor: null, etags: { c: '"first"', d: '"second"' } }
    })
  );
  await context.route('**/api/sync/collections/*', async (route) => {
    const id = route.request().url().split('/').at(-1)!;
    calls.push(id);
    if (id === 'd' && calls.length === 2) {
      secondRead.resolve();
      await release.promise;
    }
    return route
      .fulfill({
        json: id === 'c' ? first : second,
        headers: { ETag: id === 'c' ? '"first"' : '"second"' }
      })
      .catch(() => {});
  });
  await context.route('**/api/sync/rosters', (route) =>
    route.fulfill({ json: { ids: [], nextCursor: null } })
  );
  await attach(page);
  const work = page.evaluate(
    async ({ storagePath, sessionPath }) => {
      const { offlineStorage } = await import(storagePath);
      const { getPersonalSession } = await import(sessionPath);
      const pullPath = '/src/data/sync/collection-pull.ts';
      const { pullCollectionsInCycle } = await import(pullPath);
      const scope = getPersonalSession().scope;
      const phase = new AbortController();
      (window as Window & { stopPull?: () => void }).stopPull = () => phase.abort();
      const signal = new AbortController().signal;
      const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), signal);
      try {
        return await pullCollectionsInCycle(cycle, scope, phase.signal);
      } finally {
        offlineStorage.finishRosterSyncCycle(cycle);
      }
    },
    { storagePath, sessionPath }
  );
  await secondRead.promise;
  await page.evaluate(() => (window as Window & { stopPull: () => void }).stopPull());
  expect(await work).toMatchObject({ applied: 1, stop: 'cancelled' });
  release.resolve();
  await page.reload();
  await page.clock.setFixedTime(start + interval);
  expect(await cycle(page)).toBe('complete');
  expect(calls).toEqual(['c', 'd', 'd']);
});

for (const lang of ['en', 'fr']) {
  test(`resolves a deleted-local conflict using the keyboard on mobile (${lang})`, async ({
    page,
    context
  }) => {
    await page.setViewportSize({ width: 375, height: 730 });
    await privateTransport(context);
    await attach(page);
    const remote = saved();
    await page.evaluate(
      async ({ storagePath, remote }) => {
        const { offlineStorage } = await import(storagePath);
        const scope = await offlineStorage.getPersonalState();
        const signal = new AbortController().signal;
        const { transferGeneration } = await offlineStorage.getSyncAvailability(scope, Date.now());
        await offlineStorage.applyRemoteCollection(
          remote,
          { scope, transferGeneration, kind: 'read' },
          signal
        );
        await offlineStorage.deleteCollection('c', scope);
        const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), signal);
        await offlineStorage.receiveRemoteCollection(
          {
            ...remote,
            revision: crypto.randomUUID()
          },
          cycle,
          signal
        );
        offlineStorage.finishRosterSyncCycle(cycle);
      },
      { storagePath, remote }
    );

    const otherTab = await context.newPage();
    await page.goto('/collections');
    await otherTab.goto('/collections');
    await expect(otherTab.getByTestId('empty-collections')).toBeVisible();
    await page.evaluate(
      async ({ i18nPath, lang }) => (await import(i18nPath)).default.changeLanguage(lang),
      { i18nPath, lang }
    );
    const trigger = page.getByRole('button', {
      name: lang === 'fr' ? /Examiner le conflit/ : /Examine conflict/
    });
    await trigger.focus();
    await trigger.press('Enter');
    const sheet = page.getByTestId('collection-conflict-sheet');
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByText(lang === 'fr' ? 'Date de modification inconnue' : 'Modification date unknown')
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: lang === 'fr' ? 'Conserver les deux' : 'Keep both' })
    ).toHaveCount(0);
    expect(await sheet.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    const keep = sheet.getByRole('button', {
      name: lang === 'fr' ? 'Garder la version du serveur' : 'Keep server version'
    });
    await keep.focus();
    await keep.press('Enter');
    await expect(sheet).toHaveCount(0);
    await expect(otherTab.getByTestId('collection-card-c')).toBeVisible();
  });
}

for (const order of ['roster-first', 'collection-first']) {
  test(`preserves the derived roster link in ${order} order`, async ({ page, context }) => {
    await privateTransport(context);
    const state = saved();
    const roster: RosterRemoteState = {
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: crypto.randomUUID(),
      roster: {
        id: 'r',
        name: 'Derived roster',
        factionId: 'SM',
        detachments: [],
        collectionId: 'c',
        units: [],
        enhancements: [],
        points: { current: 0, max: 2000 }
      }
    };
    await attach(page);
    const linked = await page.evaluate(
      async ({ storagePath, order, state, roster }) => {
        const { offlineStorage } = await import(storagePath);
        const scope = await offlineStorage.getPersonalState();
        const signal = new AbortController().signal;
        const cycle = await offlineStorage.beginRosterSyncCycle(scope, Date.now(), signal);
        const receiveRoster = () => offlineStorage.receiveRemoteRoster(roster, null, cycle);
        const receiveCollection = () =>
          offlineStorage.receiveRemoteCollection(state, cycle, signal);
        if (order === 'roster-first') {
          await receiveRoster();
          await receiveCollection();
        } else {
          await receiveCollection();
          await receiveRoster();
        }
        const afterReceive = (await offlineStorage.getRosterStrict('r')).collectionId;
        await offlineStorage.receiveRemoteCollection(
          {
            schemaVersion: 1,
            kind: 'collection',
            edition: 'wh40k11ed',
            revision: crypto.randomUUID(),
            id: 'c',
            deleted: true,
            updatedAt: null
          },
          cycle,
          signal
        );
        return {
          afterReceive,
          afterDelete: (await offlineStorage.getRosterStrict('r')).collectionId
        };
      },
      { storagePath, order, state, roster }
    );
    expect(linked).toEqual({ afterReceive: 'c', afterDelete: 'c' });
  });
}
