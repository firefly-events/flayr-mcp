import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeMp4 } from '../scripts/lib/mp4.mjs';
import { inspect, isSecretPath, secretInText, planSections, stableSnapshot, sha256File } from '../scripts/lib/inspect.mjs';
import { validateImportBody, numbersIn, networkFormats } from '../scripts/lib/contract.mjs';
import { BRAG_MUSIC, BRAG_MUSIC_CREDIT, BRAG_UPSTREAM } from '../scripts/lib/inventory.mjs';
import { buildBody, main, idempotencyKey, loadState, parseArgs } from '../scripts/brag-to-flayr.mjs';
import { mp4, project } from './fixtures.mjs';

// A stand-in for a bundled track: real bundled MP3s are too big to vendor, so the test
// registers a small file under a bundled id with its own hash (inventory is otherwise untouched).
const FAKE_MUSIC = Buffer.from('fake bundled music bytes for tests');
const FAKE_SHA = createHash('sha256').update(FAKE_MUSIC).digest('hex');
BRAG_MUSIC.push({ ...BRAG_MUSIC[3], assetId: 'brag-music-test-vol-11', sha256: FAKE_SHA, fileName: 'test-vol-11.mp3' });
const BUNDLED = { name: 'happy-beats-business-moves-vol-11-by-ende-dot-app.mp3', bytes: FAKE_MUSIC };
const BRAND = 'brand_test_123';
const SID = (n) => `kg2${String(n).padStart(29, '0')}`;
const fileSha = (root, rel) => createHash('sha256').update(readFileSync(join(root, rel))).digest('hex');
/** The --upload value the skill tells the agent to pass: path, storage id and the pre-upload hash. */
const UP = (root, rel, n) => `${rel}=${SID(n)}@${fileSha(root, rel)}`;

const quiet = (fn) => {
  const { log, error } = console;
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { return { code: fn(), out: lines.join('\n') }; } finally { console.log = log; console.error = error; }
};

test('probes a well-formed H.264 MP4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  writeFileSync(join(dir, 'a.mp4'), mp4({ width: 1080, height: 1920, durationMs: 18000 }));
  const p = probeMp4(join(dir, 'a.mp4'));
  assert.equal(p.ok, true);
  assert.deepEqual(p.video, { codec: 'avc1', width: 1080, height: 1920 });
  assert.equal(p.durationMs, 18000);
  assert.equal(p.hasAudio, true);
});

test('refuses an unfinished render (no moov) and a non-MP4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  writeFileSync(join(dir, 'b.mp4'), mp4({ noMoov: true }));
  writeFileSync(join(dir, 'c.mp4'), Buffer.from('not a video at all, just text padding'));
  assert.match(probeMp4(join(dir, 'b.mp4')).error, /no moov/);
  assert.match(probeMp4(join(dir, 'c.mp4')).error, /not an MP4/);
});

test('no brag output: returns the command to run, invents nothing', () => {
  const r = inspect({ cwd: mkdtempSync(join(tmpdir(), 'empty-')) });
  assert.equal(r.ok, false);
  assert.equal(r.draft, null);
  assert.equal(r.problems[0].code, 'no_output');
  assert.match(r.problems[0].fix, /\/brag/);
});

test('missing requested format names the exact /brag command', () => {
  const root = project({ music: BUNDLED });
  const r = inspect({ cwd: root, formats: ['landscape', 'vertical'] });
  assert.equal(r.ok, false);
  const p = r.problems.find((x) => x.code === 'missing_format');
  assert.match(p.fix, /\/brag --format vertical/);
  const n = inspect({ cwd: root, networks: ['tiktok'] }).problems.find((x) => x.code === 'missing_format');
  assert.match(n.fix, /\/brag --format vertical/);
});

test('wrong frame size or length is refused with a re-render instruction', () => {
  const root = project();
  writeFileSync(join(root, 'brag-output', 'brag.mp4'), mp4({ width: 1280, height: 720 }));
  const r = inspect({ cwd: root });
  assert.equal(r.problems[0].code, 'bad_video');
  writeFileSync(join(root, 'brag-output', 'brag.mp4'), mp4({ durationMs: 40000 }));
  assert.match(inspect({ cwd: root }).problems[0].message, /not 15-25 s/);
});

