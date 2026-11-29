import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { CollectionRemoteState, RosterRemoteState } from '@depot/core';

const start = Date.parse('2026-11-27T08:00:00Z');
const interval = 20 * 60000;
const createdAt = '2026-11-01T00:00:00.123Z';
const storagePath = '/src/data/offline-storage.ts';
const authPath = '/src/auth/index.ts';
const sessionPath = '/src/data/personal-session.ts';
const runPath = '/src/data/sync/roster-sync-run.ts';
const roster = {
  id: 'shared',
  name: 'Local army',
  factionId: 'SM',
  factionSlug: 'space-marines',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  collectionId: 'shared',
  createdAt
};
const collection = {
  id: 'shared',
  name: 'Local collection',
  factionId: 'SM',
  factionSlug: 'space-marines',
  items: [],
  points: { current: 0 },
  createdAt
};
const envelope = { schemaVersion: 1, edition: 'wh40k11ed' } as const;
const rosterState = (document: typeof roster): RosterRemoteState => ({
  ...envelope,
  kind: 'roster',
  revision: crypto.randomUUID(),
  roster: document
});
const collectionState = (document: typeof collection): CollectionRemoteState => ({
  ...envelope,
  kind: 'collection',
  revision: crypto.randomUUID(),
  collection: document
});

type Remote = RosterRemoteState | CollectionRemoteState;

function transport() {
  const documents = new Map<string, Remote>();
  const writes: { key: string; operationId: string; expectedRevision: string | null }[] = [];
  const lists: string[] = [];
  const acceptedBodies: string[] = [];
  const behavior = {
    failList: '',
    loseNextWrite: false,
    listPage: 0,
    writeAck: undefined as Promise<void> | undefined,
    beforeWrite: undefined as ((key: string) => void) | undefined
  };
  const setup = async (context: BrowserContext) => {
    await context.route('**/src/auth/index.ts', (route) =>
      route.fulfill({
        contentType: 'application/javascript',
        body: `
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
          if (accountId && settings?.syncEnabled)
            publish({ status: 'connected', enabled: true, identity: { accountId } });
        }
        export async function connect(accountId = 'test') {
          await changePersonalAccount(accountId, 'google');
          publish({ status: 'connected', enabled: true, identity: { accountId } });
        }
        export async function disable() {
          publish({ status: 'disabled', enabled: false, identity: null });
          await offlineStorage.setSyncEnabled(false);
        }
        export async function disconnect() {
          const { pushQueuedDocuments } = await import('${runPath}');
          await changePersonalAccount(null, undefined, undefined, (permit) =>
            pushQueuedDocuments(permit.scope, permit.signal, permit));
          publish({ status: 'disabled', enabled: false, identity: null });
        }
        export async function withSyncSession(attempt, work, signal) {
          signal.throwIfAborted();
          if (state.identity?.accountId !== attempt.scope.accountId) throw Error('connection_required');
          const request = (path, init) => fetch('/api/sync/' + path, {
            ...init, signal, headers: { 'x-muster-test-account': attempt.scope.accountId }
          });
          const list = (type, cursor) => request(type + (cursor ? '?cursor=' + cursor : ''));
          return work({
            signal,
            listRosters: cursor => list('rosters', cursor),
            listCollections: cursor => list('collections', cursor),
            getRoster: id => request('rosters/' + id),
            getCollection: id => request('collections/' + id),
            putRoster: (id, body) => request('rosters/' + id, { method: 'PUT', body }),
            putCollection: (id, body) => request('collections/' + id, { method: 'PUT', body }),
            requireConnection() { throw Error('connection_required'); }
          });
        }
      `
      })
    );
    await context.route('**/api/sync/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const [kind, id] = url.pathname.split('/').slice(3);
      const prefix = `${request.headers()['x-muster-test-account']}:${kind}:`;
      if (!id) {
        lists.push(`${kind}${url.search}`);
        if (behavior.failList === `${kind}${url.search}`)
          return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        const all = [...documents.keys()].filter((key) => key.startsWith(prefix));
        const page = behavior.listPage;
        const offset = url.searchParams.get('cursor') === 'second' ? page : 0;
        const keys = page ? all.slice(offset, offset ? undefined : page) : all;
        return route.fulfill({
          json: {
            ids: keys.map((key) => key.slice(prefix.length)),
            nextCursor: page && !offset && all.length > page ? 'second' : null,
            etags: Object.fromEntries(
              keys.map((key) => [key.slice(prefix.length), `"${documents.get(key)!.revision}"`])
            )
          }
        });
      }
      const key = prefix + id;
      if (request.method() === 'GET') {
        const current = documents.get(key);
        return current
          ? route.fulfill({ json: current, headers: { ETag: `"${current.revision}"` } })
          : route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
      behavior.beforeWrite?.(key);
      const current = documents.get(key);
      const { operationId, expectedRevision, ...state } = request.postDataJSON();
      writes.push({ key, operationId, expectedRevision });
      if (expectedRevision !== (current?.revision ?? null))
        return route.fulfill({ status: 412, json: { error: 'revision_conflict' } });
      documents.set(key, { ...state, revision: operationId });
      acceptedBodies.push(request.postData()!);
      if (behavior.writeAck) await behavior.writeAck;
      if (behavior.loseNextWrite) {
        behavior.loseNextWrite = false;
        return route.abort('failed');
      }
      return route.fulfill({ json: { id, operationId, revision: operationId } });
    });
  };
  return { documents, writes, lists, acceptedBodies, behavior, setup };
}

