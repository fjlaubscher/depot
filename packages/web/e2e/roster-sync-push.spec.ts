import { expect, test, type Page } from '@playwright/test';

const storagePath = '/src/data/offline-storage.ts';
const sessionPath = '/src/data/personal-session.ts';
const writePath = '/src/data/sync/roster-write.ts';
const roster = {
  id: 'a',
  name: 'Army',
  factionId: 'SM',
  detachments: [],
  units: [],
  enhancements: [],
  points: { current: 0, max: 2000 },
  createdAt: '2026-11-01T00:00:00.123Z'
};
async function initialize(page: Page) {
  // Real browser storage and locks; the authenticated transport is a controlled fixture.
  await page.route('**/src/auth/index.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
    export async function withSyncSession(attempt, work, signal) {
      return work({ signal,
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
    async ({ storagePath, roster }) => {
      const { offlineStorage: s } = await import(storagePath);
      const initial = await s.getPersonalState();
      await s.beginPersonalTransition(initial, 'attach');
      const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
      const syncFixtures = '/e2e/sync-fixtures.ts';
      await (await import(syncFixtures)).markReconciled(scope);
      await s.saveRoster(roster, scope);
      return scope;
    },
    { storagePath, roster }
  );
}

test('sends multiple lists and a deletion with one durable admission shared across tabs', async ({
  page,
  context
}) => {
  const scope = await initialize(page);
  const bodies: any[] = [];
  await page.route('**/api/sync/rosters/*', async (route) => {
    const body = route.request().postDataJSON();
    bodies.push(body);
    await route.fulfill({
      json: {
        id: body.roster?.id ?? body.id,
        operationId: body.operationId,
        revision: body.operationId
      }
    });
  });
  const result = await page.evaluate(
    async ({ storagePath, writePath, roster, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      await s.saveRoster({ ...roster, id: 'b' }, scope);
      await s.saveRoster({ ...roster, id: 'deleted' }, scope);
      await s.deleteRoster('deleted', scope);
      const before = await s.getRosterStrict('a');
      const { pushQueuedRosters } = await import(writePath);
      const summary = await pushQueuedRosters(scope, new AbortController().signal);
      return {
        summary,
        before,
        after: await s.getRosterStrict('a'),
        deleted: await s.getRosterStrict('deleted'),
        available: await s.getSyncAvailability(scope, Date.now())
      };
    },
    { storagePath, writePath, roster, scope }
  );
  expect(result.summary).toEqual({ confirmed: 3, remaining: 0, blocked: 0, stop: 'complete' });
  expect(result.after).toEqual(result.before);
  expect(result.deleted).toBeNull();
  expect(result.available.remaining).toBe(4);
  expect(bodies.map((body) => body.roster?.id ?? body.id)).toEqual(['a', 'b', 'deleted']);
  expect(bodies[2]).not.toHaveProperty('roster');
  const other = await context.newPage();
  await other.goto('/data/index.json');
  expect(
    await other.evaluate(
      async ({ storagePath, scope }) => {
        const { offlineStorage: s } = await import(storagePath);
        try {
          await s.beginRosterSyncCycle(scope, Date.now(), new AbortController().signal);
          return 'admitted';
        } catch (error) {
          return (error as any).code;
        }
      },
      { storagePath, scope }
    )
  ).toBe('limit');
});

test('reopens an uncertain attempt and confirms its exact bytes without a second PUT', async ({
  page
}) => {
  const scope = await initialize(page);
  let document: any;
  let puts = 0;
  await page.route('**/api/sync/rosters/*', async (route) => {
    if (route.request().method() === 'PUT') {
      puts++;
      const { operationId, expectedRevision: _, ...content } = route.request().postDataJSON();
      document = { ...content, revision: operationId };
      await route.abort('failed');
    } else await route.fulfill({ json: document });
  });
  const before = await page.evaluate(
    async ({ writePath, storagePath, scope }) => {
      const { pushQueuedRosters } = await import(writePath);
      const { offlineStorage: s } = await import(storagePath);
      await pushQueuedRosters(scope, new AbortController().signal);
      return s.getRosterSync('a', scope);
    },
    { writePath, storagePath, scope }
  );
  expect(before.pending).toBeTruthy();
  await page.reload();
  await page.clock.setFixedTime(Date.now() + 1200001);
  const after = await page.evaluate(
    async ({ writePath, storagePath, scope }) => {
      const { pushQueuedRosters } = await import(writePath);
      const { offlineStorage: s } = await import(storagePath);
      return {
        summary: await pushQueuedRosters(scope, new AbortController().signal),
        record: await s.getRosterSync('a', scope)
      };
    },
    { writePath, storagePath, scope }
  );
  expect(after.summary.confirmed).toBe(1);
  expect(after.record.pending).toBeNull();
  expect(after.record.revision).toBe(JSON.parse(before.pending.body).operationId);
  expect(puts).toBe(1);
});

test('detaches at the final deadline and refuses a late network acknowledgment', async ({
  page
}) => {
  await initialize(page);
  let puts = 0;
  let respond: (() => Promise<void>) | undefined;
  await page.route('**/api/sync/rosters/*', async (route) => {
    puts++;
    const body = route.request().postDataJSON();
    await new Promise<void>((resolve) => {
      respond = async () => {
        await route
          .fulfill({
            json: { id: body.roster.id, operationId: body.operationId, revision: body.operationId }
          })
          .catch(() => {});
        resolve();
      };
    });
  });
  await page.clock.install();
  await page.evaluate(
    async ({ sessionPath, writePath }) => {
      const session = await import(sessionPath);
      const { pushQueuedRosters } = await import(writePath);
      await session.initializePersonalSession();
      (window as any).detached = false;
      void session
        .changePersonalAccount(null, undefined, undefined, async (permit: any) => {
          await pushQueuedRosters(permit.scope, permit.signal, permit);
        })
        .then(() => {
          (window as any).detached = true;
        });
    },
    { sessionPath, writePath }
  );
  await expect.poll(() => puts).toBe(1);
  await page.clock.fastForward(5000);
  await expect.poll(() => page.evaluate(() => (window as any).detached)).toBe(true);
  await respond!();
  const result = await page.evaluate(
    async ({ storagePath }) => {
      const { offlineStorage: s } = await import(storagePath);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open('depot-offline');
        request.onsuccess = () => resolve(request.result);
      });
      const count = await new Promise<number>((resolve) => {
        const request = db.transaction('rosterSync').objectStore('rosterSync').count();
        request.onsuccess = () => resolve(request.result);
      });
      db.close();
      return { state: await s.getPersonalState(), roster: await s.getRosterStrict('a'), count };
    },
    { storagePath }
  );
  expect(result.state.accountId).toBeNull();
  expect(result.count).toBe(0);
  expect(result.roster.createdAt).toBe(roster.createdAt);
  expect(puts).toBe(1);
});

test('freezes deletion bytes, preserves recreation on refusal and excludes collection operations', async ({
  page
}) => {
  const scope = await initialize(page);
  const result = await page.evaluate(
    async ({ storagePath, roster, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      const signal = new AbortController().signal;
      await s.deleteRoster('a', scope);
      const record = await s.getRosterSync('a', scope);
      const cycle = await s.beginRosterSyncCycle(scope, Date.now(), signal);
      const body = JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'roster',
          edition: 'wh40k11ed',
          operationId: crypto.randomUUID(),
          expectedRevision: null,
          id: 'a',
          deleted: true,
          updatedAt: record.queued.updatedAt
        },
        null,
        2
      );
      const attempt = await s.prepareRosterTransfer('a', body, scope, Date.now(), cycle);
      await s.saveRoster({ ...roster, name: 'Recreated' }, scope);
      const replay = await s.prepareRosterTransfer('a', '{}', scope, Date.now(), cycle);
      await s.settleRosterTransfer(attempt, { kind: 'rejected' }, signal);
      const after = await s.getRosterSync('a', scope);
      s.finishRosterSyncCycle(cycle);
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open('depot-offline');
        request.onsuccess = () => resolve(request.result);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction('collectionTransfers', 'readwrite');
        for (const id of ['a', 'collection-only'])
          tx.objectStore('collectionTransfers').put(
            {
              revision: null,
              pending: { operationId: 'legacy', body: 'unchanged' },
              blocked: false
            },
            [scope.accountId, scope.generation, id]
          );
        tx.oncomplete = () => resolve();
      });
      db.close();
      return {
        sameBytes: attempt.body === replay.body && body === replay.body,
        after,
        ids: await s.listQueuedRosterIds(scope, signal),
        collectionIds: await s.listQueuedCollectionIds(scope, signal)
      };
    },
    { storagePath, roster, scope }
  );
  expect(result.sameBytes).toBe(true);
  expect(result.after.pending).toBeNull();
  expect(result.after.queued).toMatchObject({ kind: 'upsert', roster: { name: 'Recreated' } });
  expect(result.ids).toEqual(['a']);
  expect(result.collectionIds).toEqual(['a', 'collection-only']);
});

