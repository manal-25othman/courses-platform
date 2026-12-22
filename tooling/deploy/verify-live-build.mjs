/**
 * Asks the live site which build it is serving, and whether that build is this one.
 *
 * A deploy is not an event anyone here can watch: the push leaves, the host
 * builds in its own time, and until the new build is actually answering,
 * every check of "is it fixed?" is really a check of the old code. The site
 * is the only witness, so this asks the site.
 *
 * Both halves carry the commit they were built from — the API in its health
 * answer, the website in a <meta name="build"> on every page — and this
 * compares the two against the commit it was given. Nothing here signs in and
 * nothing here needs a secret: it asks only what any visitor can see.
 *
 *   SITE_URL=https://… API_BASE_URL=https://… EXPECTED_BUILD=<sha> \
 *     node tooling/deploy/verify-live-build.mjs
 *
 * EXPECTED_BUILD may be left out, and then it reports what is live without
 * judging it.
 */
const SITE = (process.env.SITE_URL ?? '').replace(/\/+$/, '');
const API = (process.env.API_BASE_URL ?? '').replace(/\/+$/, '');
const EXPECTED = (process.env.EXPECTED_BUILD ?? '').trim().slice(0, 7);

if (!SITE || !API) {
  console.error('SITE_URL and API_BASE_URL are both needed.');
  process.exit(2);
}

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/** A sleeping free instance can take most of a minute to answer the first time. */
async function fetchText(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(90_000) });
  return { status: response.status, text: await response.text() };
}

async function main() {
  console.log(`\nAsking ${SITE} and ${API} which build is live\n`);
  if (EXPECTED) {
    console.log(`Looking for build ${EXPECTED}.\n`);
  } else {
    console.log('No build named, so this reports what is live without judging it.\n');
  }

  // --- The API ------------------------------------------------------------
  let apiBuild = 'unknown';
  try {
    const health = await fetchText(`${API}/api/v1/health`);
    const body = JSON.parse(health.text);
    apiBuild = typeof body.build === 'string' ? body.build : 'unknown';

    record('The API answers', health.status === 200, `status ${health.status}`);
    record('The API reaches the database', body.database === 'connected', `database "${body.database}"`);
    record('The API names its build', apiBuild !== 'unknown', `build ${apiBuild}`);
    if (EXPECTED) {
      record(
        'The API is serving this build',
        apiBuild === EXPECTED,
        apiBuild === EXPECTED ? apiBuild : `live ${apiBuild}, expected ${EXPECTED}`,
      );
    }
  } catch (error) {
    record('The API answers', false, error instanceof Error ? error.message : String(error));
  }

  // --- The website --------------------------------------------------------
  let siteBuild = 'unknown';
  try {
    const page = await fetchText(`${SITE}/login`);
    const marker = /<meta\s+name="build"\s+content="([^"]*)"/i.exec(page.text);
    siteBuild = marker?.[1] ?? 'unknown';

    record('The website answers', page.status === 200, `status ${page.status}`);
    record('The website names its build', siteBuild !== 'unknown', `build ${siteBuild}`);
    if (EXPECTED) {
      record(
        'The website is serving this build',
        siteBuild === EXPECTED,
        siteBuild === EXPECTED ? siteBuild : `live ${siteBuild}, expected ${EXPECTED}`,
      );
    }
  } catch (error) {
    record('The website answers', false, error instanceof Error ? error.message : String(error));
  }

  // --- What the girls' screen is made of ----------------------------------
  //
  // The build id says which commit was built. These say the screen itself
  // carries the work: the code that draws a shut unit is in the JavaScript the
  // browser downloads, which is the thing a girl actually runs.
  try {
    const page = await fetchText(`${SITE}/home`);
    const scripts = [...page.text.matchAll(/src="(\/_next\/static\/[^"]+\.js)"/g)].map((m) => m[1]);
    record('The home screen is served', page.status === 200, `status ${page.status}, ${scripts.length} scripts`);

    let bundle = '';
    for (const src of scripts.slice(0, 40)) {
      const chunk = await fetchText(`${SITE}${src}`);
      bundle += chunk.text;
    }

    record('Her screen can draw a shut unit', bundle.includes('data-locked'), 'data-locked is in the page code');
    record(
      'Her screen names the unit she has to finish first',
      bundle.includes('Finish ') && bundle.includes(' first'),
      'the wording the chip uses is in the page code',
    );
  } catch (error) {
    record('The home screen is served', false, error instanceof Error ? error.message : String(error));
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n  API build ${apiBuild} · website build ${siteBuild}\n`);
  console.log(failed.length === 0 ? '  Everything above passed.\n' : `  ${failed.length} failed.\n`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
