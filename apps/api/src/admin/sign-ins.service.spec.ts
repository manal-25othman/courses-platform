import { describe, expect, it } from 'vitest';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { SignInsService } from './sign-ins.service';
import { AUDIT_ACTIONS } from '../audit/audit.service';
import { CurrentUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';

const operator: CurrentUser = {
  sub: 'op-1',
  userId: 'op-1',
  role: UserRole.PLATFORM_ADMIN,
  schoolId: null,
  mustChangePassword: false,
};

const teacher: CurrentUser = {
  sub: 't-1',
  userId: 't-1',
  role: UserRole.TEACHER,
  schoolId: 'school-1',
  mustChangePassword: false,
};

const schoolAdmin: CurrentUser = { ...teacher, sub: 'a-1', userId: 'a-1', role: UserRole.ADMIN };
const student: CurrentUser = { ...teacher, sub: 's-1', userId: 's-1', role: UserRole.STUDENT };

/**
 * A platform operator is one who belongs to no school. An account carrying the
 * role while sitting inside a school is not one, and the service says so —
 * this is the shape a mistake would take, not a hypothetical.
 */
const operatorInsideSchool: CurrentUser = { ...operator, schoolId: 'school-1' };

const NOW = new Date('2026-12-23T09:00:00Z');

/**
 * Measured from the real clock, not from the fixed moment above: the service
 * asks the clock what time it is, so a fixture written against a date in the
 * file would be hours stale by the time a test ran and nothing would ever
 * count as present.
 */
function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60 * 1000);
}

interface Fixture {
  people?: Record<string, unknown>[];
  audit?: Record<string, unknown>[];
  sessions?: Record<string, unknown>[];
  today?: bigint;
  school?: { id: string; name: string } | null;
  entries?: Record<string, unknown>[];
  person?: Record<string, unknown> | null;
}

/**
 * The database as this service actually uses it, and a record of what it was
 * asked.
 *
 * The queries are the thing worth watching here: the page has to cost the same
 * for ninety girls as for one, and the only way to say that in a test is to
 * count what was asked.
 */
function serviceOver(fixture: Fixture = {}) {
  const asked: string[] = [];
  const scopes: string[] = [];
  const written: string[] = [];

  const tx = {
    school: {
      findUnique: async () => {
        asked.push('school');
        return fixture.school === undefined ? { id: 'school-1', name: 'Al Noor' } : fixture.school;
      },
    },
    user: {
      findMany: async () => {
        asked.push('users');
        return fixture.people ?? [];
      },
      findFirst: async () => {
        asked.push('user');
        return fixture.person === undefined
          ? { username: 'sara.h', studentProfile: { fullName: 'سارة' }, teacherProfile: null }
          : fixture.person;
      },
    },
    auditLog: {
      findMany: async () => {
        asked.push('entries');
        return fixture.entries ?? [];
      },
      create: async () => {
        written.push('audit');
        return {};
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');

      if (sql.includes('FROM refresh_tokens')) {
        asked.push('sessions');
        return fixture.sessions ?? [];
      }

      if (sql.includes('count(DISTINCT actor_user_id)')) {
        asked.push('today');
        return [{ people: fixture.today ?? 0n }];
      }

      asked.push('audit');
      return fixture.audit ?? [];
    },
  };

  const prisma = {
    forSchool: async (schoolId: string, work: (client: unknown) => Promise<unknown>) => {
      scopes.push(schoolId);
      return work(tx);
    },
  } as unknown as PrismaService;

  return { service: new SignInsService(prisma), asked, scopes, written };
}

function girl(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    username: `${id}.user`,
    role: UserRole.STUDENT,
    lastLoginAt: new Date('2026-12-01T06:00:00Z'),
    studentProfile: { fullName: name, gradeLevel: { name: 'Grade 6' } },
    teacherProfile: null,
    ...extra,
  };
}

