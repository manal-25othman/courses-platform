import { describe, expect, it, vi } from 'vitest';
import { AttemptStatus, ContentStatus, QuestionPurpose, UserRole } from '@prisma/client';
import { LearningService } from './learning.service';
import { QuestionEngineService } from '../questions/question-engine.service';
import { CurrentUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';
import type { SettingsService } from '../settings/settings.service';
import { SETTING_KEYS } from '../settings/settings.types';
import { AudioSource } from './dto/learning.dto';

const SCHOOL = 'school-1';
const STUDENT_ID = 'student-1';

const student: CurrentUser = {
  sub: STUDENT_ID,
  userId: STUDENT_ID,
  role: UserRole.STUDENT,
  schoolId: SCHOOL,
  mustChangePassword: false,
};

const teacher: CurrentUser = { ...student, role: UserRole.TEACHER, userId: 't1', sub: 't1' };

/** The settings this client confirmed, unless a test overrides one. */
const CONFIRMED: Record<string, unknown> = {
  [SETTING_KEYS.VOCABULARY_COMPLETION_RULE]: 'seen_audio_and_checked',
  [SETTING_KEYS.ACTIVITY_MAX_ATTEMPTS]: null,
  [SETTING_KEYS.ASSESSMENT_PASSING_SCORE]: 80,
  [SETTING_KEYS.ASSESSMENT_MAX_ATTEMPTS]: 2,
  [SETTING_KEYS.ASSESSMENT_RESULT_POLICY]: 'highest',
  [SETTING_KEYS.PROGRESS_WEIGHTS]: {
    vocabulary: 25,
    grammar: 25,
    activity: 25,
    assessment: 25,
  },
  [SETTING_KEYS.PROGRESS_EMPTY_COUNTS_AS_COMPLETE]: false,
  [SETTING_KEYS.RANDOMIZATION_SHUFFLE_QUESTIONS]: true,
  [SETTING_KEYS.RANDOMIZATION_SHUFFLE_OPTIONS]: true,
  [SETTING_KEYS.LEARNING_SEQUENTIAL_UNLOCK]: true,
  [SETTING_KEYS.ASSESSMENT_QUESTION_COUNT]: 10,
};

function settingsWith(overrides: Record<string, unknown> = {}): SettingsService {
  const values = { ...CONFIRMED, ...overrides };
  return {
    resolve: async (key: string) => values[key],
    require: async (key: string) => values[key],
    // Priming is a cache, so a fake that keeps none still answers the same
    // values — which is exactly what it must not change.
    prime: async () => undefined,
  } as unknown as SettingsService;
}

interface Tables {
  vocabularyItem?: {
    id: string;
    status: ContentStatus;
    wordEn?: string;
    meaningAr?: string | null;
    unitId?: string;
    /** Files the teacher attached. A recording is the audio fallback. */
    media?: { url: string; mimeType: string }[];
  }[];
  vocabularyProgress?: Record<string, unknown>[];
  unitSection?: { id: string; unitId?: string; type: { progressComponent: string | null } }[];
  sectionProgress?: Record<string, unknown>[];
  questions?: number;
  attempts?: { scorePercent: number | null }[];
  /** The unit's assessment: how many questions, and her tries at it. */
  assessmentQuestions?: number;
  assessmentAttempts?: { scorePercent: number | null; passed: boolean | null }[];
  countsTowardCompletion?: boolean;
  /** How many question rows an attempt may draw, for tests that start one. */
  drawn?: number;
}

/** An in-memory stand-in, so these run without a database. */
function serviceOver(tables: Tables, overrides: Record<string, unknown> = {}) {
  const vocabProgress = [...(tables.vocabularyProgress ?? [])];

  const tx = {
    unit: {
      findFirst: async ({ where }: { where: { status?: ContentStatus } }) =>
        where.status === ContentStatus.PUBLISHED ? { id: 'u1', title: 'Unit', status: where.status } : null,
      findMany: async () => [
        {
          id: 'u1',
          title: 'Unit',
          orderIndex: 0,
          description: null,
          countsTowardCompletion: tables.countsTowardCompletion ?? true,
        },
      ],
      findUnique: async () => ({
        countsTowardCompletion: tables.countsTowardCompletion ?? true,
      }),
    },
    vocabularyItem: {
      // A word carries its unit now that they are asked for across units at
      // once. These fixtures are all one unit, so one is filled in.
      findMany: async () =>
        (tables.vocabularyItem ?? []).map((v) => ({ ...v, unitId: v.unitId ?? 'u1' })),
      findFirst: async ({ where }: { where: { id: string; status?: ContentStatus } }) => {
        const found = (tables.vocabularyItem ?? []).find(
          (v) => v.id === where.id && v.status === ContentStatus.PUBLISHED,
        );
        // The service reads `media` to find a teacher's recording, and the
        // unit, because its answer now carries the unit's progress.
        return found ? { ...found, media: found.media ?? [], unitId: found.unitId ?? 'u1' } : null;
      },
    },
    vocabularyProgress: {
      findMany: async ({ where }: { where?: { learnedAt?: unknown } } = {}) =>
        vocabProgress.filter((p) => (where?.learnedAt ? p.learnedAt !== null : true)),
      findFirst: async ({ where }: { where: { itemId: string } }) =>
        vocabProgress.find((p) => p.itemId === where.itemId) ?? null,
      count: async ({ where }: { where: { learnedAt?: unknown } }) =>
        vocabProgress.filter((p) => (where.learnedAt ? p.learnedAt !== null : true)).length,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `vp-${vocabProgress.length}`, ...data };
        vocabProgress.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const i = vocabProgress.findIndex((p) => p.id === where.id);
        // `{ increment: n }` is how the database is told to add to a column
        // rather than set it, and the check's attempt count is written that
        // way. Stored as given, the row would hold the instruction instead of
        // the number, and anything reading the count back would see an object.
        const applied = Object.fromEntries(
          Object.entries(data).map(([key, value]) => {
            const add = (value as { increment?: number } | null)?.increment;
            if (typeof add !== 'number') return [key, value];
            return [key, ((vocabProgress[i][key] as number) ?? 0) + add];
          }),
        );
        vocabProgress[i] = { ...vocabProgress[i], ...applied };
        return vocabProgress[i];
      },
    },
    unitSection: {
      findMany: async () =>
        (tables.unitSection ?? []).map((s) => ({ ...s, unitId: s.unitId ?? 'u1' })),
      // `markSectionViewed` looks the section up before recording it, and the
      // sequence check reads its unit from what comes back.
      findFirst: async ({ where }: { where?: { id?: string } } = {}) =>
        (tables.unitSection ?? []).find((s) => s.id === where?.id) ?? null,
    },
    sectionProgress: {
      findMany: async () => tables.sectionProgress ?? [],
      findFirst: async () => null,
      count: async () => (tables.sectionProgress ?? []).length,
      create: async ({ data }: { data: Record<string, unknown> }) => data,
    },
    question: {
      // The two pools are counted separately, so the fake has to tell them
      // apart the same way the service does.
      count: async ({ where }: { where: { purpose?: QuestionPurpose } }) =>
        where.purpose === QuestionPurpose.ASSESSMENT
          ? (tables.assessmentQuestions ?? 0)
          : (tables.questions ?? 0),
      // Two callers, told apart by how they ask. Gathering a course's
      // progress asks for many units at once and wants only what each
      // question is; starting an attempt asks for one unit and wants the
      // question itself.
      findMany: async ({ where }: { where?: { unitId?: unknown } } = {}) => {
        const acrossUnits =
          typeof where?.unitId === 'object' && where?.unitId !== null && 'in' in where.unitId;

        if (acrossUnits) {
          return [
            ...Array.from({ length: tables.questions ?? 0 }, () => ({
              unitId: 'u1',
              purpose: QuestionPurpose.ACTIVITY,
              needsReview: false,
            })),
            ...Array.from({ length: tables.assessmentQuestions ?? 0 }, () => ({
              unitId: 'u1',
              purpose: QuestionPurpose.ASSESSMENT,
              needsReview: false,
            })),
          ];
        }

        return Array.from({ length: tables.drawn ?? 0 }, (_, i) => ({
          id: `q${i + 1}`,
          typeKey: 'true_false',
          prompt: `Question ${i + 1}`,
          payload: {},
          answerKey: { correct: true },
          points: 1,
          media: [],
        }));
      },
    },
    activityAttempt: {
      // Gathering a course's progress asks for both purposes at once and
      // reads the purpose off each row; everything else asks for one.
      findMany: async ({ where }: { where: { purpose?: unknown } }) => {
        const both =
          typeof where.purpose === 'object' && where.purpose !== null && 'in' in where.purpose;

        if (both) {
          return [
            ...(tables.attempts ?? []).map((a) => ({
              ...a,
              unitId: 'u1',
              purpose: QuestionPurpose.ACTIVITY,
            })),
            ...(tables.assessmentAttempts ?? []).map((a) => ({
              ...a,
              unitId: 'u1',
              purpose: QuestionPurpose.ASSESSMENT,
            })),
          ];
        }

        return where.purpose === QuestionPurpose.ASSESSMENT
          ? (tables.assessmentAttempts ?? [])
          : (tables.attempts ?? []);
      },
      findFirst: async () => null,
      count: async () => (tables.attempts ?? []).length,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'a1', ...data }),
      findUnique: async () => ({
        id: 'a1',
        unitId: 'u1',
        purpose: QuestionPurpose.ACTIVITY,
        status: AttemptStatus.IN_PROGRESS,
        startedAt: new Date(),
        answers: [],
      }),
      update: async () => ({}),
    },
    attemptAnswer: { create: async () => ({}), update: async () => ({}) },
  };

  const prisma = {
    forSchool: async <T>(_school: string, work: (t: typeof tx) => Promise<T>) => work(tx),
    forStudent: async <T>(_school: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
      work(tx),
  } as unknown as PrismaService;

  return new LearningService(prisma, settingsWith(overrides), new QuestionEngineService());
}

