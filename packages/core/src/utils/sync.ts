import type { StoredRoster, StoredCollection, StoredCollectionUnit } from '../types/depot.js';
import type {
  RosterBackupRequest,
  RosterBackupDocument,
  RosterWriteRequest,
  RosterRemoteState,
  SyncStoredRoster,
  CollectionBackupRequest,
  CollectionBackupDocument,
  CollectionWriteRequest,
  CollectionRemoteState,
  SyncStoredCollection
} from '../types/sync.js';
import { getRosterDetachments } from './roster.js';

const invalid = (): never => {
  throw new Error('Invalid roster backup');
};
const object = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid();
  return value as Record<string, unknown>;
};
const text = (value: unknown, max = 1024): string => {
  if (typeof value !== 'string' || value.length > max || /[<>\x00-\x1f\x7f-\x9f]/.test(value))
    invalid();
  return value as string;
};
const reference = (value: unknown): string => {
  const result = text(value);
  if (!result || /[\\/?#%]/.test(result) || result === '.' || result === '..') invalid();
  return result;
};
const id = (value: unknown): string => {
  const result = text(value, 128);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(result)) invalid();
  return result;
};
const uuid = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  )
    invalid();
  return value as string;
};
const number = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid();
  return value as number;
};
const date = (value: unknown): string => {
  const result = text(value);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(result) ||
    !Number.isFinite(Date.parse(result)) ||
    new Date(result).toISOString() !== result
  )
    invalid();
  return result;
};
const list = <T>(value: unknown, max: number, parse: (value: unknown) => T): T[] => {
  if (!Array.isArray(value) || value.length > max) invalid();
  return (value as unknown[]).map(parse);
};
const detachment = (value: unknown) => {
  const v = object(value, ['id', 'slug', 'name']);
  return { id: reference(v.id), slug: reference(v.slug), name: text(v.name) };
};
function parseUnit(value: unknown, collection = false) {
  const u = object(value, [
    'id',
    'datasheet',
    'datasheetSlug',
    'modelCost',
    'selectedWargear',
    'selectedWargearAbilities',
    ...(collection ? ['state'] : [])
  ]);
  const d = object(u.datasheet, ['id', 'slug', 'name', 'factionSlug']);
  const m = object(u.modelCost, ['datasheetId', 'line', 'description', 'cost', 'section']);
  if (collection && !['sprue', 'built', 'battle-ready', 'parade-ready'].includes(u.state as string))
    invalid();
  return {
    ...(collection ? { state: u.state as StoredCollectionUnit['state'] } : {}),
    id: id(u.id),
    datasheet: {
      id: reference(d.id),
      slug: reference(d.slug),
      name: text(d.name),
      factionSlug: reference(d.factionSlug)
    },
    ...(u.datasheetSlug === undefined ? {} : { datasheetSlug: reference(u.datasheetSlug) }),
    modelCost: {
      datasheetId: reference(m.datasheetId),
      line: text(m.line),
      description: text(m.description),
      cost: text(m.cost),
      ...(m.section === undefined ? {} : { section: text(m.section) })
    },
    selectedWargear: list(u.selectedWargear, collection ? Infinity : 100, (value) => {
      const w = object(value, ['id', 'name']);
      return { id: reference(w.id), name: text(w.name) };
    }),
    ...(u.selectedWargearAbilities === undefined
      ? {}
      : {
          selectedWargearAbilities: list(
            u.selectedWargearAbilities,
            collection ? Infinity : 100,
            (value) => {
              const a = object(value, ['id', 'name', 'type', 'parameter']);
              return {
                id: reference(a.id),
                name: text(a.name),
                type: text(a.type),
                ...(a.parameter === undefined ? {} : { parameter: text(a.parameter) })
              };
            }
          )
        })
  };
}
function parseRoster(value: unknown): SyncStoredRoster {
  const v = object(value, [
    'id',
    'name',
    'factionId',
    'factionSlug',
    'dataVersion',
    'detachments',
    'points',
    'warlordUnitId',
    'units',
    'enhancements',
    'collectionId',
    'createdAt',
    'updatedAt'
  ]);
  const points = object(v.points, ['current', 'max']);
  const units = list(v.units, 200, (value) => {
    return parseUnit(value);
  });
  const unitIds = new Set(units.map((u) => u.id));
  if (unitIds.size !== units.length) invalid();
  const unitId = (value: unknown) => {
    const result = id(value);
    if (!unitIds.has(result)) invalid();
    return result;
  };
  return {
    id: id(v.id),
    name: text(v.name, 200),
    factionId: reference(v.factionId),
    ...(v.factionSlug === undefined ? {} : { factionSlug: reference(v.factionSlug) }),
    ...(v.dataVersion === undefined
      ? {}
      : { dataVersion: v.dataVersion === null ? null : text(v.dataVersion) }),
    detachments: list(v.detachments, 20, detachment),
    points: { current: number(points.current), max: number(points.max) },
    ...(v.warlordUnitId === undefined
      ? {}
      : { warlordUnitId: v.warlordUnitId === null ? null : unitId(v.warlordUnitId) }),
    units,
    enhancements: list(v.enhancements, 200, (value) => {
      const e = object(value, ['enhancement', 'unitId']);
      const ref = object(e.enhancement, ['id', 'name', 'cost', 'detachment']);
      return {
        enhancement: {
          id: reference(ref.id),
          name: text(ref.name),
          cost: text(ref.cost),
          detachment: text(ref.detachment)
        },
        unitId: unitId(e.unitId)
      };
    }),
    ...(v.collectionId === undefined
      ? {}
      : { collectionId: v.collectionId === null ? null : id(v.collectionId) }),
    ...(v.createdAt === undefined ? {} : { createdAt: date(v.createdAt) }),
    ...(v.updatedAt === undefined ? {} : { updatedAt: date(v.updatedAt) })
  };
}
export function toSyncStoredRoster(roster: StoredRoster): SyncStoredRoster {
  return parseRoster({
    id: roster.id,
    name: roster.name,
    factionId: roster.factionId,
    factionSlug: roster.factionSlug,
    dataVersion: roster.dataVersion,
    detachments: getRosterDetachments(roster).map(({ id, slug, name }) => ({ id, slug, name })),
    points: { current: roster.points.current, max: roster.points.max },
    warlordUnitId: roster.warlordUnitId,
    units: roster.units.map(projectUnit),
    enhancements: roster.enhancements.map(({ enhancement: e, unitId }) => ({
      enhancement: { id: e.id, name: e.name, cost: e.cost, detachment: e.detachment },
      unitId
    })),
    collectionId: roster.collectionId,
    createdAt: roster.createdAt,
    updatedAt: roster.updatedAt
  });
}
function envelope(value: unknown, keys: string[]) {
  const v = object(value, ['schemaVersion', 'kind', 'edition', 'roster', ...keys]);
  if (v.schemaVersion !== 1 || v.kind !== 'roster' || v.edition !== 'wh40k11ed') invalid();
  return v;
}
export function parseRosterBackupRequest(value: unknown): RosterBackupRequest {
  const v = envelope(value, ['operationId', 'expectedRevision']);
  return {
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    operationId: uuid(v.operationId),
    expectedRevision: v.expectedRevision === null ? null : uuid(v.expectedRevision),
    roster: parseRoster(v.roster)
  };
}
export function parseRosterBackupDocument(value: unknown): RosterBackupDocument {
  const v = envelope(value, ['revision']);
  return {
    schemaVersion: 1,
    kind: 'roster',
    edition: 'wh40k11ed',
    revision: uuid(v.revision),
    roster: parseRoster(v.roster)
  };
}

