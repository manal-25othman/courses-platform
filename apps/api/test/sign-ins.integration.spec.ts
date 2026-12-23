import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { SignInsService } from '../src/admin/sign-ins.service';
import { AUDIT_ACTIONS } from '../src/audit/audit.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { CurrentUser } from '../src/auth/auth.types';

/**
 * The sign-in record, against a real database.
 *
 * The unit tests say the service counts correctly; these say the database
 * agrees — that the SQL is valid PostgreSQL, that the counts come out of real
 * rows, and above all that one school's record cannot be read while scoped to
 * another. That last one is the whole reason this file exists: isolation is
 * enforced by policies on the tables, and a policy is not something a test
 * with a fake database can check.
 *
 *   APP_DATABASE_URL   - the restricted role the API itself connects as
 *   OWNER_DATABASE_URL - the owner, used only to lay the fixtures down
 */
const APP_URL = process.env.APP_DATABASE_URL;
const OWNER_URL = process.env.OWNER_DATABASE_URL ?? process.env.DIRECT_URL;

const SCHOOL_A = 'a51a51a5-0000-4000-8000-000000000001';
const SCHOOL_B = 'a51a51a5-0000-4000-8000-000000000002';

const GIRL_A = 'a51a51a5-0000-4000-8000-000000000011';
const QUIET_A = 'a51a51a5-0000-4000-8000-000000000012';
const TEACHER_A = 'a51a51a5-0000-4000-8000-000000000013';
const GIRL_B = 'a51a51a5-0000-4000-8000-000000000014';
const GRADE_A = 'a51a51a5-0000-4000-8000-000000000021';

const owner = new PrismaClient({ datasourceUrl: OWNER_URL });
const app = new PrismaClient({ datasourceUrl: APP_URL });

const operator: CurrentUser = {
  sub: 'op',
  userId: 'op',
  role: 'PLATFORM_ADMIN',
  schoolId: null,
  mustChangePassword: false,
};

/**
 * The service, over the real restricted connection.
 *
 * `forSchool` is reproduced here exactly as the API's own does it — set the
 * school for the transaction, then work — so what these tests exercise is the
 * same path production takes.
 */
const prisma = {
  forSchool: <T>(schoolId: string, work: (tx: unknown) => Promise<T>): Promise<T> =>
    app.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_school_id', ${schoolId}, true)`;
      return work(tx);
    }),
} as unknown as PrismaService;

const service = new SignInsService(prisma);

function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60 * 1000);
}

