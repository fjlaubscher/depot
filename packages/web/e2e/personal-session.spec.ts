import { expect, test, type Page } from '@playwright/test';

// Storage/UI checks against real browser APIs, without simulating an OIDC login.
const runtime = '/src/data/personal-session.ts';
const storage = '/src/data/offline-storage.ts';
const date = '2026-11-12T08:30:12.345Z';
async function seed(page: Page, keepOpen = false) {
  await page.goto('/data/index.json');
  return page.evaluate(
    async ({ date, keepOpen }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('depot-offline', 11);
        open.onupgradeneeded = () => {
          for (const name of ['rosters', 'collections'])
            open.result.createObjectStore(name, { keyPath: 'id' });
          for (const name of ['userData', 'settings']) open.result.createObjectStore(name);
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['rosters', 'collections', 'userData', 'settings'], 'readwrite');
        const common = {
          name: 'Existing document',
          factionId: 'SM',
          factionSlug: 'space-marines',
          createdAt: date,
          updatedAt: date
        };
        tx.objectStore('rosters').put({
          ...common,
          id: 'roster',
          units: [],
          detachments: [],
          enhancements: [],
          points: { current: 0, max: 2000 }
        });
        tx.objectStore('collections').put({
          ...common,
          id: 'collection',
          items: [],
          points: { current: 0 }
        });
        tx.objectStore('collections').put({
          id: 'undated',
          name: 'Undated',
          factionId: 'SM',
          items: [],
          points: { current: 0 }
        });
        tx.objectStore('userData').put([{ id: 'marker', name: 'Bookmark' }], 'bookmarks');
        tx.objectStore('settings').put({ syncEnabled: false, language: 'en' }, 'settings');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      if (keepOpen) (window as any).oldDB = db;
      else db.close();
    },
    { date, keepOpen }
  );
}
async function documents(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('depot-offline');
      open.onsuccess = () => resolve(open.result);
    });
    const result: Record<string, unknown> = {};
    for (const store of ['rosters', 'collections', 'userData']) {
      result[store] = await new Promise((resolve) => {
        const read = db.transaction(store).objectStore(store);
        const request = store === 'userData' ? read.get('bookmarks') : read.getAll();
        request.onsuccess = () => resolve(request.result);
      });
    }
    db.close();
    return result;
  });
}
async function ready(page: Page) {
  await page.evaluate(async (path) => {
    const session = await import(path);
    await session.initializePersonalSession();
  }, runtime);
  await expect(page.getByTestId('sync-status')).toBeVisible();
}
async function change(page: Page, accountId: string | null) {
  await page.evaluate(
    async ({ path, accountId }) => {
      const session = await import(path);
      await session.changePersonalAccount(accountId, accountId ? 'google' : undefined);
    },
    { path: runtime, accountId }
  );
}
async function scope(page: Page) {
  return page.evaluate(
    async (path) => (await import(path)).offlineStorage.getPersonalState(),
    storage
  );
}

test('preserves v11 documents, bookmarks and dates across binding, detach and offline reopening', async ({
  page,
  context
}) => {
  const privateRequests: string[] = [];
  page.on('request', (req) => {
    if (/\/api\/sync|\/realms\/|accounts.google.com/.test(req.url()))
      privateRequests.push(req.url());
  });
  await seed(page);
  const before = await documents(page);
  await page.goto('/settings');
  await ready(page);
  expect(await documents(page)).toEqual(before);
  expect(await scope(page)).toEqual({ accountId: null, generation: 0, transitionId: null });
  await change(page, 'a'.repeat(64));
  expect(await scope(page)).toEqual({
    accountId: 'a'.repeat(64),
    generation: 1,
    transitionId: null
  });
  await expect(page.getByTestId('sync-status')).toBeVisible();
  expect(await documents(page)).toEqual(before);
  await context.setOffline(true);
  expect((await scope(page)).accountId).toBe('a'.repeat(64));
  expect(await documents(page)).toEqual(before);
  await context.setOffline(false);
  await change(page, null);
  await context.setOffline(true);
  // Reopen IndexedDB offline. Vite does not prove production shell caching.
  expect(await documents(page)).toEqual(before);
  expect(await scope(page)).toEqual({ accountId: null, generation: 2, transitionId: null });
  await context.setOffline(false);
  await page.reload();
  await ready(page);
  expect(await documents(page)).toEqual(before);
  expect(privateRequests).toEqual([]);
});