async function device(page: Page) {
  await page.goto('/data/index.json');
  await page.clock.setFixedTime(start);
}

const command = (page: Page, name: 'connect' | 'disable' | 'disconnect', account?: string) =>
  page.evaluate(async ({ path, name, account }) => (await import(path))[name](account), {
    path: authPath,
    name,
    account
  });

const run = (page: Page, tick: number) =>
  page.clock.setFixedTime(start + tick * interval).then(() =>
    page.evaluate(
      async ({ sessionPath, runPath }) => {
        const session = await import(sessionPath);
        await session.initializePersonalSession();
        return (await import(runPath)).runRosterSyncCycle(
          session.getPersonalSession().scope,
          new AbortController().signal
        );
      },
      { sessionPath, runPath }
    )
  );

const saveLocal = (page: Page, { saveRoster = true, saveCollection = true } = {}) =>
  page.evaluate(
    async ({ storagePath, roster, collection, saveRoster, saveCollection }) => {
      const { offlineStorage } = await import(storagePath);
      const scope = await offlineStorage.getPersonalState();
      if (saveCollection) await offlineStorage.saveCollection(collection, scope);
      if (saveRoster) await offlineStorage.saveRoster(roster, scope);
    },
    { storagePath, roster, collection, saveRoster, saveCollection }
  );

const inspect = (page: Page) =>
  page.evaluate(async (path) => {
    const { offlineStorage } = await import(path);
    const scope = await offlineStorage.getPersonalState();
    return {
      scope,
      phase: await offlineStorage.getReconciliationPhase(scope),
      rosters: await offlineStorage.getAllRosters(),
      collections: await offlineStorage.getCollections()
    };
  }, storagePath);

test.setTimeout(35000);
test.use({ locale: 'en-GB' });

