/**
 * Opens a girl's home screen against the real database, without being her.
 *
 * Every other check here asks what a stranger can see, which stops at the
 * sign-in. The screen that broke is behind it, and nobody can answer for it
 * without either her password — which is hers — or the teacher opening the
 * site herself. So this runs the API's own code, the same `listUnits` the
 * screen calls, against production data, through the same restricted role the
 * running service uses, with the same row-level policies in force.
 *
 * Read-only: it lists units and counts progress. It writes nothing, and it
 * names nobody — a school, a count and a time, never a girl.
 *
 *   DIRECT_URL=…  DATABASE_URL=…  node tooling/deploy/verify-student-home.mjs
 *
 * DIRECT_URL is used once, to find one account to stand in for; DATABASE_URL
 * is the connection the API itself runs on, and everything that matters
 * happens on it.
 */
import 'reflect-metadata';
// Not a bare '@prisma/client': Node resolves an ESM import from this file's
// directory upwards, and the client lives in apps/api/node_modules. The shim
// resolves it against the API's own manifest, which is what this means.
import { PrismaClient } from '../prisma-client.mjs';

const DIRECT = process.env.DIRECT_URL;

if (!DIRECT || !process.env.DATABASE_URL) {
  console.error('Both DIRECT_URL and DATABASE_URL are needed.');
  console.error('DATABASE_URL must be the app_user connection the running API uses.');
  process.exit(2);
}

const dist = (path) => new URL(`../../apps/api/dist/${path}`, import.meta.url).href;

let PrismaService;
let SettingsService;
let QuestionEngineService;
let LearningService;
let withSettingsCache;

try {
  ({ PrismaService } = await import(dist('prisma/prisma.service.js')));
  ({ SettingsService } = await import(dist('settings/settings.service.js')));
  ({ QuestionEngineService } = await import(dist('questions/question-engine.service.js')));
  ({ LearningService } = await import(dist('learning/learning.service.js')));
  ({ withSettingsCache } = await import(dist('settings/settings-cache.js')));
} catch (error) {
  console.error('The API has not been built. Run: npm run build -w @courses/api');
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/**
 * One account per school to stand in for, found through the owner connection.
 *
 * It has to be the owner: the policies answer a question asked without a
 * school with nothing, and the school is exactly what is being looked up.
 * Only the two ids travel on; no name is read at all.
 */
async function standIns() {
  const owner = new PrismaClient({ datasourceUrl: DIRECT });

  try {
    return await owner.$queryRawUnsafe(`
      SELECT DISTINCT ON (u.school_id)
        u.id         AS user_id,
        u.school_id  AS school_id,
        s.name       AS school
      FROM users u
      JOIN student_profiles p ON p.user_id = u.id
      LEFT JOIN schools s ON s.id = u.school_id
      WHERE u.deleted_at IS NULL AND u.status = 'ACTIVE'
      ORDER BY u.school_id, u.created_at
    `);
  } finally {
    await owner.$disconnect();
  }
}

/**
 * What the screen cost, in trips to the database.
 *
 * Time measured from here is mostly distance — the service sits beside the
 * database and this does not — but the number of round trips is the same
 * wherever it is run from, and it is what multiplies as the teacher adds
 * units. So that is the figure to work against.
 */
function reportQueries(seen, unitCount) {
  let total = 0;
  for (const count of seen.values()) total += count;

  console.log(
    `       ${total} queries for the screen, about ${Math.round(total / Math.max(unitCount, 1))} a unit:`,
  );

  const worst = [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
  for (const [shape, count] of worst) {
    console.log(`         ${String(count).padStart(3)} ×  ${shape}`);
  }
}

async function main() {
  console.log('\nOpening a girl\'s home screen through the API\'s own code\n');

  const girls = await standIns();

  if (girls.length === 0) {
    console.log('  No active student accounts at all. Nothing to open.\n');
    process.exit(1);
  }

  // The service's own connection: the restricted role, with the policies in
  // force. It refuses to start on a role that can ignore them, which is the
  // first thing this proves.
  //
  // It is asked for its queries as well, because the screen's cost is the
  // number of times it goes to the database and back, and that is a number
  // worth seeing rather than guessing at. Prisma reports the statement with
  // its values still held apart, so what is counted here is shapes — never a
  // girl's name, her answers or anything she typed.
  const prisma = new PrismaService({ log: [{ emit: 'event', level: 'query' }] });
  const seen = new Map();
  let counting = false;

  prisma.$on('query', ({ query }) => {
    if (!counting) return;
    const shape = query.length > 80 ? `${query.slice(0, 80)}…` : query;
    seen.set(shape, (seen.get(shape) ?? 0) + 1);
  });

  await prisma.onModuleInit();
  record('The API connects as a role the policies apply to', true, 'the service refuses any other');

  const learning = new LearningService(prisma, new SettingsService(prisma), new QuestionEngineService());

  try {
    for (const girl of girls) {
      const actor = { userId: girl.user_id, schoolId: girl.school_id, role: 'STUDENT' };
      seen.clear();
      counting = true;
      const started = Date.now();

      try {
        // Inside a settings cache, as every real request is: the API wraps
        // each one, and without it this would count round trips no girl ever
        // makes.
        const units = await withSettingsCache(() => learning.listUnits(actor));
        const elapsed = Date.now() - started;
        counting = false;
        const locked = units.filter((unit) => unit.lock?.locked).length;
        const open = units.length - locked;

        record(
          `${girl.school ?? '(no school)'}: her home screen answers`,
          units.length > 0,
          `${units.length} unit${units.length === 1 ? '' : 's'} in ${elapsed} ms — ${open} open, ${locked} waiting`,
        );

        // The bar is the limit that would actually break the screen, not a
        // stopwatch. This runs from a build runner, which is farther from the
        // database than the service is — they share a region and this does
        // not — so the seconds measured here are not the seconds a girl
        // waits, and a bar set on them would be a number nobody chose.
        //
        // What does break the screen is one unit outgrowing the transaction
        // it runs in: that is a 500, and it is how this check caught the
        // failure in the first place. So that is what is asserted, with the
        // per-unit figure printed because it is the number that grows as the
        // teacher adds units.
        const each = Math.round(elapsed / units.length);
        record(
          `${girl.school ?? '(no school)'}: and no unit outgrows its transaction`,
          each < 20_000,
          `about ${each} ms a unit, ${elapsed} ms in all — measured from here, farther from the database than the service is`,
        );

        for (const unit of units) {
          const p = unit.progress;
          console.log(
            `       ${String(unit.orderIndex).padStart(2)}. ${unit.title}` +
              `${unit.lock?.locked ? `  [waiting for ${unit.lock.afterUnitTitle}]` : ''}` +
              `  ${p.overallPercent}%${p.isComplete ? ' — finished' : ''}`,
          );
        }

        reportQueries(seen, units.length);
      } catch (error) {
        record(
          `${girl.school ?? '(no school)'}: her home screen answers`,
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } finally {
    await prisma.$disconnect();
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    failed.length === 0
      ? '\n  Every home screen opened.\n'
      : `\n  ${failed.length} failed.\n`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
