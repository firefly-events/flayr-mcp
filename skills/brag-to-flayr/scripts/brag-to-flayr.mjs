#!/usr/bin/env node
// brag-to-flayr helper: inspects local brag output, builds and checks the
// brag-import-v1 body, and remembers uploads and jobs so a retry never
// duplicates them. It makes no network calls and reads no credentials: the
// agent does the uploads and the import through the Flayr MCP tools.
//
//   node brag-to-flayr.mjs inspect  [--dir D]... [--format F]... [--network N]... [music flags] [--json]
//   node brag-to-flayr.mjs body     --brand ID [--media format=storageId[:posterStorageId]]... [--campaign-start YYYY-MM-DD
//                                   --campaign-end YYYY-MM-DD --timezone Area/City --network N...] [music flags] [--out FILE]
//   node brag-to-flayr.mjs validate FILE
//   node brag-to-flayr.mjs hash     FILE...
//   node brag-to-flayr.mjs stage    FILE...          copy into .brag-to-flayr/staged/<sha256>.<ext> for upload
//   node brag-to-flayr.mjs remember --brand ID (--upload PATH=storageId@sha256 | --job KEY=jobId)
//   node brag-to-flayr.mjs state    --brand ID
//
// Music flags (only when the render's audio is not a bundled brag track):
//   --no-music-declared                       the video has no music (silent bed)
//   --music-file PATH --music-license L       L: CC-BY-4.0 | user-provided | flayr-owned
//   --music-title T --music-author A --music-license-url URL --music-modification M (repeatable)
//
// Exit codes: 0 ok, 1 usage or I/O error, 2 problems found (printed with the fix).

import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, constants as fsc, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inspect, isSecretPath, realTarget, secretInText, sha256File } from './lib/inspect.mjs';
import { validateImportBody, IMPORT_SCHEMA, formatForNetwork } from './lib/contract.mjs';

const STATE_DIR = '.brag-to-flayr';

export function parseArgs(argv) {
  const out = { _: [] };
  const multi = new Set(['dir', 'format', 'network', 'media', 'music-modification', 'upload', 'job']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    let val = eq > 0 ? a.slice(eq + 1) : undefined;
    if (val === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { val = next; i++; } else val = true;
    }
    if (multi.has(key)) (out[key] ??= []).push(...String(val).split(',').filter(Boolean));
    else out[key] = val;
  }
  return out;
}

/** Declared music from flags, or undefined to use what the render folder shows. */
export function declaredMusic(args, cwd) {
  if (args['no-music-declared']) return 'none';
  if (!args['music-file']) return undefined;
  const given = resolve(cwd, String(args['music-file']));
  if (isSecretPath(given)) throw new Error(`refusing to read ${args['music-file']}: it looks like a secret or credential file`);
  if (!existsSync(given)) throw new Error(`music file not found: ${args['music-file']}`);
  const file = realTarget(given);
  const license = String(args['music-license'] ?? '');
  const mods = args['music-modification'] ?? [];
  return {
    assetId: `user-music-${sha256File(file).slice(0, 12)}`,
    sha256: sha256File(file),
    title: args['music-title'] ? String(args['music-title']) : '',
    author: args['music-author'] ? String(args['music-author']) : '',
    license,
    licenseUrl: args['music-license-url'] ? String(args['music-license-url']) : '',
    modified: mods.length > 0,
    ...(mods.length ? { modifications: mods } : {}),
    ...(license === 'CC-BY-4.0' && args['music-author']
      ? { attribution: `Music: ${args['music-title'] ? `"${args['music-title']}" by ` : ''}${args['music-author']} (CC BY 4.0 ${args['music-license-url'] ?? ''}${mods.length ? `; ${mods.join(', ').replace('volume_adjusted', 'volume adjusted')}` : ''})`.replace(' )', ')') }
      : {}),
  };
}