describe('LearningService vocabulary completion (SRS 22, amended)', () => {
  const item = [{ id: 'w1', status: ContentStatus.PUBLISHED }];

  /**
   * The rule the client confirmed: seeing a word is not learning it. This is
   * the one that would be easiest to get wrong by treating the card opening
   * as completion.
   */
  it('does not count a word as learned from being seen alone', async () => {
    const service = serviceOver({ vocabularyItem: item });

    const progress = await service.markVocabulary(student, 'w1', 'seen');

    expect(progress.word.seen).toBe(true);
    expect(progress.word.learned).toBe(false);
  });

  it('does not count a word as learned from audio alone', async () => {
    const service = serviceOver({ vocabularyItem: item });

    const progress = await service.markVocabulary(student, 'w1', 'audio', AudioSource.BROWSER_TTS);

    expect(progress.word.learned).toBe(false);
  });

  /**
   * The rule the client raised on 2026-08-30. Seeing and hearing a word can
   * both be done by tapping through the cards, so neither, nor both together,
   * finishes it any more — the check does.
   */
  it('does not count it as learned from seeing AND hearing alone', async () => {
    const service = serviceOver({ vocabularyItem: item });

    await service.markVocabulary(student, 'w1', 'seen');
    const progress = await service.markVocabulary(student, 'w1', 'audio', AudioSource.BROWSER_TTS);

    expect(progress.word.learned).toBe(false);
  });

  it('still records both steps, whichever order she does them in', async () => {
    const service = serviceOver({ vocabularyItem: item });

    await service.markVocabulary(student, 'w1', 'audio', AudioSource.BROWSER_TTS);
    const progress = await service.markVocabulary(student, 'w1', 'seen');

    expect(progress.word.seen).toBe(true);
    expect(progress.word.audioPlayed).toBe(true);
  });

  /** The older rule is still honoured where a school has it configured. */
  it('completes on seeing and hearing when that is the configured rule', async () => {
    const service = serviceOver(
      { vocabularyItem: item },
      { [SETTING_KEYS.VOCABULARY_COMPLETION_RULE]: 'seen_and_audio_played' },
    );

    await service.markVocabulary(student, 'w1', 'seen');
    const progress = await service.markVocabulary(student, 'w1', 'audio', AudioSource.BROWSER_TTS);

    expect(progress.word.learned).toBe(true);
  });

  /** The rule is configurable, so a different setting must actually change it. */
  it('follows a configured rule of seen-only', async () => {
    const service = serviceOver(
      { vocabularyItem: item },
      { [SETTING_KEYS.VOCABULARY_COMPLETION_RULE]: 'seen_only' },
    );

    const progress = await service.markVocabulary(student, 'w1', 'seen');

    expect(progress.word.learned).toBe(true);
  });

  /** An unreadable value must not make words easier to complete. */
  it('falls back to the strictest reading when the rule is unrecognised', async () => {
    const service = serviceOver(
      { vocabularyItem: item },
      { [SETTING_KEYS.VOCABULARY_COMPLETION_RULE]: 'something_new' },
    );

    await service.markVocabulary(student, 'w1', 'seen');
    const progress = await service.markVocabulary(student, 'w1', 'audio', AudioSource.BROWSER_TTS);

    expect(progress.word.learned).toBe(false);
  });

  it('refuses to record progress against an unpublished word', async () => {
    const service = serviceOver({
      vocabularyItem: [{ id: 'w1', status: ContentStatus.DRAFT }],
    });

    await expect(service.markVocabulary(student, 'w1', 'seen')).rejects.toThrow(/not found/i);
  });

  /**
   * What the answer carries, and why it carries it.
   *
   * Her screen used to follow every one of these calls with two more — the
   * whole unit and its progress — to redraw a card it was already showing.
   * Thirty-six words, three steps each, is hundreds of requests for a screen
   * she never leaves, and twenty girls doing it at once is what the server
   * could not answer. These say the answer is complete, so there is nothing
   * left for the screen to go and ask.
   */
  it('answers a tap with the unit, so her screen need not ask again', async () => {
    const service = serviceOver({
      vocabularyItem: [
        { id: 'w1', status: ContentStatus.PUBLISHED },
        { id: 'w2', status: ContentStatus.PUBLISHED },
      ],
    });

    const answer = await service.markVocabulary(student, 'w1', 'seen');

    expect(answer.word.id).toBe('w1');
    expect(answer.progress.unitId).toBe('u1');
    expect(answer.progress.vocabulary.total).toBe(2);
  });

  /** The same for the check, which is the third of the three taps. */
  it('answers a check with the word and the unit together', async () => {
    const service = serviceOver({
      vocabularyItem: [
        { id: 'w1', status: ContentStatus.PUBLISHED, wordEn: 'cat', meaningAr: 'قطة' },
      ],
      vocabularyProgress: [
        { id: 'p1', itemId: 'w1', seenAt: new Date(), audioPlayedAt: new Date() },
      ],
    });

    const answer = await service.answerVocabularyCheck(student, 'w1', 'قطة');

    expect(answer.word.id).toBe('w1');
    expect(answer.word.checkAttempts).toBe(1);
    expect(answer.progress.unitId).toBe('u1');
  });
});