function deletion<Kind extends 'roster' | 'collection'>(
  value: unknown,
  keys: string[],
  kind: Kind
) {
  const v = object(value, [
    'schemaVersion',
    'kind',
    'edition',
    'id',
    'deleted',
    'updatedAt',
    ...keys
  ]);
  if (v.schemaVersion !== 1 || v.kind !== kind || v.edition !== 'wh40k11ed' || v.deleted !== true)
    invalid();
  return {
    schemaVersion: 1 as const,
    kind,
    edition: 'wh40k11ed' as const,
    id: id(v.id),
    deleted: true as const,
    updatedAt: v.updatedAt === null ? null : date(v.updatedAt)
  };
}
export function parseRosterWriteRequest(value: unknown): RosterWriteRequest {
  if (!value || typeof value !== 'object' || !('deleted' in value))
    return parseRosterBackupRequest(value);
  const base = deletion(value, ['operationId', 'expectedRevision'], 'roster');
  const v = value as Record<string, unknown>;
  return {
    schemaVersion: base.schemaVersion,
    kind: base.kind,
    edition: base.edition,
    operationId: uuid(v.operationId),
    expectedRevision: v.expectedRevision === null ? null : uuid(v.expectedRevision),
    id: base.id,
    deleted: true,
    updatedAt: base.updatedAt
  };
}
export function parseRosterRemoteState(value: unknown): RosterRemoteState {
  if (!value || typeof value !== 'object' || !('deleted' in value))
    return parseRosterBackupDocument(value);
  const base = deletion(value, ['revision'], 'roster');
  return {
    schemaVersion: base.schemaVersion,
    kind: base.kind,
    edition: base.edition,
    revision: uuid((value as Record<string, unknown>).revision),
    id: base.id,
    deleted: true,
    updatedAt: base.updatedAt
  };
}