describe('SignInsService access (SRS 35)', () => {
  /**
   * The first requirement of this page: it is the platform operator's, and
   * nobody else's. A school role must be refused by the service itself, not
   * only left out of a menu — anybody can type an address.
   */
  it.each([
    ['a teacher', teacher],
    ['a school administrator', schoolAdmin],
    ['a student', student],
    ['an operator who belongs to a school', operatorInsideSchool],
  ])('refuses %s', async (_who, actor) => {
    const { service, asked } = serviceOver();

    await expect(service.report(actor, 'school-1')).rejects.toThrow(ForbiddenException);
    await expect(service.times(actor, 'school-1', 'u1')).rejects.toThrow(ForbiddenException);
    await expect(service.workbook(actor, 'school-1')).rejects.toThrow(ForbiddenException);

    // Refused before anything was read, rather than after.
    expect(asked).toEqual([]);
  });

  it('reads one school, inside that school scope', async () => {
    const { service, scopes } = serviceOver({ people: [girl('g1', 'سارة')] });

    await service.report(operator, 'school-7');

    expect(scopes).toEqual(['school-7']);
  });

  it('says so when the school does not exist', async () => {
    const { service } = serviceOver({ school: null });

    await expect(service.report(operator, 'school-1')).rejects.toThrow(NotFoundException);
  });

  /** Read-only is a promise, so it is tested rather than asserted in a comment. */
  it('writes nothing', async () => {
    const { service, written } = serviceOver({
      people: [girl('g1', 'سارة')],
      entries: [{ action: AUDIT_ACTIONS.LOGIN_SUCCEEDED, createdAt: NOW, metadata: null }],
    });

    await service.report(operator, 'school-1');
    await service.times(operator, 'school-1', 'g1');
    await service.workbook(operator, 'school-1');

    expect(written).toEqual([]);
  });
});

describe('SignInsService figures', () => {
  it('counts a girl her sign-ins, failures and days', async () => {
    const { service } = serviceOver({
      people: [girl('g1', 'سارة')],
      audit: [
        {
          actor_user_id: 'g1',
          sign_ins: 9n,
          failed: 2n,
          active_days: 4n,
          last_sign_in: new Date('2026-12-22T06:00:00Z'),
        },
      ],
    });

    const report = await service.report(operator, 'school-1');

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({
      name: 'سارة',
      username: 'g1.user',
      kind: 'STUDENT',
      grade: 'Grade 6',
      signIns: 9,
      failedAttempts: 2,
      activeDays: 4,
    });
  });

  it('counts nothing for a girl with no entries, rather than leaving her out', async () => {
    const { service } = serviceOver({ people: [girl('g1', 'سارة'), girl('g2', 'ليان')] });

    const report = await service.report(operator, 'school-1');

    expect(report.rows).toHaveLength(2);
    expect(report.rows.map((row) => row.signIns)).toEqual([0, 0]);
  });

  /**
   * Present means a session still valid and renewed just now. The two girls
   * here are the pair this distinction exists for: one renewed five minutes
   * ago, the other half an hour ago.
   */
  it('counts as present only a session renewed within twenty minutes', async () => {
    const { service } = serviceOver({
      people: [girl('g1', 'سارة'), girl('g2', 'ليان')],
      sessions: [
        { user_id: 'g1', renewed_at: minutesAgo(5), live_at: minutesAgo(5) },
        { user_id: 'g2', renewed_at: minutesAgo(30), live_at: minutesAgo(30) },
      ],
    });

    const report = await service.report(operator, 'school-1');
    const byName = new Map(report.rows.map((row) => [row.name, row]));

    expect(byName.get('سارة')?.activeNow).toBe(true);
    expect(byName.get('ليان')?.activeNow).toBe(false);
    expect(report.summary.activeNow).toBe(1);
  });

  /**
   * Signing out revokes the session, so the renewal is still her last sign of
   * life but no longer makes her present. Without the second figure a girl who
   * signed out a minute ago would be counted as sitting there.
   */
  it('does not count a signed-out girl as present, but still dates her', async () => {
    const signedOutAt = minutesAgo(5);
    const { service } = serviceOver({
      people: [girl('g1', 'سارة')],
      sessions: [{ user_id: 'g1', renewed_at: signedOutAt, live_at: null }],
    });

    const report = await service.report(operator, 'school-1');

    expect(report.rows[0].activeNow).toBe(false);
    expect(report.rows[0].lastSeenAt).toBe(signedOutAt.toISOString());
  });

  it('counts who has never signed in, whatever the period shows', async () => {
    const { service } = serviceOver({
      people: [girl('g1', 'سارة'), girl('g2', 'ليان', { lastLoginAt: null })],
    });

    const report = await service.report(operator, 'school-1', 'today');

    expect(report.summary.neverSignedIn).toBe(1);
    expect(report.summary.people).toBe(2);
    expect(report.rows.find((row) => row.name === 'ليان')?.neverSignedIn).toBe(true);
  });

  it("takes today's figure on its own, not from the period's window", async () => {
    const { service, asked } = serviceOver({
      people: [girl('g1', 'سارة')],
      today: 17n,
    });

    const report = await service.report(operator, 'school-1', 'all');

    expect(report.summary.signedInToday).toBe(17);
    expect(asked).toContain('today');
  });

  it('names a teacher by her display name', async () => {
    const { service } = serviceOver({
      people: [
        {
          id: 't1',
          username: 'najwa',
          role: UserRole.TEACHER,
          lastLoginAt: NOW,
          studentProfile: null,
          teacherProfile: { displayName: 'نجوى' },
        },
      ],
    });

    const report = await service.report(operator, 'school-1');

    expect(report.rows[0]).toMatchObject({ name: 'نجوى', kind: 'TEACHER', grade: null });
  });

  it('falls back to the username where no name was recorded', async () => {
    const { service } = serviceOver({
      people: [
        {
          id: 'g1',
          username: 'sara.h',
          role: UserRole.STUDENT,
          lastLoginAt: null,
          studentProfile: null,
          teacherProfile: null,
        },
      ],
    });

    const report = await service.report(operator, 'school-1');

    expect(report.rows[0].name).toBe('sara.h');
  });
});