test('backs up a full device and restores a fresh one with original identities and dates', async ({
  page,
  context,
  browser
}) => {
  const remote = transport();
  await remote.setup(context);
  await device(page);
  await saveLocal(page);
  const original = await inspect(page);
  await command(page, 'connect');
  expect(await run(page, 0)).toBe('more');
  expect((await inspect(page)).phase).toBe('complete');
  expect(remote.writes.map(({ key, expectedRevision }) => [key, expectedRevision]).sort()).toEqual([
    ['test:collections:shared', null],
    ['test:rosters:shared', null]
  ]);

  const fresh = await browser.newContext();
  try {
    await remote.setup(fresh);
    const phone = await fresh.newPage();
    await device(phone);
    await command(phone, 'connect');
    expect(await run(phone, 0)).toBe('more');
    const restored = await inspect(phone);
    expect(restored.phase).toBe('complete');
    expect(restored.rosters).toMatchObject([
      {
        id: original.rosters[0].id,
        collectionId: original.collections[0].id,
        createdAt,
        updatedAt: original.rosters[0].updatedAt
      }
    ]);
    expect(restored.collections).toMatchObject([
      {
        id: original.collections[0].id,
        createdAt,
        updatedAt: original.collections[0].updatedAt
      }
    ]);
    expect(remote.writes).toHaveLength(2);
  } finally {
    await fresh.close();
  }
  await command(page, 'disconnect');
  await command(page, 'connect');
  expect(await inspect(page)).toMatchObject({
    phase: 'inventory',
    scope: { accountId: 'test', generation: 3 }
  });
  await command(page, 'disconnect');
  await command(page, 'connect', 'another-account');
  expect(await inspect(page)).toMatchObject({
    phase: 'inventory',
    scope: { accountId: 'another-account', generation: 5 },
    rosters: [{ name: roster.name }]
  });
});

test('completes an empty attachment without sending any write', async ({ page, context }) => {
  const remote = transport();
  await remote.setup(context);
  await device(page);
  await command(page, 'connect');
  expect(await run(page, 0)).toBe('more');
  expect(await inspect(page)).toMatchObject({ phase: 'complete', rosters: [], collections: [] });
  expect(remote.lists).toEqual(['rosters', 'collections']);
  expect(remote.writes).toEqual([]);
  expect(
    await page.evaluate(async (path) => {
      const { offlineStorage } = await import(path);
      const scope = await offlineStorage.getPersonalState();
      return (await offlineStorage.getRosterSyncProgress(scope)).lastCycle;
    }, storagePath)
  ).toBe('incomplete');
});

test('resumes an interrupted inventory and confirms a lost write without resending', async ({
  page,
  context
}) => {
  const remote = transport();
  remote.documents.set('test:collections:one', collectionState({ ...collection, id: 'one' }));
  remote.documents.set('test:collections:two', collectionState({ ...collection, id: 'two' }));
  remote.behavior.listPage = 1;
  remote.behavior.failList = 'collections?cursor=second';
  await remote.setup(context);
  await device(page);
  await saveLocal(page, { saveCollection: false });
  await command(page, 'connect');
  expect(await run(page, 0)).toBe('retry');
  expect(await inspect(page)).toMatchObject({ phase: 'inventory', collections: [] });
  expect(remote.writes).toEqual([]);
  expect(await run(page, 0)).toBe('limit');
  await command(page, 'disable');
  await page.reload();
  await command(page, 'connect');
  expect((await inspect(page)).scope.generation).toBe(1);
  remote.behavior.failList = '';
  remote.behavior.loseNextWrite = true;
  expect(await run(page, 1)).toBe('retry');
  expect(remote.lists).toEqual([
    'rosters',
    'collections',
    'collections?cursor=second',
    'collections?cursor=second'
  ]);
  expect(remote.writes).toHaveLength(1);
  await page.reload();
  await command(page, 'connect');
  expect(await run(page, 2)).toBe('more');
  expect((await inspect(page)).phase).toBe('complete');
  expect(remote.writes).toHaveLength(1);
});