test('bundled music: full credit kept in the caption and as campaign attribution, with modifications', () => {
  const root = project({ music: BUNDLED, sfx: [{ folder: 'interface', file: 'click_001.ogg' }] });
  const r = inspect({ cwd: root });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const music = r.draft.audioManifest.tracks.find((t) => t.kind === 'music');
  assert.deepEqual(music.modifications, ['trimmed', 'faded', 'mixed']);
  assert.match(music.attribution, /^Music: "Happy Beats \/ Business Moves Vol\. 11" by Sascha Ende, ende\.app \(CC BY 4\.0 https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/; trimmed, faded, mixed\)$/);
  assert.match(r.draft.shareCopy.caption, /Music: Sascha Ende, ende\.app \(CC BY 4\.0 https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/; trimmed, faded, mixed\)$/);
  assert.ok(r.draft.shareCopy.caption.includes(BRAG_MUSIC_CREDIT.replace(' (CC BY 4.0)', '')));
  const sfx = r.draft.audioManifest.tracks.find((t) => t.kind === 'sfx');
  assert.equal(sfx.assetId, 'brag-sfx-interface/click_001.ogg');
  assert.equal(sfx.license, 'CC0-1.0');
});

test('missing music credits: unknown music blocks with replace / declare / silent options, never strips the credit', () => {
  const root = project({ music: { name: 'my-song.mp3', bytes: Buffer.from('unknown song') } });
  const r = inspect({ cwd: root });
  assert.equal(r.ok, false);
  const p = r.problems.find((x) => x.code === 'music_credit_missing');
  assert.match(p.fix, /--music-license/);
  assert.match(p.fix, /--no-music/);
  assert.match(p.fix, /bundled track/);
});

test('audio with no record of its source is blocked, not imported uncredited', () => {
  const root = project({ music: null, audio: true });
  const r = inspect({ cwd: root });
  assert.equal(r.problems.find((x) => x.code === 'music_credit_missing')?.code, 'music_credit_missing');
});

test('a silent video imports with an empty audio manifest and no credit', () => {
  const root = project({ audio: false });
  const r = inspect({ cwd: root });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(r.draft.audioManifest, { tracks: [] });
  assert.equal(r.credit, null);
});

test('declared user music: CC BY needs author + link; credit carried into caption', () => {
  const root = project({ music: { name: 'mine.mp3', bytes: Buffer.from('my licensed song') } });
  writeFileSync(join(root, 'mine.mp3'), 'my licensed song');
  const ok = quiet(() => main(['inspect', '--music-file', 'mine.mp3', '--music-license', 'CC-BY-4.0', '--music-title', 'Song', '--music-author', 'Ann Artist', '--music-license-url', 'https://creativecommons.org/licenses/by/4.0/', '--music-modification', 'trimmed'], root));
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /credit: Music: "Song" by Ann Artist \(CC BY 4\.0 https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/; trimmed\)/);
  assert.match(ok.out, /herd\.\n\nMusic: "Song" by Ann Artist \(CC BY 4\.0/);
  const noAuthor = quiet(() => main(['inspect', '--music-file', 'mine.mp3', '--music-license', 'CC-BY-4.0'], root));
  assert.equal(noAuthor.code, 2);
  assert.match(noAuthor.out, /music_credit_missing.*author and license link/);
});

test('secret files are never read and key-shaped text is refused', () => {
  assert.equal(isSecretPath('/p/.env'), true);
  assert.equal(isSecretPath('/p/.env.local'), true);
  assert.equal(isSecretPath('/p/keys/id_ed25519'), true);
  assert.equal(isSecretPath('/p/brag-output/brag.mp4'), false);
  assert.equal(secretInText('my key flayr_sk_abcdefghijkl123'), true);
  assert.equal(secretInText('Horse Tinder matches horses.'), false);
  const root = project({ shareCopy: 'Try it with flayr_sk_live1234567890abcd today.' });
  assert.ok(inspect({ cwd: root }).problems.some((p) => p.code === 'secret_in_copy'));
  writeFileSync(join(root, '.env'), 'FLAYR_API_KEY=x');
  assert.throws(() => main(['inspect', '--music-file', '.env', '--music-license', 'user-provided'], root), /secret/);
});

