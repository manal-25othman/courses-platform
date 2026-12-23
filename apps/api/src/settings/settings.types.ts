import { SettingScope } from '@prisma/client';

/**
 * Where to look for a setting, from most specific to least specific.
 *
 * Resolution walks this list in order and returns the first match, falling back
 * to the GLOBAL value. This is what lets one assessment override the passing
 * score without affecting any other (ARCHITECTURE 1.1, 5.9).
 */
export interface SettingScopeRef {
  scope: SettingScope;
  scopeId: string | null;
}

/** Keys confirmed during architecture review. Typos become compile errors. */
export const SETTING_KEYS = {
  ASSESSMENT_PASSING_SCORE: 'assessment.passing_score',
  ASSESSMENT_MAX_ATTEMPTS: 'assessment.max_attempts',
  ASSESSMENT_RESULT_POLICY: 'assessment.result_policy',
  ACTIVITY_MAX_ATTEMPTS: 'activity.max_attempts',
  PROGRESS_WEIGHTS: 'progress.weights',
  PROGRESS_EMPTY_COUNTS_AS_COMPLETE: 'progress.empty_component_counts_as_complete',
  VOCABULARY_COMPLETION_RULE: 'vocabulary.completion_rule',
  AUDIO_PROVIDER: 'audio.provider',
  RANDOMIZATION_SHUFFLE_QUESTIONS: 'randomization.shuffle_questions',
  RANDOMIZATION_SHUFFLE_OPTIONS: 'randomization.shuffle_options',
  RANDOMIZATION_MATCHING_BOTH_COLUMNS: 'randomization.matching_shuffle_both_columns',
  GAMES_AFFECTS_COMPLETION: 'games.affects_completion',
  GAMES_AFFECTS_SCORE: 'games.affects_score',
  GAMES_AFFECTS_PROGRESS: 'games.affects_progress',
  UI_LANGUAGE: 'ui.language',
  /** Hosts a grammar video address may point at. */
  GRAMMAR_VIDEO_HOSTS: 'grammar.video_allowed_hosts',
  /** Whether grammar and the assessment unlock in order (SRS 21, 22). */
  LEARNING_SEQUENTIAL_UNLOCK: 'learning.sequential_unlock',
  /**
   * Whether the units of a course open one after another (client, 2026-12-21).
   *
   * Absent means on, as the section sequence reads its own setting: a school
   * that has never touched this gets the sequence the client asked for, and
   * turning it off is a deliberate act.
   */
  LEARNING_UNIT_SEQUENCE: 'learning.unit_sequence',
  /** How many questions one assessment attempt asks. */
  ASSESSMENT_QUESTION_COUNT: 'assessment.question_count',
  /**
   * A moment until which the attempt limit does not apply (teacher, 2026-12-22).
   *
   * Set while a class is sitting the test together, or after a girl lost her
   * connection halfway through. It ends by itself, because the lesson it was
   * opened for is exactly when nobody has attention to spare for putting a
   * limit back.
   */
  ASSESSMENT_ATTEMPTS_OPEN_UNTIL: 'assessment.attempts_open_until',
  /**
   * Whether this unit's test has to be passed to finish the unit (teacher,
   * 2026-12-23).
   *
   * Absent means yes, which is how every unit has behaved until now. Turned
   * off, the test stays where it is and she may still sit it — it simply
   * stops standing between her and the next unit, and stops being counted in
   * how far through the unit she is, so a girl who skips it can still reach
   * 100%. A test nobody may pass yet should not be the thing that freezes a
   * whole class's progress.
   */
  ASSESSMENT_REQUIRED: 'assessment.required',
  /**
   * Which stored question kinds Grammar Adventure may build obstacles from.
   * A setting, because whether a kind carries grammar is a curriculum's
   * business rather than a rule in code.
   */
  GAMES_ADVENTURE_TYPES: 'games.grammar_adventure.types',
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];
