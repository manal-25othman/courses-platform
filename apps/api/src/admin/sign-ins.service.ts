import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService, TenantClient } from '../prisma/prisma.service';
import { AUDIT_ACTIONS } from '../audit/audit.service';
import { CurrentUser } from '../auth/auth.types';
import { writeWorkbook } from '../common/xlsx';
import {
  SignInPeriod,
  SignInReport,
  SignInRow,
  SignInSort,
  SignInTimes,
} from './sign-ins.types';

/**
 * Riyadh does not change its clocks, so its offset is a constant rather than
 * something to look up per date. Written once here because three things
 * depend on it: which moment "today" starts at, how far back a window of days
 * reaches, and which calendar day a sign-in is counted on.
 */
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const RIYADH_ZONE = 'Asia/Riyadh';

/**
 * How recently a session must have been renewed to call somebody active.
 *
 * A browser with the platform open renews every few minutes, so twenty
 * minutes is comfortably longer than one renewal and short enough that a girl
 * who closed her tablet before break does not still look present after it.
 */
const ACTIVE_WINDOW_MS = 20 * 60 * 1000;

/** How many of one person's times are read. Enough for a term of school. */
const TIMES_LIMIT = 500;

/** What the audit aggregate returns, in its own column names. */
interface AuditRow {
  actor_user_id: string;
  sign_ins: bigint;
  failed: bigint;
  active_days: bigint;
  last_sign_in: Date | null;
}

interface SessionRow {
  user_id: string;
  /** The most recent renewal, live or not: this is "last seen". */
  renewed_at: Date | null;
  /** The most recent renewal of a session still valid: this is "here now". */
  live_at: Date | null;
}

/**
 * Who has been signing in to one school.
 *
 * Read-only, by design and in fact: every method here only selects, and the
 * two things it reads from — the audit log and the session table — are written
 * by signing in and by renewing a session, never by looking at this page.
 *
 * No table was added for it. The audit log already holds one entry per
 * sign-in and one per failed attempt, and the session table already gains a
 * row on each renewal, so counting is all that was missing. A table of its
 * own would have had to be written to on every sign-in to say what these
 * records already say, and would then have been a second account of the same
 * events, free to disagree with the first.
 *
 * Reading is scoped by `forSchool`, so the database itself limits the audit
 * log to the school being asked about. The session table is deliberately not
 * tenant-scoped — renewal happens before a school is known — so that one query
 * is limited here, to the ids of this school's own people.
 */