describe('LearningService progress (SRS 16, 21)', () => {
  it('reports each part and a weighted total', async () => {
    const service = serviceOver({
      vocabularyItem: [
        { id: 'w1', status: ContentStatus.PUBLISHED },
        { id: 'w2', status: ContentStatus.PUBLISHED },
      ],
      vocabularyProgress: [{ id: 'p1', itemId: 'w1', learnedAt: new Date() }],
      unitSection: [{ id: 's1', type: { progressComponent: 'grammar' } }],
      sectionProgress: [{ sectionId: 's1' }],
      questions: 5,
      attempts: [{ scorePercent: 60 }],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.vocabulary).toEqual({ total: 2, done: 1, percent: 50, empty: false });
    expect(progress.grammar).toEqual({ total: 1, done: 1, percent: 100, empty: false });
    expect(progress.activity.percent).toBe(100);
    // The unit's own approved questions are what its assessment draws from
    // (client, 2026-09-02), so a unit with questions has an assessment even
    // before a teacher curates one. It is unpassed, so the quarter is unearned.
    expect(progress.assessment).toEqual({ total: 1, done: 0, percent: 0, empty: false });
    expect(progress.missingContent).toEqual([]);
    // (50 + 100 + 100 + 0) / 4 components of equal weight
    expect(progress.overallPercent).toBe(63);
  });

  it('names the assessment as missing only when the unit has no questions at all', async () => {
    // With nothing to draw from there is genuinely no assessment, and saying so
    // is what stops a unit looking finishable when it is not.
    const service = serviceOver({
      vocabularyItem: [{ id: 'w1', status: ContentStatus.PUBLISHED }],
      vocabularyProgress: [{ id: 'p1', itemId: 'w1', learnedAt: new Date() }],
      unitSection: [{ id: 's1', type: { progressComponent: 'grammar' } }],
      sectionProgress: [{ sectionId: 's1' }],
      questions: 0,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessment).toEqual({ total: 0, done: 0, percent: 0, empty: true });
    expect(progress.missingContent).toEqual(['activity', 'assessment']);
  });

  /**
   * All four components are built now, so nothing should be named here. The
   * mechanism stays: a weight the settings carry for something this platform
   * does not produce is reported rather than counted as zero, which would make
   * a finished unit look unfinished, or as done, which would be untrue.
   */
  it('names a weighted part it cannot measure rather than guessing at it', async () => {
    const service = serviceOver(
      { questions: 1 },
      {
        [SETTING_KEYS.PROGRESS_WEIGHTS]: {
          vocabulary: 20,
          grammar: 20,
          activity: 20,
          assessment: 20,
          speaking: 20,
        },
      },
    );

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.notCounted).toEqual(['speaking']);
  });

  it('counts nothing as not counted when every weighted part is built', async () => {
    const service = serviceOver({ questions: 1 });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.notCounted).toEqual([]);
  });

  /**
   * The assessment is a quarter of the unit, and it is earned by passing.
   * Sitting it and failing uses a try; it does not move her on.
   */
  it('counts the assessment only once it has been passed', async () => {
    const failed = serviceOver({
      assessmentQuestions: 4,
      assessmentAttempts: [{ scorePercent: 50, passed: false }],
    });

    expect((await failed.unitProgress(student, 'u1')).assessment.percent).toBe(0);

    const passed = serviceOver({
      assessmentQuestions: 4,
      assessmentAttempts: [
        { scorePercent: 50, passed: false },
        { scorePercent: 90, passed: true },
      ],
    });

    expect((await passed.unitProgress(student, 'u1')).assessment.percent).toBe(100);
  });

  /**
   * Whether the pass mark was reached is read from what was recorded on the
   * day, never re-tested against today's setting. Lowering the mark next term
   * must not turn a fail already recorded into a pass.
   */
  it('does not re-mark an old attempt against a changed pass mark', async () => {
    const service = serviceOver(
      {
        assessmentQuestions: 4,
        // 60% recorded as a fail, when the mark was 80.
        assessmentAttempts: [{ scorePercent: 60, passed: false }],
      },
      // The mark has since been lowered to 50.
      { [SETTING_KEYS.ASSESSMENT_PASSING_SCORE]: 50 },
    );

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.passed).toBe(false);
    expect(progress.assessment.percent).toBe(0);
  });

  /**
   * Welcome and Grammar Review are preliminary and revision material (client,
   * 2026-08-31). Her progress through them is still worked out and shown; it
   * simply does not count towards the course.
   */
  it('reports whether a unit counts towards the course', async () => {
    const core = serviceOver({});
    expect((await core.unitProgress(student, 'u1')).countsTowardCompletion).toBe(true);

    const welcome = serviceOver({ countsTowardCompletion: false });
    expect((await welcome.unitProgress(student, 'u1')).countsTowardCompletion).toBe(false);
  });

  /** How many tries are left, and why she may not start another. */
  it('reports the assessment rules from the settings store', async () => {
    const service = serviceOver({
      assessmentQuestions: 4,
      assessmentAttempts: [
        { scorePercent: 40, passed: false },
        { scorePercent: 60, passed: false },
      ],
    });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.passMarkPercent).toBe(80);
    expect(assessmentState.maxAttempts).toBe(2);
    expect(assessmentState.attemptsUsed).toBe(2);
    expect(assessmentState.attemptsLeft).toBe(0);
    expect(assessmentState.bestScorePercent).toBe(60);
    expect(assessmentState.canStart).toBe(false);
    expect(assessmentState.blockedBecause).toBe('no_attempts_left');
  });

  it('will not let her sit an assessment she has already passed', async () => {
    const service = serviceOver({
      assessmentQuestions: 4,
      assessmentAttempts: [{ scorePercent: 90, passed: true }],
    });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.canStart).toBe(false);
    expect(assessmentState.blockedBecause).toBe('already_passed');
  });

  it('takes her best score, not her latest, when the policy says highest', async () => {
    const service = serviceOver({ attempts: [{ scorePercent: 80 }, { scorePercent: 40 }] });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.bestScorePercent).toBe(80);
    expect(progress.attemptsTaken).toBe(2);
  });

  it('takes her latest when the policy says so', async () => {
    const service = serviceOver(
      { attempts: [{ scorePercent: 80 }, { scorePercent: 40 }] },
      { [SETTING_KEYS.ASSESSMENT_RESULT_POLICY]: 'latest' },
    );

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.bestScorePercent).toBe(40);
  });

  /**
   * Which sections count is data on the section type, not a key written into
   * this file, because the client has not settled which parts of this
   * curriculum belong to the four-component model.
   */
  it('counts only the section kinds marked as counting towards grammar', async () => {
    const service = serviceOver({
      unitSection: [
        { id: 's1', type: { progressComponent: 'grammar' } },
        { id: 's2', type: { progressComponent: null } },
        { id: 's3', type: { progressComponent: null } },
      ],
      sectionProgress: [{ sectionId: 's1' }],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.grammar.total).toBe(1);
  });

  /**
   * The defect this rule exists for.
   *
   * A part with nothing in it used to count as complete — "nothing left to
   * do" — which handed out a quarter of the unit for every part the teacher
   * had not prepared. A published unit with no words, no grammar, no activity
   * and no assessment reported 100% and marked itself complete for a student
   * who had never opened it.
   */
  it('gives nothing for a part the teacher has not filled in', async () => {
    const service = serviceOver({});

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.vocabulary).toEqual({ total: 0, done: 0, percent: 0, empty: true });
    expect(progress.grammar.percent).toBe(0);
    expect(progress.activity.percent).toBe(0);
    expect(progress.assessment.percent).toBe(0);
  });

  it('does not call an empty unit finished', async () => {
    const service = serviceOver({});

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.overallPercent).toBe(0);
    expect(progress.isComplete).toBe(false);
    expect(progress.missingContent).toEqual([
      'vocabulary',
      'grammar',
      'activity',
      'assessment',
    ]);
  });

  /** Each missing part costs exactly its own weight, and no more. */
  it('charges one quarter for each part that is missing', async () => {
    // Words done, grammar done, no activity, no assessment: half the unit
    // exists and she has finished all of it.
    const service = serviceOver({
      vocabularyItem: [{ id: 'w1', status: ContentStatus.PUBLISHED }],
      vocabularyProgress: [{ id: 'p1', itemId: 'w1', learnedAt: new Date() }],
      unitSection: [{ id: 's1', type: { progressComponent: 'grammar' } }],
      sectionProgress: [{ sectionId: 's1' }],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.overallPercent).toBe(50);
    expect(progress.missingContent).toEqual(['activity', 'assessment']);
    expect(progress.isComplete).toBe(false);
  });

  /**
   * The old reading is still reachable, because whether an unprepared part
   * counts is a decision the client may want to make differently.
   */
  it('can be told to treat an empty part as complete', async () => {
    const service = serviceOver(
      {},
      { [SETTING_KEYS.PROGRESS_EMPTY_COUNTS_AS_COMPLETE]: true },
    );

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.overallPercent).toBe(100);
    expect(progress.vocabulary.percent).toBe(100);
    // Still reported as empty, whatever it is worth.
    expect(progress.missingContent).toHaveLength(4);
  });
});

/**
 * The rule that keeps a student's marks stable while her curriculum is being
 * corrected: an attempt is marked from the copy frozen into it, never from the
 * question as it stands now.
 *
 * The stand-in below makes the two disagree on purpose — the live question says
 * "b" is right, the frozen copy says "a" — so marking against the wrong one is
 * impossible to miss.
 */
