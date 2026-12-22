import { describe, expect, it, beforeEach } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { SettingScope } from '@prisma/client';
import { SettingsService } from './settings.service';
import { SETTING_KEYS } from './settings.types';
import type { PrismaService } from '../prisma/prisma.service';
import { withSettingsCache } from './settings-cache';

/** A row as the database would return it. */
interface Row {
  id: string;
  scope: SettingScope;
  scopeId: string | null;
  key: string;
  value: unknown;
}

/**
 * A stand-in for the database.
 *
 * These tests are about the resolution *order* — which scope wins — so they run
 * against an in-memory store rather than a real database. That keeps them fast
 * and keeps CI from needing a PostgreSQL service.
 */
function fakePrisma(rows: Row[], queries = { count: 0 }) {
  let nextId = rows.length;

  return {
    setting: {
      // `key` is optional, because the bulk prefetch asks for every key at
      // once: it names the scopes it needs and takes whatever is set there.
      findMany: async ({
        where,
      }: {
        where: { key?: string; OR: Array<{ scope: SettingScope; scopeId: string | null }> };
      }) => {
        queries.count += 1;
        return rows.filter(
          (row) =>
            (where.key === undefined || row.key === where.key) &&
            where.OR.some((c) => c.scope === row.scope && c.scopeId === row.scopeId),
        );
      },

      findFirst: async ({ where }: { where: { key: string; scope: SettingScope; scopeId: string | null } }) =>
        rows.find(
          (row) =>
            row.key === where.key && row.scope === where.scope && row.scopeId === where.scopeId,
        ) ?? null,

      create: async ({ data }: { data: Omit<Row, 'id'> }) => {
        const row: Row = { id: String(++nextId), ...data };
        rows.push(row);
        return row;
      },

      update: async ({ where, data }: { where: { id: string }; data: { value: unknown } }) => {
        const row = rows.find((r) => r.id === where.id)!;
        row.value = data.value;
        return row;
      },
    },
  } as unknown as PrismaService;
}

const SCHOOL = 'school-1';
const ASSESSMENT = 'assessment-1';
const KEY = SETTING_KEYS.ASSESSMENT_PASSING_SCORE;