test('retains exactly five cycles across reconnect and enforces the interval at UTC midnight', async ({
  page
}) => {
  const scope = await initialize(page);
  const result = await page.evaluate(
    async ({ storagePath, scope }) => {
      const { offlineStorage: s } = await import(storagePath);
      const start = Date.parse('2026-11-25T22:00:00.000Z');
      const signal = new AbortController().signal;
      for (let i = 0; i < 5; i++)
        s.finishRosterSyncCycle(
          await s.beginRosterSyncCycle(
            scope,
            i === 4 ? Date.parse('2026-11-25T23:50:00.000Z') : start + i * 1200000,
            signal
          )
        );
      let limit = false;
      try {
        await s.beginRosterSyncCycle(scope, Date.parse('2026-11-25T23:59:00.000Z'), signal);
      } catch (error) {
        limit = (error as any).code === 'limit';
      }
      await s.beginPersonalTransition(scope, 'detach');
      const anonymous = await s.finishPersonalTransition(scope, 'detach', null);
      await s.beginPersonalTransition(anonymous, 'attach-again');
      const rebound = await s.finishPersonalTransition(
        anonymous,
        'attach-again',
        scope.accountId,
        'google'
      );
      const sameDay = await s.getSyncAvailability(rebound, Date.parse('2026-11-25T23:59:00.000Z'));
      const midnight = await s.getSyncAvailability(rebound, Date.parse('2026-11-26T00:00:00.000Z'));
      return { limit, sameDay, midnight };
    },
    { storagePath, scope }
  );
  expect(result.limit).toBe(true);
  expect(result.sameDay.remaining).toBe(0);
  expect(result.midnight.remaining).toBe(5);
  expect(result.midnight.nextAllowedAt).toBe(Date.parse('2026-11-26T00:10:00.000Z'));
});