test('ungrounded numbers in the share copy are caught before import', () => {
  const root = project({ shareCopy: 'Horse Tinder has 10000 happy horses.' });
  assert.ok(inspect({ cwd: root }).problems.some((p) => p.code === 'ungrounded_number' && /10000/.test(p.message)));
});

test('body: needs uploads first, then passes the local contract with perNetwork copy for the campaign', () => {
  const root = project({ formats: ['landscape', 'vertical'], music: BUNDLED });
  const args = ['--brand', BRAND, '--campaign-start', '2026-12-10', '--campaign-end', '2026-12-24', '--timezone', 'America/New_York', '--network', 'linkedin,tiktok'];
  const before = buildBody(parseArgs(args), root);
  assert.ok(before.problems.some((p) => p.code === 'not_uploaded'));
  assert.equal(quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 1), '--upload', UP(root, 'brag-output-2026-12-01-120000/brag.mp4', 2)], root)).code, 0);
  const r = buildBody(parseArgs(args), root);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.body.media.map((m) => m.format).sort(), ['landscape', 'vertical']);
  assert.deepEqual(Object.keys(r.body.shareCopy.perNetwork).sort(), ['linkedin', 'tiktok']);
  assert.ok(!r.body.shareCopy.perNetwork.linkedin.includes('Music:'), 'campaign copy leaves the credit for Flayr to append once');
  assert.ok(r.body.shareCopy.caption.includes('Music:'), 'Library caption keeps the credit');
  assert.ok(!('_bodyWithoutCredit' in r.body.shareCopy));
  assert.equal(r.body.provenance.generator, 'brag');
  assert.match(r.body.idempotencyKey, /^brag-[0-9a-f]{40}$/);
  for (const n of numbersIn(r.body.shareCopy.caption)) assert.ok(JSON.stringify(r.body.facts).includes(n));
  // no secrets anywhere in the body
  assert.equal(secretInText(JSON.stringify(r.body)), false);
});

test('repeated invocation: same files give the same key and body; the recorded job is surfaced', () => {
  const root = project({ music: BUNDLED });
  quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 3)], root));
  const a = buildBody(parseArgs(['--brand', BRAND]), root);
  const b = buildBody(parseArgs(['--brand', BRAND]), root);
  assert.equal(a.key, b.key);
  assert.deepEqual(a.body, b.body);
  quiet(() => main(['remember', '--brand', BRAND, '--job', `${a.key}=job_abc`], root));
  assert.equal(buildBody(parseArgs(['--brand', BRAND]), root).priorJob, 'job_abc');
  // a different campaign or brand is a different import
  assert.notEqual(idempotencyKey('other', { landscape: { sha256: 'x' } }), idempotencyKey(BRAND, { landscape: { sha256: 'x' } }));
  assert.ok(existsSync(join(root, '.brag-to-flayr', '.gitignore')));
});

test('body without a brand is refused (brand must come from brands_list)', () => {
  const root = project({ audio: false });
  const r = quiet(() => main(['body'], root));
  assert.equal(r.code, 2);
  assert.match(r.out, /PROBLEM \[no_brand\]/);
});

test('validate rejects remote URLs, foreign fields and bad audio, and accepts the shipped example', () => {
  const ex = JSON.parse(readFileSync(new URL('../examples/import-body.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateImportBody(ex), []);
  const bad = structuredClone(ex);
  bad.media[0].mediaId = 'https://example.com/video.mp4';
  bad.media[0].url = 'https://example.com/video.mp4';
  bad.audioManifest.tracks[0].sha256 = '0'.repeat(64);
  const issues = validateImportBody(bad).map((i) => i.path);
  assert.ok(issues.includes('media[0].mediaId'));
  assert.ok(issues.includes('media[0]'));
  assert.ok(issues.includes('audioManifest.tracks'));
});

test('examples carry no credentials', () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const f of ['import-body.example.json', 'audio-manifest.music.json', 'audio-manifest.silent.json']) {
    assert.equal(secretInText(readFileSync(new URL(f, dir), 'utf8')), false, f);
  }
});

test('plan parser reads brag-plan.md sections', () => {
  const s = planSections('# Brag Plan: X\n\n## What is this app?\nA thing.\n\n## Format: vertical (1080x1920)\n');
  assert.equal(s.__title, 'X');
  assert.equal(s.__format, 'vertical');
  assert.equal(s['what is this app?'], 'A thing.');
});

// ---- CodeRabbit review findings on PR #2 (one regression test per finding) ----

test('CR: a video with no samples, a truncated mvhd, or samples outside mdat is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  writeFileSync(join(dir, 'empty.mp4'), mp4({ samples: 0 }));
  writeFileSync(join(dir, 'short.mp4'), mp4({ shortMvhd: true }));
  writeFileSync(join(dir, 'outside.mp4'), mp4({ offsetPastMdat: true }));
  assert.match(probeMp4(join(dir, 'empty.mp4')).error, /no samples/);
  assert.match(probeMp4(join(dir, 'short.mp4')).error, /mvhd box is too short/);
  assert.match(probeMp4(join(dir, 'outside.mp4')).error, /outside the media data/);
});