describe('LearningService marks from the frozen copy, not the live question', () => {
  const SNAPSHOT = {
    questionId: 'q1',
    typeKey: 'multiple_choice',
    prompt: 'The question as she was asked it',
    payload: { options: [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }] },
    answerKey: { correctOptionId: 'a' },
    points: 1,
    capturedAt: new Date().toISOString(),
  };

  function serviceWithDivergentQuestion(
    purpose: QuestionPurpose = QuestionPurpose.ACTIVITY,
    overrides: Record<string, unknown> = {},
  ) {
    const updates: Record<string, unknown>[] = [];
    const attempt = {
      id: 'att1',
      unitId: 'u1',
      studentId: STUDENT_ID,
      purpose,
      status: AttemptStatus.IN_PROGRESS,
      startedAt: new Date(),
      submittedAt: null,
      correctCount: null,
      incorrectCount: null,
      pointsAwarded: null,
      pointsAvailable: null,
      scorePercent: null,
      answers: [
        {
          id: 'ans1',
          orderIndex: 0,
          snapshot: SNAPSHOT,
          response: null,
          isCorrect: null,
          pointsAwarded: null,
        },
      ],
    };

    const tx = {
      activityAttempt: {
        findFirst: async () => (attempt.status === AttemptStatus.IN_PROGRESS ? attempt : null),
        findUnique: async () => ({
          ...attempt,
          status: AttemptStatus.SUBMITTED,
          correctCount: 1,
          incorrectCount: 0,
          pointsAwarded: 1,
          pointsAvailable: 1,
          scorePercent: 100,
          answers: attempt.answers,
        }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          return attempt;
        },
      },
      attemptAnswer: {
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          return data;
        },
      },
      // The live question now says something different. Nothing may read it.
      question: {
        findMany: async () => [
          {
            id: 'q1',
            typeKey: 'multiple_choice',
            prompt: 'The question after the teacher corrected it',
            payload: { options: [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }] },
            answerKey: { correctOptionId: 'b' },
            points: 1,
          },
        ],
        count: async () => 1,
      },
    };

    const prisma = {
      forSchool: async <T>(_s: string, work: (t: typeof tx) => Promise<T>) => work(tx),
      forStudent: async <T>(_s: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
        work(tx),
    } as unknown as PrismaService;

    return {
      service: new LearningService(
        prisma,
        settingsWith(overrides),
        new QuestionEngineService(),
      ),
      updates,
    };
  }

  it('marks the answer the frozen copy calls correct', async () => {
    const { service, updates } = serviceWithDivergentQuestion();

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    const answerUpdate = updates.find((u) => 'isCorrect' in u);
    expect(answerUpdate?.isCorrect).toBe(true);
  });

  it('marks the answer the corrected question would call correct as wrong', async () => {
    const { service, updates } = serviceWithDivergentQuestion();

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'b' } });

    const answerUpdate = updates.find((u) => 'isCorrect' in u);
    expect(answerUpdate?.isCorrect).toBe(false);
  });

  it('shows her the wording she was given, not the corrected wording', async () => {
    const { service } = serviceWithDivergentQuestion();

    const result = await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    expect(result.questions[0].prompt).toBe('The question as she was asked it');
  });

  it('scores the attempt from the frozen marks', async () => {
    const { service, updates } = serviceWithDivergentQuestion();

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    const attemptUpdate = updates.find((u) => 'scorePercent' in u);
    expect(attemptUpdate?.scorePercent).toBe(100);
    expect(attemptUpdate?.correctCount).toBe(1);
  });

  it('treats no answer as wrong rather than failing', async () => {
    const { service, updates } = serviceWithDivergentQuestion();

    await service.submitActivity(student, 'att1', {});

    const answerUpdate = updates.find((u) => 'isCorrect' in u);
    expect(answerUpdate?.isCorrect).toBe(false);
  });

  /**
   * The pass mark is frozen with the score for the same reason the questions
   * are frozen with the paper: what she had to reach is part of the result.
   */
  it('writes the pass mark into an assessment result', async () => {
    const { service, updates } = serviceWithDivergentQuestion(QuestionPurpose.ASSESSMENT);

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    const attemptUpdate = updates.find((u) => 'scorePercent' in u);
    expect(attemptUpdate?.passMarkPercent).toBe(80);
    expect(attemptUpdate?.passed).toBe(true);
  });

  it('records a fail when the score is under the mark', async () => {
    const { service, updates } = serviceWithDivergentQuestion(QuestionPurpose.ASSESSMENT);

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'b' } });

    const attemptUpdate = updates.find((u) => 'scorePercent' in u);
    expect(attemptUpdate?.scorePercent).toBe(0);
    expect(attemptUpdate?.passed).toBe(false);
  });

  /** Practice has a score and no line to be the wrong side of. */
  it('gives a practice activity no pass mark at all', async () => {
    const { service, updates } = serviceWithDivergentQuestion(QuestionPurpose.ACTIVITY);

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    const attemptUpdate = updates.find((u) => 'scorePercent' in u);
    expect(attemptUpdate?.passMarkPercent).toBeNull();
    expect(attemptUpdate?.passed).toBeNull();
  });

  /** The mark is a setting, so a school that moves it moves it for real. */
  it('uses the pass mark the settings hold, not a number in this file', async () => {
    const { service, updates } = serviceWithDivergentQuestion(QuestionPurpose.ASSESSMENT, {
      [SETTING_KEYS.ASSESSMENT_PASSING_SCORE]: 100,
    });

    await service.submitActivity(student, 'att1', { ans1: { optionId: 'a' } });

    const attemptUpdate = updates.find((u) => 'scorePercent' in u);
    expect(attemptUpdate?.passMarkPercent).toBe(100);
  });
});

/**
 * A student may not claim to have heard a word (client, 2026-08-31).
 *
 * The screen calls this only when playback has finished, and says what played
 * it. The server cannot watch a browser speak, but it can refuse the claim it
 * is able to check — a teacher's recording that does not exist — and it can
 * refuse a request that names nothing at all, which is what a button reading
 * "I heard it" would send.
 */
describe('LearningService will not take her word for having heard a word', () => {
  const word = [{ id: 'w1', status: ContentStatus.PUBLISHED }];

  it('refuses a claim that names no source', async () => {
    const service = serviceOver({ vocabularyItem: word });

    await expect(service.markVocabulary(student, 'w1', 'audio')).rejects.toThrow(
      /play the word/i,
    );
  });

  it("refuses a teacher recording for a word that has none", async () => {
    const service = serviceOver({ vocabularyItem: word });

    await expect(
      service.markVocabulary(student, 'w1', 'audio', AudioSource.TEACHER_AUDIO),
    ).rejects.toThrow(/no recording/i);
  });

  it('accepts a teacher recording for a word that has one', async () => {
    const service = serviceOver({
      vocabularyItem: [
        {
          id: 'w1',
          status: ContentStatus.PUBLISHED,
          media: [{ url: '/api/v1/content/media/m1', mimeType: 'audio/mpeg' }],
        },
      ],
    });

    const progress = await service.markVocabulary(
      student,
      'w1',
      'audio',
      AudioSource.TEACHER_AUDIO,
    );

    expect(progress.word.audioPlayed).toBe(true);
  });

  /** A picture is not a recording. */
  it('does not mistake a picture on a word for a recording', async () => {
    const service = serviceOver({
      vocabularyItem: [
        {
          id: 'w1',
          status: ContentStatus.PUBLISHED,
          media: [{ url: '/api/v1/content/media/m1', mimeType: 'image/png' }],
        },
      ],
    });

    await expect(
      service.markVocabulary(student, 'w1', 'audio', AudioSource.TEACHER_AUDIO),
    ).rejects.toThrow(/no recording/i);
  });
});

/**
 * Her flow is Words, Grammar, Activity — nothing else (client, 2026-08-30).
 *
 * Writing, Handwriting, Reading and the rest are excluded in the query, so
 * they are absent from what she is sent rather than hidden by the screen. The
 * test below asserts on the filter the service builds, because that is where
 * the exclusion has to live to be real.
 */
describe('LearningService serves only the grammar step', () => {
  function serviceCapturingSectionFilter(captured: { where?: Record<string, unknown> }) {
    const tx = {
      unit: { findFirst: async () => ({ id: 'u1', title: 'Unit', description: null }) },
      unitSection: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          captured.where = args.where;
          return [];
        },
        findFirst: async (args: { where: Record<string, unknown> }) => {
          captured.where = args.where;
          return null;
        },
      },
      vocabularyItem: { findMany: async () => [] },
      question: { count: async () => 0 },
      vocabularyProgress: { findMany: async () => [] },
      sectionProgress: { findMany: async () => [] },
      // getUnit also reports how the unit's assessment stands for her.
      activityAttempt: { findMany: async () => [] },
    };

    const prisma = {
      forSchool: async <T>(_s: string, work: (t: typeof tx) => Promise<T>) => work(tx),
      forStudent: async <T>(_s: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
        work(tx),
    } as unknown as PrismaService;

    return new LearningService(prisma, settingsWith(), new QuestionEngineService());
  }

  it('asks only for sections that belong to the grammar step', async () => {
    const captured: { where?: Record<string, unknown> } = {};
    const service = serviceCapturingSectionFilter(captured);

    await service.getUnit(student, 'u1');

    expect(captured.where?.type).toEqual({ progressComponent: 'grammar' });
  });

  it('refuses to record a read against a section outside that step', async () => {
    const captured: { where?: Record<string, unknown> } = {};
    const service = serviceCapturingSectionFilter(captured);

    await expect(service.markSectionViewed(student, 's1')).rejects.toThrow(/not found/i);
    expect(captured.where?.type).toEqual({ progressComponent: 'grammar' });
  });
});