describe('SettingsService', () => {
  let rows: Row[];
  let service: SettingsService;

  beforeEach(() => {
    rows = [
      { id: '1', scope: SettingScope.GLOBAL, scopeId: null, key: KEY, value: 80 },
      {
        id: '2',
        scope: SettingScope.GLOBAL,
        scopeId: null,
        key: SETTING_KEYS.ASSESSMENT_RESULT_POLICY,
        value: 'highest',
      },
    ];
    service = new SettingsService(fakePrisma(rows));
  });

  describe('resolve', () => {
    it('returns the global value when no narrower scope is given', async () => {
      // The 80% passing score from SRS 17 — read from data, never a constant.
      await expect(service.resolve(KEY)).resolves.toBe(80);
    });

    it('prefers a school value over the global one', async () => {
      rows.push({ id: '3', scope: SettingScope.SCHOOL, scopeId: SCHOOL, key: KEY, value: 70 });

      await expect(
        service.resolve(KEY, [{ scope: SettingScope.SCHOOL, scopeId: SCHOOL }]),
      ).resolves.toBe(70);
    });

    it('leaves the global value untouched when a school overrides it', async () => {
      rows.push({ id: '3', scope: SettingScope.SCHOOL, scopeId: SCHOOL, key: KEY, value: 70 });

      await expect(service.resolve(KEY)).resolves.toBe(80);
    });

    it('prefers the most specific scope when several match', async () => {
      rows.push(
        { id: '3', scope: SettingScope.SCHOOL, scopeId: SCHOOL, key: KEY, value: 70 },
        { id: '4', scope: SettingScope.ASSESSMENT, scopeId: ASSESSMENT, key: KEY, value: 90 },
      );

      await expect(
        service.resolve(KEY, [
          { scope: SettingScope.ASSESSMENT, scopeId: ASSESSMENT },
          { scope: SettingScope.SCHOOL, scopeId: SCHOOL },
        ]),
      ).resolves.toBe(90);
    });

    it('falls through the whole chain to the global value', async () => {
      await expect(
        service.resolve(SETTING_KEYS.ASSESSMENT_RESULT_POLICY, [
          { scope: SettingScope.ASSESSMENT, scopeId: ASSESSMENT },
          { scope: SettingScope.SCHOOL, scopeId: SCHOOL },
        ]),
      ).resolves.toBe('highest');
    });

    it('returns undefined for a key that is not set anywhere', async () => {
      await expect(service.resolve('nothing.here' as never)).resolves.toBeUndefined();
    });

    it('ignores a value belonging to a different school', async () => {
      rows.push({ id: '3', scope: SettingScope.SCHOOL, scopeId: 'other-school', key: KEY, value: 55 });

      await expect(
        service.resolve(KEY, [{ scope: SettingScope.SCHOOL, scopeId: SCHOOL }]),
      ).resolves.toBe(80);
    });
  });

  describe('require', () => {
    it('returns the value when the key exists', async () => {
      await expect(service.require(KEY)).resolves.toBe(80);
    });

    it('throws rather than inventing a default', async () => {
      await expect(service.require('nothing.here' as never)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('set', () => {
    it('creates a value that does not exist yet', async () => {
      await service.set(KEY, 65, SettingScope.SCHOOL, SCHOOL);

      await expect(
        service.resolve(KEY, [{ scope: SettingScope.SCHOOL, scopeId: SCHOOL }]),
      ).resolves.toBe(65);
    });

    it('replaces an existing value instead of adding a duplicate', async () => {
      await service.set(KEY, 65, SettingScope.SCHOOL, SCHOOL);
      await service.set(KEY, 75, SettingScope.SCHOOL, SCHOOL);

      const matching = rows.filter((r) => r.scope === SettingScope.SCHOOL && r.key === KEY);
      expect(matching).toHaveLength(1);
      expect(matching[0].value).toBe(75);
    });
  });
});

/**
 * Reading a course's rules without asking once per unit.
 *
 * Progress is worked out from settings, and each is asked against the unit it
 * is for, so on a girl's home screen nothing repeats and the request's cache
 * never sees a hit: eight keys across seven units was fifty-six round trips
 * for one small table. The prefetch must bring back the same answers — a
 * cache that changes a value is not a cache — while going once.
 */
describe('SettingsService.prime', () => {
  const UNIT_A = 'unit-a';
  const UNIT_B = 'unit-b';

  function serviceOver(rows: Row[]) {
    const queries = { count: 0 };
    return { service: new SettingsService(fakePrisma(rows, queries)), queries };
  }

  const baseRows = (): Row[] => [
    { id: '1', scope: SettingScope.GLOBAL, scopeId: null, key: KEY, value: 80 },
    { id: '2', scope: SettingScope.UNIT, scopeId: UNIT_A, key: KEY, value: 50 },
  ];

  const unitChains = [[{ scope: SettingScope.UNIT, scopeId: UNIT_A }], [{ scope: SettingScope.UNIT, scopeId: UNIT_B }]];

  it('answers each unit exactly what asking one at a time would', async () => {
    const { service } = serviceOver(baseRows());

    const [primed, asked] = await Promise.all([
      withSettingsCache(async () => {
        await service.prime(unitChains);
        return [
          await service.resolve(KEY, unitChains[0]),
          await service.resolve(KEY, unitChains[1]),
        ];
      }),
      withSettingsCache(async () => [
        await service.resolve(KEY, unitChains[0]),
        await service.resolve(KEY, unitChains[1]),
      ]),
    ]);

    // The unit that overrides it keeps its own value; the other falls back.
    expect(primed).toEqual([50, 80]);
    expect(primed).toEqual(asked);
  });

  it('goes to the database once for the whole course, not once a unit', async () => {
    const { service, queries } = serviceOver(baseRows());

    await withSettingsCache(async () => {
      await service.prime(unitChains);
      await service.resolve(KEY, unitChains[0]);
      await service.resolve(KEY, unitChains[1]);
      await service.resolve(SETTING_KEYS.ASSESSMENT_RESULT_POLICY, unitChains[0]);
    });

    expect(queries.count).toBe(1);
  });

  it('remembers that a key is set nowhere, rather than asking again', async () => {
    const { service, queries } = serviceOver([]);

    const answer = await withSettingsCache(async () => {
      await service.prime(unitChains);
      return service.resolve(KEY, unitChains[0]);
    });

    expect(answer).toBeUndefined();
    expect(queries.count).toBe(1);
  });

  it('leaves a screen that never primes reading exactly as before', async () => {
    const { service, queries } = serviceOver(baseRows());

    const answer = await withSettingsCache(() => service.resolve(KEY, unitChains[0]));

    expect(answer).toBe(50);
    expect(queries.count).toBe(1);
  });
});