test('chooses each divergent version with keyboard, refreshes stale choice and keeps export available', async ({
  page,
  context
}) => {
  const remote = transport();
  const serverArmy = rosterState({ ...roster, name: 'Server army' });
  remote.documents.set('test:rosters:shared', serverArmy);
  remote.documents.set('test:collections:shared', {
    ...envelope,
    kind: 'collection',
    revision: crypto.randomUUID(),
    id: collection.id,
    deleted: true,
    updatedAt: null
  });
  await remote.setup(context);
  await page.setViewportSize({ width: 375, height: 730 });
  await device(page);
  await saveLocal(page);
  const identical = await page.evaluate(
    async ({ storagePath, roster }) => {
      const { offlineStorage } = await import(storagePath);
      const scope = await offlineStorage.getPersonalState();
      await offlineStorage.saveRoster(
        { ...roster, id: 'identical', name: 'Identical roster' },
        scope
      );
      return offlineStorage.getRosterStrict('identical');
    },
    { storagePath, roster }
  );
  remote.documents.set('test:rosters:identical', rosterState(identical));
  remote.documents.set(
    'test:collections:remote-only',
    collectionState({
      ...collection,
      id: 'remote-only',
      name: 'Server-only collection'
    })
  );
  await command(page, 'connect');
  expect(await run(page, 0)).toBe('idle');
  expect(remote.writes).toEqual([]);
  await page.goto('/settings');
  const list = page.getByRole('button', { name: /Compare list.*Local army/ });
  await list.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByTestId('initial-conflict-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Modification date unknown')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /keep both/i })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(list).toBeFocused();
  await list.click();
  await sheet.getByRole('button', { name: 'Keep local version' }).click();
  await expect(sheet).not.toBeVisible();
  remote.documents.set(
    'test:rosters:shared',
    rosterState({ ...roster, name: 'Updated server army' })
  );

  const other = await context.newPage();
  await other.clock.setFixedTime(start);
  await other.goto('/rosters/shared');
  await expect(other.getByTestId('export-button')).toBeEnabled();
  await expect(other.getByTestId('manage-units-button')).toBeDisabled();

  await page.bringToFront();
  await page.reload();
  await page.getByLabel('Interface language').selectOption('fr');
  const compareCollection = page.getByRole('button', {
    name: /Comparer la collection.*Local collection/
  });
  await compareCollection.click();
  await expect(sheet.getByText('Date de modification inconnue')).toBeVisible();
  await sheet.getByRole('button', { name: 'Garder la version serveur' }).click();
  await page.clock.setFixedTime(start + interval);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const compareList = page.getByRole('button', { name: /Comparer la liste.*Local army/ });
  await compareList.press('Enter');
  await expect(sheet.getByText('Updated server army')).toBeVisible();
  expect(remote.writes).toEqual([]);
  await sheet.getByRole('button', { name: 'Garder la version locale' }).click();
  await page.clock.setFixedTime(start + 2 * interval);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(async () => (await inspect(page)).phase).toBe('complete');
  await expect(other.getByTestId('manage-units-button')).toBeEnabled();
  expect(remote.writes).toEqual([expect.objectContaining({ key: 'test:rosters:shared' })]);
  const local = await inspect(page);
  expect(local.rosters.find(({ id }: { id: string }) => id === 'identical')).toEqual(identical);
  expect(local.collections).toMatchObject([{ id: 'remote-only', name: 'Server-only collection' }]);
  await other.close();
});

test('checks absence at write time and records one decision across two tabs', async ({
  page,
  context
}) => {
  const remote = transport();
  await remote.setup(context);
  await device(page);
  await saveLocal(page, { saveCollection: false });
  await command(page, 'connect');
  const concurrent = rosterState({ ...roster, name: 'Coincident server army' });
  remote.behavior.beforeWrite = (key) => remote.documents.set(key, concurrent);
  expect(await run(page, 0)).toBe('more');
  expect(remote.writes).toHaveLength(1);
  expect(remote.writes[0].expectedRevision).toBeNull();
  expect(remote.documents.get('test:rosters:shared')).toEqual(concurrent);
  remote.behavior.beforeWrite = undefined;
  expect(await run(page, 1)).toBe('idle');

  const other = await context.newPage();
  await device(other);
  const conflicts = (tab: Page) =>
    tab.evaluate(async (path) => {
      const { offlineStorage } = await import(path);
      return offlineStorage.getInitialConflicts(await offlineStorage.getPersonalState());
    }, storagePath);
  const [first] = await conflicts(page);
  const [second] = await conflicts(other);
  expect(first.version).toBe(second.version);
  const choose = (tab: Page, snapshot: typeof first) =>
    tab.evaluate(
      async ({ path, snapshot }) => {
        const { offlineStorage } = await import(path);
        return offlineStorage.chooseInitialVersion(snapshot, 'server');
      },
      { path: storagePath, snapshot }
    );
  expect((await Promise.all([choose(page, first), choose(other, second)])).sort()).toEqual([
    'saved',
    'stale'
  ]);
  expect(await run(page, 2)).toBe('more');
  expect(await inspect(page)).toMatchObject({
    phase: 'complete',
    rosters: [{ name: 'Coincident server army', collectionId: 'shared' }]
  });
  expect(remote.writes).toHaveLength(1);
  await other.close();
});

