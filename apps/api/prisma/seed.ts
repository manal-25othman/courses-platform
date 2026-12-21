/**
 * Seeds the confirmed configuration values.
 *
 * Every value here comes from a decision recorded in docs/SRS.md and
 * docs/ARCHITECTURE.md. They live in the database, not in the code, so they can
 * be changed later without a rebuild. Nothing here is invented.
 *
 * Safe to run more than once: existing values are left untouched, so a value an
 * administrator has changed is never silently reset back to the default.
 *
 * Run with: npm run db:seed
 */
import { PrismaClient, SettingScope } from '@prisma/client';

// Maintenance scripts connect with DIRECT_URL, the owner connection. The
// running application uses the restricted role instead, which the row-level
// policies apply to. See prisma/migrations/*_tenant_isolation_rls.
const prisma = new PrismaClient({
  datasourceUrl: process.env.DIRECT_URL ?? process.env.DATABASE_URL,
});

/** key -> value, with the SRS reference that confirmed it. */
const GLOBAL_SETTINGS: Array<{ key: string; value: unknown; source: string }> = [
  // --- Assessment (SRS 17, 18, 19, 47) ---
  { key: 'assessment.passing_score', value: 80, source: 'SRS 17' },
  { key: 'assessment.max_attempts', value: 2, source: 'SRS 18' },
  { key: 'assessment.result_policy', value: 'highest', source: 'SRS 19' },

  // --- Activities (SRS 9) ---
  // null = unlimited retries. The 2-attempt cap applies to assessments only.
  { key: 'activity.max_attempts', value: null, source: 'SRS 9' },

  // --- Progress weighting (SRS 21) — equal quarters ---
  {
    key: 'progress.weights',
    value: { vocabulary: 25, grammar: 25, activity: 25, assessment: 25 },
    source: 'SRS 21',
  },
  // What a part of a unit with nothing in it is worth. False means it is not
  // done, so a unit the teacher has not finished preparing cannot be completed
  // by a student. True was the original behaviour and handed out a free
  // quarter per missing part, which made an empty unit read as 100% done.
  { key: 'progress.empty_component_counts_as_complete', value: false, source: 'Phase 6.5' },

  // --- Vocabulary completion (SRS 22) ---
  // A word counts as learned once it has been seen AND its audio played.
  // Raised from 'seen_and_audio_played' on the client's instruction
  // (2026-08-30): a word now also needs a short check answered correctly,
  // because opening a card is not learning what is on it.
  { key: 'vocabulary.completion_rule', value: 'seen_audio_and_checked', source: 'SRS 22, amended' },

  // --- Audio (SRS 7) ---
  { key: 'audio.provider', value: 'browser', source: 'SRS 7' },

  // --- Randomization (SRS 11, 55) ---
  { key: 'randomization.shuffle_questions', value: true, source: 'SRS 11' },
  { key: 'randomization.shuffle_options', value: true, source: 'SRS 11' },
  { key: 'randomization.matching_shuffle_both_columns', value: true, source: 'SRS 55' },

  // --- Games (SRS 13.1) — motivation only, no effect on outcomes ---
  { key: 'games.affects_completion', value: false, source: 'SRS 13.1' },
  { key: 'games.affects_score', value: false, source: 'SRS 13.1' },
  { key: 'games.affects_progress', value: false, source: 'SRS 13.1' },

  // --- Interface (SRS 39) — English for all roles ---
  { key: 'ui.language', value: 'en', source: 'SRS 39' },

  // Where a grammar video may be hosted. A list rather than a rule in code so
  // the client can add a host without a release. Only free hosts a teacher
  // already uses are here; nothing is paid for, and an address on any other
  // host is refused when it is entered rather than embedded silently.
  {
    key: 'grammar.video_allowed_hosts',
    value: ['youtube.com', 'www.youtube.com', 'youtu.be', 'drive.google.com'],
    source: 'Client, 2026-08-31',
  },

  // Whether grammar waits for vocabulary, and the assessment for both.
  { key: 'learning.sequential_unlock', value: true, source: 'Client, 2026-08-31' },

  // Whether the units open one after another: she reaches Unit 2 by finishing
  // Unit 1. Absent means on, so this row states the default rather than
  // creating it.
  { key: 'learning.unit_sequence', value: true, source: 'Client, 2026-12-21' },

  // How many questions one assessment attempt asks. Ten makes the 80% pass
  // mark exactly eight right out of ten, which is a figure a student and a
  // teacher can both read off without arithmetic.
  { key: 'assessment.question_count', value: 10, source: 'Client, 2026-09-02' },
];

async function main(): Promise<void> {
  console.log('Seeding confirmed configuration values...\n');

  let created = 0;
  let kept = 0;

  for (const { key, value, source } of GLOBAL_SETTINGS) {
    // Note: `upsert` is deliberately not used here. The unique constraint
    // includes `scopeId`, which is NULL for global settings, and PostgreSQL
    // treats NULLs as distinct — so an upsert keyed on it would insert
    // duplicates. Look the row up explicitly instead.
    const existing = await prisma.setting.findFirst({
      where: { scope: SettingScope.GLOBAL, scopeId: null, key },
    });

    if (existing) {
      kept += 1;
      console.log(`  = ${key} (already set, left unchanged)`);
      continue;
    }

    await prisma.setting.create({
      data: {
        scope: SettingScope.GLOBAL,
        scopeId: null,
        key,
        value: value as never,
      },
    });
    created += 1;
    console.log(`  + ${key} = ${JSON.stringify(value)}   (${source})`);
  }

  console.log(`\nDone. ${created} created, ${kept} already present.`);
}

main()
  .catch((error: unknown) => {
    console.error('Seeding failed:', error);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
