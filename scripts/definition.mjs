#!/usr/bin/env node
//
// Terminal-side tooling for the definition pipeline.
//
// The /create page in the app runs the pipeline through the Anthropic API, which is
// metered. Claude Code in a terminal runs on the subscription instead, so the same
// experiment can be produced for nothing — but only if the terminal has the two things
// the API routes provide: the real validator, and a way to publish.
//
// That is all this script is. It does NOT re-implement any rule:
//   • checking loads lib/experiment-runtime/validate.ts, the exact module /api/create/
//     definition runs, so the two paths can never disagree about what is valid;
//   • publishing writes the same row to the same table the browser writes.
//
// Node runs the TypeScript directly (v22.6+ strips types). The one wrinkle is that the
// repo's imports are extensionless, which Node's resolver rejects, so a resolve hook adds
// the .ts — cheaper than a build step or a dev dependency.
//
// Usage:
//   npm run exp:check   -- experiments/<slug>.json
//   npm run exp:publish -- experiments/<slug>.json
//   npm run exp:list
//   npm run exp:doctor
//   npm run exp:unpublish -- <slug>

import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve as resolvePath, relative, join, extname } from 'node:path';

// ── Loading the repo's TypeScript ────────────────────────────────────────────

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const ROOT = resolvePath(fileURLToPath(import.meta.url), '..', '..');

/** Repo-relative when the file is in the repo, absolute when it is not. */
function shortPath(path) {
  const rel = relative(ROOT, path);
  return rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : path;
}
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { autofix } = await import('../lib/experiment-runtime/autofix.ts');
const { buildTrials, planStages, resolve: resolveBound } = await import('../lib/experiment-runtime/trials.ts');

// ── Output ───────────────────────────────────────────────────────────────────

const c = process.stdout.isTTY
  ? { red: s => `\x1b[31m${s}\x1b[0m`, amber: s => `\x1b[33m${s}\x1b[0m`,
      green: s => `\x1b[32m${s}\x1b[0m`, dim: s => `\x1b[2m${s}\x1b[0m`,
      bold: s => `\x1b[1m${s}\x1b[0m` }
  : { red: s => s, amber: s => s, green: s => s, dim: s => s, bold: s => s };

const say = (...args) => console.log(...args);

/**
 * A message for the user, not a stack trace.
 *
 * Thrown and caught at the entry point rather than calling process.exit here: exiting
 * while a fetch is still in flight aborts libuv mid-handle on Windows, which prints an
 * assertion failure after a perfectly good error message.
 */
class Fail extends Error {}

function die(message) {
  throw new Fail(message);
}

// ── Reading a definition file ────────────────────────────────────────────────

async function readDefinition(file) {
  if (!file) die('Which file? e.g. npm run exp:check -- experiments/stroop.json');

  const path = resolvePath(process.cwd(), file);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    die(`No file at ${shortPath(path)}`);
  }

  try {
    return { definition: JSON.parse(text), path };
  } catch (err) {
    // A JSON position is useless on its own, so show the line it lands on.
    const at = /position (\d+)/.exec(err.message);
    const excerpt = at ? `\n\n  ${c.dim(text.slice(Math.max(0, +at[1] - 60), +at[1] + 60).replace(/\n/g, ' '))}` : '';
    die(`${shortPath(path)} is not valid JSON.\n  ${err.message}${excerpt}`);
  }
}

// ── check ────────────────────────────────────────────────────────────────────

/**
 * Fixed milliseconds in one trial.
 *
 * Response phases have no duration until someone responds, so they are reported
 * separately rather than guessed at — an estimate that silently assumed a response time
 * would be wrong by more than the part it was estimating.
 */
function trialTiming(def, trial) {
  let fixed = 0;
  let awaited = 0;
  for (const phase of def.trial.phases) {
    if (phase.awaitsResponse) { awaited++; continue; }
    const ms = resolveBound(phase.durationMs, trial.values);
    if (typeof ms === 'number') fixed += ms;
  }
  return { fixed: fixed + (def.trial.itiMs ?? 0), awaited };
}

