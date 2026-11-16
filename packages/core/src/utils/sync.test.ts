import { expect, it } from 'vitest';
import type { StoredRoster } from '../types/depot.js';
import {
  parseRosterListPage,
  parseRosterBackupRequest,
  parseRosterBackupDocument,
  toSyncStoredRoster
} from './sync.js';
const operationId = '12345678-1234-4123-8123-123456789abc';
const roster: StoredRoster = {
  id: 'list',
  name: 'Army',
  factionId: 'SM',
  points: { current: 0, max: 2000 },
  detachments: [],
  units: [],
  enhancements: [],
  createdAt: '2026-11-14T12:34:56.789Z'
};
const request = () => ({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null,
  roster: structuredClone(roster)
});
it('projects_without_mutation_and_preserves_dates_and_legacy_detachment', () => {
  const input = {
    ...roster,
    faction: { name: 'excluded' },
    detachment: { id: 'd', slug: 'd', name: 'D', legend: '<p>catalogue</p>' }
  };
  delete (input as Partial<StoredRoster>).detachments;
  const before = structuredClone(input);
  const projected = toSyncStoredRoster(input as unknown as StoredRoster);
  expect(projected.detachments).toEqual([{ id: 'd', slug: 'd', name: 'D' }]);
  expect(projected).not.toHaveProperty('faction');
  expect(projected).not.toHaveProperty('detachment');
  expect(projected.createdAt).toBe(roster.createdAt);
  expect(projected).not.toHaveProperty('updatedAt');
  expect(input).toEqual(before);
  const value = request();
  value.roster.updatedAt = '2026-11-14T12:34:56.001Z';
  expect(parseRosterBackupRequest(value).roster.updatedAt).toBe(value.roster.updatedAt);
});
it('rejects_unknown_fields_invalid_dates_uuids_and_text', () => {
  for (const change of [
    (v: ReturnType<typeof request>) => {
      Object.assign(v, { extra: true });
    },
    (v: ReturnType<typeof request>) => {
      Object.assign(v.roster, { extra: true });
    },
    (v: ReturnType<typeof request>) => {
      v.roster.createdAt = '2026-02-30T12:00:00.000Z';
    },
    (v: ReturnType<typeof request>) => {
      v.operationId = '12345678-1234-1123-8123-123456789abc';
    },
    (v: ReturnType<typeof request>) => {
      v.roster.name = '<b>Army</b>';
    },
    (v: ReturnType<typeof request>) => {
      v.roster.name = 'x'.repeat(201);
    },
    (v: ReturnType<typeof request>) => {
      v.roster.points.current = Infinity;
    },
    (v: ReturnType<typeof request>) => {
      v.roster.warlordUnitId = 'missing';
    }
  ]) {
    const value = request();
    change(value);
    expect(() => parseRosterBackupRequest(value)).toThrow();
  }
});
it('validates_nested_references_and_unique_units_without_catalogue', () => {
  const value = request();
  value.roster.units = [
    {
      id: 'u',
      datasheet: { id: 'ds', slug: 'ds', name: 'Unit', factionSlug: 'sm' },
      modelCost: {
        datasheetId: 'ds',
        line: '1',
        description: '5 models',
        cost: '100',
        section: 'First units'
      },
      selectedWargear: [{ id: '000000634:splinter-pistol', name: 'Splinter pistol' }],
      selectedWargearAbilities: [{ id: 'a', name: 'Ability', type: 'Wargear', parameter: '' }]
    }
  ];
  expect(toSyncStoredRoster(value.roster).units[0].selectedWargear).toEqual(
    value.roster.units[0].selectedWargear
  );
  expect(parseRosterBackupRequest(value).roster).toEqual(value.roster);
  expect(
    parseRosterBackupDocument({
      schemaVersion: 1,
      kind: 'roster',
      edition: 'wh40k11ed',
      revision: operationId,
      roster: value.roster
    }).roster
  ).toEqual(value.roster);
  value.roster.units.push(structuredClone(value.roster.units[0]));
  expect(() => parseRosterBackupRequest(value)).toThrow();
  value.roster.units.pop();
  Object.assign(value.roster.units[0].modelCost, { extra: 'x' });
  expect(() => parseRosterBackupRequest(value)).toThrow();
});
it('canonicalizes_order_and_does_not_invent_optional_fields', () => {
  const value = request();
  const reversed = Object.fromEntries(Object.entries(value).reverse());
  expect(JSON.stringify(parseRosterBackupRequest(reversed))).toBe(
    JSON.stringify(parseRosterBackupRequest(value))
  );
  const document = parseRosterBackupDocument({
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision: operationId,
    roster
  });
  expect(document.roster).not.toHaveProperty('updatedAt');
});

it('validates_roster_list_pages', () => {
  for (const ids of [[], ['r'], Array.from({ length: 20 }, (_, i) => `r${i}`)])
    expect(parseRosterListPage({ ids, nextCursor: null })).toEqual({ ids, nextCursor: null });
  expect(parseRosterListPage({ ids: [], nextCursor: '&+/<opaque>' }).nextCursor).toBe(
    '&+/<opaque>'
  );
});
it('rejects_invalid_roster_list_pages', () => {
  for (const v of [
    { ids: ['a', 'a'], nextCursor: null },
    { ids: ['../a'], nextCursor: null },
    { ids: Array(21).fill('a'), nextCursor: null },
    { ids: [], nextCursor: '' },
    { ids: [], nextCursor: 'x'.repeat(4097) },
    { ids: [], nextCursor: '\n' },
    { ids: [], nextCursor: null, extra: true },
    { ids: [] }
  ])
    expect(() => parseRosterListPage(v)).toThrow();
});