function inspectFrom(args, cwd) {
  return inspect({
    cwd,
    dirs: args.dir,
    formats: args.format,
    networks: args.network,
    audio: { music: declaredMusic(args, cwd) },
    upstreamCommit: args['upstream-commit'] ? String(args['upstream-commit']) : undefined,
    sourceUrl: args['source-url'] ? String(args['source-url']) : undefined,
  });
}

/** JSON with object keys sorted at every level, so equal values always serialize the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Same brand + same files + same draft (facts, copy, story, audio, provenance) + same campaign
 * = same key, so a retry replays the job. Corrected copy or facts give a new key, so Flayr does
 * not answer idempotency_conflict for a legitimate re-import. The render time is left out: it is
 * a file timestamp, not something the user changed.
 */
export function idempotencyKey(brandId, outputs, campaign, draft = {}) {
  const files = Object.entries(outputs).map(([f, o]) => `${f}:${o.sha256}:${o.posterSha256 ?? ''}`).sort();
  const { renderedAt, ...provenance } = draft.provenance ?? {};
  const c = campaign ? { ...campaign, networks: [...campaign.networks].sort() } : null;
  const inputs = canonicalJson({ brandId, files, campaign: c, facts: draft.facts ?? null, shareCopy: draft.shareCopy ?? null, story: draft.story ?? null, audioManifest: draft.audioManifest ?? null, provenance });
  return `brag-${createHash('sha256').update(inputs).digest('hex').slice(0, 40)}`;
}

function statePath(cwd) {
  return join(cwd, STATE_DIR, 'state.json');
}