function describe(def) {
  // Seeded so two runs of `check` report the same numbers — a trial count that drifts
  // between runs would look like a bug in the definition rather than in the sampling.
  let seed = 12345;
  const rng = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

  const trials = buildTrials(def, { rng });
  const practice = def.practice ? buildTrials(def, { practice: true, rng }).length : 0;

  say(`\n  ${c.bold(def.title)} ${c.dim(`· ${def.category} · /run/${def.slug}`)}`);
  say(`  ${trials.length} trials${practice ? ` (+ ${practice} practice)` : ''}, ` +
      `${def.factors.length} factor${def.factors.length === 1 ? '' : 's'}, ` +
      `${def.trial.phases.length} phases` +
      (def.stages?.length ? c.dim(' — first block') : ''));

  // Cell counts per factor. An unbalanced design is legal but almost never intended, so
  // it is worth seeing before a class runs it.
  for (const factor of def.factors) {
    const counts = new Map();
    for (const trial of trials) {
      const value = trial.values[factor.name];
      const key = value && typeof value === 'object'
        ? String(Object.values(value)[0])
        : String(value);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const shown = [...counts.entries()].slice(0, 6)
      .map(([level, n]) => `${level} ×${n}`).join(', ');
    const more = counts.size > 6 ? c.dim(` … ${counts.size - 6} more`) : '';
    say(`    ${c.dim('·')} ${factor.name}: ${shown}${more}`);
  }

  const { fixed, awaited } = trialTiming(def, trials[0] ?? { values: {} });
  let totalMs = fixed * (trials.length + practice);
  let anyAwaited = awaited;

  // Every block, not just the first. A multi-block experiment reported only its opening
  // block — "3 trials, 0.1 min" for a design that actually runs eight word lists and takes
  // twenty-five minutes. Someone reading that would think they had built almost nothing.
  if (def.stages?.length) {
    const blocks = planStages(def, rng).slice(1);
    const counts = new Map();

    for (const block of blocks) {
      const blockTrials = buildTrials(block.design, { rng, context: block.context });
      const timing = trialTiming(block.design, blockTrials[0] ?? { values: {} });
      anyAwaited = anyAwaited || timing.awaited;
      // A block bounded by a clock takes exactly that long, however many trials it offers.
      totalMs += block.design.endsAfterMs ?? timing.fixed * blockTrials.length;
      totalMs += block.autoAdvanceMs ?? 0;

      // A later block can practise too, and its practice is real time a class has to sit
      // through. Counted from the first block's `practice` alone, a session that practises
      // before its second half was reported shorter than it is.
      const blockPractice = block.design.practice
        ? buildTrials(block.design, { practice: true, rng, context: block.context }).length
        : 0;
      totalMs += timing.fixed * blockPractice;

      const seen = counts.get(block.stage)
        ?? { runs: 0, trials: 0, practice: 0, timed: !!block.design.endsAfterMs };
      seen.runs += 1;
      seen.trials += blockTrials.length;
      seen.practice += blockPractice;
      counts.set(block.stage, seen);
    }

    say(`  ${c.dim('then')} ${blocks.length} more block${blocks.length === 1 ? '' : 's'}:`);
    for (const [name, seen] of counts) {
      const each = seen.timed
        ? 'timed'
        : `${Math.round(seen.trials / seen.runs)} trial${seen.trials / seen.runs === 1 ? '' : 's'}`;
      const practised = seen.practice
        ? `, + ${Math.round(seen.practice / seen.runs)} practice`
        : '';
      say(`    ${c.dim('·')} ${name}: ${seen.runs}× ${c.dim(`(${each} each${practised})`)}`);
    }
  }

  const minutes = (totalMs / 60000).toFixed(1);
  say(`  ${c.dim(`≈ ${minutes} min of fixed timing${anyAwaited ? ', plus response time' : ''}`)}`);
}

function report(issues) {
  const errors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');

  for (const issue of errors) say(`  ${c.red('error')}   ${issue.message}`);
  for (const issue of warnings) say(`  ${c.amber('warning')} ${issue.message}`);
  return errors.length;
}

async function check(file) {
  const { definition: written, path } = await readDefinition(file);
  // The same mechanical repairs the website applies, so the terminal never refuses what the
  // site would run. Shown, so the file can be corrected at leisure; what is checked — and
  // what publish saves — is the repaired version.
  const { definition, fixes } = autofix(written);
  const issues = [
    ...fixes.map(message => ({ severity: 'warning', message: `fixed automatically: ${message}` })),
    ...validate(definition),
  ];

  say(`\n${c.dim(shortPath(path))}`);
  const errorCount = report(issues);

  if (errorCount > 0) {
    // Thrown without the ✗ prefix die() adds, since the errors are already listed above.
    throw new Fail(`${errorCount} error${errorCount === 1 ? '' : 's'} — this would not run. Fix them and check again.`);
  }

  describe(definition);
  say(`\n${c.green('✓ valid')}${issues.length ? c.dim(` (${issues.length} warning${issues.length === 1 ? '' : 's'} above)`) : ''}\n`);
  return definition;
}

// ── Supabase (raw REST) ──────────────────────────────────────────────────────

// The app's supabase helper returns null outside a browser on purpose, and the service
// role key is not in play here, so this speaks PostgREST directly with the same anon key
// the browser uses — the same thing middleware.ts does, for the same reason.
function supabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) {
    die('Supabase is not configured. NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY\n' +
        '  must be in .env.local — the npm scripts load that file automatically.');
  }
  return { url: url.replace(/\/$/, ''), key };
}

