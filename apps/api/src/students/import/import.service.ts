import { randomInt, randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService, TenantClient } from '../../prisma/prisma.service';
import { usernameKey, storedUsername } from '../../common/username';
import { readFirstSheet, writeWorkbook, SpreadsheetError, Grid } from '../../common/xlsx';
import { PasswordService } from '../../auth/password.service';
import { AuditService, AUDIT_ACTIONS } from '../../audit/audit.service';
import { CurrentUser } from '../../auth/auth.types';
import { MAX_ROWS, readRoster, RosterRow } from './roster';

/** Characters that cannot be confused when read aloud or copied by hand. */
const UNAMBIGUOUS = 'abcdefghjkmnpqrstuvwxyz23456789';

/**
 * How many passwords are hashed at the same time.
 *
 * Four, because that is the size of Node's thread pool and argon2 asks for
 * 64 MiB apiece. More would queue anyway and cost memory while it waited.
 */
const HASH_AT_A_TIME = 4;

/** The largest register this will accept. A class list is a few kilobytes. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** The column headings the template carries, and the width each needs. */
/**
 * The template's headings, in both languages.
 *
 * The platform speaks English and the register is Arabic, and the teacher
 * reading this file is the join between them. Both words in each heading, so
 * neither of them has to be guessed at -- and the reader matches a heading by
 * what it contains, which is what lets a heading say two things at once.
 */
const TEMPLATE_HEADER = [
  'Student name / اسم الطالبة',
  'Class / الفصل',
  'Sign-in name / اسم الدخول (optional)',
];
const TEMPLATE_WIDTHS = [38, 20, 32];

/** What a teacher is shown about one row before anything is created. */
export interface PreviewRow extends RosterRow {
  /** True when this row will become an account if she confirms. */
  ready: boolean;
}

export interface Preview {
  gradeName: string;
  rows: PreviewRow[];
  skipped: number;
  ready: number;
  blocked: number;
  /** Classes named in the file that this school does not have yet. */
  newClasses: string[];
}

/** One girl's account, as it is handed back once. */
export interface CreatedAccount {
  fullName: string;
  className: string;
  username: string;
  password: string;
}

/**
 * Creating a class's worth of accounts from the register a teacher already has.
 *
 * Three steps, deliberately: she uploads, she is shown exactly what will
 * happen, and only then does anything happen. Eighty-seven accounts is not an
 * action to find out about afterwards, and a register always has something odd
 * in it -- a repeated name, a blank row, a girl who left -- that only the
 * teacher can settle.
 *
 * The passwords exist in readable form for the length of one reply. They are
 * generated, hashed, written, and returned to her; nothing stores them, and
 * nothing can show them again. If she loses the sheet, the answer is the reset
 * that already exists, one girl at a time.
 */
