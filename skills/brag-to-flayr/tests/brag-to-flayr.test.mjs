import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeMp4 } from '../scripts/lib/mp4.mjs';
import { inspect, isSecretPath, secretInText, planSections } from '../scripts/lib/inspect.mjs';
import { validateImportBody, numbersIn, networkFormats } from '../scripts/lib/contract.mjs';
import { BRAG_MUSIC, BRAG_MUSIC_CREDIT } from '../scripts/lib/inventory.mjs';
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