describe('LearningService access', () => {
  it('refuses a teacher, who has her own preview', async () => {
    const service = serviceOver({});

    await expect(service.listUnits(teacher)).rejects.toThrow(/for students/i);
  });

  it('refuses an account with no school', async () => {
    const service = serviceOver({});

    await expect(
      service.unitProgress({ ...student, schoolId: null }, 'u1'),
    ).rejects.toThrow(/not attached to a school/i);
  });

  it('does not serve an unpublished unit', async () => {
    const service = serviceOver({});
    const spy = vi.fn();

    await service.getUnit(student, 'u1').catch(spy);

    // The stand-in returns a unit only when the filter asks for PUBLISHED, so
    // reaching this point at all proves the filter was applied.
    expect(spy).not.toHaveBeenCalled();
  });
});

/**
 * Vocabulary → Grammar → Assessment (client, 2026-08-31).
 *
 * Two things are being guarded here at once. That the sequence holds, and that
 * it cannot become a dead end: a component the teacher has not filled in has
 * nothing in it for a student to finish, so it must not lock what follows it.
 */
describe('sequential unlock', () => {
  const word = (id: string) => ({ id, status: ContentStatus.PUBLISHED, unitId: 'u1' });
  const learned = (itemId: string) => ({ id: `p-${itemId}`, itemId, learnedAt: new Date() });
  const grammarSection = (id: string) => ({
    id,
    unitId: 'u1',
    type: { progressComponent: 'grammar' },
  });

  // --- Grammar waits for the words ----------------------------------------

  it('locks grammar while words are still to be learned', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1'), word('w2')],
      vocabularyProgress: [learned('w1')],
      unitSection: [grammarSection('s1')],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.grammarLock).toEqual({ locked: true, reason: 'vocabulary_incomplete' });
  });

  it('opens grammar once every word is learned', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1'), word('w2')],
      vocabularyProgress: [learned('w1'), learned('w2')],
      unitSection: [grammarSection('s1')],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.grammarLock.locked).toBe(false);
  });

  it('opens grammar in a unit that has no vocabulary at all', async () => {
    // The trap: with no words published there is nothing she could finish, so
    // treating vocabulary as unfinished would lock grammar forever.
    const service = serviceOver({
      vocabularyItem: [],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.grammarLock.locked).toBe(false);
  });

  // --- The assessment waits for both --------------------------------------

  it('blocks the assessment while words are still to be learned', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
      sectionProgress: [{ sectionId: 's1' }],
      assessmentQuestions: 5,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.blockedBecause).toBe('vocabulary_incomplete');
    expect(progress.assessmentState.canStart).toBe(false);
  });

  it('blocks the assessment while grammar is still to be read', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [learned('w1')],
      unitSection: [grammarSection('s1')],
      sectionProgress: [],
      assessmentQuestions: 5,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.blockedBecause).toBe('grammar_incomplete');
  });

  it('opens the assessment once words and grammar are both done', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [learned('w1')],
      unitSection: [grammarSection('s1')],
      sectionProgress: [{ sectionId: 's1' }],
      assessmentQuestions: 5,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.blockedBecause).toBeNull();
    expect(progress.assessmentState.canStart).toBe(true);
  });

  it('does not require the activity before the assessment', async () => {
    // Activity is a quarter of the unit but not a gate (client, 2026-08-31):
    // she may sit the assessment without it, and still not be at 100%.
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [learned('w1')],
      unitSection: [grammarSection('s1')],
      sectionProgress: [{ sectionId: 's1' }],
      questions: 4,
      attempts: [],
      assessmentQuestions: 5,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.canStart).toBe(true);
    expect(progress.activity.percent).toBe(0);
    expect(progress.isComplete).toBe(false);
  });

  // --- What she cannot change is reported ahead of what she can -----------

  it('reports a passed assessment rather than unfinished words', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
      assessmentQuestions: 5,
      assessmentAttempts: [{ scorePercent: 90, passed: true }],
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.blockedBecause).toBe('already_passed');
  });

  it('reports an assessment that does not exist rather than unfinished words', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
      assessmentQuestions: 0,
    });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.blockedBecause).toBe('no_questions');
  });

  // --- The sequence is a setting, not a rule in code -----------------------

  it('locks nothing when the client turns the sequence off', async () => {
    const service = serviceOver(
      {
        vocabularyItem: [word('w1')],
        vocabularyProgress: [],
        unitSection: [grammarSection('s1')],
        sectionProgress: [],
        assessmentQuestions: 5,
      },
      { [SETTING_KEYS.LEARNING_SEQUENTIAL_UNLOCK]: false },
    );

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.grammarLock.locked).toBe(false);
    expect(progress.assessmentState.blockedBecause).toBeNull();
  });

  // --- The server enforces it, not only the screen -------------------------

  it('refuses to start the assessment while words are unlearned', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
      sectionProgress: [{ sectionId: 's1' }],
      assessmentQuestions: 5,
    });

    await expect(
      service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT),
    ).rejects.toThrow(/words/i);
  });

  it('refuses to start the assessment while grammar is unread', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [learned('w1')],
      unitSection: [grammarSection('s1')],
      sectionProgress: [],
      assessmentQuestions: 5,
    });

    await expect(
      service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT),
    ).rejects.toThrow(/grammar/i);
  });

  it('refuses to record grammar as read while words are unlearned', async () => {
    // This is the call that would otherwise let a student reach grammar by
    // typing an address, and record it as done on the way past.
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [],
      unitSection: [grammarSection('s1')],
    });

    await expect(service.markSectionViewed(student, 's1')).rejects.toThrow(/words/i);
  });

  /** As with a word: the answer is complete, so the screen asks for nothing. */
  it('answers a lesson read with the unit, so her screen need not ask again', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [{ id: 'p1', itemId: 'w1', learnedAt: new Date() }],
      unitSection: [grammarSection('s1')],
    });

    const answer = await service.markSectionViewed(student, 's1');

    expect(answer.section).toEqual({ id: 's1', viewed: true });
    expect(answer.progress.unitId).toBe('u1');
  });

  /** Reading one twice records it once, and still answers in full. */
  it('answers the same way when the lesson was already read', async () => {
    const service = serviceOver({
      vocabularyItem: [word('w1')],
      vocabularyProgress: [{ id: 'p1', itemId: 'w1', learnedAt: new Date() }],
      unitSection: [grammarSection('s1')],
      sectionProgress: [{ sectionId: 's1' }],
    });

    const answer = await service.markSectionViewed(student, 's1');

    expect(answer.section.viewed).toBe(true);
    expect(answer.progress.grammar.done).toBe(1);
  });
});

/**
 * Where a unit's assessment gets its questions (client, 2026-09-02).
 *
 * The rule: a teacher may curate a pool by moving questions into the
 * assessment, and where she has not, the assessment draws from the unit's own
 * approved questions. What must never happen is an assessment built from
 * another unit's questions, from questions still waiting on an answer, or with
 * the same question asked twice in one attempt.
 */
