import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AttemptStatus,
  ContentStatus,
  QuestionPurpose,
  SettingScope,
  UserRole,
} from '@prisma/client';
import { PrismaService, TenantClient } from '../prisma/prisma.service';
import { assessmentPool } from '../questions/assessment-pool';
import { attemptLimit } from './attempt-limit';
import { SettingsService } from '../settings/settings.service';
import { SETTING_KEYS } from '../settings/settings.types';
import { QuestionEngineService, StoredQuestion } from '../questions/question-engine.service';
import { CurrentUser } from '../auth/auth.types';
import { readVideoUrl } from '../content/video';
import {
  AssessmentState,
  ComponentProgress,
  QuestionSnapshot,
  SectionLock,
  SequentialLocks,
  UnitLock,
  UnitProgress,
} from './learning.types';
import { AudioSource } from './dto/learning.dto';
import {
  buildCheck,
  CheckableWord,
  explainRefusal,
  isCorrectAnswer,
} from './vocabulary-check';

/** What the settings store holds under `progress.weights`. */
type ProgressWeights = Record<string, number>;

/**
 * The one kind of teaching section a student is given.
 *
 * Her flow is Words, Grammar, Activity — nothing else (client, 2026-08-30).
 * This is matched against `section_types.progress_component` rather than
 * against a section key, so a school that later decides another kind of
 * section belongs in the grammar step changes that column instead of this
 * file. The rule stays: what she is shown and what counts towards her grammar
 * progress are the same set, never two lists that can drift apart.
 */
const STUDENT_SECTION_COMPONENT = 'grammar';

/**
 * Everything one unit's progress is worked out from, as rows rather than
 * queries.
 *
 * It exists so the same counting can be done for one unit or for a whole
 * course without asking the database a different number of times. Each field
 * is what a query used to return on its own; `gatherProgress` fills them in
 * for every unit at once, and nothing below it knows how many units were
 * asked for.
 */
interface UnitFacts {
  countsTowardCompletion: boolean;
  vocabTotal: number;
  vocabLearned: number;
  grammarTotal: number;
  grammarViewed: number;
  /** Published activity questions, whether or not anybody has flagged them. */
  activityQuestions: number;
  /** Of those, the ones a test may draw on: published and not flagged. */
  settledActivity: number;
  /** Test questions of the unit's own, published and not flagged. */
  settledAssessment: number;
  /** Submitted activity attempts, oldest first. */
  activityAttempts: { scorePercent: number | null }[];
  /** Submitted test attempts, oldest first. */
  assessmentAttempts: { scorePercent: number | null; passed: boolean | null }[];
}

/**
 * A unit nothing is known about.
 *
 * Reached when a unit asked for is not there to be read — row-level security
 * refusing another school's unit looks exactly like this — and the answer it
 * produces is the one an empty unit has always produced: every part empty,
 * nothing done. `countsTowardCompletion` starts true because that is what the
 * column defaults to and what the old reading of a missing row assumed.
 */
function emptyFacts(): UnitFacts {
  return {
    countsTowardCompletion: true,
    vocabTotal: 0,
    vocabLearned: 0,
    grammarTotal: 0,
    grammarViewed: 0,
    activityQuestions: 0,
    settledActivity: 0,
    settledAssessment: 0,
    activityAttempts: [],
    assessmentAttempts: [],
  };
}

/** A file the teacher attached to a word. */
interface WordMedia {
  url: string;
  mimeType: string;
}

/**
 * The teacher's own recording of a word, if she made one.
 *
 * This is the fallback for a browser with no working voice. It never lets a
 * student say she has heard a word without playing it (client, 2026-08-31).
 */
function teacherRecording(media: WordMedia[]): string | null {
  return media.find((m) => m.mimeType.startsWith('audio/'))?.url ?? null;
}

/** A picture illustrating a word, if the teacher attached one. */
function wordPicture(media: WordMedia[]): string | null {
  return media.find((m) => m.mimeType.startsWith('image/'))?.url ?? null;
}

/** The examples a teacher entered on a section, if any. */
function readExamples(config: unknown): string[] {
  if (!config || typeof config !== 'object') return [];
  const examples = (config as { examples?: unknown }).examples;
  if (!Array.isArray(examples)) return [];
  return examples.filter((e): e is string => typeof e === 'string');
}

/**
 * The student's own journey through a unit.
 *
 * Two rules run through everything here:
 *
 *   Nothing unapproved reaches a student. Every read filters on PUBLISHED, so
 *   material a teacher is still correcting simply is not there — not hidden by
 *   the interface, absent from the answer.
 *
 *   Nothing is decided in code that the client may want to change. How many
 *   retries, what makes a word learned, how the parts of a unit are weighted
 *   and which result counts all come from the settings store (SRS 9, 19, 21,
 *   22).
 */
/**
 * A picture's details without the picture. See the same constant in
 * ContentService for why: `data` is the file, JSON turns each byte into about
 * twelve characters, and every screen renders from `url` instead. The student
 * side matters more, not less -- she is on a school tablet.
 */
const MEDIA_WITHOUT_BYTES = {
  id: true,
  sectionId: true,
  questionId: true,
  vocabularyItemId: true,
  url: true,
  mimeType: true,
  byteSize: true,
  altText: true,
  orderIndex: true,
  createdAt: true,
} as const;

