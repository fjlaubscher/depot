import { describe, expect, it } from 'vitest';
import type {
  Ability,
  ModelCost,
  Roster,
  RosterUnit,
  StoredRoster,
  Wargear
} from '../types/depot.js';
import {
  calculateTotalPoints,
  createRosterDuplicate,
  copyStoredRosterForConflict,
  generateRosterShareText,
  getRosterSubtitle,
  remapRosterIds
} from './roster.js';

const createModelCost = (overrides: Partial<ModelCost> = {}): ModelCost => ({
  datasheetId: overrides.datasheetId ?? 'ds-1',
  line: overrides.line ?? '1',
  description: overrides.description ?? '10 models',
  cost: overrides.cost ?? '100'
});

const createAbility = (overrides: Partial<Ability> = {}): Ability => ({
  id: overrides.id ?? 'ab-1',
  name: overrides.name ?? 'Stealth Field',
  legend: overrides.legend ?? '',
  factionId: overrides.factionId ?? 'test',
  description: overrides.description ?? '',
  type: overrides.type ?? 'Wargear',
  parameter: overrides.parameter
});

const createWargear = (overrides: Partial<Wargear> = {}): Wargear => ({
  id: overrides.id ?? 'wg-1',
  datasheetId: overrides.datasheetId ?? 'ds-1',
  line: overrides.line ?? '1',
  name: overrides.name ?? 'Bolt pistol',
  type: overrides.type ?? 'Ranged',
  profiles: overrides.profiles ?? [
    {
      datasheetId: 'ds-1',
      line: '1',
      lineInWargear: '1',
      dice: '1',
      name: 'Bolt pistol',
      profileName: undefined,
      description: '',
      range: '12',
      type: 'Ranged',
      a: '1',
      bsWs: '3',
      s: '4',
      ap: '-1',
      d: '1'
    }
  ]
});

const createRosterUnit = (overrides: Partial<RosterUnit> = {}): RosterUnit => ({
  id: overrides.id ?? 'unit-1',
  name: overrides.name ?? 'Captain',
  datasheetSlug: overrides.datasheetSlug ?? 'captain',
  datasheet:
    overrides.datasheet ??
    ({
      id: 'ds-1',
      slug: 'captain',
      name: 'Captain',
      factionId: 'test',
      factionSlug: 'test',
      sourceId: 'wahapedia',
      sourceName: 'Wahapedia',
      supplementKey: undefined,
      supplementSlug: undefined,
      supplementName: undefined,
      supplementLabel: undefined,
      isSupplement: false,
      legend: '',
      isSupport: false,
      loadout: '',
      transport: '',
      virtual: false,
      leaderHead: '',
      leaderFooter: '',
      damagedW: '',
      damagedDescription: '',
      link: '',
      abilities: [],
      keywords: [],
      models: [],
      options: [],
      wargear: overrides.datasheet?.wargear ?? [createWargear()],
      unitComposition: [],
      modelCosts: [],
      stratagems: [],
      enhancements: [],
      detachmentAbilities: [],
      leaders: [],
      isForgeWorld: false,
      isLegends: false
    } as RosterUnit['datasheet']),
  modelCost: overrides.modelCost ?? createModelCost(),
  selectedWargear: overrides.selectedWargear ?? [createWargear()],
  selectedWargearAbilities: overrides.selectedWargearAbilities ?? [createAbility()]
});