export function parseCollectionListPage(
  value: unknown
): import('../types/sync.js').CollectionListPage {
  const v = object(value, ['ids', 'nextCursor', 'etags']);
  const ids = list(v.ids, 20, id);
  if (new Set(ids).size !== ids.length) invalid();
  const next = v.nextCursor;
  if (
    next !== null &&
    (typeof next !== 'string' || !next || next.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(next))
  )
    invalid();
  const page = { ids, nextCursor: next as string | null };
  if (!Object.hasOwn(v, 'etags')) return page;
  const etags = object(v.etags, ids);
  return {
    ...page,
    etags: Object.fromEntries(
      Object.entries(etags).map(([key, value]) => [key, parseSyncEtag(value)])
    )
  };
}

function projectUnit(u: StoredCollectionUnit | StoredRoster['units'][number]) {
  return {
    id: u.id,
    datasheet: {
      id: u.datasheet.id,
      slug: u.datasheet.slug,
      name: u.datasheet.name,
      factionSlug: u.datasheet.factionSlug
    },
    datasheetSlug: u.datasheetSlug,
    modelCost: {
      datasheetId: u.modelCost.datasheetId,
      line: u.modelCost.line,
      description: u.modelCost.description,
      cost: u.modelCost.cost,
      section: u.modelCost.section
    },
    selectedWargear: u.selectedWargear.map(({ id, name }) => ({ id, name })),
    selectedWargearAbilities: u.selectedWargearAbilities?.map(({ id, name, type, parameter }) => ({
      id,
      name,
      type,
      parameter
    }))
  };
}