@Injectable()
export class LearningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly engine: QuestionEngineService,
  ) {}

  private schoolOf(actor: CurrentUser): string {
    if (!actor.schoolId) {
      throw new ForbiddenException('Your account is not attached to a school.');
    }
    return actor.schoolId;
  }

  /**
   * These screens are the student's.
   *
   * A teacher previewing them would get her own progress recorded against the
   * curriculum, which is not what a preview means. She has the preview route
   * on the questions API for that.
   */
  private assertStudent(actor: CurrentUser): void {
    if (actor.role !== UserRole.STUDENT) {
      throw new ForbiddenException('These pages are for students.');
    }
  }

  private scopes(unitId?: string) {
    return unitId ? [{ scope: SettingScope.UNIT, scopeId: unitId }] : [];
  }

  /**
   * The player address for a stored video address, or nothing.
   *
   * A stored address can stop being playable — the client removes a host from
   * the allow-list — and that has to show as no video rather than an error on
   * a student's screen, so this returns null instead of throwing. What reaches
   * the page is an address the API built, never anything a teacher typed.
   */
  private playerFor(url: string, hosts: string[]) {
    try {
      const video = readVideoUrl(url, hosts);
      return { embedUrl: video.embedUrl, provider: video.provider };
    } catch {
      return null;
    }
  }

  // --- Navigation ----------------------------------------------------------

  /**
   * The units she can work on, each with how far she has got.
   *
   * One transaction for the whole screen, and the units walked one at a time
   * inside it. Asking for each unit's progress separately opened a
   * transaction per unit and ran them all at once, which is the shape that
   * exhausted the connection pool on the teacher's screens in August; hers
   * was left as it was because her course had one published unit in it. The
   * morning her teacher published four more, this screen started answering
   * every girl with a server error.
   */
  async listUnits(actor: CurrentUser) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    const units = await this.prisma.forStudent(schoolId, actor.userId, (tx) =>
      tx.unit.findMany({
        // Her own school's course, named rather than inferred. Row-level
        // security admits a shared master course as well as this school's
        // own, so asking only for "published units" once put another
        // school's unit into her course list.
        where: {
          status: ContentStatus.PUBLISHED,
          course: { ownerSchoolId: schoolId },
        },
        orderBy: { orderIndex: 'asc' },
      }),
    );

    // Every rule these screens read, fetched once for the whole course.
    //
    // Progress is worked out from settings — the weights, the result policy,
    // what an empty part means, whether the units open in sequence — and each
    // is asked against the unit it is for, so nothing repeats and the
    // request's cache never sees a hit. That was eight round trips a unit for
    // one small table. This changes no value: it is the same answers, brought
    // back together.
    await this.settings.prime([[], ...units.map((unit) => this.scopes(unit.id))]);

    // Every unit's progress, in one transaction and seven queries.
    //
    // It was a transaction a unit before, which was itself the fix for a
    // worse shape: eight transactions at once, every girl's page fanning out
    // across the pool until the pool had nothing left to give. One at a time
    // held the pool, but it did not make the work smaller — around fourteen
    // queries a unit, so a five-unit course cost seventy and the screen took
    // what it took. A class opening it together was more than the free plan's
    // tenth of a processor could answer, and the girls got errors (client,
    // 2026-12-23).
    //
    // None of those queries needed asking one unit at a time: each was the
    // same question with a different unit in it. Asked once for all of them,
    // the screen costs what one unit used to, and stays there as the course
    // grows.
    const progress = await this.prisma.forStudent(schoolId, actor.userId, (tx) =>
      this.progressForUnits(
        tx,
        actor,
        units.map((unit) => unit.id),
      ),
    );

    const rows = units.map((unit) => ({
      id: unit.id,
      title: unit.title,
      description: unit.description,
      orderIndex: unit.orderIndex,
      progress: progress.get(unit.id) as UnitProgress,
    }));

    // The trail opens one stop at a time: a unit that counts waits for the
    // counting unit before it (client, 2026-12-21). It is worked out here,
    // after the transaction has closed, from the progress already in hand —
    // no further query about her progress, and nothing else held open while
    // the settings are read.
    const locks: UnitLock[] = [];
    for (let i = 0; i < units.length; i += 1) {
      locks.push(await this.lockFromList(units, rows, i));
    }

    return rows.map((row, i) => ({ ...row, lock: locks[i] }));
  }

  /**
   * Whether the unit at this place in her list is still shut.
   *
   * The list is in course order and carries the progress beside it, so the
   * unit before this one is found by walking back through the list rather
   * than by asking the database again.
   */
  private async lockFromList(
    units: { id: string; title: string; courseId: string; countsTowardCompletion: boolean }[],
    rows: { progress: UnitProgress }[],
    i: number,
  ): Promise<UnitLock> {
    const unit = units[i];
    if (!unit.countsTowardCompletion) return this.openUnit();

    let beforeIndex = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const earlier = units[j];
      if (earlier.countsTowardCompletion && earlier.courseId === unit.courseId) {
        beforeIndex = j;
        break;
      }
    }
    if (beforeIndex === -1) return this.openUnit();
    if (!(await this.unitSequenceOn(unit.id))) return this.openUnit();

    return this.unitDone(rows[beforeIndex].progress)
      ? this.openUnit()
      : {
          locked: true,
          afterUnitId: units[beforeIndex].id,
          afterUnitTitle: units[beforeIndex].title,
        };
  }

  /**
   * One unit, as a student sees it.
   *
   * Everything is filtered to PUBLISHED, so an unapproved word, section or
   * question is not merely hidden — it never leaves the database.
   */
  async getUnit(actor: CurrentUser, unitId: string) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const unit = await tx.unit.findFirst({
        where: { id: unitId, status: ContentStatus.PUBLISHED },
      });

      if (!unit) throw new NotFoundException('Unit not found.');

      // A unit she has not reached is refused rather than returned for the
      // screen to hide: the words, the grammar and the questions never leave
      // the database.
      const lock = await this.unitLock(tx, actor, unitId);
      if (lock.locked) {
        throw new ForbiddenException(
          `Finish ${lock.afterUnitTitle} first — the units open one after another.`,
        );
      }

      const videoHosts = await this.settings.resolve<string[]>(
        SETTING_KEYS.GRAMMAR_VIDEO_HOSTS,
        this.scopes(unitId),
      );

      const [sections, vocabulary, questionCount] = await Promise.all([
        tx.unitSection.findMany({
          where: {
            unitId,
            status: ContentStatus.PUBLISHED,
            // Writing, Handwriting, Reading and the rest are not part of her
            // flow. They are excluded here rather than hidden by the screen,
            // so they are absent from the answer, not merely unrendered.
            type: { progressComponent: STUDENT_SECTION_COMPONENT },
          },
          orderBy: { orderIndex: 'asc' },
          include: { type: true, media: { select: MEDIA_WITHOUT_BYTES } },
        }),
        tx.vocabularyItem.findMany({
          where: { unitId, status: ContentStatus.PUBLISHED },
          orderBy: { orderIndex: 'asc' },
          include: { media: { select: MEDIA_WITHOUT_BYTES, orderBy: { orderIndex: 'asc' } } },
        }),
        tx.question.count({
          where: {
            unitId,
            status: ContentStatus.PUBLISHED,
            purpose: QuestionPurpose.ACTIVITY,
          },
        }),
      ]);

      const [vocabProgress, sectionProgress] = await Promise.all([
        tx.vocabularyProgress.findMany({ where: { studentId: actor.userId } }),
        tx.sectionProgress.findMany({ where: { studentId: actor.userId } }),
      ]);

      const seenSections = new Set(sectionProgress.map((p) => p.sectionId));
      const byItem = new Map(vocabProgress.map((p) => [p.itemId, p]));

      return {
        id: unit.id,
        title: unit.title,
        description: unit.description,
        sections: sections.map((section) => ({
          id: section.id,
          typeKey: section.typeKey,
          title: section.title,
          body: section.body,
          // Worked examples, kept apart from the explanation because that is
          // how a grammar page reads.
          examples: readExamples(section.config),
          orderIndex: section.orderIndex,
          type: section.type,
          media: section.media.map((m) => ({ id: m.id, url: m.url, altText: m.altText })),
          // Built here from the stored address, never from anything a teacher
          // typed: the page receives a player address, not markup.
          video: section.videoUrl ? this.playerFor(section.videoUrl, videoHosts ?? []) : null,
          viewed: seenSections.has(section.id),
        })),
        vocabulary: vocabulary.map((item) => {
          const p = byItem.get(item.id);
          return {
            id: item.id,
            wordEn: item.wordEn,
            meaningAr: item.meaningAr,
            partOfSpeech: item.partOfSpeech,
            exampleSentence: item.exampleSentence,
            orderIndex: item.orderIndex,
            // A recording the teacher made, for a browser whose own voice does
            // not work. Null when there is none, which the screen reports
            // honestly rather than pretending the word can be heard.
            teacherAudioUrl: teacherRecording(item.media),
            pictureUrl: wordPicture(item.media),
            ...this.wordState({
              seenAt: p?.seenAt ?? null,
              audioPlayedAt: p?.audioPlayedAt ?? null,
              verifiedAt: p?.verifiedAt ?? null,
              learnedAt: p?.learnedAt ?? null,
              checkAttempts: p?.checkAttempts,
            }),
          };
        }),
        activity: { questionCount },
        assessment: await this.assessmentState(tx, actor.userId, unitId),
      };
    });
  }

  /**
   * The unit's assessment, as it stands for one student.
   *
   * Every rule here is a setting: the mark to reach, how many tries, and which
   * try counts (SRS 17, 18, 19). Nothing is decided in this file.
   */
  /** A unit nothing is holding shut. */
  private openUnit(): UnitLock {
    return { locked: false, afterUnitId: null, afterUnitTitle: null };
  }

  /**
   * Whether the units of this course open one after another.
   *
   * Absent means on, which is how the section sequence reads its own setting:
   * a school that has never touched this gets the sequence the client asked
   * for, and turning it off is a deliberate act.
   */
  private async unitSequenceOn(unitId: string) {
    const enabled = await this.settings.resolve<boolean>(
      SETTING_KEYS.LEARNING_UNIT_SEQUENCE,
      this.scopes(unitId),
    );
    return enabled !== false;
  }

  /**
   * The unit she has to finish before this one, or nothing.
   *
   * Only published units that count towards the course take part. Welcome and
   * Grammar Review are revision material (client, 2026-08-31): they are open
   * throughout, and neither of them holds the next unit shut. A unit the
   * teacher has not published is not a step she can take, so it is not one
   * the sequence can ask her to take either.
   */
  private async unitBefore(tx: TenantClient, unitId: string) {
    const unit = await tx.unit.findFirst({
      where: { id: unitId, status: ContentStatus.PUBLISHED },
      select: { courseId: true, orderIndex: true, countsTowardCompletion: true },
    });

    if (!unit || !unit.countsTowardCompletion) return null;

    return tx.unit.findFirst({
      where: {
        courseId: unit.courseId,
        status: ContentStatus.PUBLISHED,
        countsTowardCompletion: true,
        orderIndex: { lt: unit.orderIndex },
      },
      orderBy: { orderIndex: 'desc' },
      select: { id: true, title: true },
    });
  }

  /**
   * Whether a unit counts as finished for the sequence.
   *
   * Every part that has something in it is done. A part the teacher has not
   * filled in is not work a girl can do, and holding the next unit shut on it
   * would be a dead end rather than a sequence — the same rule the sections
   * inside a unit already follow. This is why the sequence does not simply
   * read `isComplete`, which answers a different question: how much of the
   * unit, empty parts included, the course counts as done.
   */
  private unitDone(progress: UnitProgress) {
    // A test the teacher has marked optional is not a door. She may still sit
    // it, and her score still stands; it simply does not decide whether the
    // next unit opens.
    return [
      progress.vocabulary,
      progress.grammar,
      progress.activity,
      ...(progress.assessmentRequired ? [progress.assessment] : []),
    ].every((part) => part.empty || part.percent === 100);
  }

  /**
   * Whether a unit is open to her yet.
   *
   * Nothing new is recorded for this, and only the unit immediately before
   * this one is asked about: a girl who finished Unit 2 before the sequence
   * was turned on keeps Unit 3.
   */
  private async unitLock(
    tx: TenantClient,
    actor: CurrentUser,
    unitId: string,
  ): Promise<UnitLock> {
    if (!(await this.unitSequenceOn(unitId))) return this.openUnit();

    const before = await this.unitBefore(tx, unitId);
    if (!before) return this.openUnit();

    const progress = await this.progressWithin(tx, actor, before.id);
    return this.unitDone(progress)
      ? this.openUnit()
      : { locked: true, afterUnitId: before.id, afterUnitTitle: before.title };
  }

  /**
   * Refuses a unit she has not reached yet.
   *
   * The screen holds a locked unit shut, so this is the same rule asked of the
   * API directly: a unit she cannot open is a unit whose games, activity and
   * assessment she cannot start either.
   */
  private async assertUnitOpen(actor: CurrentUser, unitId: string) {
    const schoolId = this.schoolOf(actor);
    const lock = await this.prisma.forStudent(schoolId, actor.userId, (tx) =>
      this.unitLock(tx, actor, unitId),
    );

    if (lock.locked) {
      throw new ForbiddenException(
        `Finish ${lock.afterUnitTitle} first — the units open one after another.`,
      );
    }
  }

  /**
   * How much of the work that comes before a section she has actually done.
   *
   * A gate only bites where there is something to gate on. A component with
   * nothing published in it is not "incomplete" — there is nothing she could
   * do about it — so it counts as satisfied. Without that, a unit whose
   * vocabulary the teacher has not written yet would lock its grammar and its
   * assessment forever, which is a dead end rather than a sequence.
   *
   * Completion is read from recorded learning actions only. There is no path
   * here, and none in the API, by which a student marks a component done
   * herself.
   */
  private async sequentialLocks(
    tx: TenantClient,
    studentId: string,
    unitId: string,
  ): Promise<SequentialLocks> {
    const enabled = await this.settings.resolve<boolean>(
      SETTING_KEYS.LEARNING_SEQUENTIAL_UNLOCK,
      this.scopes(unitId),
    );

    if (enabled === false) {
      return { enabled: false, vocabularyDone: true, grammarDone: true };
    }

    const [vocabulary, sections] = await Promise.all([
      tx.vocabularyItem.findMany({
        where: { unitId, status: ContentStatus.PUBLISHED },
        select: { id: true },
      }),
      // Which sections count towards grammar is a property of the section
      // type, held as data, so the filter is asked of the database rather
      // than applied to everything it returns.
      tx.unitSection.findMany({
        where: {
          unitId,
          status: ContentStatus.PUBLISHED,
          type: { progressComponent: STUDENT_SECTION_COMPONENT },
        },
        select: { id: true },
      }),
    ]);

    const vocabIds = vocabulary.map((v) => v.id);
    const learned = vocabIds.length
      ? await tx.vocabularyProgress.count({
          where: { studentId, itemId: { in: vocabIds }, learnedAt: { not: null } },
        })
      : 0;

    const grammarIds = sections.map((s) => s.id);
    const viewed = grammarIds.length
      ? await tx.sectionProgress.count({ where: { studentId, sectionId: { in: grammarIds } } })
      : 0;

    return this.locksOf(true, {
      vocabTotal: vocabIds.length,
      vocabLearned: learned,
      grammarTotal: grammarIds.length,
      grammarViewed: viewed,
    });
  }

  /**
   * The same two gates, from rows already counted.
   *
   * Which is the point of its being here: the screens that gather a whole
   * course at once reach this with counts in hand, the screens that want one
   * unit reach it after the two small queries above, and neither can drift
   * from the other because the rule itself is written once.
   */
  private locksOf(
    enabled: boolean,
    counts: { vocabTotal: number; vocabLearned: number; grammarTotal: number; grammarViewed: number },
  ): SequentialLocks {
    if (!enabled) return { enabled: false, vocabularyDone: true, grammarDone: true };

    return {
      enabled: true,
      vocabularyDone: counts.vocabTotal === 0 || counts.vocabLearned >= counts.vocabTotal,
      grammarDone: counts.grammarTotal === 0 || counts.grammarViewed >= counts.grammarTotal,
    };
  }

  /** The gates for a unit whose rows have already been gathered. */
  private async locksFrom(unitId: string, facts: UnitFacts): Promise<SequentialLocks> {
    const enabled = await this.settings.resolve<boolean>(
      SETTING_KEYS.LEARNING_SEQUENTIAL_UNLOCK,
      this.scopes(unitId),
    );

    return this.locksOf(enabled !== false, facts);
  }

  /**
   * Which questions a unit's assessment draws from.
   *
   * A teacher may curate a pool by moving questions to the assessment; where
   * she has, that pool *is* the assessment and nothing else is used. Where she
   * has not, the assessment draws from the unit's own approved activity
   * questions — so a unit has an assessment as soon as its questions are
   * approved, and nobody has to move forty questions by hand to get one.
   *
   * The alternative was to make `purpose` non-exclusive, which would have
   * changed what "activity" means for progress, for the CMS and for every
   * attempt already recorded. This changes only where the assessment looks.
   *
   * Either way the questions are from this unit alone, published, and settled:
   * one still waiting on a teacher's answer is never asked.
   */
  /**
   * Which questions this unit's test draws from.
   *
   * The rule lives in `questions/assessment-pool` because the teacher's
   * preview has to answer exactly the same question; see the note there.
   */
  private async assessmentPool(tx: TenantClient, unitId: string) {
    return assessmentPool(tx, unitId);
  }

  private async assessmentState(
    tx: TenantClient,
    studentId: string,
    unitId: string,
    known?: SequentialLocks,
  ): Promise<AssessmentState> {
    const locks = known ?? (await this.sequentialLocks(tx, studentId, unitId));

    const pool = await this.assessmentPool(tx, unitId);

    const attempts = await tx.activityAttempt.findMany({
      where: {
        studentId,
        unitId,
        purpose: QuestionPurpose.ASSESSMENT,
        status: AttemptStatus.SUBMITTED,
      },
      orderBy: { submittedAt: 'asc' },
      select: { scorePercent: true, passed: true },
    });

    return this.assessmentOf(unitId, pool.count, attempts, locks);
  }

  /** The same, for a unit whose rows have already been gathered. */
  private async assessmentFrom(
    unitId: string,
    facts: UnitFacts,
    locks: SequentialLocks,
  ): Promise<AssessmentState> {
    // The pool's rule, obeyed rather than restated: a unit with test
    // questions of its own is tested on those, and one with none falls back
    // to the practice questions a teacher has settled. See assessment-pool.ts.
    const count = facts.settledAssessment > 0 ? facts.settledAssessment : facts.settledActivity;

    return this.assessmentOf(unitId, count, facts.assessmentAttempts, locks);
  }

  /** How the test stands, from the pool's size and her attempts at it. */
  private async assessmentOf(
    unitId: string,
    available: number,
    attempts: { scorePercent: number | null; passed: boolean | null }[],
    locks: SequentialLocks,
  ): Promise<AssessmentState> {
    const [passMark, savedAttempts, openUntil, resultPolicy] = await Promise.all([
      this.settings.resolve<number>(SETTING_KEYS.ASSESSMENT_PASSING_SCORE, this.scopes(unitId)),
      this.settings.resolve<number | null>(
        SETTING_KEYS.ASSESSMENT_MAX_ATTEMPTS,
        this.scopes(unitId),
      ),
      this.settings.resolve<string | null>(
        SETTING_KEYS.ASSESSMENT_ATTEMPTS_OPEN_UNTIL,
        this.scopes(unitId),
      ),
      this.settings.resolve<string>(SETTING_KEYS.ASSESSMENT_RESULT_POLICY, this.scopes(unitId)),
    ]);

    // The limit and the opening are one question, asked in one place.
    const allowed = attemptLimit(savedAttempts, openUntil);
    const maxAttempts = allowed.limit;

    const passMarkPercent = passMark ?? 100;

    // What an attempt will actually ask: the configured number, or the whole
    // pool where it holds fewer. Reporting the pool size instead would promise
    // a student more questions than she is going to see.
    const asked = await this.settings.resolve<number>(
      SETTING_KEYS.ASSESSMENT_QUESTION_COUNT,
      this.scopes(unitId),
    );
    const questionCount = Math.min(available, asked ?? available);

    const scores = attempts
      .map((a) => a.scorePercent)
      .filter((score): score is number => typeof score === 'number');

    const bestScorePercent = scores.length
      ? resultPolicy === 'latest'
        ? scores[scores.length - 1]
        : Math.max(...scores)
      : null;

    // Read from what was recorded at the time, not by re-testing today's mark
    // against an old score: the mark she had to reach was frozen with it.
    const passed = attempts.some((a) => a.passed === true);

    const attemptsUsed = attempts.length;
    const attemptsLeft =
      typeof maxAttempts === 'number' ? Math.max(0, maxAttempts - attemptsUsed) : null;

    // Order matters. What she cannot change comes first — there is no
    // assessment, or she has already passed, or she has no tries left — and
    // only then the work she still has to do to reach it.
    const blockedBecause: AssessmentState['blockedBecause'] =
      questionCount === 0
        ? 'no_questions'
        : passed
          ? 'already_passed'
          : attemptsLeft === 0
            ? 'no_attempts_left'
            : !locks.vocabularyDone
              ? 'vocabulary_incomplete'
              : !locks.grammarDone
                ? 'grammar_incomplete'
                : null;

    return {
      questionCount,
      passMarkPercent,
      maxAttempts: typeof maxAttempts === 'number' ? maxAttempts : null,
      // Her teacher's standing rule, and when the opening that suspends it
      // ends, so a screen can say which of the two she is living under.
      savedMaxAttempts: allowed.saved,
      attemptsOpenUntil: allowed.openUntil ? allowed.openUntil.toISOString() : null,
      attemptsUsed,
      attemptsLeft,
      bestScorePercent,
      passed,
      canStart: blockedBecause === null,
      blockedBecause,
    };
  }

  // --- Vocabulary ----------------------------------------------------------

  /**
   * Records that a word was shown, or that its pronunciation was played.
   *
   * A word is learned only when the configured rule is satisfied. The default
   * confirmed for this client is that she must both see it and hear it
   * (SRS 22), which is why the two are recorded separately.
   */
  async markVocabulary(
    actor: CurrentUser,
    itemId: string,
    event: 'seen' | 'audio',
    audioSource?: AudioSource,
  ) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    const rule = await this.settings.resolve<string>(
      SETTING_KEYS.VOCABULARY_COMPLETION_RULE,
    );

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      // Published only: progress cannot be recorded against a draft word.
      const item = await tx.vocabularyItem.findFirst({
        where: { id: itemId, status: ContentStatus.PUBLISHED },
        // Only what the audio check reads. Loading the file to ask whether one
        // exists costs a megabyte per recorded word.
        include: { media: { select: MEDIA_WITHOUT_BYTES } },
      });

      if (!item) throw new NotFoundException('Word not found.');

      if (event === 'audio') {
        // She may not claim to have heard a word; the screen reports what it
        // played, after it finished playing (client, 2026-08-31). The server
        // can check one of the two claims outright — a teacher's recording
        // that does not exist cannot have been played — and refuses the
        // request outright when neither way of hearing the word is available.
        const recording = teacherRecording(item.media);

        if (audioSource === AudioSource.TEACHER_AUDIO && !recording) {
          throw new BadRequestException('There is no recording of this word to play.');
        }

        if (!audioSource) {
          throw new BadRequestException('Play the word before marking it heard.');
        }
      }

      const now = new Date();
      const existing = await tx.vocabularyProgress.findFirst({
        where: { studentId: actor.userId, itemId },
      });

      const seenAt = event === 'seen' ? (existing?.seenAt ?? now) : (existing?.seenAt ?? null);
      const audioPlayedAt =
        event === 'audio' ? (existing?.audioPlayedAt ?? now) : (existing?.audioPlayedAt ?? null);

      const satisfied = this.isLearned(rule, seenAt, audioPlayedAt, existing?.verifiedAt ?? null);
      // Never re-dated: the first time she finished it is when she finished it.
      const learnedAt = existing?.learnedAt ?? (satisfied ? now : null);

      const saved = existing
        ? await tx.vocabularyProgress.update({
            where: { id: existing.id },
            data: { seenAt, audioPlayedAt, learnedAt },
          })
        : await tx.vocabularyProgress.create({
            data: { studentId: actor.userId, itemId, seenAt, audioPlayedAt, learnedAt },
          });

      // The answer carries what the screen would otherwise go and ask for.
      //
      // Her screen reloaded the whole unit and its progress after every tap —
      // every word she read, every word she played — which is three requests
      // where one would do, and the heaviest of the three fetched all
      // thirty-six words, their pictures and their recordings to show that
      // one of them had changed. Over a unit that is hundreds of requests a
      // girl, and twenty girls doing it together is what the server could not
      // answer (client, 2026-12-23).
      //
      // Nothing here is new work: the word's own state is read from the row
      // just written, and the progress is the same call her screen made a
      // moment later anyway.
      return {
        word: { id: itemId, ...this.wordState(saved) },
        progress: await this.progressWithin(tx, actor, item.unitId),
      };
    });
  }

  /**
   * What a girl's screen shows about one word.
   *
   * Written once because two places say it: the unit she opens, and the
   * answer to a tap on a word inside it. Those two disagreeing would show her
   * a word that is finished in one reading and unfinished in the other.
   */
  private wordState(p: {
    seenAt: Date | null;
    audioPlayedAt: Date | null;
    verifiedAt: Date | null;
    learnedAt: Date | null;
    checkAttempts?: number;
  }) {
    return {
      seen: Boolean(p.seenAt),
      audioPlayed: Boolean(p.audioPlayedAt),
      checked: Boolean(p.verifiedAt),
      learned: Boolean(p.learnedAt),
      // The check only opens once she has read and heard the word.
      checkReady: Boolean(p.seenAt && p.audioPlayedAt && !p.verifiedAt),
      checkAttempts: p.checkAttempts ?? 0,
    };
  }

  /**
   * Applies the configured completion rule.
   *
   * The rule confirmed for this client is `seen_and_audio_played`. It is read
   * from the settings store rather than assumed, and an unrecognised value is
   * treated as the strictest reading rather than silently letting a word count
   * as learned.
   */
  private isLearned(
    rule: string | undefined,
    seenAt: Date | null,
    audioPlayedAt: Date | null,
    verifiedAt: Date | null,
  ): boolean {
    if (rule === 'seen_only') return Boolean(seenAt);
    if (rule === 'seen_and_audio_played') return Boolean(seenAt && audioPlayedAt);
    // The confirmed rule, and the strictest reading of anything unrecognised:
    // she has seen it, heard it, and answered a check on it.
    return Boolean(seenAt && audioPlayedAt && verifiedAt);
  }

  /**
   * The check for one word.
   *
   * Built from what the teacher entered and nothing else: the word, her Arabic
   * meaning for it, and other words' meanings from the same unit as the wrong
   * choices. Where a unit does not hold enough real material to ask fairly,
   * this says so instead of inventing a question (client, 2026-08-30).
   */
  async getVocabularyCheck(actor: CurrentUser, itemId: string) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const item = await tx.vocabularyItem.findFirst({
        where: { id: itemId, status: ContentStatus.PUBLISHED },
      });
      if (!item) throw new NotFoundException('Word not found.');

      const progress = await tx.vocabularyProgress.findFirst({
        where: { studentId: actor.userId, itemId },
      });

      // The check is the last step, not the first: it is asked once she has
      // actually read and heard the word.
      if (!progress?.seenAt || !progress?.audioPlayedAt) {
        throw new BadRequestException('Read and listen to the word first.');
      }

      const others = await tx.vocabularyItem.findMany({
        where: {
          unitId: item.unitId,
          status: ContentStatus.PUBLISHED,
          id: { not: itemId },
        },
      });

      const { check, refusedBecause } = buildCheck(
        item as CheckableWord,
        others as CheckableWord[],
        `${actor.userId}:${itemId}:${progress.checkAttempts}`,
      );

      if (!check) {
        return {
          available: false as const,
          reason: explainRefusal(refusedBecause!),
          itemId,
          wordEn: item.wordEn,
        };
      }

      return { available: true as const, ...check };
    });
  }

  /**
   * Marks her answer to the check.
   *
   * A wrong answer costs nothing but the attempt: she can look at the word
   * again and try once more. Only a right one completes the word.
   */
  async answerVocabularyCheck(actor: CurrentUser, itemId: string, answer: string) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    const rule = await this.settings.resolve<string>(
      SETTING_KEYS.VOCABULARY_COMPLETION_RULE,
    );

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const item = await tx.vocabularyItem.findFirst({
        where: { id: itemId, status: ContentStatus.PUBLISHED },
      });
      if (!item) throw new NotFoundException('Word not found.');

      const existing = await tx.vocabularyProgress.findFirst({
        where: { studentId: actor.userId, itemId },
      });

      if (!existing?.seenAt || !existing?.audioPlayedAt) {
        throw new BadRequestException('Read and listen to the word first.');
      }

      const correct = isCorrectAnswer(item as CheckableWord, answer);
      const now = new Date();
      // Never re-dated: the first time she got it right is when she got it right.
      const verifiedAt = existing.verifiedAt ?? (correct ? now : null);

      const satisfied = this.isLearned(rule, existing.seenAt, existing.audioPlayedAt, verifiedAt);
      const learnedAt = existing.learnedAt ?? (satisfied ? now : null);

      const updated = await tx.vocabularyProgress.update({
        where: { id: existing.id },
        data: {
          verifiedAt,
          learnedAt,
          checkAttempts: { increment: 1 },
        },
      });

      return {
        correct,
        learned: Boolean(updated.learnedAt),
        attempts: updated.checkAttempts,
        // As above: her screen asked for these a moment later anyway, so they
        // ride back with the verdict rather than costing two more requests.
        word: { id: itemId, ...this.wordState(updated) },
        progress: await this.progressWithin(tx, actor, item.unitId),
      };
    });
  }

  // --- Teaching sections ---------------------------------------------------

  /** Records that she has read a grammar, reading or writing section. */
  async markSectionViewed(actor: CurrentUser, sectionId: string) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const section = await tx.unitSection.findFirst({
        where: {
          id: sectionId,
          status: ContentStatus.PUBLISHED,
          type: { progressComponent: STUDENT_SECTION_COMPONENT },
        },
      });

      if (!section) throw new NotFoundException('Section not found.');

      // Grammar waits for the words (client, 2026-08-31). Enforced here, not
      // only on the screen: this is the call that records grammar as read, so
      // refusing it is what stops a student reaching grammar by typing an
      // address or calling the API directly.
      const locks = await this.sequentialLocks(tx, actor.userId, section.unitId);
      if (locks.enabled && !locks.vocabularyDone) {
        throw new BadRequestException(
          'Finish learning the words in this unit before you start the grammar.',
        );
      }

      const existing = await tx.sectionProgress.findFirst({
        where: { studentId: actor.userId, sectionId },
      });

      if (!existing) {
        await tx.sectionProgress.create({
          data: { studentId: actor.userId, sectionId },
        });
      }

      // As with a word: the screen asked for the unit's progress immediately
      // after this, so it rides back with the answer instead.
      return {
        section: { id: sectionId, viewed: true },
        progress: await this.progressWithin(tx, actor, section.unitId),
      };
    });
  }

  // --- Activity ------------------------------------------------------------

  /**
   * Starts an activity or an assessment, or hands back the one already open.
   *
   * One method for both. They draw from different pools of questions and obey
   * different rules about retries, and everything else — the shuffle, the
   * freezing, the marking, the review afterwards — is the same, so writing a
   * second copy would only give the two a way to drift apart.
   *
   * The questions are frozen into the attempt as they stand right now. That is
   * the whole point: from here on she is answering the questions she was
   * given, and a teacher correcting one afterwards does not change the paper
   * in front of her, nor any result already recorded.
   */
  async startActivity(
    actor: CurrentUser,
    unitId: string,
    purpose: QuestionPurpose = QuestionPurpose.ACTIVITY,
  ) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);
    const isAssessment = purpose === QuestionPurpose.ASSESSMENT;

    // The screen holds a unit she has not reached shut; this is the same rule
    // asked of the API directly.
    await this.assertUnitOpen(actor, unitId);

    const [shuffleQuestions, shuffleOptions, savedAttempts, openUntil] = await Promise.all([
      this.settings.resolve<boolean>(
        SETTING_KEYS.RANDOMIZATION_SHUFFLE_QUESTIONS,
        this.scopes(unitId),
      ),
      this.settings.resolve<boolean>(
        SETTING_KEYS.RANDOMIZATION_SHUFFLE_OPTIONS,
        this.scopes(unitId),
      ),
      this.settings.resolve<number | null>(
        isAssessment ? SETTING_KEYS.ASSESSMENT_MAX_ATTEMPTS : SETTING_KEYS.ACTIVITY_MAX_ATTEMPTS,
        this.scopes(unitId),
      ),
      isAssessment
        ? this.settings.resolve<string | null>(
            SETTING_KEYS.ASSESSMENT_ATTEMPTS_OPEN_UNTIL,
            this.scopes(unitId),
          )
        : null,
    ]);

    // Through the same rule the state screen used, so a girl is never told
    // she has a try and then refused it at the door. An opening is for the
    // test only: a practice activity has its own limit and no opening.
    const maxAttempts = attemptLimit(savedAttempts, openUntil).limit;

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const unit = await tx.unit.findFirst({
        where: { id: unitId, status: ContentStatus.PUBLISHED },
      });
      if (!unit) throw new NotFoundException('Unit not found.');

      // An attempt she has not finished is resumed, not replaced, so closing
      // the page does not lose her work or reshuffle the questions.
      const open = await tx.activityAttempt.findFirst({
        where: { studentId: actor.userId, unitId, purpose, status: AttemptStatus.IN_PROGRESS },
        include: { answers: { orderBy: { orderIndex: 'asc' } } },
      });

      if (open) return this.asStudentAttempt(open);

      if (isAssessment) {
        // A pass is the end of it. Letting her sit it again could only lower a
        // result she has already earned, or waste a try she does not need.
        const state = await this.assessmentState(tx, actor.userId, unitId);

        if (state.blockedBecause === 'already_passed') {
          throw new BadRequestException('You have already passed this assessment.');
        }
        if (state.blockedBecause === 'no_attempts_left') {
          throw new BadRequestException('You have used all your tries for this assessment.');
        }
        // The same gate the screen shows, enforced here as well. A student who
        // types the address of the assessment, or calls the API directly, is
        // refused for exactly the reason the locked tab gives her.
        if (state.blockedBecause === 'vocabulary_incomplete') {
          throw new BadRequestException(
            'Finish learning the words in this unit before you try the assessment.',
          );
        }
        if (state.blockedBecause === 'grammar_incomplete') {
          throw new BadRequestException(
            'Read the grammar for this unit before you try the assessment.',
          );
        }
      } else if (typeof maxAttempts === 'number') {
        // Activities are unlimited for this client (SRS 9), which the settings
        // store expresses as null. A number is honoured if one is ever set.
        const taken = await tx.activityAttempt.count({
          where: { studentId: actor.userId, unitId, purpose, status: AttemptStatus.SUBMITTED },
        });

        if (taken >= maxAttempts) {
          throw new BadRequestException('You have used all your tries for this activity.');
        }
      }

      // An assessment draws from its unit's pool (see `assessmentPool`); an
      // activity asks everything it has.
      const pool = isAssessment
        ? (await this.assessmentPool(tx, unitId)).where
        : { unitId, purpose, status: ContentStatus.PUBLISHED };

      const questions = await tx.question.findMany({
        where: pool,
        orderBy: { orderIndex: 'asc' },
        include: {
          media: {
            orderBy: { orderIndex: 'asc' },
            select: { id: true, url: true, altText: true },
          },
        },
      });

      if (questions.length === 0) {
        throw new BadRequestException(
          isAssessment ? 'This unit has no assessment yet.' : 'This unit has no activity yet.',
        );
      }

      const seed = `${actor.userId}:${unitId}:${Date.now()}`;

      const stored: StoredQuestion[] = questions.map((q) => ({
        id: q.id,
        typeKey: q.typeKey,
        prompt: q.prompt,
        payload: q.payload,
        answerKey: q.answerKey,
        points: q.points,
      }));

      // The engine decides the order and what the student may see. Presenting
      // first and snapshotting from that keeps the frozen copy and the shown
      // copy in step.
      const shown = this.engine.present(stored, {
        seed,
        shuffleQuestions: shuffleQuestions ?? true,
        shuffleOptions: shuffleOptions ?? true,
      });

      // An assessment asks a set number of questions, taken off the front of
      // the shuffled pool — so each attempt is a fresh draw, and no question
      // can appear twice in the same one. An activity asks all of its own.
      const asked = isAssessment
        ? await this.settings.resolve<number>(
            SETTING_KEYS.ASSESSMENT_QUESTION_COUNT,
            this.scopes(unitId),
          )
        : null;
      const presented = typeof asked === 'number' ? shown.slice(0, asked) : shown;

      const byId = new Map(stored.map((q) => [q.id, q]));
      const mediaById = new Map(questions.map((q) => [q.id, q.media]));
      const capturedAt = new Date().toISOString();

      const attempt = await tx.activityAttempt.create({
        data: {
          studentId: actor.userId,
          unitId,
          purpose,
          seed,
          status: AttemptStatus.IN_PROGRESS,
        },
      });

      for (const [index, shown] of presented.entries()) {
        const source = byId.get(shown.id);
        if (!source) continue;

        const snapshot: QuestionSnapshot = {
          questionId: source.id,
          typeKey: source.typeKey,
          prompt: shown.prompt,
          // The payload as SHOWN, options in the order she saw them, so a
          // review of the attempt later reproduces her screen exactly.
          payload: shown.payload,
          answerKey: source.answerKey as Record<string, unknown>,
          points: source.points,
          media: mediaById.get(source.id) ?? [],
          capturedAt,
        };

        await tx.attemptAnswer.create({
          data: {
            attemptId: attempt.id,
            questionId: source.id,
            orderIndex: index,
            snapshot: snapshot as never,
          },
        });
      }

      const full = await tx.activityAttempt.findUnique({
        where: { id: attempt.id },
        include: { answers: { orderBy: { orderIndex: 'asc' } } },
      });

      return this.asStudentAttempt(full!);
    });
  }

  /**
   * Marks an attempt from its own frozen questions.
   *
   * Nothing here reads the live question table. That is what makes an old
   * result stable while the curriculum behind it is being corrected.
   *
   * For an assessment the pass mark is written into the attempt beside the
   * score, for the same reason: lowering the mark next term must not turn a
   * fail already recorded into a pass.
   */
  async submitActivity(
    actor: CurrentUser,
    attemptId: string,
    responses: Record<string, unknown>,
  ) {
    this.assertStudent(actor);
    const schoolId = this.schoolOf(actor);

    return this.prisma.forStudent(schoolId, actor.userId, async (tx) => {
      const attempt = await tx.activityAttempt.findFirst({
        where: { id: attemptId, studentId: actor.userId },
        include: { answers: { orderBy: { orderIndex: 'asc' } } },
      });

      if (!attempt) throw new NotFoundException('Attempt not found.');

      if (attempt.status === AttemptStatus.SUBMITTED) {
        throw new BadRequestException('You have already finished this activity.');
      }

      let correctCount = 0;
      let pointsAwarded = 0;
      let pointsAvailable = 0;

      for (const answer of attempt.answers) {
        const snapshot = answer.snapshot as unknown as QuestionSnapshot;
        const response = responses[answer.id];

        const graded = this.engine.grade(
          {
            id: snapshot.questionId,
            typeKey: snapshot.typeKey,
            prompt: snapshot.prompt,
            payload: snapshot.payload,
            answerKey: snapshot.answerKey,
            points: snapshot.points,
          },
          response,
        );

        pointsAvailable += snapshot.points;
        pointsAwarded += graded.pointsAwarded;
        if (graded.isCorrect) correctCount += 1;

        await tx.attemptAnswer.update({
          where: { id: answer.id },
          data: {
            response: (response ?? null) as never,
            isCorrect: graded.isCorrect,
            pointsAwarded: graded.pointsAwarded,
          },
        });
      }

      const incorrectCount = attempt.answers.length - correctCount;
      const scorePercent =
        pointsAvailable === 0 ? 0 : Math.round((pointsAwarded / pointsAvailable) * 100);

      // Only an assessment has a pass mark. An activity is practice: it has a
      // score, and no line to be the wrong side of.
      const passMarkPercent =
        attempt.purpose === QuestionPurpose.ASSESSMENT
          ? ((await this.settings.resolve<number>(
              SETTING_KEYS.ASSESSMENT_PASSING_SCORE,
              this.scopes(attempt.unitId),
            )) ?? 100)
          : null;

      await tx.activityAttempt.update({
        where: { id: attempt.id },
        data: {
          status: AttemptStatus.SUBMITTED,
          submittedAt: new Date(),
          correctCount,
          incorrectCount,
          pointsAwarded,
          pointsAvailable,
          scorePercent,
          passMarkPercent,
          passed: passMarkPercent === null ? null : scorePercent >= passMarkPercent,
        },
      });

      const finished = await tx.activityAttempt.findUnique({
        where: { id: attempt.id },
        include: { answers: { orderBy: { orderIndex: 'asc' } } },
      });

      return this.asReviewedAttempt(finished!);
    });
  }

  /**
   * Her past tries at one unit.
   *
   * Retries are unlimited, so this is a list rather than a single result. It
   * is also how she reaches a finished attempt again: the questions in it are
   * the ones she was given, not the ones the unit holds today.
   */
  async listAttempts(
    actor: CurrentUser,
    unitId: string,
    purpose: QuestionPurpose = QuestionPurpose.ACTIVITY,
  ) {
    this.assertStudent(actor);

    return this.prisma.forStudent(this.schoolOf(actor), actor.userId, async (tx) => {
      const attempts = await tx.activityAttempt.findMany({
        where: { studentId: actor.userId, unitId, purpose, status: AttemptStatus.SUBMITTED },
        orderBy: { submittedAt: 'desc' },
        select: {
          id: true,
          purpose: true,
          submittedAt: true,
          correctCount: true,
          incorrectCount: true,
          pointsAwarded: true,
          pointsAvailable: true,
          scorePercent: true,
          passMarkPercent: true,
          passed: true,
        },
      });

      return attempts;
    });
  }

  /** A finished attempt, with what was right and what the answer was. */
  async getAttempt(actor: CurrentUser, attemptId: string) {
    this.assertStudent(actor);

    return this.prisma.forStudent(this.schoolOf(actor), actor.userId, async (tx) => {
      const attempt = await tx.activityAttempt.findFirst({
        where: { id: attemptId, studentId: actor.userId },
        include: { answers: { orderBy: { orderIndex: 'asc' } } },
      });

      if (!attempt) throw new NotFoundException('Attempt not found.');

      return attempt.status === AttemptStatus.SUBMITTED
        ? this.asReviewedAttempt(attempt)
        : this.asStudentAttempt(attempt);
    });
  }

  // --- Progress ------------------------------------------------------------

  /**
   * How far she has got with one unit.
   *
   * Weights come from `progress.weights`: an equal quarter each for words,
   * grammar, activities and the assessment (SRS 21). A component the settings
   * weight that this platform does not produce is named in `notCounted` and
   * left out of the total, rather than counted as zero — which would make a
   * finished unit look unfinished — or as complete, which would be a lie.
   *
   * Games are not part of this calculation at all. Nothing in this method
   * reads a game, which is the SRS 13.1 rule (`games.affects_progress` false)
   * expressed as an absence rather than a condition that could be flipped.
   */
  async unitProgress(actor: CurrentUser, unitId: string): Promise<UnitProgress> {
    const schoolId = this.schoolOf(actor);

    return this.prisma.forStudent(schoolId, actor.userId, (tx) => this.progressWithin(tx, actor, unitId));
  }

  /**
   * The same calculation, inside a transaction the caller already has open.
   *
   * The teacher's class view needs this for every student across every unit.
   * Opening a transaction per unit per student ran them all at once and
   * exhausted the connection pool — eighteen units was enough to turn her main
   * screen into a 500. One transaction per student is what she gets now.
   */
  async progressWithin(
    tx: TenantClient,
    actor: CurrentUser,
    unitId: string,
  ): Promise<UnitProgress> {
    const facts = await this.gatherProgress(tx, actor.userId, [unitId]);
    return this.progressFrom(unitId, facts.get(unitId) ?? emptyFacts());
  }

  /**
   * The same, for every unit at once.
   *
   * A girl's home screen and her teacher's class screen both want this for a
   * whole course, and both used to ask unit by unit: around fourteen queries
   * each, so five units cost seventy and a class of twenty cost fourteen
   * hundred for one screen. The questions do not need asking one unit at a
   * time — every one of them is the same question with a different unit in it
   * — so they are asked once for all of them and sorted out here. Seven
   * queries, whatever the course's length.
   *
   * Nothing about the answer changes: the counting below is the counting that
   * was always done, reading the same rows.
   */
  async progressForUnits(
    tx: TenantClient,
    actor: CurrentUser,
    unitIds: string[],
  ): Promise<Map<string, UnitProgress>> {
    const facts = await this.gatherProgress(tx, actor.userId, unitIds);

    const out = new Map<string, UnitProgress>();
    for (const unitId of unitIds) {
      out.set(unitId, await this.progressFrom(unitId, facts.get(unitId) ?? emptyFacts()));
    }
    return out;
  }

  /**
   * Everything the progress of these units is worked out from, in seven
   * queries however many units are asked for.
   *
   * Each query is the per-unit one with `in` where it had a single id, and
   * the rows are put back under the unit they belong to here. The two that
   * are about the girl rather than the unit — which words she has learned,
   * which sections she has opened — are asked across every id at once and
   * matched back the same way.
   */
  private async gatherProgress(
    tx: TenantClient,
    studentId: string,
    unitIds: string[],
  ): Promise<Map<string, UnitFacts>> {
    const facts = new Map<string, UnitFacts>();
    if (unitIds.length === 0) return facts;

    const [units, vocabulary, sections, questions, attempts] = await Promise.all([
      tx.unit.findMany({
        where: { id: { in: unitIds } },
        select: { id: true, countsTowardCompletion: true },
      }),
      tx.vocabularyItem.findMany({
        where: { unitId: { in: unitIds }, status: ContentStatus.PUBLISHED },
        select: { id: true, unitId: true },
      }),
      tx.unitSection.findMany({
        where: { unitId: { in: unitIds }, status: ContentStatus.PUBLISHED },
        select: { id: true, unitId: true, type: { select: { progressComponent: true } } },
      }),
      // Published questions of both purposes, with the flag that decides
      // whether a test may draw on them. Counting in three different ways
      // here is what lets one query stand in for the activity's count and
      // both halves of the assessment pool; see assessment-pool.ts for the
      // rule, which this does not restate but obeys.
      tx.question.findMany({
        where: { unitId: { in: unitIds }, status: ContentStatus.PUBLISHED },
        select: { unitId: true, purpose: true, needsReview: true },
      }),
      // Both purposes in one ask, in the order they were submitted. The
      // activity's own query never ordered these, and the "latest attempt"
      // result policy reads the last of them — so this makes an answer that
      // was at the database's discretion the one the policy actually names.
      tx.activityAttempt.findMany({
        where: {
          studentId,
          unitId: { in: unitIds },
          status: AttemptStatus.SUBMITTED,
          purpose: { in: [QuestionPurpose.ACTIVITY, QuestionPurpose.ASSESSMENT] },
        },
        orderBy: { submittedAt: 'asc' },
        select: { unitId: true, purpose: true, scorePercent: true, passed: true },
      }),
    ]);

    const vocabIds = vocabulary.map((v) => v.id);
    const grammarIds = sections
      .filter((s) => s.type.progressComponent === STUDENT_SECTION_COMPONENT)
      .map((s) => s.id);

    const [learned, viewed] = await Promise.all([
      vocabIds.length
        ? tx.vocabularyProgress.findMany({
            where: { studentId, itemId: { in: vocabIds }, learnedAt: { not: null } },
            select: { itemId: true },
          })
        : Promise.resolve([] as { itemId: string }[]),
      grammarIds.length
        ? tx.sectionProgress.findMany({
            where: { studentId, sectionId: { in: grammarIds } },
            select: { sectionId: true },
          })
        : Promise.resolve([] as { sectionId: string }[]),
    ]);

    const learnedIds = new Set(learned.map((row) => row.itemId));
    const viewedIds = new Set(viewed.map((row) => row.sectionId));

    for (const unitId of unitIds) facts.set(unitId, emptyFacts());

    const at = (unitId: string): UnitFacts | undefined => facts.get(unitId);

    for (const unit of units) {
      const f = at(unit.id);
      if (f) f.countsTowardCompletion = unit.countsTowardCompletion;
    }

    for (const item of vocabulary) {
      const f = at(item.unitId);
      if (!f) continue;
      f.vocabTotal += 1;
      if (learnedIds.has(item.id)) f.vocabLearned += 1;
    }

    for (const section of sections) {
      if (section.type.progressComponent !== STUDENT_SECTION_COMPONENT) continue;
      const f = at(section.unitId);
      if (!f) continue;
      f.grammarTotal += 1;
      if (viewedIds.has(section.id)) f.grammarViewed += 1;
    }

    for (const question of questions) {
      const f = at(question.unitId);
      if (!f) continue;
      if (question.purpose === QuestionPurpose.ACTIVITY) {
        f.activityQuestions += 1;
        if (!question.needsReview) f.settledActivity += 1;
      } else if (question.purpose === QuestionPurpose.ASSESSMENT && !question.needsReview) {
        f.settledAssessment += 1;
      }
    }

    for (const attempt of attempts) {
      const f = at(attempt.unitId);
      if (!f) continue;
      if (attempt.purpose === QuestionPurpose.ACTIVITY) {
        f.activityAttempts.push({ scorePercent: attempt.scorePercent });
      } else {
        f.assessmentAttempts.push({
          scorePercent: attempt.scorePercent,
          passed: attempt.passed,
        });
      }
    }

    return facts;
  }

  /** The progress of one unit, from rows already in hand. */
  private async progressFrom(unitId: string, facts: UnitFacts): Promise<UnitProgress> {
    const [weights, resultPolicy, emptyCountsAsComplete, required] = await Promise.all([
      this.settings.resolve<ProgressWeights>(SETTING_KEYS.PROGRESS_WEIGHTS, this.scopes(unitId)),
      this.settings.resolve<string>(SETTING_KEYS.ASSESSMENT_RESULT_POLICY, this.scopes(unitId)),
      this.settings.resolve<boolean>(
        SETTING_KEYS.PROGRESS_EMPTY_COUNTS_AS_COMPLETE,
        this.scopes(unitId),
      ),
      this.settings.resolve<boolean>(SETTING_KEYS.ASSESSMENT_REQUIRED, this.scopes(unitId)),
    ]);

    // Only an explicit no makes the test optional. Anything else -- no row at
    // all, a value nobody recognises -- leaves the unit as it has always been.
    const assessmentRequired = required !== false;

    {
      // Worked out once here and handed to the assessment, rather than let it
      // count the same rows again: this runs per student per unit on the
      // teacher's class screen, where the extra queries were what exhausted
      // the connection pool once already.
      const locks = await this.locksFrom(unitId, facts);
      const assessment = await this.assessmentFrom(unitId, facts, locks);

      const attempts = facts.activityAttempts;
      const scores = attempts
        .map((a) => a.scorePercent)
        .filter((s): s is number => typeof s === 'number');

      // "highest" is what this client confirmed (SRS 19). The alternative the
      // SRS names is the latest attempt.
      const bestScorePercent = scores.length
        ? resultPolicy === 'latest'
          ? scores[scores.length - 1]
          : Math.max(...scores)
        : null;

      const emptyIsDone = emptyCountsAsComplete === true;

      const vocabProgress = this.component(facts.vocabTotal, facts.vocabLearned, emptyIsDone);
      const grammarProgress = this.component(facts.grammarTotal, facts.grammarViewed, emptyIsDone);
      // An activity counts as done once she has finished it at least once.
      // Retries are unlimited and improve the score, not the completion.
      const activityProgress = this.component(
        facts.activityQuestions > 0 ? 1 : 0,
        bestScorePercent === null ? 0 : 1,
        emptyIsDone,
      );

      // The assessment is done when it has been passed, not when it has been
      // sat: a failed attempt is a try used, not a quarter of the unit earned.
      const assessmentProgress = this.component(
        assessment.questionCount > 0 ? 1 : 0,
        assessment.passed ? 1 : 0,
        emptyIsDone,
      );

      // An optional test is left out of the parts rather than weighted at
      // zero: the weights that remain are shared out again below, so a girl
      // who never sits it still reaches 100%, and the loop that names
      // unweighted parts reports the test as not counted without being told.
      const parts: { key: string; progress: ComponentProgress }[] = [
        { key: 'vocabulary', progress: vocabProgress },
        { key: 'grammar', progress: grammarProgress },
        { key: 'activity', progress: activityProgress },
        ...(assessmentRequired ? [{ key: 'assessment', progress: assessmentProgress }] : []),
      ];

      const notCounted: string[] = [];
      // Parts the teacher has not filled in yet. They hold the unit below
      // 100%, so they are named rather than showing an unexplained zero.
      const missingContent = parts.filter((p) => p.progress.empty).map((p) => p.key);
      let weighted = 0;
      let totalWeight = 0;

      for (const { key, progress } of parts) {
        const weight = weights?.[key] ?? 0;
        totalWeight += weight;
        weighted += (progress.percent / 100) * weight;
      }

      // Anything the settings weight that this phase does not produce is
      // reported rather than guessed at.
      for (const key of Object.keys(weights ?? {})) {
        if (!parts.some((p) => p.key === key)) notCounted.push(key);
      }

      const overallPercent = totalWeight === 0 ? 0 : Math.round((weighted / totalWeight) * 100);

      // Grammar waits for the words (client, 2026-08-31). The assessment's own
      // gate lives in `assessmentState`, so both come from the same reading of
      // what she has done.
      const grammarLock: SectionLock =
        locks.enabled && !locks.vocabularyDone
          ? { locked: true, reason: 'vocabulary_incomplete' }
          : { locked: false, reason: null };

      return {
        unitId,
        grammarLock,
        vocabulary: vocabProgress,
        grammar: grammarProgress,
        activity: activityProgress,
        assessment: assessmentProgress,
        bestScorePercent,
        attemptsTaken: attempts.length,
        assessmentState: assessment,
        assessmentRequired,
        // Welcome and Grammar Review are preliminary and revision material
        // (client, 2026-08-31). Her progress through them is still worked out
        // and shown; it simply does not count towards the course.
        countsTowardCompletion: facts.countsTowardCompletion,
        overallPercent,
        notCounted,
        missingContent,
        // Every part at 100%. With an empty part worth nothing, a unit whose
        // preparation is unfinished cannot be completed by a student — which
        // is the point: completion has to mean work she actually did.
        isComplete: parts.every((p) => p.progress.percent === 100),
      };
    }
  }

  /**
   * How far one part of a unit has got.
   *
   * A part with nothing in it is NOT finished. It used to count as complete —
   * "nothing left to do" — and that quietly handed out a quarter of the unit
   * for every part a teacher had not prepared yet: a published unit with no
   * words, no grammar, no activity and no assessment reported 100% and marked
   * itself complete for a student who had never opened it. Measured, not
   * argued: all sixteen combinations were read back from the API.
   *
   * `emptyIsDone` restores the old reading if a school ever wants it, through
   * `progress.empty_component_counts_as_complete` in the settings store.
   */
  private component(total: number, done: number, emptyIsDone = false): ComponentProgress {
    if (total === 0) {
      return { total: 0, done: 0, percent: emptyIsDone ? 100 : 0, empty: true };
    }
    return { total, done, percent: Math.round((done / total) * 100), empty: false };
  }

  // --- Shaping -------------------------------------------------------------

  /** An attempt in progress: the questions, with no answers in sight. */
  private asStudentAttempt(attempt: {
    id: string;
    unitId: string;
    purpose: QuestionPurpose;
    status: AttemptStatus;
    startedAt: Date;
    answers: { id: string; orderIndex: number; snapshot: unknown; response: unknown }[];
  }) {
    return {
      id: attempt.id,
      unitId: attempt.unitId,
      purpose: attempt.purpose,
      status: attempt.status,
      startedAt: attempt.startedAt,
      questions: attempt.answers.map((answer) => {
        const snapshot = answer.snapshot as QuestionSnapshot;
        return {
          answerId: answer.id,
          typeKey: snapshot.typeKey,
          prompt: snapshot.prompt,
          payload: snapshot.payload,
          points: snapshot.points,
          media: snapshot.media ?? [],
          response: answer.response ?? null,
        };
      }),
    };
  }

  /** A finished attempt: what she answered, what was right, and the score. */
  private asReviewedAttempt(attempt: {
    id: string;
    unitId: string;
    purpose: QuestionPurpose;
    status: AttemptStatus;
    startedAt: Date;
    submittedAt: Date | null;
    correctCount: number | null;
    incorrectCount: number | null;
    pointsAwarded: number | null;
    pointsAvailable: number | null;
    scorePercent: number | null;
    passMarkPercent: number | null;
    passed: boolean | null;
    answers: {
      id: string;
      orderIndex: number;
      snapshot: unknown;
      response: unknown;
      isCorrect: boolean | null;
      pointsAwarded: number | null;
    }[];
  }) {
    return {
      id: attempt.id,
      unitId: attempt.unitId,
      purpose: attempt.purpose,
      status: attempt.status,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      correctCount: attempt.correctCount,
      incorrectCount: attempt.incorrectCount,
      pointsAwarded: attempt.pointsAwarded,
      pointsAvailable: attempt.pointsAvailable,
      scorePercent: attempt.scorePercent,
      // The mark she had to reach, as it was on the day. Null for practice.
      passMarkPercent: attempt.passMarkPercent,
      passed: attempt.passed,
      questions: attempt.answers.map((answer) => {
        const snapshot = answer.snapshot as QuestionSnapshot;
        return {
          answerId: answer.id,
          typeKey: snapshot.typeKey,
          prompt: snapshot.prompt,
          payload: snapshot.payload,
          points: snapshot.points,
          media: snapshot.media ?? [],
          response: answer.response ?? null,
          isCorrect: answer.isCorrect,
          pointsAwarded: answer.pointsAwarded,
          // Only ever after submission, and only from the frozen copy.
          expected: snapshot.answerKey,
        };
      }),
    };
  }
}