const createRoster = (overrides: Partial<Roster> = {}): Roster => ({
  id: overrides.id ?? 'roster-1',
  name: overrides.name ?? 'Strike Force',
  factionId: overrides.factionId ?? 'test',
  factionSlug: overrides.factionSlug ?? 'test',
  faction: overrides.faction ?? undefined,
  detachments: overrides.detachments ?? [
    {
      id: 'det-1',
      slug: 'gladius',
      name: 'Gladius Task Force',
      legend: '',
      type: '',
      dp: '2',
      forceDisposition: 'Take and Hold',
      chapterDp: [],
      abilities: [],
      enhancements: [],
      stratagems: []
    }
  ],
  units: overrides.units ?? [createRosterUnit()],
  enhancements: overrides.enhancements ?? [
    {
      unitId: overrides.units?.[0]?.id ?? 'unit-1',
      enhancement: {
        id: 'enh-1',
        factionId: 'test',
        name: 'Artificer Armour',
        legend: '',
        description: '',
        cost: '25',
        detachment: 'gladius'
      }
    }
  ],
  points: overrides.points ?? { current: 0, max: 2000 },
  warlordUnitId: overrides.warlordUnitId ?? overrides.units?.[0]?.id ?? 'unit-1',
  createdAt: overrides.createdAt ?? new Date().toISOString(),
  updatedAt: overrides.updatedAt ?? new Date().toISOString(),
  dataVersion: overrides.dataVersion ?? null
});