const lstatOrNull = (p) => { try { return lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

/**
 * The state folder (or a folder inside it), created if missing. A link in its place is refused, so
 * no write of ours can land in a file outside the project.
 */
export function stateDir(cwd, ...sub) {
  let dir = cwd;
  for (const part of [STATE_DIR, ...sub]) {
    dir = join(dir, part);
    const st = lstatOrNull(dir);
    if (!st) mkdirSync(dir);
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing to use ${dir}: it is a link or not a folder; remove it and run again`);
  }
  return dir;
}

/** Write `text` to `path` inside the state folder: new temp file (never follows a link), then rename. */
function writeStateFile(path, text) {
  const st = lstatOrNull(path);
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`refusing to write ${path}: it is a link or not a file; remove it and run again`);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStringMap = (v) => isMap(v) && Object.values(v).every((x) => typeof x === 'string');

/** The state file, checked. A damaged file is left where it is and reported, never overwritten. */
export function loadState(cwd) {
  const p = statePath(cwd);
  const st = lstatOrNull(p);
  if (!st) return { version: 1, brands: {} };
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`refusing to read ${STATE_DIR}/state.json: it is a link or not a file; move it aside and run again`);
  const broken = (why) => new Error(`${STATE_DIR}/state.json is damaged (${why}). It was left untouched. Move it aside (mv ${STATE_DIR}/state.json ${STATE_DIR}/state.broken.json) and run again; re-check the flayr Library for imports it recorded before importing again.`);
  let state;
  try {
    state = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    throw broken('not valid JSON');
  }
  if (!isMap(state)) throw broken('not an object');
  if (state.version !== 1) throw broken(`unknown version ${JSON.stringify(state.version)}`);
  if (!isMap(state.brands)) throw broken('no brands map');
  for (const [brand, bs] of Object.entries(state.brands)) {
    if (!isMap(bs) || !isStringMap(bs.uploads) || !isStringMap(bs.jobs)) throw broken(`brand ${brand} has no uploads/jobs maps`);
  }
  return state;
}

/** Write via a temp file and rename, so a crash never leaves half a state file. */
export function saveState(cwd, state) {
  const dir = stateDir(cwd);
  const ignore = join(dir, '.gitignore');
  const ig = lstatOrNull(ignore);
  if (ig && (ig.isSymbolicLink() || !ig.isFile())) throw new Error(`refusing to use ${ignore}: it is a link or not a file; remove it and run again`);
  if (!ig) writeStateFile(ignore, '*\n');
  writeStateFile(statePath(cwd), `${JSON.stringify(state, null, 2)}\n`);
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/** Run fn(state) under an exclusive lock so two `remember` calls never drop each other's ids. */
export function updateState(cwd, fn) {
  const lock = join(stateDir(cwd), 'state.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd;
  for (;;) {
    try {
      fd = openSync(lock, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { unlinkSync(lock); continue; }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error(`${STATE_DIR}/state.lock is held by another run; try again in a moment (delete it if no other brag-to-flayr is running)`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const state = loadState(cwd);
    const result = fn(state);
    saveState(cwd, state);
    return result;
  } finally {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

const brandState = (state, brandId) => (state.brands[brandId] ??= { uploads: {}, jobs: {} });

/** Build the import body. Returns { body, issues, problems, key }. */
export function buildBody(args, cwd) {
  const brandId = args.brand ? String(args.brand) : '';
  const result = inspectFrom(args, cwd);
  const problems = [...result.problems];
  if (!result.draft) return { body: null, problems, issues: [], key: null };
  const state = loadState(cwd);
  const bs = brandId ? brandState(state, brandId) : { uploads: {}, jobs: {} };

  // mediaIds: explicit flags first, else uploads remembered for these exact files.
  const explicit = Object.fromEntries((args.media ?? []).map((m) => {
    const [format, ids] = m.split('=');
    const [mediaId, posterMediaId] = (ids ?? '').split(':');
    return [format, { mediaId, posterMediaId }];
  }));
  const media = [];
  for (const format of result.formats) {
    const o = result.outputs[format];
    const mediaId = explicit[format]?.mediaId || bs.uploads[o.sha256];
    const posterMediaId = explicit[format]?.posterMediaId || (o.posterSha256 ? bs.uploads[o.posterSha256] : undefined);
    if (!mediaId) {
      problems.push({ code: 'not_uploaded', message: `${o.video} (${format}) has not been uploaded yet.`, fix: `Upload it with content_media_upload, then run: remember --brand ${brandId || '<brandId>'} --upload ${o.video}=<storageId>@${o.sha256}` });
      continue;
    }
    media.push({ format, mediaId, ...(posterMediaId ? { posterMediaId } : {}) });
  }

  let campaign;
  if (args['campaign-start'] || args['campaign-end'] || args.timezone) {
    campaign = {
      startDate: String(args['campaign-start'] ?? ''),
      endDate: String(args['campaign-end'] ?? ''),
      timezone: String(args.timezone ?? ''),
      networks: [...new Set(args.network ?? [])],
    };
  }

  const { _bodyWithoutCredit, ...shareCopy } = result.draft.shareCopy;
  if (campaign && _bodyWithoutCredit) {
    // Launch posts: Flayr appends the music credit to perNetwork copy, so send the copy without it.
    shareCopy.perNetwork = Object.fromEntries(campaign.networks.filter((n) => formatForNetwork(n, result.formats)).map((n) => [n, _bodyWithoutCredit]));
  }
  const story = result.draft.story && Object.keys(result.draft.story).length ? result.draft.story : undefined;
  const key = brandId ? idempotencyKey(brandId, result.outputs, campaign, { ...result.draft, shareCopy, story }) : null;
  const body = {
    schemaVersion: IMPORT_SCHEMA,
    idempotencyKey: key ?? '',
    brandId,
    media,
    facts: result.draft.facts,
    shareCopy,
    ...(result.draft.story && Object.keys(result.draft.story).length ? { story: result.draft.story } : {}),
    provenance: result.draft.provenance,
    audioManifest: result.draft.audioManifest,
    ...(campaign ? { campaign } : {}),
  };
  if (!brandId) problems.push({ code: 'no_brand', message: 'No brand given.', fix: 'Pick the brand with brands_list and pass --brand <brandId>.' });
  if (secretInText(JSON.stringify(body))) problems.push({ code: 'secret_in_body', message: 'The import body contains something that looks like an API key or token.', fix: 'Remove it from share-copy.txt / brag-plan.md. Nothing was sent.' });
  const issues = media.length ? validateImportBody(body) : [];
  const prior = key ? bs.jobs[key] : undefined;
  return { body, problems, issues, key, credit: result.credit, priorJob: prior ?? null };
}

function printProblems(problems, issues = [], log = console.log) {
  for (const p of problems) log(`${p.nonblocking ? 'NOTE' : 'PROBLEM'} [${p.code}] ${p.message}\n  fix: ${p.fix}`);
  for (const i of issues) log(`INVALID ${i.path || '(body)'}: ${i.message}`);
}

const blocking = (problems) => problems.filter((p) => !p.nonblocking && p.code !== 'duplicate_format');

const KEY_PATTERN = /^brag-[0-9a-f]{40}$/;
const JOB_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;
const STORAGE_PATTERN = /^[a-z0-9]{16,64}$/;
const SHA_PATTERN = /^[0-9a-f]{64}$/;

/** A path the user gave, resolved through links and refused when it is (or leads to) a secret. */
function userFile(cwd, given) {
  const p = resolve(cwd, given);
  if (isSecretPath(p)) throw new Error(`refusing ${given}: it looks like a secret or credential file`);
  if (!existsSync(p)) throw new Error(`not found: ${given}`);
  return realTarget(p);
}

export function main(argv, cwd = process.cwd()) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (cmd === 'inspect') {
    const r = inspectFrom(args, cwd);
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else {
      for (const [f, o] of Object.entries(r.outputs ?? {})) {
        console.log(`${f}: ${o.video} ${(o.durationMs / 1000).toFixed(1)} s, ${o.hasAudio ? 'with audio' : 'silent'}, ${(o.sizeBytes / 1e6).toFixed(1)} MB${o.poster ? `, poster ${o.poster}` : ''}`);
      }
      if (r.draft) {
        for (const t of r.draft.audioManifest.tracks) console.log(`audio: ${t.kind} ${t.assetId} (${t.license}${t.modifications ? `; ${t.modifications.join(', ')}` : ''})`);
        if (r.credit) console.log(`credit: ${r.credit.full}`);
        console.log(`caption:\n${r.draft.shareCopy.caption}`);
      }
      printProblems(r.problems);
    }
    return blocking(r.problems).length ? 2 : 0;
  }
  if (cmd === 'body') {
    const r = buildBody(args, cwd);
    if (r.priorJob) console.error(`NOTE: this exact import was already submitted as job ${r.priorJob}. Poll that job (content_job_get) instead of importing again.`);
    // stdout carries only the body, so `body > import.json` is always valid JSON.
    printProblems(r.problems, r.issues, console.error);
    if (!r.body || blocking(r.problems).length || r.issues.length) return 2;
    const text = `${JSON.stringify(r.body, null, 2)}\n`;
    if (args.out === 'auto') {
      // One file per import, named after its key, so concurrent runs never submit each other's body.
      const out = join(stateDir(cwd, 'imports'), `${r.key}.json`);
      writeStateFile(out, text);
      console.error(`wrote ${STATE_DIR}/imports/${r.key}.json (idempotencyKey ${r.key})`);
      console.log(`${STATE_DIR}/imports/${r.key}.json`);
    } else if (args.out) {
      const out = resolve(cwd, String(args.out));
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, text);
      console.error(`wrote ${args.out} (idempotencyKey ${r.key})`);
    } else process.stdout.write(text);
    return 0;
  }
  if (cmd === 'validate') {
    const file = args._[1];
    if (!file) { console.error('usage: validate FILE'); return 1; }
    const body = JSON.parse(readFileSync(userFile(cwd, file), 'utf8'));
    const issues = validateImportBody(body);
    if (secretInText(JSON.stringify(body))) issues.push({ path: '', message: 'contains something that looks like an API key or token' });
    printProblems([], issues);
    if (!issues.length) console.log('OK: body passes the local brag-import-v1 checks (Flayr re-checks everything)');
    return issues.length ? 2 : 0;
  }
  if (cmd === 'hash') {
    const files = args._.slice(1);
    if (!files.length) { console.error('usage: hash FILE...'); return 1; }
    for (const f of files) console.log(`${sha256File(userFile(cwd, f))}  ${f}`);
    return 0;
  }
  if (cmd === 'stage') {
    // Copy each file into the state folder under its own hash and upload that copy: the bytes
    // sent are then exactly the bytes hashed, even if the render is replaced meanwhile.
    const files = args._.slice(1);
    if (!files.length) { console.error('usage: stage FILE...'); return 1; }
    const dir = stateDir(cwd, 'staged');
    for (const f of files) {
      const src = userFile(cwd, f);
      const tmp = join(dir, `.${process.pid}.${Date.now()}.tmp`);
      copyFileSync(src, tmp, fsc.COPYFILE_EXCL);
      const sha = sha256File(tmp);
      const ext = (f.match(/\.(mp4|jpe?g|png)$/i)?.[0] ?? '').toLowerCase();
      const name = `${sha}${ext}`;
      renameSync(tmp, join(dir, name));
      console.log(`${sha}  ${STATE_DIR}/staged/${name}`);
    }
    return 0;
  }
  if (cmd === 'remember') {
    const brandId = args.brand ? String(args.brand) : '';
    if (!brandId) { console.error('remember needs --brand'); return 1; }
    // Check everything first; rejected values are never echoed (they may be a pasted credential).
    const uploads = [];
    for (const u of args.upload ?? []) {
      const i = u.lastIndexOf('=');
      const [id, sha] = u.slice(i + 1).split('@');
      if (i <= 0 || !STORAGE_PATTERN.test(id ?? '') || !SHA_PATTERN.test(sha ?? '') || secretInText(u)) {
        console.error('bad --upload value (want PATH=storageId@sha256, with the sha256 that `inspect --json` or `hash` printed before the upload)');
        return 1;
      }
      const path = u.slice(0, i);
      const now = sha256File(userFile(cwd, path));
      if (now !== sha) {
        console.error(`${path} changed since it was hashed for upload (now ${now}). Run inspect again and upload the current file; the old upload was not recorded.`);
        return 1;
      }
      uploads.push([sha, id]);
    }
    const jobs = [];
    for (const j of args.job ?? []) {
      const i = j.indexOf('=');
      const key = j.slice(0, i);
      const jobId = j.slice(i + 1);
      if (i <= 0 || !KEY_PATTERN.test(key) || !JOB_PATTERN.test(jobId) || secretInText(j)) {
        console.error('bad --job value (want KEY=jobId: the brag-… idempotencyKey from `body` and the jobId video_brag_import returned)');
        return 1;
      }
      jobs.push([key, jobId]);
    }
    updateState(cwd, (state) => {
      const bs = brandState(state, brandId);
      for (const [sha, id] of uploads) bs.uploads[sha] = id;
      for (const [key, jobId] of jobs) bs.jobs[key] = jobId;
    });
    console.log(`saved ${STATE_DIR}/state.json`);
    return 0;
  }
  if (cmd === 'state') {
    const state = loadState(cwd);
    console.log(JSON.stringify(args.brand ? state.brands[String(args.brand)] ?? {} : state, null, 2));
    return 0;
  }
  console.error('usage: brag-to-flayr.mjs inspect|body|validate|hash|stage|remember|state (see the header of this file)');
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('brag-to-flayr.mjs')) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 1;
  }
}