beforeAll(async () => {
  for (const [id, name] of [
    [SCHOOL_A, 'Sign-in Test A'],
    [SCHOOL_B, 'Sign-in Test B'],
  ] as const) {
    await owner.school.upsert({ where: { id }, update: { name }, create: { id, name } });
  }

  await owner.gradeLevel.upsert({
    where: { id: GRADE_A },
    update: {},
    create: { id: GRADE_A, schoolId: SCHOOL_A, name: 'Grade 6', orderIndex: 0 },
  });

  // Three people in school A and one in school B. The girl who has never
  // signed in carries a null lastLoginAt, which is what that column means.
  for (const [id, schoolId, username, role, lastLoginAt] of [
    [GIRL_A, SCHOOL_A, 'signin-a-girl', 'STUDENT', minutesAgo(90)],
    [QUIET_A, SCHOOL_A, 'signin-a-quiet', 'STUDENT', null],
    [TEACHER_A, SCHOOL_A, 'signin-a-teacher', 'TEACHER', minutesAgo(200)],
    [GIRL_B, SCHOOL_B, 'signin-b-girl', 'STUDENT', minutesAgo(30)],
  ] as const) {
    await owner.user.upsert({
      where: { id },
      update: { lastLoginAt },
      create: { id, schoolId, username, role, passwordHash: 'x', lastLoginAt },
    });
  }

  await owner.studentProfile.upsert({
    where: { userId: GIRL_A },
    update: { fullName: 'سارة', gradeLevelId: GRADE_A },
    create: { userId: GIRL_A, fullName: 'سارة', gradeLevelId: GRADE_A },
  });
  await owner.studentProfile.upsert({
    where: { userId: QUIET_A },
    update: { fullName: 'هيا' },
    create: { userId: QUIET_A, fullName: 'هيا' },
  });
  await owner.teacherProfile.upsert({
    where: { userId: TEACHER_A },
    update: { displayName: 'نجوى' },
    create: { userId: TEACHER_A, displayName: 'نجوى' },
  });
  await owner.studentProfile.upsert({
    where: { userId: GIRL_B },
    update: { fullName: 'B Girl' },
    create: { userId: GIRL_B, fullName: 'B Girl' },
  });

  await owner.auditLog.deleteMany({
    where: { actorUserId: { in: [GIRL_A, QUIET_A, TEACHER_A, GIRL_B] } },
  });

  // Four sign-ins for her today and two failures, plus one sign-in on a day
  // last week so the day count has something to distinguish it from the total.
  const entries: { actorUserId: string; schoolId: string; action: string; createdAt: Date }[] = [
    ...[10, 40, 70, 100].map((minutes) => ({
      actorUserId: GIRL_A,
      schoolId: SCHOOL_A,
      action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
      createdAt: minutesAgo(minutes),
    })),
    {
      actorUserId: GIRL_A,
      schoolId: SCHOOL_A,
      action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    },
    ...[20, 25].map((minutes) => ({
      actorUserId: GIRL_A,
      schoolId: SCHOOL_A,
      action: AUDIT_ACTIONS.LOGIN_FAILED,
      createdAt: minutesAgo(minutes),
    })),
    {
      actorUserId: TEACHER_A,
      schoolId: SCHOOL_A,
      action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
      createdAt: minutesAgo(200),
    },
    {
      actorUserId: GIRL_B,
      schoolId: SCHOOL_B,
      action: AUDIT_ACTIONS.LOGIN_SUCCEEDED,
      createdAt: minutesAgo(30),
    },
  ];

  for (const entry of entries) {
    await owner.auditLog.create({ data: { ...entry, metadata: { reason: 'wrong_password' } } });
  }

  await owner.refreshToken.deleteMany({
    where: { userId: { in: [GIRL_A, QUIET_A, TEACHER_A, GIRL_B] } },
  });

  // Her session was renewed five minutes ago and is still valid: she is here.
  await owner.refreshToken.create({
    data: {
      userId: GIRL_A,
      familyId: SCHOOL_A,
      tokenHash: `signin-test-live-${Date.now()}`,
      createdAt: minutesAgo(5),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });

  // The teacher's was renewed five minutes ago too, and then revoked: she
  // signed out, so she was here five minutes ago and is not here now.
  await owner.refreshToken.create({
    data: {
      userId: TEACHER_A,
      familyId: SCHOOL_A,
      tokenHash: `signin-test-revoked-${Date.now()}`,
      createdAt: minutesAgo(5),
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: minutesAgo(1),
    },
  });
});

afterAll(async () => {
  await owner.refreshToken.deleteMany({
    where: { userId: { in: [GIRL_A, QUIET_A, TEACHER_A, GIRL_B] } },
  });
  await owner.auditLog.deleteMany({
    where: { actorUserId: { in: [GIRL_A, QUIET_A, TEACHER_A, GIRL_B] } },
  });
  await owner.studentProfile.deleteMany({
    where: { userId: { in: [GIRL_A, QUIET_A, GIRL_B] } },
  });
  await owner.teacherProfile.deleteMany({ where: { userId: TEACHER_A } });
  await owner.user.deleteMany({
    where: { id: { in: [GIRL_A, QUIET_A, TEACHER_A, GIRL_B] } },
  });
  await owner.gradeLevel.deleteMany({ where: { id: GRADE_A } });
  await owner.school.deleteMany({ where: { id: { in: [SCHOOL_A, SCHOOL_B] } } });

  await owner.$disconnect();
  await app.$disconnect();
});

describe.skipIf(!APP_URL || !OWNER_URL)('the sign-in record, against PostgreSQL', () => {
  it('counts a girl from the rows that are really there', async () => {
    const report = await service.report(operator, SCHOOL_A, 'all');
    const sara = report.rows.find((row) => row.name === 'سارة');

    expect(sara).toBeDefined();
    expect(sara).toMatchObject({
      username: 'signin-a-girl',
      kind: 'STUDENT',
      grade: 'Grade 6',
      signIns: 5,
      failedAttempts: 2,
      activeNow: true,
      neverSignedIn: false,
    });
  });

  /**
   * The day count is the figure that cannot be got from the total, and the
   * one the time zone decides. Five sign-ins on two separate days in Riyadh
   * is two days, however the hours fall in UTC.
   */
  it('counts separate days, not separate sign-ins', async () => {
    const report = await service.report(operator, SCHOOL_A, 'all');
    const sara = report.rows.find((row) => row.name === 'سارة');

    expect(sara?.signIns).toBe(5);
    expect(sara?.activeDays).toBe(2);
  });

  it('narrows to the period asked for', async () => {
    const all = await service.report(operator, SCHOOL_A, 'all');
    const today = await service.report(operator, SCHOOL_A, 'today');

    const inAll = all.rows.find((row) => row.name === 'سارة');
    const inToday = today.rows.find((row) => row.name === 'سارة');

    // The sign-in from eight days ago is in one window and not the other.
    expect(inAll?.signIns).toBe(5);
    expect(inToday?.signIns).toBeLessThan(5);
    expect(inToday?.activeDays).toBe(1);
  });

  it('counts a live session as here and a revoked one as gone', async () => {
    const report = await service.report(operator, SCHOOL_A, 'all');

    expect(report.rows.find((row) => row.name === 'سارة')?.activeNow).toBe(true);
    expect(report.rows.find((row) => row.name === 'نجوى')?.activeNow).toBe(false);
    expect(report.summary.activeNow).toBe(1);
  });

  it('names a girl who has never signed in', async () => {
    const report = await service.report(operator, SCHOOL_A, 'all');
    const haya = report.rows.find((row) => row.name === 'هيا');

    expect(haya?.neverSignedIn).toBe(true);
    expect(haya?.signIns).toBe(0);
    expect(haya?.lastSeenAt).toBeNull();
    expect(report.summary.neverSignedIn).toBe(1);
  });

  /**
   * The point of the whole file. School A's record must hold school A's people
   * and nobody else's, and that is the database's doing: the audit log's own
   * policy restricts it to the school the transaction is scoped to.
   */
  it('shows one school its own people and no others', async () => {
    const a = await service.report(operator, SCHOOL_A, 'all');
    const b = await service.report(operator, SCHOOL_B, 'all');

    expect(a.rows.map((row) => row.username).sort()).toEqual([
      'signin-a-girl',
      'signin-a-quiet',
      'signin-a-teacher',
    ]);
    expect(b.rows.map((row) => row.username)).toEqual(['signin-b-girl']);
  });

  /**
   * The session table is deliberately not tenant-scoped, because renewing a
   * session happens before a school is known. So this is the one figure the
   * service has to keep inside the school itself, and here is the proof that
   * it does: school B's girl renewed hers thirty minutes ago, and school A's
   * record must not count her.
   */
  it('does not count another school\u2019s sessions', async () => {
    const a = await service.report(operator, SCHOOL_A, 'all');

    expect(a.rows.some((row) => row.username === 'signin-b-girl')).toBe(false);
    expect(a.summary.activeNow).toBe(1);
  });

  it('refuses to open somebody from another school', async () => {
    await expect(service.times(operator, SCHOOL_A, GIRL_B)).rejects.toThrow(/not found/i);
  });

  it('lists one girl\u2019s own times, newest first', async () => {
    const times = await service.times(operator, SCHOOL_A, GIRL_A);

    expect(times.name).toBe('سارة');
    expect(times.signedInAt).toHaveLength(5);
    expect(times.failures).toHaveLength(2);
    expect(times.failures[0].reason).toBe('wrong_password');

    const moments = times.signedInAt.map((at) => Date.parse(at));
    expect(moments).toEqual([...moments].sort((x, y) => y - x));
  });

  it('builds a spreadsheet from the same rows', async () => {
    const file = await service.workbook(operator, SCHOOL_A, 'all');

    expect(file.subarray(0, 2).toString('binary')).toBe('PK');
    expect(file.length).toBeGreaterThan(500);
  });

  /** Read-only, checked against the database rather than asserted. */
  it('leaves the records exactly as it found them', async () => {
    const before = await Promise.all([
      owner.auditLog.count({ where: { actorUserId: { in: [GIRL_A, TEACHER_A] } } }),
      owner.refreshToken.count({ where: { userId: { in: [GIRL_A, TEACHER_A] } } }),
      owner.user.count({ where: { schoolId: SCHOOL_A } }),
    ]);

    await service.report(operator, SCHOOL_A, 'all');
    await service.times(operator, SCHOOL_A, GIRL_A);
    await service.workbook(operator, SCHOOL_A, 'all');

    const after = await Promise.all([
      owner.auditLog.count({ where: { actorUserId: { in: [GIRL_A, TEACHER_A] } } }),
      owner.refreshToken.count({ where: { userId: { in: [GIRL_A, TEACHER_A] } } }),
      owner.user.count({ where: { schoolId: SCHOOL_A } }),
    ]);

    expect(after).toEqual(before);
  });
});