describe('assessment question pool', () => {
  interface Captured {
    counts: Record<string, unknown>[];
    find?: Record<string, unknown>;
  }

  /** Records what the service asked the database for, to prove the filters. */
  function serviceCapturingPool(
    captured: Captured,
    tables: { curated: number; activity: number; drawn?: number },
  ) {
    const drawn = Array.from({ length: tables.drawn ?? 0 }, (_, i) => ({
      id: `q${i + 1}`,
      typeKey: 'true_false',
      prompt: `Question ${i + 1}`,
      payload: {},
      answerKey: { correct: true },
      points: 1,
      media: [],
    }));

    const written: Record<string, unknown>[] = [];

    const tx = {
      unit: {
        findFirst: async () => ({ id: 'u1', title: 'Unit', status: ContentStatus.PUBLISHED }),
        findUnique: async () => ({ countsTowardCompletion: true }),
      },
      vocabularyItem: { findMany: async () => [] },
      vocabularyProgress: { count: async () => 0 },
      unitSection: { findMany: async () => [] },
      sectionProgress: { count: async () => 0 },
      question: {
        count: async ({ where }: { where: Record<string, unknown> }) => {
          captured.counts.push(where);
          return where.purpose === QuestionPurpose.ASSESSMENT ? tables.curated : tables.activity;
        },
        findMany: async ({ where }: { where: Record<string, unknown> }) => {
          captured.find = where;
          return drawn;
        },
      },
      activityAttempt: {
        findMany: async () => [],
        findFirst: async () => null,
        count: async () => 0,
        create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'a1', ...data }),
        findUnique: async () => ({
          id: 'a1',
          unitId: 'u1',
          purpose: QuestionPurpose.ASSESSMENT,
          status: AttemptStatus.IN_PROGRESS,
          startedAt: new Date(),
          // What the attempt actually froze, which is what the student is
          // handed back — an empty list here would hide the very thing these
          // tests are counting.
          answers: written,
        }),
        update: async () => ({}),
      },
      attemptAnswer: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          written.push({ id: `ans-${written.length}`, response: null, ...data });
          return data;
        },
        update: async () => ({}),
      },
    };

    const prisma = {
      forSchool: async <T>(_s: string, work: (t: typeof tx) => Promise<T>) => work(tx),
      forStudent: async <T>(_s: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
        work(tx),
    } as unknown as PrismaService;

    return new LearningService(prisma, settingsWith(), new QuestionEngineService());
  }

  it('draws from the unit’s own questions when nothing has been curated', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 30, drawn: 30 });

    await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(captured.find?.purpose).toBe(QuestionPurpose.ACTIVITY);
    expect(captured.find?.unitId).toBe('u1');
  });

  it('uses the curated pool when the teacher has moved questions into it', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 12, activity: 30, drawn: 12 });

    await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(captured.find?.purpose).toBe(QuestionPurpose.ASSESSMENT);
  });

  it('never draws a question that is still waiting on a teacher', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 30, drawn: 30 });

    await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(captured.find?.needsReview).toBe(false);
  });

  it('never draws an unpublished question', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 30, drawn: 30 });

    await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(captured.find?.status).toBe(ContentStatus.PUBLISHED);
  });

  it('asks the configured number, not the whole pool', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 30, drawn: 30 });

    const attempt = await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(attempt.questions).toHaveLength(10);
  });

  it('asks no question twice in one attempt', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 30, drawn: 30 });

    // The student-facing attempt deliberately hides the question id — she is
    // shown the frozen copy — so the wording is what identifies each one here.
    const attempt = await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);
    const asked = attempt.questions.map((q) => q.prompt);

    expect(asked).toHaveLength(10);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it('asks everything it has when the unit holds fewer than the configured number', async () => {
    const captured: Captured = { counts: [] };
    const service = serviceCapturingPool(captured, { curated: 0, activity: 6, drawn: 6 });

    const attempt = await service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT);

    expect(attempt.questions).toHaveLength(6);
  });

  it('reports how many an attempt will ask, not how many the pool holds', async () => {
    const service = serviceOver({ questions: 30 });

    const progress = await service.unitProgress(student, 'u1');

    expect(progress.assessmentState.questionCount).toBe(10);
  });
});

/**
 * The shape of the student's own screen, rather than what it says.
 *
 * Her screen has failed three times over one course, each failure the cure
 * for the one before. A transaction per unit, run all at once, fanned every
 * girl's page across the pool until nothing was left to give. One at a time
 * held the pool but ran a dozen queries a unit, and seven units of them went
 * past the interactive transaction's own limit. Making the transaction wrap
 * the whole course would have been the first failure again — unless the work
 * inside it got smaller, which is what changed: the queries are asked once
 * for every unit together.
 *
 * So two things are guarded here. Two transactions are never open at once,
 * which is what the pool feels. And the number of queries does not grow with
 * the course, which is what everything else feels: the transaction's time
 * limit, the database's patience, and a free plan's tenth of a processor
 * with twenty girls on it.
 */
describe('LearningService listUnits holds one connection at a time', () => {
  function serviceOverUnits(count: number) {
    const units = Array.from({ length: count }, (_, i) => ({
      id: `u${i + 1}`,
      title: `Unit ${i + 1}`,
      description: null,
      orderIndex: i,
      countsTowardCompletion: true,
      status: ContentStatus.PUBLISHED,
    }));

    const tx = {
      unit: {
        findMany: async () => units,
        findFirst: async ({ where }: { where: { id?: string } }) =>
          units.find((unit) => unit.id === where.id) ?? null,
        findUnique: async () => ({ countsTowardCompletion: true }),
      },
      vocabularyItem: { findMany: async () => [], findFirst: async () => null },
      vocabularyProgress: { findMany: async () => [], count: async () => 0 },
      unitSection: { findMany: async () => [], findFirst: async () => null },
      sectionProgress: { findMany: async () => [], count: async () => 0 },
      question: { count: async () => 0, findMany: async () => [] },
      activityAttempt: { findMany: async () => [], findFirst: async () => null, count: async () => 0 },
    };

    // `open` is how many are open at this instant and `peak` the most that
    // were ever open together, which is the number the pool feels.
    // `queries` is every question actually put to the database.
    const opened = { transactions: 0, open: 0, peak: 0, queries: 0 };

    // Counted at the fake itself, so nothing has to be told which calls are
    // queries: every method on every table is one.
    for (const table of Object.values(tx) as Record<string, unknown>[]) {
      for (const [name, method] of Object.entries(table)) {
        const call = method as (...args: unknown[]) => Promise<unknown>;
        table[name] = async (...args: unknown[]) => {
          opened.queries += 1;
          return call(...args);
        };
      }
    }

    const run = async <T>(work: (t: typeof tx) => Promise<T>): Promise<T> => {
      opened.transactions += 1;
      opened.open += 1;
      opened.peak = Math.max(opened.peak, opened.open);
      try {
        return await work(tx);
      } finally {
        opened.open -= 1;
      }
    };

    const prisma = {
      forSchool: <T>(_school: string, work: (t: typeof tx) => Promise<T>) => run(work),
      forStudent: <T>(_school: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
        run(work),
    } as unknown as PrismaService;

    return {
      service: new LearningService(prisma, settingsWith(), new QuestionEngineService()),
      opened,
    };
  }

  it('never has two open at once, for a course of seven units', async () => {
    const { service, opened } = serviceOverUnits(7);

    const listed = await service.listUnits(student);

    expect(listed).toHaveLength(7);
    expect(opened.peak).toBe(1);
  });

  it('still has only one open for a course of eighteen', async () => {
    const { service, opened } = serviceOverUnits(18);

    await service.listUnits(student);

    expect(opened.peak).toBe(1);
  });

  it('asks no more of the database for eighteen units than for one', async () => {
    const one = serviceOverUnits(1);
    const many = serviceOverUnits(18);

    await one.service.listUnits(student);
    await many.service.listUnits(student);

    // The whole point. Every query this screen makes is the same question
    // with a different unit in it, so asking for eighteen costs what asking
    // for one costs -- and a class opening the screen together is work the
    // server can actually do.
    expect(many.opened.queries).toBe(one.opened.queries);
  });

  it('reads the whole course in a handful of queries', async () => {
    const { service, opened } = serviceOverUnits(18);

    await service.listUnits(student);

    // Named rather than left to the comparison above, so that a change which
    // makes every course equally expensive cannot pass quietly.
    expect(opened.queries).toBeLessThanOrEqual(10);
  });

  it('keeps the units in the order the course sets', async () => {
    const { service } = serviceOverUnits(4);

    const listed = await service.listUnits(student);

    expect(listed.map((unit) => unit.title)).toEqual(['Unit 1', 'Unit 2', 'Unit 3', 'Unit 4']);
    expect(listed.every((unit) => unit.progress.unitId === unit.id)).toBe(true);
  });
});

/**
 * The units open one after another (client, 2026-12-21).
 *
 * Each unit here holds one word and nothing else, so what a girl has finished
 * is decided by the words she has learned rather than by a stubbed flag. The
 * unit's other parts are empty, which is itself part of what these cover: a
 * part the teacher has not written is not work a girl can do, so it must not
 * hold the next unit shut.
 */
function trailOver(
  units: { id: string; title: string; counts?: boolean }[],
  finished: string[] = [],
  overrides: Record<string, unknown> = {},
  withTest: string[] = [],
) {
  const rows = units.map((unit, i) => ({
    id: unit.id,
    title: unit.title,
    description: null,
    orderIndex: i,
    courseId: 'c1',
    countsTowardCompletion: unit.counts ?? true,
    status: ContentStatus.PUBLISHED,
  }));

  /** One word per unit, named after it so a count can tell them apart. */
  const wordOf = (unitId: string) => `${unitId}-w1`;

  /** Which units a query is about: one by id, or several at once. */
  const unitsAsked = (asked: string | { in: string[] }): string[] =>
    typeof asked === 'string' ? [asked] : asked.in;

  const tx = {
    unit: {
      findFirst: async ({
        where,
        orderBy,
      }: {
        where: { id?: string; orderIndex?: { lt: number }; countsTowardCompletion?: boolean };
        orderBy?: unknown;
      }) => {
        // The unit itself.
        if (where.id) return rows.find((row) => row.id === where.id) ?? null;

        // The one before it: the same query the service makes, answered the
        // way the database would — the last counting unit above it.
        const earlier = rows.filter(
          (row) =>
            row.orderIndex < (where.orderIndex?.lt ?? 0) &&
            (where.countsTowardCompletion ? row.countsTowardCompletion : true),
        );
        return orderBy ? (earlier[earlier.length - 1] ?? null) : (earlier[0] ?? null);
      },
      findMany: async () => rows,
      findUnique: async ({ where }: { where: { id: string } }) =>
        rows.find((row) => row.id === where.id) ?? null,
    },
    vocabularyItem: {
      // One word per unit, for whichever units are asked about — one by id,
      // or a whole course at once.
      findMany: async ({ where }: { where: { unitId: string | { in: string[] } } }) =>
        unitsAsked(where.unitId).map((unitId) => ({
          id: wordOf(unitId),
          unitId,
          status: ContentStatus.PUBLISHED,
          wordEn: 'word',
          meaningAr: 'كلمة',
          // `getUnit` looks here for a teacher's recording.
          media: [],
        })),
      findFirst: async () => null,
    },
    vocabularyProgress: {
      // The words of a finished unit are learned; everything else is not.
      findMany: async ({ where }: { where?: { itemId?: { in: string[] } } } = {}) =>
        (where?.itemId?.in ?? [])
          .filter((id) => finished.some((unitId) => id === wordOf(unitId)))
          .map((itemId) => ({ itemId, learnedAt: new Date() })),
      count: async ({ where }: { where: { itemId: { in: string[] } } }) =>
        where.itemId.in.filter((id) => finished.some((unitId) => id === wordOf(unitId))).length,
    },
    unitSection: { findMany: async () => [], findFirst: async () => null },
    sectionProgress: { findMany: async () => [], count: async () => 0 },
    question: {
      // A unit named in `withTest` has test questions; its other parts stay
      // empty, so the only work in it is the word and the test.
      count: async ({ where }: { where: { unitId: string; purpose: QuestionPurpose } }) =>
        where.purpose === QuestionPurpose.ASSESSMENT && withTest.includes(where.unitId) ? 1 : 0,
      findMany: async ({ where }: { where?: { unitId?: string | { in: string[] } } } = {}) =>
        where?.unitId === undefined
          ? []
          : unitsAsked(where.unitId)
              .filter((unitId) => withTest.includes(unitId))
              .map((unitId) => ({
                unitId,
                purpose: QuestionPurpose.ASSESSMENT,
                needsReview: false,
              })),
    },
    activityAttempt: {
      findMany: async () => [],
      findFirst: async () => null,
      count: async () => 0,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'a1', ...data }),
    },
  };

  const prisma = {
    forSchool: async <T>(_school: string, work: (t: typeof tx) => Promise<T>) => work(tx),
    forStudent: async <T>(_school: string, _user: string, work: (t: typeof tx) => Promise<T>) =>
      work(tx),
  } as unknown as PrismaService;

  return new LearningService(prisma, settingsWith(overrides), new QuestionEngineService());
}