describe('SignInsService cost', () => {
  /**
   * The whole reason this is written the way it is. The server runs on a
   * tenth of a processor, so a page that asks per girl is a page that fails
   * in a classroom. Ninety girls must cost what one girl costs.
   */
  it('asks the same of the database for ninety girls as for one', async () => {
    const one = serviceOver({ people: [girl('g1', 'سارة')] });
    const many = serviceOver({
      people: Array.from({ length: 90 }, (_, i) => girl(`g${i}`, `طالبة ${i}`)),
    });

    await one.service.report(operator, 'school-1');
    await many.service.report(operator, 'school-1');

    expect(many.asked).toEqual(one.asked);
    expect(many.asked).toHaveLength(5);
  });

  it('does not ask about sessions at all when the school is empty', async () => {
    const { service, asked } = serviceOver({ people: [] });

    const report = await service.report(operator, 'school-1');

    expect(report.rows).toEqual([]);
    expect(asked).not.toContain('sessions');
  });
});

describe('SignInsService searching and ordering', () => {
  const three = [
    girl('g1', 'سارة', { lastLoginAt: new Date('2026-12-20T06:00:00Z') }),
    girl('g2', 'ليان', { lastLoginAt: new Date('2026-12-22T06:00:00Z') }),
    girl('g3', 'هيا', { lastLoginAt: null }),
  ];

  it('finds a girl by part of her name', async () => {
    const { service } = serviceOver({ people: three });

    const report = await service.report(operator, 'school-1', '30d', 'ليا');

    expect(report.rows.map((row) => row.name)).toEqual(['ليان']);
  });

  it('finds a girl by her username', async () => {
    const { service } = serviceOver({ people: three });

    const report = await service.report(operator, 'school-1', '30d', 'G3.USER');

    expect(report.rows.map((row) => row.name)).toEqual(['هيا']);
  });

  it('leaves the summary alone when a search narrows the table', async () => {
    const { service } = serviceOver({ people: three, today: 3n });

    const report = await service.report(operator, 'school-1', '30d', 'ليا');

    // The figures above the table describe the school, not the search.
    expect(report.summary.people).toBe(3);
    expect(report.summary.neverSignedIn).toBe(1);
  });

  it('orders by who was here most recently, and puts never last', async () => {
    const { service } = serviceOver({ people: three });

    const report = await service.report(operator, 'school-1', '30d', undefined, 'lastSeen');

    expect(report.rows.map((row) => row.name)).toEqual(['ليان', 'سارة', 'هيا']);
  });

  it('orders by sign-ins, most first', async () => {
    const { service } = serviceOver({
      people: three,
      audit: [
        { actor_user_id: 'g1', sign_ins: 2n, failed: 0n, active_days: 1n, last_sign_in: null },
        { actor_user_id: 'g3', sign_ins: 11n, failed: 0n, active_days: 5n, last_sign_in: null },
      ],
    });

    const report = await service.report(operator, 'school-1', '30d', undefined, 'signIns');

    expect(report.rows.map((row) => row.signIns)).toEqual([11, 2, 0]);
  });

  it('orders by name the way Arabic sorts', async () => {
    const { service } = serviceOver({ people: three });

    const report = await service.report(operator, 'school-1', '30d', undefined, 'name');

    expect(report.rows.map((row) => row.name)).toEqual(['سارة', 'ليان', 'هيا']);
  });
});