@Injectable()
export class StudentsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
  ) {}

  private schoolOf(actor: CurrentUser): string {
    if (!actor.schoolId) {
      throw new NotFoundException('Your account is not attached to a school.');
    }
    return actor.schoolId;
  }

  /**
   * The empty register, for a teacher who has no file of her own.
   *
   * Two example rows rather than none. A blank sheet under a heading leaves
   * her guessing whether the class goes in as "6A" or "سادس أ", and an example
   * answers that without a paragraph of instructions she will not read.
   */
  template(): Buffer {
    return writeWorkbook([
      {
        name: 'الطالبات',
        header: TEMPLATE_HEADER,
        rows: [
          ['ليان عبدالله محمد', 'سادس أ', ''],
          ['ترف سلطان العتيبي', 'سادس أ', 'turaf.sultan'],
        ],
        widths: TEMPLATE_WIDTHS,
      },
    ]);
  }

  /**
   * Reads the file and says what would happen, without doing any of it.
   *
   * Every username already in the school is loaded first, so a name the
   * preview proposes is a name the commit can actually use. Doing it the other
   * way round -- proposing freely and failing at the end -- hands her a sheet
   * where some rows worked and some did not.
   */
  async preview(actor: CurrentUser, gradeLevelId: string, file: Buffer): Promise<Preview> {
    const schoolId = this.schoolOf(actor);
    const grid = this.parse(file);

    return this.prisma.forSchool(schoolId, async (tx) => {
      const grade = await tx.gradeLevel.findFirst({ where: { id: gradeLevelId, schoolId } });
      if (!grade) {
        throw new NotFoundException('That grade is not one of yours.');
      }

      const roster = readRoster(grid, await this.usernamesInUse(tx));
      if (roster.rows.length > MAX_ROWS) {
        throw new BadRequestException(
          `That file has ${roster.rows.length} girls in it. Import at most ${MAX_ROWS} at a time.`,
        );
      }

      const sections = await tx.classSection.findMany({ where: { gradeLevelId: grade.id } });
      const known = new Set(sections.map((section) => section.name.trim()));

      const rows: PreviewRow[] = roster.rows.map((row) => ({
        ...row,
        ready: row.problems.length === 0,
      }));

      const newClasses = [
        ...new Set(
          rows
            .filter((row) => row.ready && row.className !== '' && !known.has(row.className))
            .map((row) => row.className),
        ),
      ];

      return {
        gradeName: grade.name,
        rows,
        skipped: roster.skipped,
        ready: rows.filter((row) => row.ready).length,
        blocked: rows.filter((row) => !row.ready).length,
        newClasses,
      };
    });
  }

  /**
   * Creates the accounts, all of them or none.
   *
   * The rows come back from the preview rather than from the file a second
   * time: she confirmed a list she could see, and re-reading the file would
   * let a different list through if she touched it in between. Everything in
   * them is checked again here regardless -- the request is a request, not a
   * verdict -- and the usernames are checked against the school inside the
   * same transaction that writes them, because two teachers importing at once
   * is a race a check beforehand cannot win.
   */
  async commit(
    actor: CurrentUser,
    gradeLevelId: string,
    rows: Array<{ fullName: string; className?: string; username: string }>,
  ): Promise<CreatedAccount[]> {
    const schoolId = this.schoolOf(actor);

    if (rows.length === 0) {
      throw new BadRequestException('There is nobody in this list.');
    }
    if (rows.length > MAX_ROWS) {
      throw new BadRequestException(`Import at most ${MAX_ROWS} girls at a time.`);
    }

    // Hashing is deliberately slow and deliberately memory-hungry -- that is
    // what makes a stolen hash worth nothing -- so all of it happens before
    // the transaction opens, and a few at a time. Argon2 asks for 64 MiB per
    // hash: eighty-seven at once is five gigabytes and a dead server.
    const prepared: Array<{
      id: string;
      fullName: string;
      className: string;
      username: string;
      password: string;
      passwordHash: string;
    }> = [];

    for (let at = 0; at < rows.length; at += HASH_AT_A_TIME) {
      const batch = await Promise.all(
        rows.slice(at, at + HASH_AT_A_TIME).map(async (row) => {
          const password = this.generatePassword();
          return {
            // Chosen here rather than by the database, so the profiles can be
            // written in one statement alongside the accounts they belong to.
            id: randomUUID(),
            fullName: row.fullName.trim(),
            className: (row.className ?? '').trim(),
            username: row.username.trim(),
            password,
            passwordHash: await this.passwords.hash(password),
          };
        }),
      );
      prepared.push(...batch);
    }

    const created = await this.prisma.forSchool(schoolId, async (tx) => {
      const grade = await tx.gradeLevel.findFirst({ where: { id: gradeLevelId, schoolId } });
      if (!grade) {
        throw new NotFoundException('That grade is not one of yours.');
      }

      const inUse = await this.usernamesInUse(tx);
      const seen = new Set<string>();
      for (const row of prepared) {
        const key = usernameKey(row.username);
        if (row.fullName === '' || row.username === '') {
          throw new BadRequestException('Every girl needs a name and a sign-in name.');
        }
        if (inUse.has(key) || seen.has(key)) {
          throw new BadRequestException(`"${row.username}" is already taken. Run the check again.`);
        }
        seen.add(key);
      }

      // Classes named in the file but not yet in the school. Created here,
      // inside the same transaction, so a register naming a class that does
      // not exist is not a reason to send the teacher away to make it first.
      const sections = new Map(
        (await tx.classSection.findMany({ where: { gradeLevelId: grade.id } })).map((section) => [
          section.name.trim(),
          section.id,
        ]),
      );
      for (const name of new Set(prepared.map((row) => row.className).filter((n) => n !== ''))) {
        if (!sections.has(name)) {
          const section = await tx.classSection.create({
            data: {
              schoolId,
              gradeLevelId: grade.id,
              name,
              orderIndex: sections.size + 1,
            },
          });
          sections.set(name, section.id);
        }
      }

      // Two statements rather than two per girl. A transaction is held open
      // while it runs, and eighty-seven round trips to Frankfurt takes longer
      // than the transaction is allowed to live -- which would fail halfway
      // and roll the whole class back, repeatedly, with nothing to show for
      // it. Writing the accounts and then their profiles in one statement each
      // keeps the whole import inside a second or two.
      await tx.user.createMany({
        data: prepared.map((row) => ({
          id: row.id,
          schoolId,
          role: UserRole.STUDENT,
          username: storedUsername(row.username),
          passwordHash: row.passwordHash,
          // She sets her own at her first sign-in (SRS 28.6.2). The password
          // on the sheet is for getting in once.
          mustChangePassword: true,
        })),
      });

      await tx.studentProfile.createMany({
        data: prepared.map((row) => ({
          userId: row.id,
          // A teacher importing is importing her own class.
          assignedTeacherId: actor.role === UserRole.TEACHER ? actor.userId : null,
          fullName: row.fullName,
          gradeLevelId: grade.id,
          classSectionId: row.className === '' ? null : (sections.get(row.className) ?? null),
        })),
      });

      return prepared.map((row) => ({
        id: row.id,
        fullName: row.fullName,
        className: row.className,
        username: storedUsername(row.username),
        password: row.password,
      }));
    });

    // Outside the transaction: an audit write that failed must not undo
    // eighty-seven accounts that succeeded.
    for (const account of created) {
      await this.audit.record({
        action: AUDIT_ACTIONS.STUDENT_CREATED,
        schoolId,
        actorUserId: actor.userId,
        targetType: 'student',
        targetId: account.id,
        metadata: { via: 'import' },
      });
    }

    return created.map(({ fullName, className, username, password }) => ({
      fullName,
      className,
      username,
      password,
    }));
  }

  /**
   * The sheet she hands out, one tab per class.
   *
   * Built from what the commit returned and nothing else. The passwords are
   * not read back from anywhere, because they are not anywhere: this takes the
   * same reply she is looking at on screen and arranges it as a file.
   */
  sheet(accounts: CreatedAccount[]): Buffer {
    if (accounts.length === 0) {
      throw new BadRequestException('There is nothing to put in the sheet.');
    }

    const byClass = new Map<string, CreatedAccount[]>();
    for (const account of accounts) {
      const name = account.className === '' ? 'الطالبات' : account.className;
      byClass.set(name, [...(byClass.get(name) ?? []), account]);
    }

    return writeWorkbook(
      [...byClass.entries()].map(([name, students]) => ({
        name,
        header: [
          'Student name / اسم الطالبة',
          'Sign-in name / اسم الدخول',
          'Temporary password / كلمة المرور المؤقتة',
        ],
        rows: students.map((student) => [student.fullName, student.username, student.password]),
        widths: [38, 28, 32],
      })),
    );
  }

  private parse(file: Buffer): Grid {
    if (file.length === 0) {
      throw new BadRequestException('No file arrived. Choose the file and try again.');
    }
    if (file.length > MAX_FILE_BYTES) {
      throw new BadRequestException('That file is too large to be a class register.');
    }

    try {
      return readFirstSheet(file);
    } catch (caught) {
      if (caught instanceof SpreadsheetError) {
        // Her own words back to her, rather than a stack trace. She can act on
        // "that is not a spreadsheet"; she cannot act on anything else here.
        throw new BadRequestException(caught.message);
      }
      throw new BadRequestException('That file could not be read as a spreadsheet.');
    }
  }

  /**
   * Every username the school has spoken for, in comparable form.
   *
   * Removed accounts are left out on purpose: a girl who leaves does not take
   * her username with her, and the database's index says the same -- it is
   * partial, WHERE deleted_at IS NULL. Importing the same class year after
   * year collides with its own leavers otherwise.
   */
  private async usernamesInUse(tx: TenantClient): Promise<Set<string>> {
    const users = await tx.user.findMany({
      where: { deletedAt: null },
      select: { username: true },
    });
    return new Set(users.map((user) => usernameKey(user.username)));
  }

  /** Readable, unambiguous, and long enough to be worth typing once. */
  private generatePassword(): string {
    let password = '';
    for (let index = 0; index < 10; index += 1) {
      password += UNAMBIGUOUS[randomInt(UNAMBIGUOUS.length)];
    }
    return password;
  }
}