test('CR: network lookups use own keys only (no prototype names)', () => {
  assert.equal(networkFormats('constructor'), null);
  assert.equal(networkFormats('__proto__'), null);
  assert.deepEqual(networkFormats('tiktok'), ['vertical']);
  const root = project({ music: BUNDLED });
  const r = inspect({ cwd: root, networks: ['constructor'] });
  assert.ok(r.problems.some((p) => p.code === 'bad_network'));
  const ex = JSON.parse(readFileSync(new URL('../examples/import-body.example.json', import.meta.url), 'utf8'));
  ex.campaign = { ...(ex.campaign ?? { startDate: '2026-12-10', endDate: '2026-12-20', timezone: 'UTC' }), networks: ['constructor'] };
  assert.ok(validateImportBody(ex).some((i) => i.path === 'campaign.networks'));
});

test('CR: malformed fact evidence is a validation issue, not a crash', () => {
  const ex = JSON.parse(readFileSync(new URL('../examples/import-body.example.json', import.meta.url), 'utf8'));
  for (const evidence of [null, 'x', [null], [{ excerpt: 'no source' }], [{ fileOrUrl: 'a', excerpt: 5 }]]) {
    const bad = structuredClone(ex);
    bad.facts.facts[0].evidence = evidence;
    const issues = validateImportBody(bad);
    assert.ok(issues.some((i) => i.path.startsWith('facts.facts[0].evidence')), JSON.stringify(evidence));
  }
});

test('CR: copy holding a credential is never printed back', () => {
  const key = 'flayr_sk_live1234567890abcd';
  const root = project({ shareCopy: `Try it with ${key} today.` });
  const r = inspect({ cwd: root });
  assert.equal(r.draft, null);
  assert.equal(r.credit, null);
  assert.ok(r.problems.some((p) => p.code === 'secret_in_copy'));
  for (const args of [['inspect'], ['inspect', '--json'], ['body', '--brand', BRAND]]) {
    const out = quiet(() => main(args, root));
    assert.equal(out.code, 2);
    assert.ok(!out.out.includes(key), args.join(' '));
  }
});

test('CR: body keeps stdout pure JSON; notes and problems go to stderr', () => {
  const root = project({ formats: ['landscape', 'landscape'], music: BUNDLED });
  quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 4)], root));
  const { log, error } = console;
  const write = process.stdout.write;
  let stdout = '';
  const stderr = [];
  console.log = (...a) => { stdout += `${a.join(' ')}\n`; };
  console.error = (...a) => stderr.push(a.join(' '));
  process.stdout.write = (t) => { stdout += t; return true; };
  let code;
  try { code = main(['body', '--brand', BRAND], root); } finally { console.log = log; console.error = error; process.stdout.write = write; }
  assert.equal(code, 0, stderr.join('\n'));
  assert.equal(JSON.parse(stdout).brandId, BRAND);
  assert.match(stderr.join('\n'), /duplicate_format/);
});

test('CR: validate refuses a secret path (and a link to one) before reading it', () => {
  const root = project();
  writeFileSync(join(root, '.env'), '{"FLAYR_API_KEY":"x"}');
  symlinkSync(join(root, '.env'), join(root, 'body.json'));
  assert.throws(() => main(['validate', '.env'], root), /secret/);
  assert.throws(() => main(['validate', 'body.json'], root), /secret/);
});

