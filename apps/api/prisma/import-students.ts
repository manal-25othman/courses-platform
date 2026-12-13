/**
 * Creates a roster of student accounts in one go.
 *
 * A teacher with three classes has eighty-seven girls to add, and the one
 * screen that creates a student takes them one at a time and asks for a
 * password it does not generate. Eighty-seven forms is an afternoon, and an
 * afternoon of typing produces typos nobody finds until a girl cannot sign in.
 *
 * So the roster arrives as CSV, every row is checked BEFORE anything is
 * written, and the whole thing lands in one transaction: all of them or none.
 * A half-finished import is the outcome worth engineering against, because the
 * second attempt then collides with whatever the first one managed.
 *
 *   ROSTER_CSV="$(cat roster.csv)" \
 *   TEACHER_USERNAME=teacher \
 *   MODE=check \
 *   OUT_DIR=./out \
 *   npm run db:import-students -w @courses/api
 *
 * MODE=check writes nothing and reports what MODE=create would do. Run it
 * first, every time; it is the only way to see a username collision before it
 * costs a girl her name.
 *
 * The roster carries no passwords. This script generates one per girl, from
 * the same alphabet the platform's own reset uses, and writes them to the
 * sheet files the teacher hands out. They exist nowhere else: the database
 * stores an argon2id hash, and nothing here prints a password to the log.
 */
import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient, UserRole, type Prisma } from '@prisma/client';
import * as argon2 from 'argon2';

// Maintenance scripts connect with DIRECT_URL, the owner connection, as
// bootstrap.ts does. The running application uses the restricted role that the
// row-level policies apply to.
const prisma = new PrismaClient({
  datasourceUrl: process.env.DIRECT_URL ?? process.env.DATABASE_URL,
});

/** Characters that cannot be confused when read aloud or copied by hand. */
const UNAMBIGUOUS = 'abcdefghjkmnpqrstuvwxyz23456789';
const PASSWORD_LENGTH = 10;
const USERNAME = /^[a-zA-Z0-9._-]{3,50}$/;
const MAX_ROWS = 500;

type Row = {
  line: number;
  klass: string;
  fullName: string;
  username: string;
  /**
   * A password the roster brought with it.
   *
   * Normally absent, and generating one here is the safer default: a password
   * the roster carries has been pasted into a form, which puts it somewhere
   * this script cannot clean up. It is supported for the one case that needs
   * it — sheets already printed and handed to a teacher, where regenerating
   * would make the paper wrong.
   */
  password?: string;
};
type Problem = { line: number; message: string };

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    console.error(`Missing ${name}. See the comment at the top of prisma/import-students.ts.`);
    process.exit(1);
  }
  return value;
}

function temporaryPassword(): string {
  let password = '';
  for (let index = 0; index < PASSWORD_LENGTH; index += 1) {
    password += UNAMBIGUOUS[randomInt(UNAMBIGUOUS.length)];
  }
  return password;
}

/**
 * Splits one CSV line.
 *
 * Quoted fields are honoured because a full name can carry a comma, and a
 * doubled quote inside one is an escaped quote. Nothing else is supported on
 * purpose: this reads a roster, not arbitrary spreadsheets.
 */
function fields(line: string): string[] {
  const out: string[] = [];
  let value = '';
  let quoted = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        value += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        value += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(value);
      value = '';
    } else {
      value += ch;
    }
  }

  out.push(value);
  return out.map((field) => field.trim());
}

/** The same comparison the application and the database index both use. */
function usernameKey(username: string): string {
  return username.trim().toLowerCase();
}

/**
 * The words a header row is spelled with, in either language.
 *
 * Needed because "username" is itself a valid username: a first row cannot be
 * told from a student by whether its third field looks like a login. It can be
 * told by whether it names a column, which is what this asks.
 */
