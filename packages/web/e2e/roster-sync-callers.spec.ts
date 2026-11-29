import { expect, test } from '@playwright/test';
test.use({ locale: 'en-GB' });
test('editing, importing and duplicating queue one durable change each without network transfers', async ({
  page
}) => {
  let transfers = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/sync')) transfers++;
  });
  await page.goto('/data/index.json');
  const source = await page.evaluate(async () => {
    const path = '/src/data/offline-storage.ts';
    const { offlineStorage: s } = await import(path);
    const initial = await s.getPersonalState();
    await s.beginPersonalTransition(initial, 'attach');
    const scope = await s.finishPersonalTransition(initial, 'attach', 'a', 'google');
    const syncFixtures = '/e2e/sync-fixtures.ts';
    await (await import(syncFixtures)).markReconciled(scope);
    await s.setSyncEnabled(false);
    const faction = await (await fetch('/data/factions/space-marines/faction.json')).json();
    const roster = {
      id: 'source',
      name: 'Source',
      factionId: 'SM',
      factionSlug: 'space-marines',
      units: [],
      detachments: [faction.detachments[0]],
      enhancements: [],
      points: { current: 0, max: 2000 }
    };
    await s.saveRoster(roster, scope);
    return roster;
  });
  await page.addInitScript(() => {
    (window as any).queueWrites = [];
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'rosterSync') (window as any).queueWrites.push(args[1][2]);
      return original.apply(this, args);
    };
  });
  await page.goto('/rosters');
  await page.getByRole('button', { name: 'Duplicate roster', exact: true }).click();
  await expect(page.getByTestId('roster-card')).toHaveCount(2);
  await page
    .getByTestId('import-roster-input')
    .setInputFiles({
      name: 'roster.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'roster',
          version: 1,
          edition: 'wh40k11ed',
          dataVersion: null,
          roster: { ...source, name: 'Imported' }
        })
      )
    });
  await expect(page.getByTestId('roster-card')).toHaveCount(3);
  const writes = await page.evaluate(() => (window as any).queueWrites);
  expect(writes).toHaveLength(2);
  expect(new Set(writes).size).toBe(2);
  await page.goto('/rosters/source/details');
  await page.getByLabel('Roster Name', { exact: true }).fill('Edited through context');
  await page.getByRole('button', { name: 'Save roster details', exact: true }).click();
  await expect(page).toHaveURL('/rosters/source/edit');
  await expect.poll(() => page.evaluate(() => (window as any).queueWrites)).toEqual(['source']);
  const state = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const open = indexedDB.open('depot-offline');
      open.onsuccess = () => resolve(open.result);
    });
    const read = (store: string) =>
      new Promise<any[]>((resolve) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => resolve(r.result);
      });
    const result = { records: await read('rosterSync'), cycles: await read('syncCycles') };
    db.close();
    return result;
  });
  expect(state.records).toHaveLength(3);
  expect(state.records.map((r) => r.queued.roster.name)).toEqual(
    expect.arrayContaining(['Edited through context', 'Imported', 'Source (Copy)'])
  );
  expect(state.records.every((r) => r.pending === null && r.queued.kind === 'upsert')).toBe(true);
  expect(state.cycles).toEqual([]);
  expect(transfers).toBe(0);
});
