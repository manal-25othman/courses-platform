/**
 * Brings a new production database up to the current migration, and proves it.
 *
 * The 18 migrations must go on through Prisma rather than by pasting them into
 * a SQL console. Prisma's ledger is not bookkeeping here: `least_privilege`
 * begins by revoking `app_user`'s access to `_prisma_migrations`, a table only
 * Prisma creates, so pasted by hand that file aborts and everything after its
 * first statement never runs — leaving the old `settings` policy in place,
 * which let any school change a global setting for every school. The database
 * looks finished and is not.
 *
 * So this script runs the deploy, and then checks the result against the shape
 * a correct chain produces rather than trusting that it worked.
 *
 * Usage — the connection string arrives in the environment, never on the
 * command line, so it stays out of shell history and process listings:
 *
 *   DIRECT_URL=… node tooling/deploy/production-database.mjs check
 *   DIRECT_URL=… node tooling/deploy/production-database.mjs apply
 *
 * `check` reads only: it reports what the database is and what is pending.
 * `apply` runs the deploy and then the same checks. Both refuse to touch a
 * database that looks like a development one.
 */
import { spawnSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readdirSync, existsSync } from 'node:fs';
import { PrismaClient } from '../prisma-client.mjs';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const PRISMA_CLI = require.resolve('prisma/build/index.js');
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/api');

/**
 * The SHAPE every production database must have, whatever it holds.
 *
 * These are structural facts — tables, policies, functions — and they are as
 * true of a live database with four schools in it as of an empty one on its
 * first day. Nothing here says anything about content; that is deliberate.
 */
/**
 * How many migrations this repository contains.
 *
 * Counted, not written down. The number was hardcoded and went stale twice:
 * once at 17, when Grammar Adventure's migration existed and production had
 * never run it, and again at 18, when the case-insensitive username migration
 * applied perfectly and the run went red for finding one migration too *many*.
 * A number a human has to remember to bump is a number that will be wrong, and
 * the second failure is the worse kind — it cries wolf over a good deploy, and
 * a check nobody believes is a check nobody reads.
 *
 * Every directory here is a migration Prisma will apply, so the directory
 * listing is the same fact the ledger should agree with. Comparing the two
 * still catches a database left behind — applied < present, the Grammar
 * Adventure case — and now also catches a database that has had something
 * applied to it from outside this repository.
 */
function migrationsInRepository() {
  const dir = join(API_DIR, 'prisma', 'migrations');

  if (!existsSync(dir)) {
    throw new Error(`No migrations directory at ${dir} — is this the repository root?`);
  }

  const found = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'migration.sql')))
    .length;

  // A repository with no migrations cannot be right, and would otherwise make
  // "0 applied" look like a pass against an empty database.
  if (found === 0) {
    throw new Error(`No migrations found in ${dir}.`);
  }

  return found;
}

const EXPECTED = {
  migrations: migrationsInRepository(),
  // 25 before grades. grade_levels and class_sections took it to 27, and each
  // of them carries a tenant_isolation policy, so the policy count rose by two
  // -- plus one for grade_isolation, the restrictive policy on courses that
  // keeps a girl inside her own grade's curriculum.
  tables: 27,
  policies: 37,
  securityDefinerFunctions: 11,
  forcedTables: 24,
  // The three that carry no policy on purpose: the migration ledger, and the
  // two token tables written before any school is known.
  withoutForcedRls: ['_prisma_migrations', 'password_reset_tokens', 'refresh_tokens'],
};

/**
 * The tables that hold a school's own work.
 *
 * They used to be checked for being empty, which was true on the day this
 * script was written and false ever after. They are now counted before and
 * after a migration, and the count may only go up: what matters on a live
 * database is not that it is empty but that a migration did not take anything
 * away.
 */
const TENANT_TABLES = [
  'schools',
  'users',
  'courses',
  'units',
  'unit_sections',
  'questions',
  'vocabulary_items',
  'activity_attempts',
  'media_assets',
];

const results = [];

/**
 * How many rows each tenant table holds right now.
 *
 * Tolerates a table that does not exist yet, because this is taken before the
 * migrations run as well as after: on a database's first day there is nothing
 * to count, and that is not a fault.
 */
async function census(db) {
  const counts = new Map();
  const unreadable = [];

  for (const table of TENANT_TABLES) {
    try {
      const [row] = await db.$queryRawUnsafe(`SELECT count(*) AS n FROM "${table}"`);
      counts.set(table, Number(row.n));
    } catch {
      unreadable.push(table);
    }
  }

  return { counts, unreadable };
}

/** "schools=4, users=10, …", or a plain word when there is nothing to say. */
function describeCensus({ counts }) {
  const held = [...counts].filter(([, n]) => n > 0);
  return held.length === 0
    ? 'every tenant table empty'
    : held.map(([table, n]) => `${table}=${n}`).join(', ');
}
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