/** Her units, as the trail screen receives them. */
const TRAIL = [
  { id: 'u1', title: 'Unit 1' },
  { id: 'u2', title: 'Unit 2' },
  { id: 'u3', title: 'Unit 3' },
];

describe('LearningService unit sequence (client, 2026-12-21)', () => {
  it('holds Unit 2 shut until Unit 1 is finished', async () => {
    const service = trailOver(TRAIL);

    const units = await service.listUnits(student);

    expect(units[0].lock.locked).toBe(false);
    expect(units[1].lock.locked).toBe(true);
    expect(units[1].lock.afterUnitTitle).toBe('Unit 1');
    expect(units[2].lock.locked).toBe(true);
  });

  /**
   * The lock is the rule, not the screen's reading of it. A girl who types
   * the address of a unit she has not reached is refused, so its words and
   * its grammar never leave the database.
   */
  it('refuses a unit she has not reached, however she asks for it', async () => {
    const service = trailOver(TRAIL);

    await expect(service.getUnit(student, 'u2')).rejects.toThrow(/Unit 1/);
    await expect(service.startActivity(student, 'u2')).rejects.toThrow(/Unit 1/);
    await expect(service.startActivity(student, 'u2', QuestionPurpose.ASSESSMENT)).rejects.toThrow(
      /Unit 1/,
    );
  });

  it('opens Unit 2 once Unit 1 is finished, and no further', async () => {
    const service = trailOver(TRAIL, ['u1']);

    const units = await service.listUnits(student);

    expect(units[1].lock.locked).toBe(false);
    expect(units[2].lock.locked).toBe(true);
    expect(units[2].lock.afterUnitTitle).toBe('Unit 2');
    await expect(service.getUnit(student, 'u2')).resolves.toBeTruthy();
  });

  it('opens Unit 3 once Unit 2 is finished', async () => {
    const service = trailOver(TRAIL, ['u1', 'u2']);

    const units = await service.listUnits(student);

    expect(units.some((unit) => unit.lock.locked)).toBe(false);
    await expect(service.getUnit(student, 'u3')).resolves.toBeTruthy();
  });

  /**
   * The one that would be easiest to get wrong. A unit whose assessment the
   * teacher has not written yet can never reach 100%, so gating on the
   * course's own completion figure would shut the rest of the course for
   * good. Only parts with something in them count.
   */
  it('does not wait for a part the teacher has not written', async () => {
    // Unit 1 holds one word, which she has learned. Its grammar, activity and
    // assessment are all empty — and that is the whole unit, as far as she
    // can act on it.
    const service = trailOver(TRAIL, ['u1']);

    const units = await service.listUnits(student);

    expect(units[0].progress.isComplete).toBe(false);
    expect(units[1].lock.locked).toBe(false);
  });

  /**
   * Welcome and Grammar Review are revision material (client, 2026-08-31).
   * They are open throughout, and an unfinished one does not hold the next
   * themed unit shut.
   */
  it('leaves revision material open, and lets the unit after it open too', async () => {
    const course = [
      { id: 'u1', title: 'Unit 1' },
      { id: 'welcome', title: 'Welcome', counts: false },
      { id: 'u2', title: 'Unit 2' },
    ];

    const nothingDone = await trailOver(course).listUnits(student);

    // The Welcome unit is open from the start, and Unit 2 waits for Unit 1 —
    // the unit before it that counts — not for the Welcome unit sitting
    // between them.
    expect(nothingDone[1].lock.locked).toBe(false);
    expect(nothingDone[2].lock.afterUnitTitle).toBe('Unit 1');

    // And an untouched Welcome unit does not hold Unit 2 shut once Unit 1 is
    // finished.
    const unitOneDone = await trailOver(course, ['u1']).listUnits(student);

    expect(unitOneDone[2].lock.locked).toBe(false);
  });

  it('opens the first unit of the course to a girl who has done nothing', async () => {
    const service = trailOver(TRAIL);

    await expect(service.getUnit(student, 'u1')).resolves.toBeTruthy();
  });

  it('opens every unit where the school has turned the sequence off', async () => {
    const service = trailOver(TRAIL, [], { [SETTING_KEYS.LEARNING_UNIT_SEQUENCE]: false });

    const units = await service.listUnits(student);

    expect(units.some((unit) => unit.lock.locked)).toBe(false);
    await expect(service.getUnit(student, 'u3')).resolves.toBeTruthy();
  });
});

/**
 * A test the teacher has made optional (teacher, 2026-12-23).
 *
 * A test that has to be passed is a door, and a door nobody can open yet
 * stops a whole class where it stands: a test written before the material,
 * one whose questions are wrong, a girl who cannot sit it this week. The
 * teacher can take one test out of the sequence without deleting its
 * questions, and the girls who want to sit it still can.
 *
 * Unit 1 here holds one word, which she has learned, and a test she has not
 * passed. Everything else in it is empty, so the test is the only thing left
 * between her and Unit 2.
 */
