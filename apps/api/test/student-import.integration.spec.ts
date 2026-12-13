import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { PrismaClient, UserRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { PrismaService } from '../src/prisma/prisma.service';
import { PasswordService } from '../src/auth/password.service';
import { AuditService } from '../src/audit/audit.service';
import { StudentsImportService } from '../src/students/import/import.service';
import { readFirstSheet, writeWorkbook } from '../src/common/xlsx';
import { CurrentUser } from '../src/auth/auth.types';

/**
 * Importing a class, against a real database.
 *
 * The parts that can go wrong here are the parts a mock cannot show: the
 * row-level policies the restricted role is subject to, two bulk inserts
 * landing in one transaction, classes created from names in the file, and the
 * unique index that is the last word on whether a username is free. So this
 * runs the service itself, connected as the same role the running API uses.
 *
 *   APP_DATABASE_URL   - the restricted role (app_user)
 *   OWNER_DATABASE_URL - the owner, used only to set up the fixtures
 */
const APP_URL = process.env.APP_DATABASE_URL;
const OWNER_URL = process.env.OWNER_DATABASE_URL ?? process.env.DIRECT_URL;

const SCHOOL = '99999999-0000-4000-8000-000000000001';
const OTHER_SCHOOL = '99999999-0000-4000-8000-000000000002';
const TEACHER = '99999999-0000-4000-8000-000000000010';
const GRADE = '99999999-0000-4000-8000-000000000020';
const OTHER_GRADE = '99999999-0000-4000-8000-000000000021';

const owner = new PrismaClient({ datasourceUrl: OWNER_URL });
const prisma = new PrismaService({ datasourceUrl: APP_URL });

const imports = new StudentsImportService(prisma, new PasswordService(), new AuditService(prisma));

const teacher: CurrentUser = {
  sub: TEACHER,
  userId: TEACHER,
  role: UserRole.TEACHER,
  schoolId: SCHOOL,
  mustChangePassword: false,
};

/** A register as it arrives: a real .xlsx, built the way the template is. */
function registerOf(rows: string[][]): Buffer {
  return writeWorkbook([
    { name: 'الطالبات', header: ['اسم الطالبة', 'الفصل', 'اسم الدخول (اختياري)'], rows },
  ]);
}

/** Every girl the school holds, by username. */
async function studentsInSchool() {
  return owner.user.findMany({
    where: { schoolId: SCHOOL, role: UserRole.STUDENT },
    include: { studentProfile: { include: { classSection: true, gradeLevel: true } } },
    orderBy: { username: 'asc' },
  });
}

async function clearStudents() {
  await owner.studentProfile.deleteMany({ where: { user: { schoolId: SCHOOL } } });
  await owner.user.deleteMany({ where: { schoolId: SCHOOL, role: UserRole.STUDENT } });
  await owner.classSection.deleteMany({ where: { schoolId: SCHOOL } });
}

beforeAll(async () => {
  await prisma.onModuleInit();

  for (const [id, name] of [
    [SCHOOL, 'Import Test School'],
    [OTHER_SCHOOL, 'Import Test Other School'],
  ] as const) {
    await owner.school.upsert({ where: { id }, update: {}, create: { id, name } });
  }

  await owner.user.upsert({
    where: { id: TEACHER },
    update: {},
    create: {
      id: TEACHER,
      schoolId: SCHOOL,
      role: UserRole.TEACHER,
      username: 'import.test.teacher',
      passwordHash: 'x',
      teacherProfile: { create: { displayName: 'Import Test' } },
    },
  });

  await owner.gradeLevel.upsert({
    where: { id: GRADE },
    update: {},
    create: { id: GRADE, schoolId: SCHOOL, name: 'Import Test Grade', orderIndex: 1 },
  });
  await owner.gradeLevel.upsert({
    where: { id: OTHER_GRADE },
    update: {},
    create: { id: OTHER_GRADE, schoolId: OTHER_SCHOOL, name: 'Somebody Else', orderIndex: 1 },
  });

  await clearStudents();
});

afterAll(async () => {
  await clearStudents();
  await owner.gradeLevel.deleteMany({ where: { id: { in: [GRADE, OTHER_GRADE] } } });
  await owner.teacherProfile.deleteMany({ where: { userId: TEACHER } });
  await owner.user.deleteMany({ where: { id: TEACHER } });
  await owner.school.deleteMany({ where: { id: { in: [SCHOOL, OTHER_SCHOOL] } } });
  await owner.$disconnect();
  await prisma.$disconnect();
});

describe('importing a register', () => {
  it('shows her what will happen without creating anybody', async () => {
    const preview = await imports.preview(
      teacher,
      GRADE,
      registerOf([
        ['ليان عبدالله', 'سادس أ', ''],
        ['ترف سلطان', 'سادس أ', ''],
        ['نورة فيصل', 'سادس ب', 'noura.custom'],
      ]),
    );

    expect(preview.gradeName).toBe('Import Test Grade');
    expect(preview.ready).toBe(3);
    expect(preview.blocked).toBe(0);
    expect(preview.newClasses.sort()).toEqual(['سادس أ', 'سادس ب']);
    expect(preview.rows[2].username).toBe('noura.custom');

    // The point of a preview: nothing happened.
    expect(await studentsInSchool()).toHaveLength(0);
  });

  it('creates the accounts, their classes, and a password for each girl', async () => {
    const accounts = await imports.commit(teacher, GRADE, [
      { fullName: 'ليان عبدالله', className: 'سادس أ', username: 'layan.abdullah' },
      { fullName: 'ترف سلطان', className: 'سادس أ', username: 'turaf.sultan' },
      { fullName: 'نورة فيصل', className: 'سادس ب', username: 'noura.faisal' },
    ]);

    expect(accounts).toHaveLength(3);
    expect(new Set(accounts.map((account) => account.password)).size).toBe(3);

    const students = await studentsInSchool();
    expect(students.map((student) => student.username)).toEqual([
      'layan.abdullah',
      'noura.faisal',
      'turaf.sultan',
    ]);

    // Her class was named in the file and did not exist. It does now.
    const layan = students.find((student) => student.username === 'layan.abdullah');
    expect(layan?.studentProfile?.classSection?.name).toBe('سادس أ');
    expect(layan?.studentProfile?.gradeLevel?.id).toBe(GRADE);
    expect(layan?.studentProfile?.assignedTeacherId).toBe(TEACHER);

    // Two classes for three girls, not three.
    const sections = await owner.classSection.findMany({ where: { schoolId: SCHOOL } });
    expect(sections).toHaveLength(2);
  });

  it('gives each girl a password that actually signs her in', async () => {
    // The sheet is useless if the password on it is not the password stored.
    const [account] = await imports.commit(teacher, GRADE, [
      { fullName: 'هيا سعد', className: 'سادس أ', username: 'haya.saad' },
    ]);

    const created = await owner.user.findFirst({ where: { username: 'haya.saad' } });
    expect(await argon2.verify(created!.passwordHash, account.password)).toBe(true);
    // And she is made to replace it the moment she is in (SRS 28.6.2).
    expect(created?.mustChangePassword).toBe(true);
  });

  it('stores no readable password anywhere', async () => {
    const [account] = await imports.commit(teacher, GRADE, [
      { fullName: 'ريم محمد', className: 'سادس ب', username: 'reem.mohammed' },
    ]);

    const rows = await owner.$queryRawUnsafe<Array<{ found: bigint }>>(
      `SELECT count(*) AS found FROM users WHERE password_hash = $1`,
      account.password,
    );
    expect(Number(rows[0].found)).toBe(0);
  });

  it('refuses the whole import rather than creating half of it', async () => {
    const before = (await studentsInSchool()).length;

    await expect(
      imports.commit(teacher, GRADE, [
        { fullName: 'جود خالد', className: 'سادس أ', username: 'jood.khalid' },
        // Already created by an earlier test in this file.
        { fullName: 'ليان عبدالله', className: 'سادس أ', username: 'layan.abdullah' },
      ]),
    ).rejects.toThrow(/already taken/);

    expect((await studentsInSchool()).length).toBe(before);
    expect(await owner.user.findFirst({ where: { username: 'jood.khalid' } })).toBeNull();
  });

  it("will not import into another school's grade", async () => {
    await expect(
      imports.commit(teacher, OTHER_GRADE, [
        { fullName: 'سارة علي', className: 'سادس أ', username: 'sara.ali' },
      ]),
    ).rejects.toThrow(/not one of yours/);

    expect(await owner.user.findFirst({ where: { username: 'sara.ali' } })).toBeNull();
  });

  it('tells her in the preview that a name is already taken', async () => {
    const preview = await imports.preview(
      teacher,
      GRADE,
      registerOf([['ليان عبدالله الثانية', 'سادس أ', 'layan.abdullah']]),
    );

    expect(preview.blocked).toBe(1);
    expect(preview.rows[0].problems[0]).toContain('already taken');
  });

  it('proposes a free name for a girl whose name is already in the school', async () => {
    const preview = await imports.preview(
      teacher,
      GRADE,
      registerOf([['ليان عبدالله', 'سادس أ', '']]),
    );

    expect(preview.rows[0].problems).toEqual([]);
    expect(preview.rows[0].username).not.toBe('layan.abdullah');
    expect(preview.ready).toBe(1);
  });

  it('refuses a file that is not a spreadsheet', async () => {
    await expect(imports.preview(teacher, GRADE, Buffer.from('not a workbook'))).rejects.toThrow(
      /not a spreadsheet/,
    );
  });

  it('builds the sheet she hands out, one tab per class', () => {
    const file = imports.sheet([
      { fullName: 'ليان عبدالله', className: 'سادس أ', username: 'layan.a', password: 'abc123' },
      { fullName: 'نورة فيصل', className: 'سادس ب', username: 'noura.f', password: 'def456' },
    ]);

    const sheet = readFirstSheet(file);
    expect(sheet[0]).toEqual([
      'Student name / اسم الطالبة',
      'Sign-in name / اسم الدخول',
      'Temporary password / كلمة المرور المؤقتة',
    ]);
    expect(sheet[1]).toEqual(['ليان عبدالله', 'layan.a', 'abc123']);
  });

  it('round-trips the template it hands out', async () => {
    // The template is a file this platform writes and then has to read back.
    // Its own column headings have to be ones it recognises, which is not
    // automatic: the sign-in column is headed "(optional)".
    const preview = await imports.preview(teacher, GRADE, imports.template());

    expect(preview.rows).toHaveLength(2);
    expect(preview.rows[1].usernameFromFile).toBe(true);
    expect(preview.rows[0].className).toBe('سادس أ');
  });
});