const HEADER_WORDS = new Set([
  'class', 'klass', 'grade', 'section', 'الفصل', 'الصف',
  'fullname', 'name', 'student', 'studentname', 'الاسم', 'اسمالطالبة', 'اسمالطالب',
  'username', 'user', 'login', 'اسمالدخول', 'اسمالدخولالمقترح',
  '#', 'no', 'رقم', 'م',
]);

function looksLikeHeader(parts: string[]): boolean {
  return parts.some((part) => HEADER_WORDS.has(part.toLowerCase().replace(/\s+/g, '')));
}

function parseRoster(csv: string): { rows: Row[]; problems: Problem[] } {
  const rows: Row[] = [];
  const problems: Problem[] = [];
  const seen = new Map<string, number>();

  // A leading byte-order mark arrives with every file Excel saves.
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/);

  lines.forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === '') return;

    const [klass, fullName, username, password] = fields(raw);

    // The header, however it is spelled, in either language.
    if (index === 0 && looksLikeHeader([klass, fullName, username].filter(Boolean) as string[])) {
      return;
    }

    if (!fullName || !username) {
      problems.push({ line, message: 'Needs three columns: class, full name, username.' });
      return;
    }
    if (fullName.length > 120) {
      problems.push({ line, message: `Name is longer than 120 characters: ${fullName}` });
      return;
    }
    if (!USERNAME.test(username)) {
      problems.push({
        line,
        message: `Username "${username}" must be 3-50 of letters, numbers, dot, dash, underscore.`,
      });
      return;
    }

    const key = usernameKey(username);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      problems.push({ line, message: `Username "${username}" is also on line ${earlier}.` });
      return;
    }

    if (password && (password.length < 8 || password.length > 200)) {
      problems.push({ line, message: 'A password in the roster must be 8 to 200 characters.' });
      return;
    }

    seen.set(key, line);
    rows.push({ line, klass: klass || '', fullName, username, password: password || undefined });
  });

  if (rows.length > MAX_ROWS) {
    problems.push({ line: 0, message: `${rows.length} rows is more than the ${MAX_ROWS} limit.` });
  }

  // All of them or none. A roster where half the rows carry a password and
  // half do not is a roster somebody edited by hand and lost track of, and
  // guessing which half is right is how the printed sheet stops matching.
  const carried = rows.filter((row) => row.password).length;
  if (carried > 0 && carried < rows.length) {
    problems.push({
      line: 0,
      message: `${carried} of ${rows.length} rows carry a password. Give every row one, or none.`,
    });
  }

  return { rows, problems };
}

/** Everything the roster collides with, told apart by what the collision means. */
async function collisions(schoolId: string, rows: Row[]) {
  const existing = await prisma.user.findMany({
    where: { schoolId, username: { in: rows.map((row) => row.username), mode: 'insensitive' } },
    select: { username: true, deletedAt: true },
  });

  const byKey = new Map(existing.map((user) => [usernameKey(user.username), user]));
  const taken: Problem[] = [];
  const removed: Problem[] = [];

  for (const row of rows) {
    const clash = byKey.get(usernameKey(row.username));
    if (!clash) continue;

    // The unique index is partial (WHERE deleted_at IS NULL), so the database
    // would accept a name a removed account still holds. The application's own
    // check does not, which is a known inconsistency — reported separately
    // here so a real collision is never hidden behind a dormant one.
    (clash.deletedAt ? removed : taken).push({
      line: row.line,
      message: `"${row.username}" belongs to ${clash.deletedAt ? 'a REMOVED' : 'an existing'} account.`,
    });
  }

  return { taken, removed };
}