test('shows a recoverable error when another page holds v11 open', async ({ page, context }) => {
  const old = await context.newPage();
  await seed(old, true);
  await page.goto('/settings');
  await expect(page.getByRole('alert')).toContainText('Close other Muster tabs');
  await old.close();
  await page.getByRole('button', { name: 'Retry' }).click();
  await ready(page);
  expect((await documents(page)).rosters).toEqual([
    expect.objectContaining({ id: 'roster', updatedAt: date })
  ]);
});

test('waits for another tab save and rejects an obsolete transactional write', async ({
  page,
  context
}) => {
  await seed(page);
  await page.goto('/settings');
  await ready(page);
  const other = await context.newPage();
  await other.goto('/settings');
  await ready(other);
  await other.evaluate(
    async ({ runtime, storage }) => {
      const session = await import(runtime);
      const data = (await import(storage)).offlineStorage;
      const oldScope = session.getPersonalSession().scope;
      (window as any).scope = oldScope;
      (window as any).task = session.runPersonalTask(oldScope, async () => {
        await new Promise<void>((resolve) => {
          (window as any).finishSave = resolve;
        });
        const roster = await data.getRoster('roster');
        await data.saveRoster({ ...roster, name: 'Last edit' }, oldScope);
      });
    },
    { runtime, storage }
  );
  const binding = change(page, 'a'.repeat(64));
  await expect
    .poll(() =>
      other.evaluate(async (path) => (await import(path)).getPersonalSession().status, runtime)
    )
    .toBe('pausing');
  expect((await scope(page)).accountId).toBeNull();
  await other.evaluate(() => (window as any).finishSave());
  await binding;
  expect((await documents(page)).rosters).toEqual([expect.objectContaining({ name: 'Last edit' })]);
  const stale = await other.evaluate(async (path) => {
    try {
      await (await import(path)).offlineStorage.deleteRoster('roster', (window as any).scope);
      return false;
    } catch {
      return true;
    }
  }, storage);
  expect(stale).toBe(true);
  const rejected = await other.evaluate(async (path) => {
    const { offlineStorage } = await import(path);
    const current = await offlineStorage.getPersonalState();
    const roster = await offlineStorage.getRosterStrict('roster');
    const collection = await offlineStorage.getCollection('collection');
    return (
      await Promise.allSettled([
        offlineStorage.saveRoster({ ...roster, name: 'Blocked' }, current),
        offlineStorage.deleteRoster(roster.id, current),
        offlineStorage.saveCollection({ ...collection, name: 'Blocked' }, current),
        offlineStorage.deleteCollection(collection.id, current)
      ])
    ).map(({ status }) => status);
  }, storage);
  expect(rejected).toEqual(Array(4).fill('rejected'));

  await other.close();
});

test('times out without stealing a noncooperative tab lock and recovers on resume', async ({
  page,
  context
}) => {
  await seed(page);
  await page.goto('/settings');
  await ready(page);
  const other = await context.newPage();
  await other.goto('/data/index.json');
  await other.evaluate(
    () =>
      new Promise<void>((resolve) => {
        void navigator.locks.request('depot-personal-data', { mode: 'shared' }, async () => {
          resolve();
          await new Promise<void>((release) => {
            (window as any).release = release;
          });
        });
      })
  );
  const error = await page.evaluate(async (path) => {
    try {
      await (await import(path)).changePersonalAccount('a', 'google');
      return null;
    } catch (error) {
      return (error as { code: string }).code;
    }
  }, runtime);
  expect(error).toBe('transition');
  expect((await scope(page)).accountId).toBeNull();
  await other.close();
  await change(page, 'a');
  expect((await scope(page)).accountId).toBe('a');
});

test('invalidates personal views across tabs and on pageshow without sending auth requests', async ({
  page,
  context
}) => {
  await seed(page);
  await page.goto('/settings');
  await ready(page);
  await change(page, 'a');
  await page.evaluate(async () => (await import('/src/auth/index.ts')).disable());
  const other = await context.newPage();
  await other.goto('/rosters/roster/edit');
  await other.evaluate(async (path) => (await import(path)).initializePersonalSession(), runtime);
  await expect(other).toHaveURL(/\/rosters\/roster\/edit$/);
  await change(page, null);
  await expect(other).toHaveURL(/\/rosters$/);
  await other.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect
    .poll(() => scope(other))
    .toEqual({ accountId: null, generation: 2, transitionId: null });
});