/**
 * Says where a connection points without saying how to get in.
 *
 * Everything this script prints ends up in a terminal that somebody may later
 * screenshot or paste, so the password never appears in any output.
 */
function describe(url) {
  const value = url.trim();

  // Checked before parsing, not after. `new URL` happily reads
  // "postgres.abc:pass@host/db" as the scheme "postgres.abc:" and puts the
  // password in the path, which this function would then have printed.
  if (/^psql\s/i.test(value)) {
    throw new Error(
      'That is the psql command line, not a connection URL. In Supabase\'s Connect ' +
        'panel, switch the format from "psql" to "URI" — it is the one that starts ' +
        'postgresql:// — and copy that instead.',
    );
  }

  if (!/^postgres(ql)?:\/\//i.test(value)) {
    throw new Error(
      'The connection string does not begin with postgresql:// . Copy the URI form ' +
        'from Supabase\'s Connect panel rather than a snippet for a language or tool.',
    );
  }

  try {
    const parsed = new URL(value);

    // Parses, but Supabase's placeholder is still in it. Worth catching here
    // rather than as a puzzling authentication failure later.
    if (/[[\]]/.test(parsed.username) || /%5B|%5D/i.test(parsed.password)) {
      throw new Error(
        'The connection string still contains Supabase\'s [YOUR-PASSWORD] placeholder. ' +
          'Replace those brackets and the text between them with the database password.',
      );
    }

    return {
      host: parsed.hostname,
      port: parsed.port || '5432',
      database: parsed.pathname.replace(/^\//, '') || '(default)',
      user: parsed.username || '(unset)',
    };
  } catch (caught) {
    if (caught instanceof Error && caught.message.startsWith('The connection string')) {
      throw caught;
    }

    // The shape is already known good, so a parse failure leaves one cause.
    throw new Error(
      'The password contains a # or a / , which have to be percent-encoded before a ' +
        'connection URL can be read: # becomes %23 and / becomes %2F. Encode those two ' +
        '(and @ as %40, : as %3A if present) and save the secret again.',
    );
  }
}

/**
 * Refuses to run against anything that looks like somebody's own machine.
 *
 * The failure this prevents is the expensive one: pointing a production
 * command at the development database and destroying work that is not backed
 * up anywhere.
 */
function refuseIfNotProduction(where) {
  const local = ['localhost', '127.0.0.1', '::1', '0.0.0.0'];

  if (local.includes(where.host)) {
    throw new Error(
      `Refusing to run: ${where.host} is a local database, not the production one. ` +
        'DIRECT_URL should point at the Supabase host.',
    );
  }

  if (/^(topgoal_dev|topgoal_test|topgoal_e2e|topgoal_check)$/.test(where.database)) {
    throw new Error(
      `Refusing to run: "${where.database}" is a development or test database. ` +
        'This script is only for the production one.',
    );
  }
}

function runPrisma(args, url) {
  return spawnSync(process.execPath, [PRISMA_CLI, ...args], {
    cwd: API_DIR,
    // Passed explicitly rather than inherited, so a stray .env on the machine
    // cannot redirect this at a different database than the one checked above.
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
    encoding: 'utf8',
  });
}

async function verify(db, before, after) {
  console.log('\nChecking the result:\n');

  const [counts] = await db.$queryRaw`
    SELECT
      (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL) AS migrations,
      (SELECT count(*) FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE')          AS tables,
      (SELECT count(*) FROM pg_policies WHERE schemaname = 'public')          AS policies,
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef)                           AS secdef,
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relforcerowsecurity)                                          AS forced
  `;

  const n = (v) => Number(v);
  const expect = (label, actual, wanted) =>
    record(label, n(actual) === wanted, `${n(actual)} (expected ${wanted})`);

  expect(`All ${EXPECTED.migrations} migrations applied`, counts.migrations, EXPECTED.migrations);
  expect('Tables created', counts.tables, EXPECTED.tables);
  expect('Row-level security policies', counts.policies, EXPECTED.policies);
  expect('SECURITY DEFINER functions', counts.secdef, EXPECTED.securityDefinerFunctions);
  expect('Tables under FORCE row-level security', counts.forced, EXPECTED.forcedTables);

  const unforced = await db.$queryRaw`
    SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relforcerowsecurity
    ORDER BY relname
  `;
  const actualUnforced = unforced.map((r) => r.relname);
  record(
    'Only the three expected tables are exempt',
    JSON.stringify(actualUnforced) === JSON.stringify(EXPECTED.withoutForcedRls),
    actualUnforced.join(', ') || 'none',
  );

  // The check that would have caught a hand-pasted chain: this policy replaced
  // one that let any school change a global setting for every school.
  const settings = await db.$queryRaw`
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'settings' ORDER BY policyname
  `;
  const settingsPolicies = settings.map((r) => r.policyname);
  record(
    'Global settings are write-protected from a single school',
    settingsPolicies.length === 4 && !settingsPolicies.includes('tenant_isolation'),
    settingsPolicies.join(', '),
  );

  const [role] = await db.$queryRaw`
    SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin
    FROM pg_roles WHERE rolname = 'app_user'
  `;
  record('The application role app_user exists', Boolean(role));
  if (role) {
    record(
      'app_user cannot bypass row-level security',
      role.rolsuper === false && role.rolbypassrls === false,
      `superuser=${role.rolsuper}, bypassrls=${role.rolbypassrls}`,
    );
    record(
      'app_user has no database or role creation rights',
      role.rolcreatedb === false && role.rolcreaterole === false,
    );
  }

  const [owned] = await db.$queryRaw`
    SELECT count(*) AS n FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    JOIN pg_roles r ON r.oid = c.relowner
    WHERE ns.nspname = 'public' AND c.relkind = 'r' AND r.rolname = 'app_user'
  `;
  record('app_user owns no table, so FORCE RLS applies to it', n(owned.n) === 0, `${n(owned.n)} owned`);

  const [pub] = await db.$queryRaw`
    SELECT count(*) AS n FROM information_schema.table_privileges
    WHERE grantee = 'PUBLIC' AND table_schema = 'public'
  `;
  record('No table is granted to PUBLIC', n(pub.n) === 0, `${n(pub.n)} grants`);

  const [ledger] = await db.$queryRaw`
    SELECT count(*) AS n FROM information_schema.table_privileges
    WHERE grantee = 'app_user' AND table_name = '_prisma_migrations'
  `;
  record('app_user cannot touch the migration ledger', n(ledger.n) === 0, `${n(ledger.n)} grants`);

  // The registries are read by everyone and changed by nobody at runtime, so
  // the grant should say the same thing the policy does.
  const writable = await db.$queryRaw`
    SELECT DISTINCT table_name FROM information_schema.table_privileges
    WHERE grantee = 'app_user'
      AND table_name IN ('question_types', 'section_types', 'bonus_game_types')
      AND privilege_type <> 'SELECT'
    ORDER BY table_name
  `;
  record(
    'app_user can read but not rewrite the question and section registries',
    writable.length === 0,
    writable.map((r) => r.table_name).join(', ') || 'read-only, as intended',
  );

  /*
    What a live database needs asked of it.

    This used to assert that no school, account or content existed — true on
    the morning it was written, and false from the first school onwards. It
    failed run #13 with "schools=4, users=10, …", which is not a fault: it is
    the client's real work, and the run should have been green.

    Three questions replace it, and all three are worth asking of a database
    that is in use:

      1. Is every tenant table still readable? A migration that drops or
         renames one is caught here, before anybody's screen goes blank.
      2. Did anything disappear? The census taken before the migration is
         compared with the one after, and a count may only go up. This is the
         assertion that actually protects the client's content.
      3. What is in there? Reported, never judged.
  */
  record(
    'Every tenant table is still readable',
    after.unreadable.length === 0,
    after.unreadable.length === 0
      ? `${TENANT_TABLES.length} tables queried`
      : `UNREADABLE: ${after.unreadable.join(', ')}`,
  );

  const lost = [];
  for (const [table, count] of after.counts) {
    const was = before.counts.get(table);
    if (was !== undefined && count < was) lost.push(`${table} ${was} -> ${count}`);
  }
  record(
    'The migration removed no existing school, account or content',
    lost.length === 0,
    lost.length === 0
      ? 'nothing lost'
      : `ROWS DISAPPEARED: ${lost.join(', ')}`,
  );

  console.log(`\n  DATA  ${describeCensus(after)}`);

  /*
    The games a student is offered are rows, not code. A migration count says
    the ledger moved; it does not say the row that makes a game exist actually
    landed — and a game whose row is missing looks exactly like a game that was
    never written. So each registry row this release depends on is named and
    checked: key, pool, minimum and active state.

    Add a row here whenever a game is added. It is three lines, and it is the
    difference between "18 migrations applied" and "the students can see it".
  */
  const EXPECTED_GAMES = [
    { key: 'memory_match', pool: 'vocabulary', minimum: 6 },
    { key: 'quick_match', pool: 'vocabulary', minimum: 4 },
    { key: 'grammar_adventure', pool: 'grammar_questions', minimum: 3 },
  ];

  const games = await db.$queryRaw`
    SELECT key, content_pool, minimum_items, is_active FROM bonus_game_types
  `;
  const bySlug = new Map(games.map((g) => [g.key, g]));

  for (const want of EXPECTED_GAMES) {
    const got = bySlug.get(want.key);
    const ok =
      got !== undefined &&
      got.content_pool === want.pool &&
      n(got.minimum_items) === want.minimum &&
      got.is_active === true;
    record(
      `Game "${want.key}" is registered and active`,
      ok,
      got === undefined
        ? 'MISSING — students will not see this game'
        : `pool ${got.content_pool}, minimum ${n(got.minimum_items)}, ${got.is_active ? 'active' : 'INACTIVE'}`,
    );
  }
}

/**
 * Usernames that differ only in capitals, within one school.
 *
 * Read-only, and the reason the case-insensitive migration is not simply
 * applied. Once two names collide, making sign-in case-insensitive finds two
 * rows for either spelling -- and the sign-in path reads two rows as "that
 * name is ambiguous" and refuses. Applying it blind would lock out both
 * girls rather than neither.
 *
 * Which of two real people keeps a name is the school's decision, so nothing
 * here renames, merges or deletes anything. It reports and stops.
 *
 * It names the spellings and roles, because that is what somebody needs in
 * order to decide, and nothing else -- no e-mail address, no full name, no
 * password state. A collision report is not a reason to export a user list.
 */
async function usernameCollisions(db) {
  return db.$queryRawUnsafe(`
    SELECT
      coalesce(s.name, '(platform — no school)') AS school,
      lower(u.username)                          AS clashing_name,
      count(*)                                   AS accounts,
      string_agg(u.username || ' (' || u.role || ')', ', ' ORDER BY u.username) AS spellings
    FROM users u
    -- LEFT, not INNER: the platform operator belongs to no school, and two
    -- operators sharing a name lock out the very person who would fix it.
    LEFT JOIN schools s ON s.id = u.school_id
    WHERE u.deleted_at IS NULL
    GROUP BY s.name, u.school_id, lower(u.username)
    HAVING count(*) > 1
    ORDER BY 1, 2
  `);
}

/**
 * What each course holds, and who can actually see it.
 *
 * Written for one question the counts cannot answer: a girl opens the app,
 * finds Unit 1 and nothing after it — where did the rest of her course go? A
 * unit reaches her only when three things hold at once. It is PUBLISHED; it
 * sits in a course her own school owns, not in the shared master library;
 * and that course is for her grade, or for no grade at all.
 *
 * So this prints those three things per unit, and how much published material
 * each unit holds. It names no girl: there are titles, states and counts here
 * and nothing else. A content report is not a reason to export a class list.
 */
async function courseContent(db) {
  return db.$queryRawUnsafe(`
    SELECT
      coalesce(s.name, '(no school)')      AS school,
      c.title                              AS course,
      c.status::text                       AS course_status,
      c.is_shared_master                   AS shared_master,
      coalesce(cg.name, '(no grade)')      AS course_grade,
      u.order_index                        AS idx,
      u.title                              AS unit,
      u.status::text                       AS unit_status,
      u.counts_toward_completion           AS counts,
      (SELECT count(*) FROM vocabulary_items v
         WHERE v.unit_id = u.id AND v.status = 'PUBLISHED')  AS words,
      (SELECT count(*) FROM unit_sections x
         WHERE x.unit_id = u.id AND x.status = 'PUBLISHED')  AS sections,
      (SELECT count(*) FROM questions q
         WHERE q.unit_id = u.id AND q.status = 'PUBLISHED')  AS questions
    FROM units u
    JOIN courses c ON c.id = u.course_id
    LEFT JOIN schools s ON s.id = c.owner_school_id
    LEFT JOIN grade_levels cg ON cg.id = c.grade_level_id
    ORDER BY 1, 2, u.order_index
  `);
}

/**
 * How many girls sit in each grade, so a course's grade can be read against
 * the grades there are girls in. Counts only, and never a name.
 */
async function gradeSpread(db) {
  return db.$queryRawUnsafe(`
    SELECT
      coalesce(s.name, '(no school)')  AS school,
      coalesce(g.name, '(no grade)')   AS grade,
      count(*)                         AS students
    FROM student_profiles p
    JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
    LEFT JOIN schools s ON s.id = u.school_id
    LEFT JOIN grade_levels g ON g.id = p.grade_level_id
    GROUP BY 1, 2
    ORDER BY 1, 2
  `);
}

/**
 * How sessions are behaving, in counts only.
 *
 * Somebody being signed out "every little while" leaves a shape in the audit
 * log: a sign-in is recorded, a renewal is recorded, and a session that dies
 * early shows as another sign-in soon after. The one event that silently ends
 * a session — a refresh token presented twice, which revokes the whole family
 * — is not recorded at all, so it has to be read from the tokens themselves:
 * a family whose every token is revoked while its account kept working.
 *
 * It names nobody. Accounts are counted, never listed, and no token, hash or
 * address is read.
 */
async function sessionShape(db) {
  const byHour = await db.$queryRawUnsafe(`
    SELECT
      to_char(date_trunc('hour', created_at), 'MM-DD HH24:00') AS hour,
      action,
      count(*)                       AS times,
      count(DISTINCT actor_user_id)  AS accounts
    FROM audit_log
    WHERE created_at > now() - interval '48 hours'
      AND action LIKE 'auth.%'
    GROUP BY 1, 2
    ORDER BY 1 DESC, 2
  `);

  const families = await db.$queryRawUnsafe(`
    SELECT
      count(*)                                        AS families,
      count(*) FILTER (WHERE revoked = total)         AS fully_revoked,
      round(avg(total), 1)                            AS avg_tokens_per_family,
      max(total)                                      AS longest_chain
    FROM (
      SELECT
        family_id,
        count(*)                                      AS total,
        count(*) FILTER (WHERE revoked_at IS NOT NULL) AS revoked
      FROM refresh_tokens
      WHERE created_at > now() - interval '48 hours'
      GROUP BY family_id
    ) chains
  `);

  return { byHour, families };
}

/** Prints the session report. Counts only; no account is named. */
async function reportSessions(db) {
  const { byHour, families } = await sessionShape(db);

  if (byHour.length === 0) {
    console.log('No sign-in activity recorded in the last 48 hours.');
  } else {
    console.log('What the audit log recorded, by the hour (UTC):\n');
    let hour = null;
    for (const row of byHour) {
      if (row.hour !== hour) {
        hour = row.hour;
        console.log(`  ${hour}`);
      }
      console.log(
        `     ${String(row.action).padEnd(26)} ${String(row.times).padStart(5)}  ` +
          `(${row.accounts} account${Number(row.accounts) === 1 ? '' : 's'})`,
      );
    }
  }

  const chain = families[0];
  if (chain) {
    console.log('\nSession chains started in the last 48 hours:\n');
    console.log(`  chains                     ${chain.families}`);
    console.log(`  every token revoked        ${chain.fully_revoked}`);
    console.log(`  renewals per chain (avg)   ${chain.avg_tokens_per_family}`);
    console.log(`  longest chain              ${chain.longest_chain}`);
    console.log(
      '\n  A chain is one sign-in and the renewals that followed it. Many chains\n' +
        '  with every token revoked, against few renewals each, is a session dying\n' +
        '  early rather than a person signing out.',
    );
  }
}

/** Prints the content report, and says what it means for a student. */
/**
 * Takes one unit off the students' screens, and nothing else.
 *
 * A unit called "test" sat in the girls' course for weeks because the only
 * way to hide one is a button on a screen the teacher has to be at. This is
 * the same change that button makes — PUBLISHED becomes DRAFT — reached from
 * here, for one unit named on purpose.
 *
 * It is not a delete. The unit, its words and its questions stay exactly as
 * they are; a student simply stops being shown it, and publishing it again
 * puts it back. Without the confirmation it changes nothing and only says
 * what it would do, and it refuses to act when the name matches more than
 * one unit, because guessing which is the wrong thing to be brave about.
 */
async function hideUnit(db, { unit, confirm }) {
  if (!unit) {
    console.error('Which unit? Pass its title or its id as the "unit" input.');
    process.exit(2);
  }

  const matches = await db.$queryRawUnsafe(
    `
      SELECT u.id, u.title, u.status, u.order_index AS idx,
             c.title AS course, s.name AS school
      FROM units u
      JOIN courses c ON c.id = u.course_id
      LEFT JOIN schools s ON s.id = c.owner_school_id
      WHERE u.id::text = $1 OR lower(u.title) = lower($1)
      ORDER BY s.name, c.title, u.order_index
    `,
    unit,
  );

  if (matches.length === 0) {
    console.error(`No unit is called "${unit}", and no unit has that id. Nothing was changed.`);
    process.exit(1);
  }

  console.log(`Units matching "${unit}":\n`);
  for (const row of matches) {
    console.log(
      `  ${row.school ?? '(no school)'} — "${row.course}"` +
        `  ${String(row.idx).padStart(2)}. ${row.title}  [${row.status}]`,
    );
  }

  if (matches.length > 1) {
    console.error('\nMore than one unit matches. Pass the id of the one you mean instead.');
    process.exit(1);
  }

  const [found] = matches;

  if (found.status !== 'PUBLISHED') {
    console.log(`\nIt is already ${found.status}, so no student can open it. Nothing to do.`);
    return;
  }

  if (confirm !== 'HIDE') {
    console.log('\nThis would set it to DRAFT, which takes it off the students\' screens.');
    console.log('Nothing has been changed. To do it, run again with confirm: HIDE.');
    return;
  }

  await db.$executeRawUnsafe(`UPDATE units SET status = 'DRAFT' WHERE id = $1::uuid`, found.id);

  const [after] = await db.$queryRawUnsafe(`SELECT status FROM units WHERE id = $1::uuid`, found.id);

  // Written down where every other change to a school is written down, so
  // this does not become a unit that quietly changed with no record of who
  // or when.
  try {
    await db.$executeRawUnsafe(
      `
        INSERT INTO audit_log (id, school_id, actor_user_id, action, target_type, target_id, metadata)
        SELECT gen_random_uuid(), c.owner_school_id, NULL, 'content.unit_hidden', 'unit', u.id,
               jsonb_build_object('title', u.title, 'from', 'PUBLISHED', 'to', 'DRAFT',
                                  'by', 'production-database tooling')
        FROM units u JOIN courses c ON c.id = u.course_id
        WHERE u.id = $1::uuid
      `,
      found.id,
    );
  } catch (error) {
    console.log(`(The change was made; the audit row was not: ${error.message})`);
  }

  console.log(`\n"${found.title}" is now ${after.status}. Students no longer see it.`);
  console.log('Nothing was deleted: its words and questions are untouched, and the teacher');
  console.log('can publish it again from her own screen whenever she wants it back.');
}

async function reportContent(db) {
  const units = await courseContent(db);

  if (units.length === 0) {
    console.log('No units at all. Nothing is published because nothing exists yet.');
    return;
  }

  let course = null;
  for (const row of units) {
    const heading = `${row.school} — "${row.course}"`;
    if (heading !== course) {
      course = heading;
      console.log(`\n${heading}`);
      console.log(
        `  course: ${row.course_status}, grade: ${row.course_grade}` +
          `${row.shared_master ? ', SHARED MASTER — its units do not reach a student' : ''}`,
      );
    }

    const held = `${row.words} words, ${row.sections} sections, ${row.questions} questions`;
    console.log(
      `    ${String(row.idx).padStart(2)}. ${row.unit}` +
        `  [${row.unit_status}${row.counts ? '' : ', does not count'}]  ${held}`,
    );
  }

  const live = units.filter((row) => row.unit_status === 'PUBLISHED' && !row.shared_master);
  console.log(
    `\n${live.length} of ${units.length} units are published in a school's own course.`,
  );
  console.log('Those are the only ones a student can open. Everything else is invisible to her:');
  console.log('a DRAFT unit is one the teacher has not published, and a unit in the shared');
  console.log('master library is read by no student until the school has its own copy.\n');

  console.log('Girls per grade (counts only):');
  for (const row of await gradeSpread(db)) {
    console.log(`  ${row.school} — ${row.grade}: ${row.students}`);
  }
  console.log(
    '\nA girl sees a course only where its grade is hers, or where one of the two has none.',
  );
}

/**
 * The test rules as the database actually holds them.
 *
 * Reads rows, so it settles what a seed file can only suggest: how many tries
 * a girl really gets at a test today, whether that number is the platform's
 * default or something a teacher set for one unit, and which tests have been
 * opened or made optional. Every teacher-facing question about the tests is
 * answered by these few rows, and until now nothing printed them.
 */
async function reportRules(db) {
  const rows = await db.$queryRawUnsafe(`
    SELECT
      st.key,
      st.scope::text                    AS scope,
      st.value                          AS value,
      coalesce(u.title, s.name, '')     AS about,
      st.updated_at                     AS changed
    FROM settings st
    LEFT JOIN units u   ON st.scope = 'UNIT'   AND u.id = st.scope_id
    LEFT JOIN schools s ON st.scope = 'SCHOOL' AND s.id = st.scope_id
    WHERE st.key LIKE 'assessment.%' OR st.key = 'activity.max_attempts'
    ORDER BY st.key, st.scope, 4
  `);

  if (rows.length === 0) {
    console.log('No test rules are stored at all, so every test runs on the code defaults.');
    return;
  }

  console.log('Test rules, as rows in the database:\n');
  for (const row of rows) {
    const where = row.scope === 'GLOBAL' ? 'the whole platform' : `${row.scope} "${row.about}"`;
    const value = row.value === null ? 'null (no limit / not set)' : JSON.stringify(row.value);
    console.log(`  ${row.key}  [${where}]  = ${value}`);
  }

  // The one question the teacher keeps asking, answered plainly.
  const attempts = rows.filter((row) => row.key === 'assessment.max_attempts');
  const global = attempts.find((row) => row.scope === 'GLOBAL');
  const perUnit = attempts.filter((row) => row.scope === 'UNIT');

  console.log('\nHow many tries a girl gets at a test:');
  if (!global || global.value === null) {
    console.log('  Platform default: no limit — she may try as often as she likes.');
  } else {
    console.log(`  Platform default: ${JSON.stringify(global.value)} tries.`);
  }
  for (const row of perUnit) {
    const value = row.value === null ? 'no limit' : `${JSON.stringify(row.value)} tries`;
    console.log(`  Unit "${row.about}": ${value} — set for this unit, overriding the default.`);
  }
  if (perUnit.length === 0) {
    console.log('  No unit has a rule of its own, so the default above is what every test uses.');
  }

  const optional = rows.filter((row) => row.key === 'assessment.required' && row.value === false);
  console.log(
    optional.length === 0
      ? '\nEvery test has to be passed to finish its unit.'
      : `\nTests that do not have to be passed: ${optional
          .map((row) => `"${row.about}"`)
          .join(', ')}.`,
  );
}

async function main() {
  const mode = process.argv[2];

  if (
    mode !== 'check' &&
    mode !== 'apply' &&
    mode !== 'usernames' &&
    mode !== 'content' &&
    mode !== 'sessions' &&
    mode !== 'hide' &&
    mode !== 'rules'
  ) {
    console.error(
      'Usage: DIRECT_URL=… node tooling/deploy/production-database.mjs <check|apply|usernames|content|sessions|hide|rules>',
    );
    process.exit(2);
  }

  const url = process.env.DIRECT_URL;

  if (!url) {
    console.error('DIRECT_URL is not set. Run this through tooling/deploy/apply-production-migrations.ps1,');
    console.error('which asks for the connection string without echoing it.');
    process.exit(2);
  }

  const where = describe(url);
  refuseIfNotProduction(where);

  console.log(`\nDatabase : ${where.database} on ${where.host}:${where.port}`);
  console.log(`Connecting as: ${where.user}`);
  console.log(
    `Mode     : ${
      mode === 'apply'
        ? 'APPLY MIGRATIONS'
        : mode === 'usernames'
          ? 'read-only username collision check'
          : mode === 'content'
            ? 'read-only course content report'
            : mode === 'sessions'
              ? 'read-only session behaviour report'
              : mode === 'hide'
                ? 'take ONE named unit off the students\' screens'
              : 'read-only check'
    }\n`,
  );

  /*
    Answered before anything else and on its own. It touches no migration and
    needs none applied, which is the point: it is what tells you whether the
    case-insensitive migration is safe to apply at all.
  */
  if (mode === 'content' || mode === 'sessions' || mode === 'hide' || mode === 'rules') {
    const db = new PrismaClient({ datasourceUrl: url });
    try {
      if (mode === 'content') await reportContent(db);
      else if (mode === 'sessions') await reportSessions(db);
      else if (mode === 'rules') await reportRules(db);
      else await hideUnit(db, { unit: process.env.UNIT, confirm: process.env.CONFIRM });
    } finally {
      await db.$disconnect();
    }
    return;
  }

  if (mode === 'usernames') {
    const db = new PrismaClient({ datasourceUrl: url });
    try {
      const clashes = await usernameCollisions(db);

      if (clashes.length === 0) {
        console.log('No username collisions. Two accounts differing only in capitals: none.');
        console.log('The case-insensitive migration can be applied safely.');
        await db.$disconnect();
        return;
      }

      console.error(`${clashes.length} username collision(s) found.\n`);
      for (const row of clashes) {
        console.error(`  ${row.school} — "${row.clashing_name}" is held by ${row.accounts}:`);
        console.error(`      ${row.spellings}`);
      }
      console.error('\nThe migration will refuse to apply while these exist, which is correct:');
      console.error('making sign-in case-insensitive now would find two accounts for either');
      console.error('spelling and lock out BOTH of them, not neither.\n');
      console.error('Nothing has been changed. Renaming one of each pair is a decision about');
      console.error('real people and belongs to the school, not to this script.');
      await db.$disconnect();
      process.exit(1);
    } catch (error) {
      await db.$disconnect().catch(() => undefined);
      throw error;
    }
  }

  const status = runPrisma(['migrate', 'status'], url);
  const statusText = `${status.stdout ?? ''}${status.stderr ?? ''}`;

  if (/P1001|Can't reach database server/.test(statusText)) {
    console.error('Cannot reach the database.\n');

    // Worth naming exactly rather than hinting: the direct and pooled strings
    // differ by two easily-missed characters, and Supabase's Connect panel
    // opens on the direct one.
    const direct = /^db\..+\.supabase\.co$/.test(where.host);

    if (direct) {
      const ref = where.host.split('.')[1];
      console.error('This is the DIRECT connection string, which resolves to IPv6 only. This');
      console.error('network is IPv4, and the IPv4 add-on is Pro-and-above, so it cannot work');
      console.error('here. Use the SESSION POOLER string instead. In Supabase: Connect ->');
      console.error('Connection String -> Session pooler. It differs in two places:\n');
      console.error(`  user  postgres            ->  postgres.${ref}`);
      console.error(`  host  ${where.host}  ->  aws-0-<region>.pooler.supabase.com\n`);
      console.error('Not the Transaction pooler on 6543: it hands the connection back between');
      console.error('statements, which breaks the session-level lock migrations take.');
    } else {
      console.error('Check the host and port are reachable from here. For Supabase, the string');
      console.error('that works from an IPv4 network is the Session pooler on port 5432, host');
      console.error('aws-0-<region>.pooler.supabase.com, user postgres.<project-ref>. Not the');
      console.error('Transaction pooler on 6543 — migrations need a session-level lock.');
    }

    process.exit(1);
  }

  if (/P1000|[Aa]uthentication failed/.test(statusText)) {
    console.error('The database refused those credentials.\n');
    console.error('Two things cause this far more often than a wrong password:');
    console.error('  1. A character in the password was not percent-encoded in the URL.');
    console.error('     @ becomes %40, # becomes %23, / becomes %2F, : becomes %3A.');
    console.error(`  2. The Session pooler needs the user "postgres.<project-ref>", not "postgres".`);
    console.error(`     This connection is using "${where.user}".`);
    process.exit(1);
  }

  if (status.status !== 0 && !/migrations found/.test(statusText)) {
    console.error('Could not read the database state:\n');
    console.error(statusText.split('\n').filter((l) => !/^warn |pris\.ly/.test(l)).join('\n'));
    process.exit(1);
  }

  const pending = /have not yet been applied/i.test(statusText);

  if (mode === 'check') {
    console.log(statusText.split('\n').filter((l) => !/^warn |pris\.ly|^$/.test(l)).join('\n'));

    /*
      A read-only check that finds production behind and then reports success
      is how Grammar Adventure stayed invisible after somebody had already
      "run the migration workflow, green". The run did exactly what it was
      asked — it looked, and it found the migration unapplied — and the green
      tick said the opposite of what the log said.

      Green now means one thing: production is up to date. Behind is a
      failure, whatever mode found it.
    */
    if (pending) {
      console.error('\nProduction is BEHIND. The migrations listed above have not been applied.');
      console.error('Nothing was changed — this mode only looks.');
      console.error('\nTo apply them: re-run this workflow with mode=apply and confirm=APPLY.');
      await summarise(
        '❌ Production is behind',
        'The migrations named in the log are not applied. Nothing was changed.',
        'Re-run this workflow with **mode: apply** and **confirm: APPLY**.',
      );
      process.exit(1);
    }

    console.log('\nProduction is up to date. Nothing to apply.');
    await summarise('✅ Production is up to date', 'Every migration in the repository is applied.', '');
    process.exit(0);
  }

  /*
    Count the client's work BEFORE touching anything, so that afterwards there
    is something to compare against. A migration that quietly removed rows
    would otherwise be indistinguishable from one that did not.
  */
  const beforeDb = new PrismaClient({ datasourceUrl: url });
  let before;
  try {
    before = await census(beforeDb);
    console.log(`Before   : ${describeCensus(before)}\n`);
  } finally {
    await beforeDb.$disconnect();
  }

  console.log('Applying migrations…\n');
  const deploy = runPrisma(['migrate', 'deploy'], url);
  console.log(`${deploy.stdout ?? ''}${deploy.stderr ?? ''}`.split('\n').filter((l) => !/^warn |pris\.ly/.test(l)).join('\n'));

  if (deploy.status !== 0) {
    console.error('\nThe deploy did not finish. Nothing further was attempted.');
    process.exit(1);
  }

  const db = new PrismaClient({ datasourceUrl: url });
  let after;
  try {
    after = await census(db);
    await verify(db, before, after);
  } finally {
    await db.$disconnect();
  }

  const failed = results.filter((r) => !r.ok);

  if (failed.length > 0) {
    console.error(`\n${failed.length} check(s) FAILED. Do not continue to the next step.`);
    process.exit(1);
  }

  console.log(`\nAll ${results.length} checks passed. The production database matches the approved schema.`);
  await summarise(
    '✅ Migrations applied and verified',
    `All ${results.length} checks passed, including the bonus-game registry.\n\n`
      + `Data in the database: ${describeCensus(after)}. Nothing was removed.`,
    '',
  );
}

/**
 * A line on the run's own summary page.
 *
 * The log said "have not yet been applied" and the run still showed a green
 * tick; nobody reads forty lines of Prisma output to find that out. This puts
 * the verdict where the tick is.
 */
async function summarise(heading, detail, next) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const body = [`### ${heading}`, '', detail, next ? `\n**Next:** ${next}` : ''].join('\n');
  await appendFile(file, `${body}\n`);
}

/*
  Run when executed, stay quiet when imported.

  The guard below refuses to touch anything but the production database, which
  is right, and it also meant none of this could be exercised against a test
  database. Splitting "being run" from "being imported" lets the counting and
  comparison be tested for real, without the guard being softened by a flag
  that could one day be set by accident.
*/
const executedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (executedDirectly) {
  main().catch((error) => {
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

export { census, describeCensus, TENANT_TABLES };