@Injectable()
export class SignInsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The same check the admin service makes: the operator who runs the
   * platform, and nobody who belongs to a school. A teacher reaching this by
   * typing the address is refused here, not only hidden from the menu.
   */
  private assertPlatformOperator(actor: CurrentUser): void {
    if (actor.role !== UserRole.PLATFORM_ADMIN || actor.schoolId !== null) {
      throw new ForbiddenException('This is not available to your account.');
    }
  }

  /** Midnight in Riyadh, as a moment in time. */
  private startOfDay(now: Date): Date {
    const shifted = new Date(now.getTime() + RIYADH_OFFSET_MS);
    shifted.setUTCHours(0, 0, 0, 0);
    return new Date(shifted.getTime() - RIYADH_OFFSET_MS);
  }

  /**
   * Where a period starts, counted in whole days in Riyadh.
   *
   * "7 days" is seven days as a person means them — today and the six before
   * it, each from its own midnight — not a hundred and sixty-eight hours back
   * from whatever time the page was opened, which would cut this morning's
   * sign-ins out of a window opened this afternoon.
   */
  private since(period: SignInPeriod, now: Date): Date | null {
    if (period === 'all') return null;

    const days = period === 'today' ? 0 : period === '7d' ? 6 : 29;
    return new Date(this.startOfDay(now).getTime() - days * 24 * 60 * 60 * 1000);
  }

  /**
   * Everything the page shows, in five queries that do not grow with the
   * school.
   *
   * Asked per girl this would have been four questions each — hundreds for a
   * class — on a server that cannot afford them. Every one of them is the same
   * question with a different name in it, so each is asked once for the whole
   * school and the answers are matched up here (client, 2026-12-23).
   */
  async report(
    actor: CurrentUser,
    schoolId: string,
    period: SignInPeriod = '30d',
    search?: string,
    sort: SignInSort = 'lastSeen',
  ): Promise<SignInReport> {
    this.assertPlatformOperator(actor);

    const now = new Date();
    const since = this.since(period, now);
    const dayStart = this.startOfDay(now);

    return this.prisma.forSchool(schoolId, async (tx) => {
      const school = await tx.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true },
      });

      if (!school) throw new NotFoundException('School not found.');

      const people = await tx.user.findMany({
        where: {
          schoolId,
          deletedAt: null,
          role: { in: [UserRole.STUDENT, UserRole.TEACHER] },
        },
        select: {
          id: true,
          username: true,
          role: true,
          lastLoginAt: true,
          studentProfile: {
            select: { fullName: true, gradeLevel: { select: { name: true } } },
          },
          teacherProfile: { select: { displayName: true } },
        },
      });

      const ids = people.map((person) => person.id);

      const [counted, sessions, todayRows] = await Promise.all([
        this.countAudit(tx, since),
        this.readSessions(tx, ids),
        // Today's figure stands above the table and does not follow it, so it
        // is counted on its own rather than read out of a window that may
        // reach back a month.
        tx.$queryRaw<{ people: bigint }[]>`
          SELECT count(DISTINCT actor_user_id) AS people
          FROM audit_log
          WHERE action = ${AUDIT_ACTIONS.LOGIN_SUCCEEDED}
            AND actor_user_id IS NOT NULL
            AND created_at >= ${dayStart}
        `,
      ]);

      const byUser = new Map(counted.map((row) => [row.actor_user_id, row]));
      const bySession = new Map(sessions.map((row) => [row.user_id, row]));
      const liveAfter = now.getTime() - ACTIVE_WINDOW_MS;

      const rows: SignInRow[] = people.map((person) => {
        const audit = byUser.get(person.id);
        const session = bySession.get(person.id);

        const live = session?.live_at ?? null;
        const lastSeen = this.later(
          session?.renewed_at ?? null,
          audit?.last_sign_in ?? person.lastLoginAt ?? null,
        );

        return {
          userId: person.id,
          name:
            person.studentProfile?.fullName ??
            person.teacherProfile?.displayName ??
            person.username,
          username: person.username,
          kind: person.role === UserRole.TEACHER ? 'TEACHER' : 'STUDENT',
          grade: person.studentProfile?.gradeLevel?.name ?? null,
          signIns: Number(audit?.sign_ins ?? 0),
          failedAttempts: Number(audit?.failed ?? 0),
          activeDays: Number(audit?.active_days ?? 0),
          lastSeenAt: lastSeen?.toISOString() ?? null,
          activeNow: live !== null && live.getTime() >= liveAfter,
          // Never, not "never within the period": this is the column that
          // answers "who has not started", and a girl who signed in once in
          // September has started.
          neverSignedIn: person.lastLoginAt === null,
        };
      });

      return {
        schoolId: school.id,
        schoolName: school.name,
        period,
        since: since?.toISOString() ?? null,
        summary: {
          activeNow: rows.filter((row) => row.activeNow).length,
          signedInToday: Number(todayRows[0]?.people ?? 0),
          neverSignedIn: rows.filter((row) => row.neverSignedIn).length,
          people: rows.length,
          readAt: now.toISOString(),
        },
        rows: this.arrange(rows, search, sort),
      };
    });
  }

  /**
   * Sign-ins, failures and active days for everybody, in one query.
   *
   * `FILTER` is what makes it one: the same rows are read once and counted
   * three ways, rather than scanned once per figure. The day count is taken
   * in Riyadh, so a girl who signs in at one in the morning has done so on
   * the day she would say she did.
   *
   * There is no school in the conditions because the database puts it there:
   * the audit log's own policy restricts it to the school this transaction is
   * scoped to, and nothing here can widen that.
   */
  private countAudit(tx: TenantClient, since: Date | null): Promise<AuditRow[]> {
    const window = since ? Prisma.sql`AND created_at >= ${since}` : Prisma.empty;

    return tx.$queryRaw<AuditRow[]>`
      SELECT
        actor_user_id,
        count(*) FILTER (WHERE action = ${AUDIT_ACTIONS.LOGIN_SUCCEEDED}) AS sign_ins,
        count(*) FILTER (WHERE action = ${AUDIT_ACTIONS.LOGIN_FAILED})    AS failed,
        count(DISTINCT (created_at AT TIME ZONE ${RIYADH_ZONE})::date)
          FILTER (WHERE action = ${AUDIT_ACTIONS.LOGIN_SUCCEEDED})        AS active_days,
        max(created_at) FILTER (WHERE action = ${AUDIT_ACTIONS.LOGIN_SUCCEEDED}) AS last_sign_in
      FROM audit_log
      WHERE action IN (${AUDIT_ACTIONS.LOGIN_SUCCEEDED}, ${AUDIT_ACTIONS.LOGIN_FAILED})
        AND actor_user_id IS NOT NULL
        ${window}
      GROUP BY actor_user_id
    `;
  }

  /**
   * When each person's session was last renewed, and whether that session is
   * still valid.
   *
   * Two figures because they answer different questions. The later of any
   * renewal is when the platform last heard from her at all; the later of a
   * renewal that has not been revoked or expired is whether she is here now.
   * Signing out revokes hers, so a girl who signed out five minutes ago is
   * last seen five minutes ago and is not present.
   *
   * The session table is not tenant-scoped, so this is the one query whose
   * school is enforced here rather than by the database: it is asked only
   * about ids that came from the scoped read above.
   */
  private async readSessions(tx: TenantClient, ids: string[]): Promise<SessionRow[]> {
    if (ids.length === 0) return [];

    const list = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));

    return tx.$queryRaw<SessionRow[]>`
      SELECT
        user_id,
        max(created_at) AS renewed_at,
        max(created_at) FILTER (WHERE revoked_at IS NULL AND expires_at > now()) AS live_at
      FROM refresh_tokens
      WHERE user_id IN (${list})
      GROUP BY user_id
    `;
  }

  private later(a: Date | null, b: Date | null): Date | null {
    if (!a) return b;
    if (!b) return a;
    return a.getTime() >= b.getTime() ? a : b;
  }

  /**
   * Searching and ordering, done here rather than in the database.
   *
   * A school is a few dozen people, so this is a few dozen rows already in
   * hand: sorting them costs nothing measurable, while asking the database to
   * do it would mean another query every time a reader changes her mind about
   * a column. Names are compared the way Arabic sorts, not by character code.
   */
  private arrange(rows: SignInRow[], search: string | undefined, sort: SignInSort): SignInRow[] {
    const needle = search?.trim().toLowerCase();

    const found = needle
      ? rows.filter(
          (row) =>
            row.name.toLowerCase().includes(needle) ||
            row.username.toLowerCase().includes(needle),
        )
      : rows;

    const byName = (a: SignInRow, b: SignInRow) => a.name.localeCompare(b.name, 'ar');

    return [...found].sort((a, b) => {
      switch (sort) {
        case 'name':
          return byName(a, b);
        case 'signIns':
          return b.signIns - a.signIns || byName(a, b);
        case 'failed':
          return b.failedAttempts - a.failedAttempts || byName(a, b);
        case 'activeDays':
          return b.activeDays - a.activeDays || byName(a, b);
        case 'lastSeen':
        default: {
          // Nobody is sorted last rather than first: a reader opening this
          // page is looking at who has been here, and those who never have
          // are counted in their own figure above.
          const left = a.lastSeenAt ? Date.parse(a.lastSeenAt) : -1;
          const right = b.lastSeenAt ? Date.parse(b.lastSeenAt) : -1;
          return right - left || byName(a, b);
        }
      }
    });
  }

  /**
   * One person's sign-in times, newest first.
   *
   * Opened from her name in the table, which is where a reader asks "when,
   * exactly?" — a count of nine tells you she has been coming, and these nine
   * moments tell you whether that was nine days or one afternoon.
   */
  async times(actor: CurrentUser, schoolId: string, userId: string): Promise<SignInTimes> {
    this.assertPlatformOperator(actor);

    return this.prisma.forSchool(schoolId, async (tx) => {
      const person = await tx.user.findFirst({
        where: { id: userId, schoolId, deletedAt: null },
        select: {
          username: true,
          studentProfile: { select: { fullName: true } },
          teacherProfile: { select: { displayName: true } },
        },
      });

      if (!person) throw new NotFoundException('Account not found.');

      const entries = await tx.auditLog.findMany({
        where: {
          actorUserId: userId,
          action: { in: [AUDIT_ACTIONS.LOGIN_SUCCEEDED, AUDIT_ACTIONS.LOGIN_FAILED] },
        },
        orderBy: { createdAt: 'desc' },
        // One past the limit, only to know whether to say the list was cut.
        take: TIMES_LIMIT + 1,
        select: { action: true, createdAt: true, metadata: true },
      });

      const shown = entries.slice(0, TIMES_LIMIT);

      return {
        userId,
        name:
          person.studentProfile?.fullName ??
          person.teacherProfile?.displayName ??
          person.username,
        username: person.username,
        signedInAt: shown
          .filter((entry) => entry.action === AUDIT_ACTIONS.LOGIN_SUCCEEDED)
          .map((entry) => entry.createdAt.toISOString()),
        failures: shown
          .filter((entry) => entry.action === AUDIT_ACTIONS.LOGIN_FAILED)
          .map((entry) => ({
            at: entry.createdAt.toISOString(),
            reason: this.reasonOf(entry.metadata),
          })),
        truncated: entries.length > TIMES_LIMIT,
      };
    });
  }

  /**
   * Why an attempt failed, where the log recorded it.
   *
   * Read defensively: this is a free-form column written over months, so a
   * value that is not a plain word is reported as unknown rather than passed
   * on to a screen.
   */
  private reasonOf(metadata: unknown): string | null {
    if (!metadata || typeof metadata !== 'object') return null;
    const reason = (metadata as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : null;
  }

  /**
   * The same table as a spreadsheet.
   *
   * Built from the same report the page shows, so the file cannot say
   * something different from the screen it was downloaded from. Times are
   * written out in Riyadh, spelled in full, because a spreadsheet has no way
   * to ask which zone a bare number meant.
   */
  async workbook(
    actor: CurrentUser,
    schoolId: string,
    period: SignInPeriod = '30d',
    search?: string,
    sort: SignInSort = 'lastSeen',
  ): Promise<Buffer> {
    const report = await this.report(actor, schoolId, period, search, sort);

    return writeWorkbook([
      {
        name: 'Sign-ins',
        // Both languages in each heading, as the student register's own
        // exports are written: the file is opened by somebody who reads
        // Arabic, in a program whose menus are in English.
        header: [
          'Name / الاسم',
          'Sign-in name / اسم الدخول',
          'Role / النوع',
          'Grade / الصف',
          'Sign-ins / مرات تسجيل الدخول',
          'Failed attempts / المحاولات الفاشلة',
          'Active days / أيام النشاط',
          'Last seen (Riyadh) / آخر نشاط',
          'Here now / نشطة الآن',
        ],
        widths: [28, 22, 16, 16, 24, 28, 18, 24, 16],
        rows: report.rows.map((row) => [
          row.name,
          row.username,
          row.kind === 'TEACHER' ? 'Teacher / معلمة' : 'Student / طالبة',
          row.grade ?? '',
          String(row.signIns),
          String(row.failedAttempts),
          String(row.activeDays),
          row.lastSeenAt ? this.inRiyadh(row.lastSeenAt) : 'Never / لم تدخل أبدًا',
          row.activeNow ? 'Yes / نعم' : 'No / لا',
        ]),
      },
    ]);
  }

  /** A moment written out in Riyadh time, for a reader rather than a machine. */
  private inRiyadh(iso: string): string {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: RIYADH_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .format(new Date(iso))
      .replace(',', '');
  }
}
