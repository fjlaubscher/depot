import { expect, it } from 'vitest';
import type { StoredRoster } from '../types/depot.js';
import {
  parseCollectionBackupRequest,
  parseCollectionBackupDocument,
  parseCollectionRemoteState,
  parseCollectionWriteRequest,
  toSyncStoredCollection,
  parseCollectionListPage,
  parseSyncEtag,
  classifyRosterReception,
  parseRosterListPage,
  parseRosterBackupRequest,
  parseRosterBackupDocument,
  parseRosterWriteRequest,
  parseRosterRemoteState,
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
const deletion = () => ({
  schemaVersion: 1,
  kind: 'roster',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null,
  id: 'list',
  deleted: true,
  updatedAt: null
});
it('acceptsLegacyRosterWriteBytes', () => {
  const body = JSON.stringify(parseRosterBackupRequest(request()));
  expect(JSON.stringify(parseRosterWriteRequest(JSON.parse(body)))).toBe(body);
});
it('parsesDeletionWithUnknownDate', () => {
  expect(parseRosterWriteRequest(deletion())).toEqual(deletion());
  const { operationId: revision, expectedRevision, ...value } = deletion();
  expect(expectedRevision).toBeNull();
  expect(parseRosterRemoteState({ ...value, revision })).toEqual({
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision,
    id: 'list',
    deleted: true,
    updatedAt: null
  });
  expect(parseRosterWriteRequest({ ...deletion(), updatedAt: roster.createdAt })).toHaveProperty(
    'updatedAt',
    roster.createdAt
  );
});
it('rejectsMixedRosterAndDeletion', () => {
  expect(() => parseRosterWriteRequest({ ...deletion(), roster })).toThrow();
  expect(() => parseRosterBackupRequest(deletion())).toThrow();
  expect(() => parseRosterBackupDocument({ ...deletion(), revision: operationId })).toThrow();
});
it('rejectsInvalidDeletionDateAndExtraFields', () => {
  for (const change of [
    { updatedAt: undefined },
    { updatedAt: '2026-02-30T00:00:00.000Z' },
    { updatedAt: '2026-11-25' },
    { id: '../list' },
    { deleted: false },
    { operationId: 'invalid' },
    { expectedRevision: 'invalid' },
    { extra: true }
  ]) {
    expect(() => parseRosterWriteRequest({ ...deletion(), ...change })).toThrow();
  }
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

const collection = {
  id: 'c',
  name: 'Collection',
  factionId: 'SM',
  items: [],
  points: { current: 123 }
};
const collectionRequest = (value = collection) => ({
  schemaVersion: 1,
  kind: 'collection',
  edition: 'wh40k11ed',
  operationId,
  expectedRevision: null,
  collection: value
});
it('projects_and_roundtrips_collection_choices', () => {
  for (const dataVersion of [undefined, null, 'v1']) {
    const input = {
      ...collection,
      dataVersion,
      faction: { name: 'catalog' },
      createdAt: roster.createdAt
    };
    const before = structuredClone(input);
    const projected = toSyncStoredCollection(
      input as unknown as import('../types/depot.js').StoredCollection
    );
    expect(projected).not.toHaveProperty('faction');
    expect(parseCollectionBackupRequest(collectionRequest(projected)).collection).toEqual(
      projected
    );
    expect(
      parseCollectionBackupDocument({
        schemaVersion: 1,
        kind: 'collection',
        edition: 'wh40k11ed',
        revision: operationId,
        collection: projected
      }).collection
    ).toEqual(projected);
    expect(input).toEqual(before);
  }
});
it('validates_collections_without_array_count_limits', () => {
  const unit = {
    id: 'u',
    datasheet: { id: 'ds', slug: 'ds', name: 'Unit', factionSlug: 'sm' },
    modelCost: { datasheetId: 'ds', line: '1', description: '5 models', cost: '100' },
    selectedWargear: Array.from({ length: 101 }, (_, i) => ({ id: `w${i}`, name: 'W' })),
    selectedWargearAbilities: Array.from({ length: 101 }, (_, i) => ({
      id: `a${i}`,
      name: 'A',
      type: 'Wargear'
    })),
    state: 'sprue'
  };
  for (const state of ['sprue', 'built', 'battle-ready', 'parade-ready']) {
    const value = { ...collection, items: [{ ...unit, state }] };
    expect(
      parseCollectionBackupRequest(collectionRequest(value as typeof collection)).collection
    ).toEqual(value);
  }
  const many = {
    ...collection,
    items: Array.from({ length: 201 }, (_, i) => ({
      ...unit,
      id: `u${i}`,
      selectedWargear: [],
      selectedWargearAbilities: []
    }))
  };
  expect(
    new TextEncoder().encode(JSON.stringify(collectionRequest(many as typeof collection)))
      .byteLength
  ).toBeLessThanOrEqual(262144);
  const army = request();
  army.roster.units = many.items;
  expect(() => parseRosterBackupRequest(army)).toThrow();
  expect(
    parseCollectionBackupRequest(collectionRequest(many as typeof collection)).collection.items
  ).toHaveLength(201);
  for (const items of [
    [unit, unit],
    [{ ...unit, state: 'unknown' }],
    [{ ...unit, extra: true }],
    [{ ...unit, datasheet: { ...unit.datasheet, id: '../ds' } }]
  ])
    expect(() =>
      parseCollectionBackupRequest(collectionRequest({ ...collection, items } as typeof collection))
    ).toThrow();
  for (const value of [
    { ...collection, extra: true },
    { ...collection, points: { current: -1 } },
    { ...collection, createdAt: '2026-02-30T00:00:00.000Z' }
  ])
    expect(() => parseCollectionBackupRequest(collectionRequest(value))).toThrow();
  expect(parseCollectionListPage({ ids: ['c'], nextCursor: null })).toEqual({
    ids: ['c'],
    nextCursor: null
  });
  expect(() => parseCollectionListPage({ ids: ['c', 'c'], nextCursor: null })).toThrow();
});

it('accepts optional validators for both document kinds', () => {
  const page = { ids: ['list'], nextCursor: null, etags: { list: '"opaque"' } };
  expect(parseRosterListPage(page)).toEqual(page);
  expect(parseCollectionListPage(page)).toEqual(page);
  expect(() => parseRosterListPage({ ...page, etags: { other: '"a"' } })).toThrow();
  expect(() =>
    parseRosterListPage({ ids: Array.from({ length: 21 }, (_, i) => `r${i}`), nextCursor: null })
  ).toThrow();
  for (const value of ['W/"weak"', 'bare', '"a\n"', '"a"b"', '"' + 'a'.repeat(1023) + '"', null]) {
    expect(() => parseSyncEtag(value)).toThrow();
  }
  expect(parseSyncEtag('"opaque-2"')).toBe('"opaque-2"');
});
it('classifies reception by revision and local intent only', () => {
  const input = {
    localExists: true,
    baseRevision: 'base',
    remoteRevision: 'base',
    dirty: true,
    blocked: false
  };
  expect(classifyRosterReception(input)).toBe('unchanged');
  expect(classifyRosterReception({ ...input, remoteRevision: 'new' })).toBe('conflict');
  expect(classifyRosterReception({ ...input, baseRevision: null })).toBe('unbased');
  expect(classifyRosterReception({ ...input, blocked: true })).toBe('conflict');
  expect(classifyRosterReception({ ...input, dirty: false, remoteRevision: 'new' })).toBe('apply');
  expect(
    classifyRosterReception({ ...input, baseRevision: null, localExists: false, dirty: false })
  ).toBe('apply');
  expect(classifyRosterReception({ ...input, baseRevision: null, localExists: false })).toBe(
    'unbased'
  );
});

it('accepts collection markers without an old payload', () => {
  const marker = {
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    id: 'c',
    updatedAt: null,
    deleted: true
  };
  const request = { ...marker, operationId, expectedRevision: null };
  const remote = { ...marker, revision: operationId };
  expect(parseCollectionWriteRequest(request)).toEqual(request);
  expect(parseCollectionRemoteState(remote)).toEqual(remote);
  expect(() => parseCollectionWriteRequest({ ...request, kind: 'roster' })).toThrow();
  expect(() => parseCollectionRemoteState({ ...remote, collection })).toThrow();
  expect(() => parseCollectionRemoteState({ ...remote, updatedAt: undefined })).toThrow();
});