test('replays only the frozen operation on a pre-existing attachment with newer local work', async ({
  page,
  context
}) => {
  const remote = transport();
  await remote.setup(context);
  await device(page);
  await command(page, 'connect');
  const original = await page.evaluate(
    async ({ storagePath, roster, start }) => {
      const { offlineStorage } = await import(storagePath);
      const fixturesPath = '/e2e/sync-fixtures.ts';
      const { markReconciled, removeReconciliationProof } = await import(fixturesPath);
      const scope = await offlineStorage.getPersonalState();
      await markReconciled(scope);
      await offlineStorage.saveRoster(roster, scope);
      const record = await offlineStorage.getRosterSync(roster.id, scope);
      const body = JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          expectedRevision: null,
          operationId: crypto.randomUUID(),
          roster: record.queued.roster
        },
        null,
        2
      );
      await offlineStorage.prepareRosterTransfer(roster.id, body, scope, start);
      await offlineStorage.saveRoster({ ...roster, name: 'Newer unsent work' }, scope);
      await removeReconciliationProof(scope);
      return body;
    },
    { storagePath, roster, start }
  );
  expect(await run(page, 1)).toBe('more');
  expect(remote.acceptedBodies).toEqual([original]);
  const frozen = JSON.parse(original);
  expect(remote.writes).toEqual([
    {
      key: 'test:rosters:shared',
      operationId: frozen.operationId,
      expectedRevision: null
    }
  ]);
  expect((remote.documents.get('test:rosters:shared') as { roster: unknown }).roster).toEqual(
    frozen.roster
  );
  expect(await run(page, 2)).toBe('idle');
  expect(await inspect(page)).toMatchObject({
    phase: 'apply',
    rosters: [{ name: 'Newer unsent work' }]
  });
  expect(remote.writes).toHaveLength(1);
});

test('ignores an acknowledgement after disable and resumes the same attachment', async ({
  page,
  context
}) => {
  const remote = transport();
  const acknowledgement = Promise.withResolvers<void>();
  remote.behavior.writeAck = acknowledgement.promise;
  await remote.setup(context);
  await device(page);
  await saveLocal(page, { saveRoster: false });
  await command(page, 'connect');
  const initial = run(page, 0);
  try {
    await expect.poll(() => remote.acceptedBodies.length).toBe(1);
    await command(page, 'disable');
  } finally {
    acknowledgement.resolve();
  }
  expect(await initial).toBe('cancelled');
  expect(await inspect(page)).toMatchObject({
    phase: 'apply',
    scope: { generation: 1 },
    collections: [{ name: 'Local collection' }]
  });
  const pending = await page.evaluate(async (path) => {
    const { offlineStorage } = await import(path);
    const record = await offlineStorage.getCollectionTransfer(
      'shared',
      await offlineStorage.getPersonalState()
    );
    return record.pending?.operationId;
  }, storagePath);
  expect(pending).toBe(remote.writes[0].operationId);
  await command(page, 'connect');
  expect(await run(page, 1)).toBe('more');
  expect(await inspect(page)).toMatchObject({ phase: 'complete', scope: { generation: 1 } });
  expect(remote.writes).toHaveLength(1);
});