function parseCollection(value: unknown): SyncStoredCollection {
  const v = object(value, [
    'id',
    'name',
    'factionId',
    'factionSlug',
    'dataVersion',
    'items',
    'points',
    'createdAt',
    'updatedAt'
  ]);
  const points = object(v.points, ['current']);
  const items = list(v.items, Infinity, (value) => parseUnit(value, true) as StoredCollectionUnit);
  if (new Set(items.map((u) => u.id)).size !== items.length) invalid();
  return {
    id: id(v.id),
    name: text(v.name, 200),
    factionId: reference(v.factionId),
    ...(v.factionSlug === undefined ? {} : { factionSlug: reference(v.factionSlug) }),
    ...(v.dataVersion === undefined
      ? {}
      : { dataVersion: v.dataVersion === null ? null : text(v.dataVersion) }),
    items,
    points: { current: number(points.current) },
    ...(v.createdAt === undefined ? {} : { createdAt: date(v.createdAt) }),
    ...(v.updatedAt === undefined ? {} : { updatedAt: date(v.updatedAt) })
  };
}
export function toSyncStoredCollection(collection: StoredCollection): SyncStoredCollection {
  return parseCollection({
    id: collection.id,
    name: collection.name,
    factionId: collection.factionId,
    factionSlug: collection.factionSlug,
    dataVersion: collection.dataVersion,
    items: collection.items.map((u) => ({ ...projectUnit(u), state: u.state })),
    points: { current: collection.points.current },
    createdAt: collection.createdAt,
    updatedAt: collection.updatedAt
  });
}
function collectionEnvelope(value: unknown, keys: string[]) {
  const v = object(value, ['schemaVersion', 'kind', 'edition', 'collection', ...keys]);
  if (v.schemaVersion !== 1 || v.kind !== 'collection' || v.edition !== 'wh40k11ed') invalid();
  return v;
}
export function parseCollectionBackupRequest(value: unknown): CollectionBackupRequest {
  const v = collectionEnvelope(value, ['operationId', 'expectedRevision']);
  return {
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    operationId: uuid(v.operationId),
    expectedRevision: v.expectedRevision === null ? null : uuid(v.expectedRevision),
    collection: parseCollection(v.collection)
  };
}
export function parseCollectionBackupDocument(value: unknown): CollectionBackupDocument {
  const v = collectionEnvelope(value, ['revision']);
  return {
    schemaVersion: 1,
    kind: 'collection',
    edition: 'wh40k11ed',
    revision: uuid(v.revision),
    collection: parseCollection(v.collection)
  };
}
export function parseCollectionWriteRequest(value: unknown): CollectionWriteRequest {
  if (!value || typeof value !== 'object' || !('deleted' in value))
    return parseCollectionBackupRequest(value);
  const base = deletion(value, ['operationId', 'expectedRevision'], 'collection');
  const v = value as Record<string, unknown>;
  return {
    schemaVersion: base.schemaVersion,
    kind: base.kind,
    edition: base.edition,
    operationId: uuid(v.operationId),
    expectedRevision: v.expectedRevision === null ? null : uuid(v.expectedRevision),
    id: base.id,
    deleted: true,
    updatedAt: base.updatedAt
  };
}
export function parseCollectionRemoteState(value: unknown): CollectionRemoteState {
  if (!value || typeof value !== 'object' || !('deleted' in value))
    return parseCollectionBackupDocument(value);
  const base = deletion(value, ['revision'], 'collection');
  return {
    schemaVersion: base.schemaVersion,
    kind: base.kind,
    edition: base.edition,
    revision: uuid((value as Record<string, unknown>).revision),
    id: base.id,
    deleted: true,
    updatedAt: base.updatedAt
  };
}

export function parseSyncEtag(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    !/^"[^"\x00-\x1f\x7f-\x9f]*"$/.test(value)
  )
    invalid();
  return value as string;
}

export function parseRosterListPage(value: unknown): import('../types/sync.js').RosterListPage {
  return parseCollectionListPage(value);
}

export function classifyRosterReception(input: {
  localExists: boolean;
  baseRevision: string | null;
  remoteRevision: string;
  dirty: boolean;
  blocked: boolean;
}): 'unchanged' | 'apply' | 'conflict' | 'unbased' {
  if (input.blocked) return 'conflict';
  if (input.baseRevision === null) return input.localExists || input.dirty ? 'unbased' : 'apply';
  if (input.baseRevision === input.remoteRevision) return 'unchanged';
  return input.dirty ? 'conflict' : 'apply';
}