async function rest(path, init = {}) {
  const { url, key } = supabase();
  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });

  const body = await res.text();
  if (!res.ok) {
    if (/relation .*does not exist|could not find the table/i.test(body)) {
      die('The experiment_definitions table does not exist yet.\n' +
          '  Run supabase/schemas/experiment-definitions.sql in the Supabase SQL editor, then try again.');
    }
    die(`Supabase refused the request (${res.status}).\n  ${body.slice(0, 400)}`);
  }
  return body ? JSON.parse(body) : null;
}

// ── assets ───────────────────────────────────────────────────────────────────

const BUCKET = 'experiment-assets';

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};

/**
 * Uploads a folder of images and records them in the definition.
 *
 * Files go to storage rather than into the repo on purpose: a lecturer adding stimuli must
 * not need a commit and a deploy. The manifest written back into the JSON is what lets
 * `check` catch a definition asking for a file nobody uploaded.
 */
async function assets(file, folder) {
  if (!folder) die('Which folder of images? e.g. npm run exp:assets -- experiments/shepard.json ./blocks');

  const { definition, path } = await readDefinition(file);
  if (!definition.slug) die(`${shortPath(path)} has no slug, so there is nowhere to put the files.`);

  const dir = resolvePath(process.cwd(), folder);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    die(`No folder at ${shortPath(dir)}`);
  }

  const images = entries
    .filter(e => e.isFile() && MIME[extname(e.name).toLowerCase()])
    .map(e => e.name)
    .sort();

  if (images.length === 0) {
    die(`No images in ${shortPath(dir)} — looked for ${Object.keys(MIME).join(', ')}.`);
  }

  const { url, key } = supabase();
  say(`\n  Uploading ${images.length} file${images.length === 1 ? '' : 's'} to ${BUCKET}/${definition.slug}/`);

  for (const name of images) {
    const body = await readFile(join(dir, name));
    const res = await fetch(`${url}/storage/v1/object/${BUCKET}/${definition.slug}/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': MIME[extname(name).toLowerCase()],
        // Re-uploading a corrected image is the common case, so replacing is the default.
        'x-upsert': 'true',
      },
      body,
    });

    if (!res.ok) {
      const detail = await res.text();
      if (/bucket not found/i.test(detail)) {
        die(`The "${BUCKET}" bucket does not exist yet.\n` +
            '  Run supabase/schemas/experiment-assets.sql in the Supabase SQL editor, then try again.');
      }
      die(`Upload of "${name}" failed (${res.status}).\n  ${detail.slice(0, 300)}`);
    }
    say(`    ${c.green('✓')} ${name} ${c.dim(`${(body.length / 1024).toFixed(0)} KB`)}`);
  }

  definition.assets = {
    base: `${url}/storage/v1/object/public/${BUCKET}/${definition.slug}/`,
    files: images,
  };
  await writeFile(path, `${JSON.stringify(definition, null, 2)}\n`, 'utf8');

  say(`\n  ${c.dim(`manifest written to ${shortPath(path)}`)}`);

  // Checked immediately: the point of the manifest is to catch a src naming a file that is
  // not there, and the moment right after uploading is when that is cheapest to fix.
  await check(file);
}

// ── publish ──────────────────────────────────────────────────────────────────

/**
 * The site password, which the database requires for publishing and unpublishing.
 *
 * From COGNITIVES_PASSWORD (loaded from .env.local) when set, so Claude Code can publish
 * without a prompt. Otherwise asked for in an interactive terminal with the typing hidden —
 * and refused outright where there is no terminal to ask in, rather than hanging there.
 */
async function sitePassword() {
  if (process.env.COGNITIVES_PASSWORD) return process.env.COGNITIVES_PASSWORD;
  if (!process.stdin.isTTY) {
    die('Publishing needs the site password.\n' +
        '  Add COGNITIVES_PASSWORD=... to .env.local (it is never committed), or run this in a terminal to be asked for it.');
  }

  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write('  Site password: ');
  let hidden = true;
  rl._writeToOutput = text => { if (!hidden) process.stdout.write(text); };
  const answer = await new Promise(resolve => rl.question('', resolve));
  hidden = false;
  rl.close();
  process.stdout.write('\n');
  return answer;
}

/**
 * Calls one of the password-checked database functions.
 *
 * The public key can read published definitions but not write them — otherwise anyone
 * could replace a live experiment — so publishing goes through these instead of a plain
 * insert. See supabase/schemas/protect-writes-1-functions.sql.
 */
async function protectedCall(fn, args) {
  const { url, key } = supabase();
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_password: await sitePassword(), ...args }),
  });

  const body = await res.text();
  if (res.ok) return body ? JSON.parse(body) : null;
  if (/incorrect password/i.test(body)) die('The site password was not accepted.');
  if (res.status === 404 || /PGRST202|could not find the function/i.test(body)) {
    die('The database has not been updated for protected publishing yet.\n' +
        '  Run supabase/schemas/protect-writes-1-functions.sql in the Supabase SQL editor, then try again.');
  }
  if (/relation .*does not exist|could not find the table/i.test(body)) {
    die('The experiment_definitions table does not exist yet.\n' +
        '  Run supabase/schemas/experiment-definitions.sql in the Supabase SQL editor, then try again.');
  }
  die(`Supabase refused the request (${res.status}).\n  ${body.slice(0, 400)}`);
}

async function publish(file) {
  const definition = await check(file);

  await protectedCall('publish_definition', {
    p_slug: definition.slug,
    p_title: definition.title,
    p_title_he: definition.titleHe,
    p_category: definition.category,
    p_definition: definition,
    p_is_published: true,
  });

  say(`${c.green('✓ published')} — live wherever this Supabase project is used, including the deployed site.\n`);
  say(`  experiment  /run/${definition.slug}`);
  say(`  dashboard   /run/${definition.slug}/teacher\n`);
  say(c.dim('  Reachable by URL only until it is listed on the homepage.\n'));
}

// ── unpublish ────────────────────────────────────────────────────────────────

async function unpublish(slug) {
  if (!slug) die('Which slug? e.g. npm run exp:unpublish -- stroopDemo');

  // Checked with a plain read first, so a mistyped slug is reported before the password is
  // asked for.
  const rows = await rest(`experiment_definitions?slug=eq.${encodeURIComponent(slug)}&select=slug`);
  if (!rows?.length) die(`Nothing published under "${slug}". Run npm run exp:list to see what is.`);

  const found = await protectedCall('set_definition_published', { p_slug: slug, p_is_published: false });
  if (!found) die(`Nothing published under "${slug}". Run npm run exp:list to see what is.`);

  // The row is kept rather than deleted: results already collected reference the slug, and
  // re-publishing should not mean rebuilding the definition.
  say(`\n${c.green('✓')} /run/${slug} no longer resolves. The definition is kept — publish again to restore it.\n`);
}

// ── doctor ───────────────────────────────────────────────────────────────────

/**
 * Whether the database is set up.
 *
 * Three SQL files have to be run once by hand, and there is no signal that they have not
 * been: the site keeps working, because the sixteen original experiments have their own
 * tables, and only the new pipeline quietly has nowhere to write. Worse, the files abort
 * on the first "already exists", so a half-run leaves some tables and not others.
 */
/** Every table the site writes to. Absent means that experiment silently collects nothing. */
const EXPECTED_TABLES = [
  'experiment_locks',
  'stroop_results', 'drm_results', 'drm_recall_results', 'bouba_kiki_results',
  'bouba_kiki_demo_results', 'mental_rep_results', 'summary_stats_results',
  'posner_results', 'visual_search_results', 'composite_face_results',
  'word_superiority_results', 'srt_results', 'srt_generation', 'two_step_results',
  'serial_order_study', 'serial_order_recall', 'serial_order_distractor',
  'testing_effect_results', 'logics_results',
  'creativity_aut_results', 'creativity_circles_results', 'creativity_rat_results',
  'brms_emotion_results',
  'experiment_definitions', 'experiment_definition_revisions', 'experiment_results',
];

async function doctor() {
  const { url, key } = supabase();
  const headers = { apikey: key, Authorization: `Bearer ${key}`, Prefer: 'count=exact', Range: '0-0' };

  say(`\n  ${c.dim(url)}\n`);

  const missing = [];
  let rows = 0;

  for (const table of EXPECTED_TABLES) {
    const res = await fetch(`${url}/rest/v1/${table}?select=*&limit=1`, { headers });
    if (!res.ok) { missing.push(table); continue; }
    const n = Number((res.headers.get('content-range') ?? '/0').split('/')[1]) || 0;
    rows += n;
    say(`  ${c.green('✓')} ${table.padEnd(30)} ${c.dim(`${n} rows`)}`);
  }

  // Probing for an OBJECT, not for the bucket. Reading bucket metadata is an admin
  // operation, so /storage/v1/bucket/<id> answers "Bucket not found" to the anon key
  // whether or not the bucket is there — which is a check that can only ever fail.
  // Asking for a file that does not exist distinguishes the two: NoSuchKey means the
  // bucket was found and the file was not.
  const probe = await fetch(`${url}/storage/v1/object/public/${BUCKET}/__doctor_probe__`);
  const exists = probe.ok || !/NoSuchBucket/.test(await probe.text());
  if (exists) say(`  ${c.green('✓')} ${`storage: ${BUCKET}`.padEnd(30)}`);
  else missing.push(`storage bucket "${BUCKET}"`);

  for (const m of missing) say(`  ${c.red('✗')} ${m}`);

  if (missing.length === 0) {
    say(`\n  ${c.green('Everything is set up.')} ${c.dim(`${rows} rows across ${EXPECTED_TABLES.length} tables.`)}\n`);
    return;
  }

  // One file rather than a list of them: on a project missing most of the schema, running
  // twenty-four files in the right order by hand is where mistakes come from.
  say(`\n  ${c.red(`${missing.length} missing.`)} Run ${c.bold('supabase/schemas/00-fresh-project.sql')} in the`);
  say('  Supabase SQL editor — it creates everything, and is safe to run again.\n');
  process.exitCode = 1;
}

// ── list ─────────────────────────────────────────────────────────────────────

async function list() {
  // revision is asked for separately: a database that has not run definition-revisions.sql
  // does not have the column, and one missing column should not break the listing.
  let rows = await rest(
    'experiment_definitions?select=slug,title,category,is_published,updated_at,revision&order=updated_at.desc',
  ).catch(() => null);
  if (!rows) {
    rows = await rest(
      'experiment_definitions?select=slug,title,category,is_published,updated_at&order=updated_at.desc',
    );
  }

  if (!rows.length) {
    say(`\n${c.dim('Nothing published yet.')}\n`);
    return;
  }

  say('');
  for (const row of rows) {
    const mark = row.is_published ? c.green('●') : c.dim('○');
    const when = new Date(row.updated_at).toISOString().slice(0, 10);
    const rev = row.revision ? `v${row.revision}`.padEnd(5) : '     ';
    say(`  ${mark} ${row.slug.padEnd(24)} ${c.dim(`${rev} ${(row.category ?? '').padEnd(14)} ${when}`)}  ${row.title ?? ''}`);
  }
  say(`\n  ${c.dim('● published · ○ unpublished · vN = published version')}\n`);
}

// ── history / restore ────────────────────────────────────────────────────────

/**
 * Every published version of one experiment.
 *
 * Publishing replaces what students run, so the history is the only way back from an edit
 * that turned out wrong — and the only record of which version a set of results came from.
 */
async function history(slug) {
  if (!slug) die('Which slug? e.g. npm run exp:history -- stroopDemo');

  const rows = await rest(
    `experiment_definition_revisions?slug=eq.${encodeURIComponent(slug)}` +
    '&select=revision,created_at,title,restored_from&order=revision.desc',
  ).catch(() => null);

  if (!rows) {
    die('This database has no version history yet.\n' +
        '  Run supabase/schemas/definition-revisions.sql in the Supabase SQL editor, then try again.');
  }
  if (!rows.length) die(`Nothing published under "${slug}". Run npm run exp:list to see what is.`);

  const live = await rest(`experiment_definitions?slug=eq.${encodeURIComponent(slug)}&select=revision`);
  const current = live?.[0]?.revision;

  say('');
  for (const row of rows) {
    const mark = row.revision === current ? c.green('●') : c.dim('○');
    const when = new Date(row.created_at).toISOString().slice(0, 16).replace('T', ' ');
    const from = row.restored_from ? c.dim(` — restored revision ${row.restored_from}`) : '';
    say(`  ${mark} ${`v${row.revision}`.padEnd(5)} ${c.dim(when)}  ${row.title ?? ''}${from}`);
  }
  say(`\n  ${c.dim('● live · go back with npm run exp:restore -- <slug> <revision>')}\n`);
}

/** Puts an earlier version back. Appends it as a new revision, so nothing is lost. */
async function restore(slug, revision) {
  if (!slug || !revision) die('Which slug and revision? e.g. npm run exp:restore -- stroopDemo 2');
  const wanted = Number(revision);
  if (!Number.isInteger(wanted) || wanted < 1) die(`"${revision}" is not a revision number.`);

  const made = await protectedCall('restore_definition_revision', { p_slug: slug, p_revision: wanted });
  say(`\n${c.green('✓')} /run/${slug} is back to revision ${wanted}, live as revision ${made}.`);
  say(`${c.dim('  The history keeps every version, this restore included.')}\n`);
}

// ── Entry ────────────────────────────────────────────────────────────────────

const [command, arg, arg2] = process.argv.slice(2);

const USAGE = `
  ${c.bold('Experiment definitions')} — the terminal side of the pipeline.

    npm run exp:check     -- experiments/<slug>.json         validate, and describe what it builds
    npm run exp:assets    -- experiments/<slug>.json ./imgs  upload stimulus images, record them
    npm run exp:publish   -- experiments/<slug>.json         check, then make it live at /run/<slug>
    npm run exp:list                                         what is published
    npm run exp:history   -- <slug>                          every published version of one
    npm run exp:restore   -- <slug> <revision>               put an earlier version back live
    npm run exp:doctor                                       is the database set up?
    npm run exp:unpublish -- <slug>                          take one down
`;

try {
  switch (command) {
    case 'check':     await check(arg); break;
    case 'assets':    await assets(arg, arg2); break;
    case 'publish':   await publish(arg); break;
    case 'unpublish': await unpublish(arg); break;
    case 'list':      await list(); break;
    case 'history':   await history(arg); break;
    case 'restore':   await restore(arg, arg2); break;
    case 'doctor':    await doctor(); break;
    default:
      say(USAGE);
      // An unrecognised command is a mistake worth failing on; no command at all is
      // someone asking what this does.
      process.exitCode = command ? 1 : 0;
  }
} catch (err) {
  if (err instanceof Fail) {
    say(`\n${c.red('✗')} ${err.message}\n`);
  } else if (err?.cause?.code === 'ENOTFOUND' || err?.code === 'ENOTFOUND') {
    // The Supabase host not resolving almost always means a paused free-tier project —
    // its API subdomain stops answering DNS. A raw fetch stack trace here told the user
    // nothing; this points at the actual cause and fix.
    const host = err?.cause?.hostname ?? 'the Supabase host';
    say(`\n${c.red('✗')} Could not reach ${host}.`);
    say('  The project is probably paused — free-tier Supabase projects pause when idle.');
    say('  Open the Supabase dashboard and resume it, then try again.\n');
  } else if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
    say(`\n${c.red('✗')} Could not reach Supabase (network error). Check your connection and that the project is running.\n`);
  } else {
    throw err;
  }
  process.exitCode = 1;
}