describe('LearningService when the teacher has made the test optional', () => {
  const WITH_TEST = ['u1'];

  it('holds the next unit shut while the test is required', async () => {
    const service = trailOver(TRAIL, ['u1'], {}, WITH_TEST);

    const units = await service.listUnits(student);

    expect(units[0].progress.assessment.empty).toBe(false);
    expect(units[0].progress.assessment.percent).toBe(0);
    expect(units[1].lock.locked).toBe(true);
    expect(units[1].lock.afterUnitTitle).toBe('Unit 1');
  });

  it('opens the next unit once the test no longer has to be passed', async () => {
    const service = trailOver(
      TRAIL,
      ['u1'],
      { [SETTING_KEYS.ASSESSMENT_REQUIRED]: false },
      WITH_TEST,
    );

    const units = await service.listUnits(student);

    expect(units[1].lock.locked).toBe(false);
    await expect(service.getUnit(student, 'u2')).resolves.toBeTruthy();
  });

  it('leaves an optional test out of how far through the unit she is', async () => {
    const required = await trailOver(TRAIL, ['u1'], {}, WITH_TEST).listUnits(student);
    const optional = await trailOver(
      TRAIL,
      ['u1'],
      { [SETTING_KEYS.ASSESSMENT_REQUIRED]: false },
      WITH_TEST,
    ).listUnits(student);

    // The same work, counted against a unit that no longer includes the test.
    expect(optional[0].progress.overallPercent).toBeGreaterThan(
      required[0].progress.overallPercent,
    );
    expect(optional[0].progress.notCounted).toContain('assessment');
    expect(required[0].progress.notCounted).not.toContain('assessment');
    expect(optional[0].progress.assessmentRequired).toBe(false);
  });

  /**
   * The half of this that is easy to leave out. A test that no longer opens
   * the next unit but still counts towards the unit's own percentage leaves a
   * girl who has done everything else short of 100% for ever, which reads as
   * unfinished work she cannot do anything about.
   *
   * Only the test is unfinished here: the empty parts of the unit are counted
   * as done, which is a setting of its own.
   */
  it('lets a girl who skips an optional test still finish the unit', async () => {
    const asIfFilled = { [SETTING_KEYS.PROGRESS_EMPTY_COUNTS_AS_COMPLETE]: true };

    const required = await trailOver(TRAIL, ['u1'], asIfFilled, WITH_TEST).listUnits(student);
    const optional = await trailOver(
      TRAIL,
      ['u1'],
      { ...asIfFilled, [SETTING_KEYS.ASSESSMENT_REQUIRED]: false },
      WITH_TEST,
    ).listUnits(student);

    expect(required[0].progress.overallPercent).toBeLessThan(100);
    expect(required[0].progress.isComplete).toBe(false);

    expect(optional[0].progress.overallPercent).toBe(100);
    expect(optional[0].progress.isComplete).toBe(true);
  });

  /** It is optional, not withdrawn: a girl who wants to sit it still may. */
  it('still offers her the test', async () => {
    const service = trailOver(
      TRAIL,
      ['u1'],
      { [SETTING_KEYS.ASSESSMENT_REQUIRED]: false },
      WITH_TEST,
    );

    const units = await service.listUnits(student);

    expect(units[0].progress.assessmentState.questionCount).toBe(1);
    expect(units[0].progress.assessmentState.canStart).toBe(true);
  });

  it('counts the test where the teacher has said so in as many words', async () => {
    const service = trailOver(
      TRAIL,
      ['u1'],
      { [SETTING_KEYS.ASSESSMENT_REQUIRED]: true },
      WITH_TEST,
    );

    const units = await service.listUnits(student);

    expect(units[0].progress.assessmentRequired).toBe(true);
    expect(units[1].lock.locked).toBe(true);
  });

  /**
   * An empty test was never a door, so making it optional cannot shut one —
   * and cannot cost her any of the progress she had.
   */
  it('takes nothing away from a unit whose test has no questions', async () => {
    const required = await trailOver(TRAIL, ['u1']).listUnits(student);
    const optional = await trailOver(TRAIL, ['u1'], {
      [SETTING_KEYS.ASSESSMENT_REQUIRED]: false,
    }).listUnits(student);

    expect(optional[1].lock.locked).toBe(required[1].lock.locked);
    expect(optional[0].progress.overallPercent).toBeGreaterThanOrEqual(
      required[0].progress.overallPercent,
    );
  });
});

/**
 * The teacher's own hand on the attempt limit (teacher, 2026-12-22).
 *
 * Two tries is the rule, and a rule is no use if it cannot be lifted: a class
 * sitting the test together, a girl whose tablet died halfway through. She
 * can set the number, and she can open the test until a moment she chooses —
 * after which her own limit is back with nobody having to remember it, which
 * is the point, because the lesson she opened it for is exactly when she has
 * no attention to spare.
 */
describe('LearningService when the teacher opens the test for a while', () => {
  const spent = {
    assessmentQuestions: 4,
    assessmentAttempts: [
      { scorePercent: 40, passed: false },
      { scorePercent: 60, passed: false },
    ],
  };

  const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

  // A unit whose words are learned and whose grammar is read, so the only
  // thing that can stand between her and the test is the attempt limit.
  const word = (id: string) => ({ id, status: ContentStatus.PUBLISHED, unitId: 'u1' });
  const learned = (itemId: string) => ({ id: `p-${itemId}`, itemId, learnedAt: new Date() });
  const grammarSection = (id: string) => ({
    id,
    unitId: 'u1',
    type: { progressComponent: 'grammar' },
  });

  it('stops her when her tries are spent and nothing is open', async () => {
    const service = serviceOver(spent, { 'assessment.max_attempts': 2 });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.canStart).toBe(false);
    expect(assessmentState.blockedBecause).toBe('no_attempts_left');
  });

  it('lets her sit it again while the test is open', async () => {
    const service = serviceOver(spent, {
      'assessment.max_attempts': 2,
      'assessment.attempts_open_until': inAnHour(),
    });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.canStart).toBe(true);
    expect(assessmentState.blockedBecause).toBeNull();
    expect(assessmentState.attemptsLeft).toBeNull();
  });

  it('still shows the teacher the rule she set underneath', async () => {
    // Otherwise an opening reads as the limit having been lost, and the next
    // person to look cannot tell what the test goes back to.
    const service = serviceOver(spent, {
      'assessment.max_attempts': 2,
      'assessment.attempts_open_until': inAnHour(),
    });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.savedMaxAttempts).toBe(2);
    expect(assessmentState.attemptsOpenUntil).not.toBeNull();
  });

  it('closes by itself once the moment passes', async () => {
    const service = serviceOver(spent, {
      'assessment.max_attempts': 2,
      'assessment.attempts_open_until': anHourAgo(),
    });

    const { assessmentState } = await service.unitProgress(student, 'u1');

    expect(assessmentState.canStart).toBe(false);
    expect(assessmentState.blockedBecause).toBe('no_attempts_left');
    expect(assessmentState.attemptsOpenUntil).toBeNull();
  });

  it('refuses her at the door when the opening has passed', async () => {
    const service = serviceOver(
      {
        ...spent,
        drawn: 4,
        vocabularyItem: [word('w1')],
        vocabularyProgress: [learned('w1')],
        unitSection: [grammarSection('s1')],
        sectionProgress: [{ sectionId: 's1' }],
      },
      { 'assessment.max_attempts': 2, 'assessment.attempts_open_until': anHourAgo() },
    );

    await expect(
      service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT),
    ).rejects.toThrow(/tries/i);
  });

  it('opens the door while it is open, and not only the screen', async () => {
    // The screen and the door must agree: being told she has a try and then
    // refused it is worse than being told she has none.
    const service = serviceOver(
      {
        ...spent,
        drawn: 4,
        vocabularyItem: [word('w1')],
        vocabularyProgress: [learned('w1')],
        unitSection: [grammarSection('s1')],
        sectionProgress: [{ sectionId: 's1' }],
      },
      { 'assessment.max_attempts': 2, 'assessment.attempts_open_until': inAnHour() },
    );

    // Admission is what this is about: she is let in rather than turned away
    // at the limit. What the attempt then draws is the question engine's
    // business, and has tests of its own.
    await expect(
      service.startActivity(student, 'u1', QuestionPurpose.ASSESSMENT),
    ).resolves.toBeDefined();
  });

  it('leaves the practice activity alone, which has a limit of its own', async () => {
    // The opening is for the test. A practice activity is unlimited by its
    // own rule and must not start depending on a setting meant for the test.
    const service = serviceOver(
      {
        questions: 4,
        drawn: 4,
        attempts: [{ scorePercent: 50 }],
        vocabularyItem: [word('w1')],
        vocabularyProgress: [learned('w1')],
      },
      { 'assessment.attempts_open_until': anHourAgo(), 'activity.max_attempts': null },
    );

    await expect(
      service.startActivity(student, 'u1', QuestionPurpose.ACTIVITY),
    ).resolves.toBeDefined();
  });
});
