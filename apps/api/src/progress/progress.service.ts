import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AttemptStatus, ContentStatus, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LearningService } from '../learning/learning.service';
import { CurrentUser } from '../auth/auth.types';
import { QuestionSnapshot, UnitProgress } from '../learning/learning.types';

/**
 * What the teacher sees about how her class is getting on.
 *
 * Everything here is read from what students have actually recorded. There is
 * no field a student can set to say she has finished a unit, and nothing here
 * writes anything: it is a view over her work, not a second copy of it.
 *
 * Scoping is the same rule the roster already uses — a teacher sees her own
 * students, not the whole school (SRS 35) — on top of the school scoping the
 * database enforces underneath.
 */
@Injectable()
export class ProgressService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly learning: LearningService,
  ) {}

  private schoolOf(actor: CurrentUser): string {
    if (!actor.schoolId) {
      throw new ForbiddenException('Your account is not attached to a school.');
    }
    return actor.schoolId;
  }

  /**
   * A student's course figure, from the units that count towards it.
   *
   * Welcome and Grammar Review are preliminary and revision material and must
   * not affect course completion (client, 2026-08-31). This is the only place
   * that rule is applied, so the class view and a student's own page can never
   * disagree about how far she has got.
   */
  private summarise(perUnit: { countsTowardCompletion: boolean; overallPercent: number; isComplete: boolean }[]) {
    const counted = perUnit.filter((u) => u.countsTowardCompletion);
    return {
      // No counting units means no course figure to report, which is 0 rather
      // than a division by zero.
      overallPercent:
        counted.length === 0
          ? 0
          : Math.round(counted.reduce((sum, u) => sum + u.overallPercent, 0) / counted.length),
      unitsComplete: counted.filter((u) => u.isComplete).length,
      unitsCounted: counted.length,
    };
  }

  /** Students this teacher is responsible for. Admins see the school's. */
  private scopeFor(actor: CurrentUser): Prisma.UserWhereInput {
    const scope: Prisma.UserWhereInput = {
      role: UserRole.STUDENT,
      schoolId: actor.schoolId,
      deletedAt: null,
    };

    if (actor.role === UserRole.TEACHER) {
      scope.studentProfile = { assignedTeacherId: actor.userId };
    }

    return scope;
  }

  /**
   * The class at a glance: one row per student, with how far she has got
   * across every published unit.
   *
   * Two things here were wrong and both were found by running it.
   *
   * The overall figure averaged every published unit. Welcome and Grammar
   * Review are preliminary and revision material and must not affect course
   * completion (client, 2026-08-31) — but the moment a teacher published
   * Welcome, which she will, it would have moved every student's headline
   * number. The average is now taken over the units that count; the others are
   * still listed, so she can see how a student is getting on with them.
   *
   * And it opened a transaction per student per unit, all at once. Eighteen
   * published units was enough to exhaust the connection pool and turn this
   * screen into a 500 — a class of twenty-five would never have loaded. Each
   * student's units are now worked out inside one transaction, and the
   * students one after another.
   */
  async classOverview(actor: CurrentUser) {
    const schoolId = this.schoolOf(actor);

    const { students, units } = await this.prisma.forSchool(schoolId, async (tx) => ({
      students: await tx.user.findMany({
        where: this.scopeFor(actor),
        include: { studentProfile: true },
        orderBy: { createdAt: 'asc' },
      }),
      units: await tx.unit.findMany({
        where: { status: ContentStatus.PUBLISHED },
        orderBy: { orderIndex: 'asc' },
        select: { id: true, title: true, countsTowardCompletion: true },
      }),
    }));

    const rows = [];

    for (const student of students) {
      const asStudent = this.asStudent(actor, student.id);

      // Her whole course in one go. It was unit by unit, around fourteen
      // queries each, which on a class of twenty was well over a thousand
      // queries for one screen — enough to make the screen fail outright
      // (client, 2026-12-23). The answer is the same; it is asked for once.
      const perUnit = await this.prisma.forSchool(schoolId, async (tx) => {
        const progress = await this.learning.progressForUnits(
          tx,
          asStudent,
          units.map((unit) => unit.id),
        );

        return units.map((unit) => ({
          title: unit.title,
          ...(progress.get(unit.id) as UnitProgress),
        }));
      });

      rows.push({
        studentId: student.id,
        fullName: student.studentProfile?.fullName ?? student.username,
        username: student.username,
        ...this.summarise(perUnit),
        lastActivityAt: await this.lastActivity(schoolId, student.id),
        unreadFromStudent: await this.unreadForTeacher(schoolId, actor.userId, student.id),
        units: perUnit,
      });
    }

    return { units, students: rows };
  }

  /** One student, in detail. */
  async studentDetail(actor: CurrentUser, studentId: string) {
    const schoolId = this.schoolOf(actor);

    const student = await this.prisma.forSchool(schoolId, (tx) =>
      tx.user.findFirst({
        where: { id: studentId, ...this.scopeFor(actor) },
        include: { studentProfile: true },
      }),
    );

    // Not "forbidden": saying a student exists but is not hers already tells
    // her something about another teacher's roster (SRS 35).
    if (!student) throw new NotFoundException('Student not found.');

    const units = await this.prisma.forSchool(schoolId, (tx) =>
      tx.unit.findMany({
        where: { status: ContentStatus.PUBLISHED },
        orderBy: { orderIndex: 'asc' },
      }),
    );

    const asStudent = this.asStudent(actor, studentId);

    /*
      The whole page in a handful of queries, rather than a handful per unit.

      Every question this asks is the same question with a different unit's
      name in it, so it is asked once for all of them and the answers are
      sorted out here. A course of five units was something like fifty-five
      queries; it is now nine, and it stays nine as the teacher adds units
      (client, 2026-12-23).
    */
    const unitIds = units.map((unit) => unit.id);

    const perUnit = await this.prisma.forSchool(schoolId, async (tx) => {
      const [progress, words, attempts] = await Promise.all([
        this.learning.progressForUnits(tx, asStudent, unitIds),
        tx.vocabularyItem.findMany({
          where: { unitId: { in: unitIds }, status: ContentStatus.PUBLISHED },
          orderBy: { orderIndex: 'asc' },
          select: { id: true, unitId: true, wordEn: true, meaningAr: true },
        }),
        tx.activityAttempt.findMany({
          where: { studentId, unitId: { in: unitIds }, status: AttemptStatus.SUBMITTED },
          orderBy: { submittedAt: 'desc' },
          select: {
            id: true,
            unitId: true,
            purpose: true,
            submittedAt: true,
            scorePercent: true,
            correctCount: true,
            incorrectCount: true,
            passMarkPercent: true,
            passed: true,
          },
        }),
      ]);

      const wordProgress = words.length
        ? await tx.vocabularyProgress.findMany({
            where: { studentId, itemId: { in: words.map((w) => w.id) } },
          })
        : [];

      const byItem = new Map(wordProgress.map((p) => [p.itemId, p]));

      return units.map((unit) => ({
        unitId: unit.id,
        title: unit.title,
        progress: progress.get(unit.id) as UnitProgress,
        // `unitId` was asked for only to sort these two into their units, and
        // is dropped again so the page reads exactly as it did before.
        attempts: attempts
          .filter((attempt) => attempt.unitId === unit.id)
          .map(({ unitId: _unitId, ...attempt }) => attempt),
        // Word by word, so she can see exactly where a student is stuck.
        words: words
          .filter((word) => word.unitId === unit.id)
          .map((word) => {
            const p = byItem.get(word.id);
            return {
              id: word.id,
              wordEn: word.wordEn,
              meaningAr: word.meaningAr,
              seen: Boolean(p?.seenAt),
              audioPlayed: Boolean(p?.audioPlayedAt),
              checked: Boolean(p?.verifiedAt),
              learned: Boolean(p?.learnedAt),
              checkAttempts: p?.checkAttempts ?? 0,
            };
          }),
      }));
    });

    return {
      studentId: student.id,
      fullName: student.studentProfile?.fullName ?? student.username,
      username: student.username,
      lastLoginAt: student.lastLoginAt,
      lastActivityAt: await this.lastActivity(schoolId, studentId),
      // The same summary the class list shows, from the same helper, so her
      // own page cannot disagree with the row she was opened from.
      ...this.summarise(perUnit.map((u) => u.progress)),
      units: perUnit,
    };
  }

  /**
   * One finished attempt, question by question.
   *
   * This is what a teacher needs to help: not "6 out of 10" but which six, and
   * what the student wrote for the four she got wrong. Everything comes from
   * the attempt's own frozen snapshots, so an old paper reads exactly as it
   * was sat even after the questions behind it have been corrected.
   */
  async attemptDetail(actor: CurrentUser, attemptId: string) {
    const schoolId = this.schoolOf(actor);

    const attempt = await this.prisma.forSchool(schoolId, (tx) =>
      tx.activityAttempt.findFirst({
        where: {
          id: attemptId,
          status: AttemptStatus.SUBMITTED,
          // Her own students only, the same rule as everything else here.
          student: this.scopeFor(actor),
        },
        include: {
          answers: { orderBy: { orderIndex: 'asc' } },
          unit: { select: { id: true, title: true } },
          student: { include: { studentProfile: true } },
        },
      }),
    );

    if (!attempt) throw new NotFoundException('Attempt not found.');

    return {
      id: attempt.id,
      purpose: attempt.purpose,
      unit: attempt.unit,
      student: {
        id: attempt.student.id,
        fullName: attempt.student.studentProfile?.fullName ?? attempt.student.username,
      },
      submittedAt: attempt.submittedAt,
      correctCount: attempt.correctCount,
      incorrectCount: attempt.incorrectCount,
      pointsAwarded: attempt.pointsAwarded,
      pointsAvailable: attempt.pointsAvailable,
      scorePercent: attempt.scorePercent,
      passMarkPercent: attempt.passMarkPercent,
      passed: attempt.passed,
      questions: attempt.answers.map((answer) => {
        const snapshot = answer.snapshot as unknown as QuestionSnapshot;
        return {
          answerId: answer.id,
          orderIndex: answer.orderIndex,
          typeKey: snapshot.typeKey,
          prompt: snapshot.prompt,
          payload: snapshot.payload,
          points: snapshot.points,
          media: snapshot.media ?? [],
          response: answer.response ?? null,
          isCorrect: answer.isCorrect,
          pointsAwarded: answer.pointsAwarded,
          // The answer that was right on the day she sat it.
          expected: snapshot.answerKey,
        };
      }),
    };
  }

  /**
   * Reads another student's progress as though we were her.
   *
   * The learning service works from the caller's own id on purpose, so that a
   * student can only ever read her own. A teacher looking at her class needs
   * the same calculation for someone else, so the id is swapped here — behind
   * the scoping check above, which has already established this student is
   * hers, and inside the school the database is already limiting her to.
   */
  private asStudent(actor: CurrentUser, studentId: string): CurrentUser {
    return {
      ...actor,
      sub: studentId,
      userId: studentId,
      role: UserRole.STUDENT,
    };
  }

  /**
   * When she last did something that counts as learning.
   *
   * Signing in is not learning, so it is not this. A word looked at, a lesson
   * read, or an activity finished is.
   */
  private async lastActivity(schoolId: string, studentId: string): Promise<Date | null> {
    return this.prisma.forSchool(schoolId, async (tx) => {
      const [word, section, attempt] = await Promise.all([
        tx.vocabularyProgress.findFirst({
          where: { studentId },
          orderBy: { updatedAt: 'desc' },
          select: { updatedAt: true },
        }),
        tx.sectionProgress.findFirst({
          where: { studentId },
          orderBy: { viewedAt: 'desc' },
          select: { viewedAt: true },
        }),
        tx.activityAttempt.findFirst({
          where: { studentId, status: AttemptStatus.SUBMITTED },
          orderBy: { submittedAt: 'desc' },
          select: { submittedAt: true },
        }),
      ]);

      const times = [word?.updatedAt, section?.viewedAt, attempt?.submittedAt].filter(
        (t): t is Date => t instanceof Date,
      );

      if (times.length === 0) return null;

      return times.reduce((latest, t) => (t > latest ? t : latest));
    });
  }

  private async unreadForTeacher(
    schoolId: string,
    teacherId: string,
    studentId: string,
  ): Promise<number> {
    return this.prisma.forSchool(schoolId, (tx) =>
      tx.message.count({
        where: { teacherId, studentId, senderId: studentId, readAt: null },
      }),
    );
  }
}