test('CR: remember pins each upload to the hash taken before the upload', () => {
  const root = project({ music: BUNDLED });
  const before = UP(root, 'brag-output/brag.mp4', 5);
  const sha = fileSha(root, 'brag-output/brag.mp4');
  // no hash: refused
  assert.equal(quiet(() => main(['remember', '--brand', BRAND, '--upload', `brag-output/brag.mp4=${SID(5)}`], root)).code, 1);
  // the file changed after hashing (re-render): refused, nothing recorded
  writeFileSync(join(root, 'brag-output', 'brag.mp4'), mp4({ salt: 'rerendered' }));
  const changed = quiet(() => main(['remember', '--brand', BRAND, '--upload', before], root));
  assert.equal(changed.code, 1);
  assert.match(changed.out, /changed since it was hashed/);
  assert.equal(loadState(root).brands[BRAND], undefined);
  // the hash printed by `hash` matches the one inspect --json reports
  const h = quiet(() => main(['hash', 'brag-output/brag.mp4'], root));
  assert.equal(h.out.split(' ')[0], inspect({ cwd: root }).outputs.landscape.sha256);
  assert.notEqual(h.out.split(' ')[0], sha);
});

test('CR: remember rejects bad keys, bad job ids and credential-shaped values without echoing them', () => {
  const root = project();
  const secret = 'flayr_sk_live1234567890abcd';
  for (const job of [`not-a-key=job_1`, `brag-${'a'.repeat(40)}=${secret}`, `brag-${'a'.repeat(40)}=has space`, `brag-${'a'.repeat(40)}=`]) {
    const r = quiet(() => main(['remember', '--brand', BRAND, '--job', job], root));
    assert.equal(r.code, 1, job);
    assert.ok(!r.out.includes(secret));
  }
  const up = quiet(() => main(['remember', '--brand', BRAND, '--upload', `brag-output/brag.mp4=${secret}`], root));
  assert.equal(up.code, 1);
  assert.ok(!up.out.includes(secret));
  assert.equal(quiet(() => main(['remember', '--brand', BRAND, '--job', `brag-${'a'.repeat(40)}=job_abc123`], root)).code, 0);
});

test('CR: a damaged state file is reported and left untouched', () => {
  const root = project();
  const p = join(root, '.brag-to-flayr', 'state.json');
  mkdirSync(join(root, '.brag-to-flayr'), { recursive: true });
  for (const bad of ['{not json', '[]', '{"version":2,"brands":{}}', '{"version":1,"brands":{"b":{"uploads":[]}}}']) {
    writeFileSync(p, bad);
    assert.throws(() => loadState(root), /damaged.*Move it aside/s, bad);
    assert.throws(() => main(['remember', '--brand', BRAND, '--job', `brag-${'a'.repeat(40)}=job_abc123`], root), /damaged/);
    assert.equal(readFileSync(p, 'utf8'), bad);
  }
  rmSync(p);
});

test('CR: remember merges concurrent writers through the lock and leaves no temp files', async () => {
  const root = project();
  const { spawn } = await import('node:child_process');
  const cli = new URL('../scripts/brag-to-flayr.mjs', import.meta.url).pathname;
  const keys = Array.from({ length: 6 }, (_, i) => `brag-${String(i).repeat(40)}`);
  await Promise.all(keys.map((k, i) => new Promise((ok, fail) => {
    spawn(process.execPath, [cli, 'remember', '--brand', BRAND, '--job', `${k}=job_${i}abc`], { cwd: root, stdio: 'ignore' })
      .on('exit', (c) => (c === 0 ? ok() : fail(new Error(`exit ${c}`))));
  })));
  assert.deepEqual(Object.keys(loadState(root).brands[BRAND].jobs).sort(), keys);
  assert.ok(!existsSync(join(root, '.brag-to-flayr', 'state.lock')));
});

test('CR: corrected share copy or facts give a new idempotency key; render time does not', () => {
  const root = project({ music: BUNDLED });
  quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 6)], root));
  const a = buildBody(parseArgs(['--brand', BRAND]), root);
  writeFileSync(join(root, 'brag-output', 'share-copy.txt'), 'Horse Tinder matches horses within a 5 mile pasture radius. Find your herd.\n');
  const b = buildBody(parseArgs(['--brand', BRAND]), root);
  assert.notEqual(a.key, b.key);
  const outputs = { landscape: { sha256: 'x' } };
  const draft = { facts: { facts: [] }, provenance: { generator: 'brag', renderedAt: 1 } };
  assert.equal(idempotencyKey(BRAND, outputs, undefined, draft), idempotencyKey(BRAND, outputs, undefined, { ...draft, provenance: { generator: 'brag', renderedAt: 2 } }));
});