describe('SignInsService periods', () => {
  /**
   * Seven days means seven days as a person means them: today and the six
   * before it, each counted from its own midnight in Riyadh. Measured as
   * hours instead, a window opened in the afternoon would have cut off the
   * morning of the earliest day.
   */
  it.each([
    ['today', 0],
    ['7d', 6],
    ['30d', 29],
  ] as const)('starts %s at a Riyadh midnight', async (period, daysBack) => {
    const { service } = serviceOver({ people: [girl('g1', 'سارة')] });

    const report = await service.report(operator, 'school-1', period);
    const since = new Date(report.since as string);

    // Midnight in Riyadh is 21:00 UTC the evening before.
    expect(since.getUTCHours()).toBe(21);

    const midnightToday = new Date(report.summary.readAt);
    midnightToday.setUTCHours(21, 0, 0, 0);
    if (new Date(report.summary.readAt).getUTCHours() < 21) {
      midnightToday.setUTCDate(midnightToday.getUTCDate() - 1);
    }

    const gap = Math.round((midnightToday.getTime() - since.getTime()) / 86_400_000);
    expect(gap).toBe(daysBack);
  });

  it('asks about all of time when that is what was asked', async () => {
    const { service } = serviceOver({ people: [girl('g1', 'سارة')] });

    const report = await service.report(operator, 'school-1', 'all');

    expect(report.since).toBeNull();
    expect(report.period).toBe('all');
  });
});

describe('SignInsService one person', () => {
  it('lists her sign-ins newest first, apart from her failures', async () => {
    const { service } = serviceOver({
      entries: [
        {
          action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
          createdAt: new Date('2026-12-22T06:00:00Z'),
          metadata: null,
        },
        {
          action: AUDIT_ACTIONS.LOGIN_FAILED,
          createdAt: new Date('2026-12-21T06:00:00Z'),
          metadata: { reason: 'wrong_password' },
        },
      ],
    });

    const times = await service.times(operator, 'school-1', 'g1');

    expect(times.name).toBe('سارة');
    expect(times.signedInAt).toEqual(['2026-12-22T06:00:00.000Z']);
    expect(times.failures).toEqual([
      { at: '2026-12-21T06:00:00.000Z', reason: 'wrong_password' },
    ]);
    expect(times.truncated).toBe(false);
  });

  it('reads a reason it does not recognise as none', async () => {
    const { service } = serviceOver({
      entries: [
        { action: AUDIT_ACTIONS.LOGIN_FAILED, createdAt: NOW, metadata: { reason: { odd: 1 } } },
        { action: AUDIT_ACTIONS.LOGIN_FAILED, createdAt: NOW, metadata: null },
      ],
    });

    const times = await service.times(operator, 'school-1', 'g1');

    expect(times.failures.map((failure) => failure.reason)).toEqual([null, null]);
  });

  it('says when the list was cut short', async () => {
    const { service } = serviceOver({
      entries: Array.from({ length: 501 }, () => ({
        action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
        createdAt: NOW,
        metadata: null,
      })),
    });

    const times = await service.times(operator, 'school-1', 'g1');

    expect(times.signedInAt).toHaveLength(500);
    expect(times.truncated).toBe(true);
  });

  it('says so when the account is not in this school', async () => {
    const { service } = serviceOver({ person: null });

    await expect(service.times(operator, 'school-1', 'g1')).rejects.toThrow(NotFoundException);
  });
});

describe('SignInsService spreadsheet', () => {
  it('writes a workbook with a row per person', async () => {
    const { service } = serviceOver({
      people: [girl('g1', 'سارة'), girl('g2', 'ليان', { lastLoginAt: null })],
      audit: [
        { actor_user_id: 'g1', sign_ins: 3n, failed: 1n, active_days: 2n, last_sign_in: null },
      ],
    });

    const file = await service.workbook(operator, 'school-1');

    expect(file.length).toBeGreaterThan(0);
    // A workbook is a zip; this is its signature, so the file really is one.
    expect(file.subarray(0, 2).toString('binary')).toBe('PK');
  });

  it('reads the same figures the page shows', async () => {
    const fixture: Fixture = {
      people: [girl('g1', 'سارة')],
      audit: [
        { actor_user_id: 'g1', sign_ins: 3n, failed: 1n, active_days: 2n, last_sign_in: null },
      ],
    };

    const page = serviceOver(fixture);
    const sheet = serviceOver(fixture);

    const report = await page.service.report(operator, 'school-1', '7d', 'سا', 'name');
    await sheet.service.workbook(operator, 'school-1', '7d', 'سا', 'name');

    // The file is built from the report, so it asks exactly what the page did.
    expect(sheet.asked).toEqual(page.asked);
    expect(report.rows).toHaveLength(1);
  });
});