function writeSheets(outDir: string, created: { klass: string; fullName: string; username: string; password: string }[]) {
  mkdirSync(outDir, { recursive: true });
  const classes = [...new Set(created.map((row) => row.klass || 'all'))].sort();

  for (const klass of classes) {
    const mine = created.filter((row) => (row.klass || 'all') === klass);
    const cell = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const lines = [
      ['#', 'Student', 'Username', 'Temporary password'].map(cell).join(','),
      ...mine.map((row, i) =>
        [String(i + 1), row.fullName, row.username, row.password].map(cell).join(','),
      ),
    ];

    const file = join(outDir, `${klass.replace(/[^\p{L}\p{N}_-]+/gu, '-')}.csv`);
    // The BOM is what makes Excel read the Arabic names as UTF-8.
    writeFileSync(file, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
    console.log(`  ${file}  (${mine.length})`);
  }
}

async function main(): Promise<void> {
  const mode = (process.env.MODE ?? 'check').trim();
  if (mode !== 'check' && mode !== 'create') {
    console.error(`MODE must be "check" or "create", not "${mode}".`);
    process.exit(1);
  }

  const teacherUsername = required('TEACHER_USERNAME');
  const { rows, problems } = parseRoster(required('ROSTER_CSV'));

  console.log(`Roster: ${rows.length} rows read, ${problems.length} rejected before any lookup.`);

  const teacher = await prisma.user.findFirst({
    where: {
      role: UserRole.TEACHER,
      deletedAt: null,
      username: { equals: teacherUsername.trim(), mode: 'insensitive' },
    },
    include: { teacherProfile: true, school: true },
  });

  if (!teacher?.schoolId || !teacher.teacherProfile) {
    console.error(`No teacher "${teacherUsername}" with a profile. Nothing was written.`);
    process.exit(1);
  }

  console.log(`Teacher: ${teacher.teacherProfile.displayName} (${teacher.username})`);
  console.log(`School:  ${teacher.school?.name}`);
  console.log(
    `Already hers: ${await prisma.studentProfile.count({ where: { assignedTeacherId: teacher.id } })} students.`,
  );

  const { taken, removed } = await collisions(teacher.schoolId, rows);
  const blocking = [...problems, ...taken, ...removed].sort((a, b) => a.line - b.line);

  for (const problem of blocking) {
    console.log(`::error::line ${problem.line}: ${problem.message}`);
  }

  if (blocking.length > 0) {
    console.error(`\n${blocking.length} rows cannot be created. Nothing was written.`);
    console.error('Fix the roster and run check again. No account was created or changed.');
    process.exit(1);
  }

  const carried = rows.filter((row) => row.password).length;
  console.log(`\nEvery one of the ${rows.length} rows is free to create.`);
  console.log(
    carried > 0
      ? 'Passwords: taken from the roster, so sheets already printed stay correct.'
      : 'Passwords: generated here, and written only to the sheet files.',
  );

  if (mode === 'check') {
    console.log('MODE=check, so nothing was written.');
    return;
  }

  const withPasswords = await Promise.all(
    rows.map(async (row) => {
      const password = row.password ?? temporaryPassword();
      return { ...row, password, passwordHash: await argon2.hash(password) };
    }),
  );

  // One transaction. Eighty-seven accounts or none: a partial import leaves a
  // second run colliding with its own first half.
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    for (const row of withPasswords) {
      const user = await tx.user.create({
        data: {
          schoolId: teacher.schoolId,
          role: UserRole.STUDENT,
          username: row.username,
          passwordHash: row.passwordHash,
          // She chooses her own the first time she signs in (SRS 28.6.2).
          mustChangePassword: true,
          studentProfile: {
            create: { fullName: row.fullName, assignedTeacherId: teacher.id },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          // AUDIT_ACTIONS.STUDENT_CREATED in src/audit/audit.service.ts.
          action: 'student.created',
          schoolId: teacher.schoolId,
          actorUserId: teacher.id,
          targetType: 'student',
          targetId: user.id,
          // The roster's class, kept here because no column holds it yet.
          metadata: { via: 'import-students', klass: row.klass },
        },
      });
    }
  });

  console.log(`\nCreated ${withPasswords.length} accounts. Sheets:`);
  writeSheets(process.env.OUT_DIR ?? './out', withPasswords);
  console.log('\nThe passwords are in those files and nowhere else.');
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