test('CR: an unrelated broken folder does not block a covered selection; a --dir pick still does', () => {
  const root = project({ formats: ['landscape', 'vertical'], music: BUNDLED });
  mkdirSync(join(root, 'brag-output-2026-11-01-090000'));
  const r = inspect({ cwd: root, formats: ['landscape'] });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.ok(r.problems.find((p) => p.code === 'no_video').nonblocking);
  assert.equal(inspect({ cwd: root }).ok, false, 'no selection: every problem counts');
  assert.equal(inspect({ cwd: root, dirs: ['brag-output', 'brag-output-2026-11-01-090000'] }).ok, false);
});

test('CR: selected renders with different audio are blocked with a per-format import fix', () => {
  const root = project({ formats: ['landscape', 'vertical'], music: BUNDLED });
  writeFileSync(join(root, 'brag-output-2026-12-01-120000', 'brag.mp4'), mp4({ width: 1080, height: 1920, audio: false, salt: 'v' }));
  const r = inspect({ cwd: root });
  const p = r.problems.find((x) => x.code === 'audio_differs');
  assert.ok(p, JSON.stringify(r.problems));
  assert.match(p.fix, /--format vertical/);
  assert.equal(r.ok, false);
});

test('CR: the unknown-track fix names --music-file with the track path', () => {
  const root = project({ music: { name: 'my-song.mp3', bytes: Buffer.from('unknown song') } });
  const p = inspect({ cwd: root }).problems.find((x) => x.code === 'music_credit_missing');
  assert.match(p.fix, /--music-file brag-output\/composition\/assets\/music\/my-song\.mp3/);
});

test('CR: the credit used in the caption is the cited evidence, kept whole', () => {
  const root = project({ music: BUNDLED });
  const r = inspect({ cwd: root });
  const excerpts = r.draft.facts.facts[0].evidence.map((e) => e.excerpt).join(' ');
  assert.ok(r.credit.inCaption.split(/\s+/).every((w) => excerpts.includes(w)));
  assert.ok(excerpts.includes('4.0'));
  assert.ok(r.draft.facts.facts[0].evidence.length <= 4);
});

test('CR: paths outside the project keep their ../ instead of a bare file name', () => {
  const root = project({ music: BUNDLED });
  const sub = join(root, 'app');
  mkdirSync(sub);
  const r = inspect({ cwd: sub, dirs: ['../brag-output'] });
  assert.equal(r.outputs.landscape.video, '../brag-output/brag.mp4');
});

test('CR: links to secrets or out of the render folder are refused', () => {
  const root = project({ music: BUNDLED });
  writeFileSync(join(root, '.env'), 'FLAYR_API_KEY=x');
  rmSync(join(root, 'brag-output', 'share-copy.txt'));
  symlinkSync(join(root, '.env'), join(root, 'brag-output', 'share-copy.txt'));
  assert.throws(() => inspect({ cwd: root }), /secret/);
  const other = project();
  rmSync(join(root, 'brag-output', 'share-copy.txt'));
  writeFileSync(join(root, 'brag-output', 'share-copy.txt'), 'Horse Tinder matches horses.\n');
  rmSync(join(root, 'brag-output', 'brag.mp4'));
  symlinkSync(join(other, 'brag-output', 'brag.mp4'), join(root, 'brag-output', 'brag.mp4'));
  assert.throws(() => inspect({ cwd: root }), /outside its render folder/);
});

