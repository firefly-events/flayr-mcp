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
//   node brag-to-flayr.mjs remember --brand ID (--upload PATH=storageId | --job KEY=jobId)
//   node brag-to-flayr.mjs state    --brand ID
//
// Music flags (only when the render's audio is not a bundled brag track):
//   --no-music-declared                       the video has no music (silent bed)
//   --music-file PATH --music-license L       L: CC-BY-4.0 | user-provided | flayr-owned
//   --music-title T --music-author A --music-license-url URL --music-modification M (repeatable)
//
// Exit codes: 0 ok, 1 usage or I/O error, 2 problems found (printed with the fix).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { inspect, isSecretPath, secretInText, sha256File } from './lib/inspect.mjs';
import { validateImportBody, IMPORT_SCHEMA, formatForNetwork } from './lib/contract.mjs';
import { BRAG_UPSTREAM } from './lib/inventory.mjs';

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
  const file = resolve(cwd, String(args['music-file']));
  if (isSecretPath(file)) throw new Error(`refusing to read ${args['music-file']}: it looks like a secret or credential file`);
  if (!existsSync(file)) throw new Error(`music file not found: ${args['music-file']}`);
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

/** Same brand + same video files + same campaign = same key, so a retry replays the job. */
export function idempotencyKey(brandId, outputs, campaign) {
  const files = Object.entries(outputs).map(([f, o]) => `${f}:${o.sha256}`).sort();
  const c = campaign ? [campaign.startDate, campaign.endDate, campaign.timezone, [...campaign.networks].sort().join('+')].join('|') : 'no-campaign';
  return `brag-${createHash('sha256').update([brandId, ...files, c].join('\n')).digest('hex').slice(0, 40)}`;
}

function statePath(cwd) {
  return join(cwd, STATE_DIR, 'state.json');
}

export function loadState(cwd) {
  const p = statePath(cwd);
  if (!existsSync(p)) return { version: 1, brands: {} };
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function saveState(cwd, state) {
  const p = statePath(cwd);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(join(cwd, STATE_DIR, '.gitignore'), '*\n');
  writeFileSync(p, `${JSON.stringify(state, null, 2)}\n`);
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
      problems.push({ code: 'not_uploaded', message: `${o.video} (${format}) has not been uploaded yet.`, fix: `Upload it with content_media_upload, then run: remember --brand ${brandId || '<brandId>'} --upload ${o.video}=<storageId>` });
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
  const key = brandId ? idempotencyKey(brandId, result.outputs, campaign) : null;
  const body = {
    schemaVersion: IMPORT_SCHEMA,
    idempotencyKey: key ?? '',
    brandId,
    media,
    facts: result.draft.facts,
    shareCopy,
    ...(result.draft.story && Object.keys(result.draft.story).length ? { story: result.draft.story } : {}),
    provenance: { ...result.draft.provenance, upstreamCommit: result.draft.provenance.upstreamCommit ?? (result.draft.provenance.generator === 'brag' ? BRAG_UPSTREAM.commit : undefined) },
    audioManifest: result.draft.audioManifest,
    ...(campaign ? { campaign } : {}),
  };
  if (body.provenance.upstreamCommit === undefined) delete body.provenance.upstreamCommit;
  if (!brandId) problems.push({ code: 'no_brand', message: 'No brand given.', fix: 'Pick the brand with brands_list and pass --brand <brandId>.' });
  if (secretInText(JSON.stringify(body))) problems.push({ code: 'secret_in_body', message: 'The import body contains something that looks like an API key or token.', fix: 'Remove it from share-copy.txt / brag-plan.md. Nothing was sent.' });
  const issues = media.length ? validateImportBody(body) : [];
  const prior = key ? bs.jobs[key] : undefined;
  return { body, problems, issues, key, credit: result.credit, priorJob: prior ?? null };
}

function printProblems(problems, issues = []) {
  for (const p of problems) console.log(`PROBLEM [${p.code}] ${p.message}\n  fix: ${p.fix}`);
  for (const i of issues) console.log(`INVALID ${i.path || '(body)'}: ${i.message}`);
}

const blocking = (problems) => problems.filter((p) => p.code !== 'duplicate_format');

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
    printProblems(r.problems, r.issues);
    if (!r.body || blocking(r.problems).length || r.issues.length) return 2;
    const text = `${JSON.stringify(r.body, null, 2)}\n`;
    if (args.out) {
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
    const body = JSON.parse(readFileSync(resolve(cwd, file), 'utf8'));
    const issues = validateImportBody(body);
    if (secretInText(JSON.stringify(body))) issues.push({ path: '', message: 'contains something that looks like an API key or token' });
    printProblems([], issues);
    if (!issues.length) console.log('OK: body passes the local brag-import-v1 checks (Flayr re-checks everything)');
    return issues.length ? 2 : 0;
  }
  if (cmd === 'remember') {
    const brandId = args.brand ? String(args.brand) : '';
    if (!brandId) { console.error('remember needs --brand'); return 1; }
    const state = loadState(cwd);
    const bs = brandState(state, brandId);
    for (const u of args.upload ?? []) {
      const i = u.lastIndexOf('=');
      const file = resolve(cwd, u.slice(0, i));
      const id = u.slice(i + 1);
      if (i <= 0 || !/^[a-z0-9]{16,64}$/.test(id)) { console.error(`bad --upload ${u} (want PATH=storageId)`); return 1; }
      if (isSecretPath(file)) { console.error(`refusing ${u.slice(0, i)}: it looks like a secret file`); return 1; }
      bs.uploads[sha256File(file)] = id;
    }
    for (const j of args.job ?? []) {
      const i = j.indexOf('=');
      if (i <= 0) { console.error(`bad --job ${j} (want KEY=jobId)`); return 1; }
      bs.jobs[j.slice(0, i)] = j.slice(i + 1);
    }
    saveState(cwd, state);
    console.log(`saved ${STATE_DIR}/state.json`);
    return 0;
  }
  if (cmd === 'state') {
    const state = loadState(cwd);
    console.log(JSON.stringify(args.brand ? state.brands[String(args.brand)] ?? {} : state, null, 2));
    return 0;
  }
  console.error('usage: brag-to-flayr.mjs inspect|body|validate|remember|state (see the header of this file)');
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