describe('roster utils', () => {
  it('accepts share labels while preserving all source text and wargear options', () => {
    const roster = createRoster();
    const original = structuredClone(roster);
    const labels = {
      faction: 'Faction',
      detachment: 'Détachement',
      points: 'Points',
      warlord: 'Seigneur de guerre',
      wargearAbility: 'Capacité d’équipement',
      enhancement: 'Amélioration',
      pointsUnit: 'pts'
    };
    const text = generateRosterShareText(roster, 'Space Marines', { labels, includeWargear: true });
    expect(text).toContain('*Détachement:* Gladius Task Force');
    expect(text).toContain('[Seigneur de guerre] Captain - 10 models (100 pts)');
    expect(text).toContain('Bolt pistol');
    expect(text).toContain('[Capacité d’équipement] Stealth Field');
    expect(text).toContain('[Amélioration] Artificer Armour (25 pts)');
    const without = generateRosterShareText(roster, undefined, { labels });
    expect(without).not.toContain('Bolt pistol');
    expect(without).not.toContain('Stealth Field');
    expect(without).toContain('[Amélioration]');
    expect(roster).toEqual(original);
  });

  it('copies stored conflict work without normalization', () => {
    const roster: StoredRoster = createRoster({
      collectionId: 'collection-1',
      points: { current: 937, max: 2000 },
      createdAt: '2020-01-01T00:00:00Z',
      updatedAt: '2021-01-01T00:00:00Z'
    });
    roster.enhancements.push({ ...roster.enhancements[0], unitId: 'missing-unit' });
    const original = structuredClone(roster);
    const now = '2026-11-26T12:00:00Z';
    const copy = copyStoredRosterForConflict(roster, 'Strike Force (conflit)', now);
    expect(copy.id).not.toBe(roster.id);
    expect(copy.units[0].id).not.toBe(roster.units[0].id);
    expect(copy.warlordUnitId).toBe(copy.units[0].id);
    expect(copy.enhancements.map((entry) => entry.unitId)).toEqual([
      copy.units[0].id,
      'missing-unit'
    ]);
    expect(copy).toEqual({
      ...original,
      id: copy.id,
      name: 'Strike Force (conflit)',
      units: [{ ...original.units[0], id: copy.units[0].id }],
      enhancements: [
        { ...original.enhancements[0], unitId: copy.units[0].id },
        original.enhancements[1]
      ],
      warlordUnitId: copy.units[0].id,
      createdAt: now,
      updatedAt: now
    });
    expect(roster).toEqual(original);
    roster.warlordUnitId = 'missing-warlord';
    expect(copyStoredRosterForConflict(roster, 'Copy', now).warlordUnitId).toBe('missing-warlord');
  });

  it('uses a caller-provided duplicate name with remapped references', () => {
    const roster = createRoster();
    const original = structuredClone(roster);
    const copy = createRosterDuplicate(roster, { name: 'Strike Force (Copie)' });
    expect(copy.name).toBe('Strike Force (Copie)');
    expect(copy.warlordUnitId).toBe(copy.units[0].id);
    expect(copy.enhancements[0].unitId).toBe(copy.units[0].id);
    expect(copy.units[0].id).not.toBe(roster.units[0].id);
    expect(roster).toEqual(original);
  });
  it('builds the roster subtitle from faction and detachment names', () => {
    expect(getRosterSubtitle(createRoster())).toBe('Test • Gladius Task Force');
    expect(getRosterSubtitle(createRoster({ detachments: [] }))).toBe('Test');
  });

  it('calculates total roster points from units and enhancements', () => {
    const roster = createRoster({
      units: [createRosterUnit({ modelCost: createModelCost({ cost: '110' }) })],
      enhancements: [
        {
          unitId: 'unit-1',
          enhancement: {
            id: 'enh-1',
            factionId: 'test',
            name: 'Artificer Armour',
            legend: '',
            description: '',
            cost: '25',
            detachment: 'gladius'
          }
        }
      ]
    });

    expect(calculateTotalPoints(roster)).toBe(135);
  });

  it('generates share text containing wargear when requested', () => {
    const roster = createRoster({
      units: [
        createRosterUnit({
          modelCost: createModelCost({ description: 'Captain', cost: '80' }),
          selectedWargear: [createWargear({ name: 'Power sword' })],
          selectedWargearAbilities: [createAbility({ name: 'Duellist Strike' })]
        })
      ]
    });

    const text = generateRosterShareText(roster, 'Space Marines', { includeWargear: true });

    expect(text).toContain('*Faction:* Space Marines');
    expect(text).toContain('*Detachment:* Gladius Task Force');
    expect(text).toContain('- [Warlord] Captain - Captain (80 pts)');
    expect(text).not.toContain('*Leader*');
    expect(text).toContain('Power sword');
    expect(text).toContain('[Wargear Ability] Duellist Strike');
  });

  it('marks the warlord and enhancements in the share text', () => {
    const roster = createRoster({
      units: [
        createRosterUnit({ modelCost: createModelCost({ description: 'Captain', cost: '80' }) })
      ],
      warlordUnitId: 'unit-1',
      enhancements: [
        {
          unitId: 'unit-1',
          enhancement: {
            id: 'enh-1',
            factionId: 'test',
            name: 'The Honour Veil',
            legend: '',
            description: '',
            cost: '15',
            detachment: 'gladius'
          }
        }
      ]
    });

    const text = generateRosterShareText(roster, 'Space Marines');

    expect(text).toContain('- [Warlord] Captain - Captain (80 pts)');
    expect(text).toContain('[Enhancement] The Honour Veil (15 pts)');
  });

  it('duplicates rosters with new ids while preserving selections', () => {
    const roster = createRoster({
      name: 'Strike Force',
      units: [createRosterUnit({ id: 'unit-abc' })],
      warlordUnitId: 'unit-abc'
    });

    const duplicated = createRosterDuplicate(roster);

    expect(duplicated.id).not.toBe(roster.id);
    expect(duplicated.units).toHaveLength(1);
    expect(duplicated.units[0].id).not.toBe('unit-abc');
    expect(duplicated.warlordUnitId).toBe(duplicated.units[0].id);
    expect(duplicated.name).toBe('Strike Force (Copy)');
  });

  it('remaps roster, unit, enhancement and warlord ids together', () => {
    const roster = createRoster({
      units: [createRosterUnit({ id: 'unit-abc' })],
      warlordUnitId: 'unit-abc'
    });

    const remapped = remapRosterIds(roster);
    const unitId = remapped.units[0].id;

    expect(remapped.id).not.toBe(roster.id);
    expect(unitId).not.toBe('unit-abc');
    expect(remapped.enhancements[0].unitId).toBe(unitId);
    expect(remapped.warlordUnitId).toBe(unitId);
    expect(roster.units[0].id).toBe('unit-abc');
  });

  it('drops enhancements whose unit is missing', () => {
    const roster = createRoster({ units: [createRosterUnit({ id: 'unit-abc' })] });
    roster.enhancements = [
      { ...roster.enhancements[0], unitId: 'unit-abc' },
      { ...roster.enhancements[0], unitId: 'unit-gone' }
    ];

    const remapped = remapRosterIds(roster);

    expect(remapped.enhancements).toHaveLength(1);
    expect(remapped.enhancements[0].unitId).toBe(remapped.units[0].id);
  });
});