test('CR2: state writes refuse links: a linked .gitignore or state.json is never followed', () => {
  const outside = mkdtempSync(join(tmpdir(), 'brag-outside-'));
  writeFileSync(join(outside, 'victim'), 'keep me\n');
  for (const name of ['.gitignore', 'state.json']) {
    const root = project({ music: BUNDLED });
    mkdirSync(join(root, '.brag-to-flayr'));
    symlinkSync(join(outside, 'victim'), join(root, '.brag-to-flayr', name));
    const r = quiet(() => { try { return main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 1)], root); } catch (e) { console.error(e.message); return 1; } });
    assert.notEqual(r.code, 0, name);
    assert.match(r.out, /link/);
    assert.equal(readFileSync(join(outside, 'victim'), 'utf8'), 'keep me\n', `${name} target untouched`);
  }
  const root = project({ music: BUNDLED });
  symlinkSync(outside, join(root, '.brag-to-flayr'));
  assert.throws(() => quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 1)], root)), /link/);
  assert.equal(existsSync(join(outside, 'state.json')), false);
});

test('CR2: passing the pinned upstream commit gives the same key as leaving it out', () => {
  const root = project({ music: BUNDLED });
  quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root, 'brag-output/brag.mp4', 1)], root));
  const a = buildBody(parseArgs(['--brand', BRAND]), root);
  const b = buildBody(parseArgs(['--brand', BRAND, '--upstream-commit', BRAG_UPSTREAM.commit]), root);
  assert.equal(a.key, b.key);
  assert.equal(a.body.provenance.upstreamCommit, BRAG_UPSTREAM.commit);
});

test('CR2: a credential in music metadata, --source-url or --upstream-commit blocks and is never printed', () => {
  const token = 'flayr_sk_live1234567890abcd';
  for (const extra of [['--source-url', `https://x.test/?k=${token}`], ['--upstream-commit', token]]) {
    const root = project({ music: BUNDLED });
    for (const json of [[], ['--json']]) {
      const r = quiet(() => main(['inspect', ...json, ...extra], root));
      assert.equal(r.code, 2, extra[0]);
      assert.match(r.out, /secret_in_copy|looks like an API key/, extra[0]);
      assert.ok(!r.out.includes(token), `${extra[0]} not echoed`);
    }
  }
  const root = project({ music: { name: 'mine.mp3', bytes: Buffer.from('my licensed song') } });
  writeFileSync(join(root, 'mine.mp3'), 'my licensed song');
  const r = quiet(() => main(['inspect', '--music-file', 'mine.mp3', '--music-license', 'CC-BY-4.0', '--music-author', token, '--music-license-url', 'https://creativecommons.org/licenses/by/4.0/'], root));
  assert.equal(r.code, 2);
  assert.match(r.out, /secret_in_copy/);
  assert.ok(!r.out.includes(token));
});

test('CR2: probe and hash come from one stable version of the video', () => {
  const root = project({ music: BUNDLED });
  const video = join(root, 'brag-output', 'brag.mp4');
  const snap = stableSnapshot(video, null);
  assert.equal(snap.sha256, sha256File(video));
  assert.equal(snap.probe.ok, true);
  assert.equal(inspect({ cwd: root }).outputs.landscape.sha256, snap.sha256);
});

test('CR2: stage uploads a hashed copy; body --out auto writes one file per import key', () => {
  const root = project({ music: BUNDLED });
  const r = quiet(() => main(['stage', 'brag-output/brag.mp4'], root));
  assert.equal(r.code, 0);
  const [sha, staged] = r.out.trim().split(/\s+/);
  assert.equal(sha, fileSha(root, 'brag-output/brag.mp4'));
  assert.equal(fileSha(root, staged), sha);
  // the rendered file changes after staging: the staged copy keeps the inspected bytes
  writeFileSync(join(root, 'brag-output', 'brag.mp4'), mp4());
  assert.equal(fileSha(root, staged), sha);
  assert.equal(quiet(() => main(['stage', 'brag-output/brag.mp4'], root)).code, 0);

  const root2 = project({ music: BUNDLED });
  quiet(() => main(['remember', '--brand', BRAND, '--upload', UP(root2, 'brag-output/brag.mp4', 1)], root2));
  const o = quiet(() => main(['body', '--brand', BRAND, '--out', 'auto'], root2));
  assert.equal(o.code, 0, o.out);
  const path = o.out.split('\n').find((l) => l.startsWith('.brag-to-flayr/imports/'));
  const body = JSON.parse(readFileSync(join(root2, path), 'utf8'));
  assert.equal(path, `.brag-to-flayr/imports/${body.idempotencyKey}.json`);
});
