// Inspect local brag output folders and draft a brag-import-v1 body from them.
// Reads only the files brag itself writes (brag.mp4, brag.jpg, brag-plan.md,
// share-copy.txt, composition/assets/{music,sfx}). Never reads .env files,
// keys or anything outside those names, and never invents a result: anything
// missing comes back as a problem with the command that fixes it.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, relative, sep } from 'node:path';
import { probeMp4 } from './mp4.mjs';
import { BRAG_UPSTREAM, BRAG_MUSIC_CREDIT, CC0_URL, creditLines, musicBySha, sfxPack } from './inventory.mjs';
import { FORMATS, FRAMES, NETWORK_FORMATS, networkFormats, formatForNetwork, formatOfFrame, numbersIn, sentenceCount, videoProblem, BANNED_PHRASES, audioTrackProblem } from './contract.mjs';

/** Paths the skill refuses to read or upload, whatever the user asks. */
const SECRET_PATH_RE = /(^|[\\/])(\.env(\.[^\\/]*)?|\.npmrc|\.netrc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx)|secrets?|credentials?|service-account[^\\/]*\.json)([\\/]|$)/i;
/** Key-shaped strings that must never end up in a caption, fact or log. */
const SECRET_TEXT_RES = [
  /flayr_sk_[A-Za-z0-9_-]{8,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export function isSecretPath(p) {
  return SECRET_PATH_RE.test(p);
}

export function secretInText(text) {
  return SECRET_TEXT_RES.some((re) => re.test(text));
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const inside = (root, p) => {
  const r = relative(root, p);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/**
 * The file the filesystem will really open for `path`, checked before anything reads it:
 * no secret-looking name on either side of a link, and no link (of the file or of a folder
 * on its way) that leads out of the render folder `root`.
 */
export function realTarget(path, root) {
  if (isSecretPath(path)) throw new Error(`refusing to read ${path}: it looks like a secret or credential file`);
  const real = realpathSync(path);
  if (isSecretPath(real)) throw new Error(`refusing to read ${path}: it links to a secret or credential file`);
  if (root && !inside(realpathSync(root), real)) throw new Error(`refusing to read ${path}: it links to a file outside its render folder`);
  return real;
}

const fingerprint = (p) => {
  const st = statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
};

/**
 * Probe and hash the video (and hash its poster) as one version: the file's identity, size and
 * change times must be the same before and after every read, or the reads are repeated. Covers a
 * file swapped under the same name and a file rewritten in place. Null if it never settles.
 */
export function stableSnapshot(video, poster, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const before = [fingerprint(video), poster ? fingerprint(poster) : ''];
    const probe = probeMp4(video);
    const sha256 = sha256File(video);
    const posterSha256 = poster ? sha256File(poster) : null;
    const after = [fingerprint(video), poster ? fingerprint(poster) : ''];
    if (before[0] === after[0] && before[1] === after[1]) {
      const st = statSync(video);
      return { probe, sha256, posterSha256, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    }
  }
  return null;
}

function safeRead(path, root) {
  return readFileSync(realTarget(path, root), 'utf8');
}

const safeSha = (path, root) => sha256File(realTarget(path, root));

/** brag-output/ and brag-output-YYYY-MM-DD-HHmmss/ folders directly under `root`, newest first. */
export function findOutputDirs(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^brag-output(-\d{4}-\d{2}-\d{2}-\d{6})?$/.test(d.name))
    .map((d) => join(root, d.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/** Pull `## Heading` sections out of brag-plan.md. */
export function planSections(md) {
  const out = {};
  let key = null;
  for (const line of md.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h && !line.startsWith('###')) {
      key = h[1].replace(/\s*\(.*?\)\s*$/, '').replace(/:.*$/, '').trim().toLowerCase();
      out[key] = [];
    } else if (key) out[key].push(line);
  }
  for (const k of Object.keys(out)) out[k] = out[k].join('\n').trim();
  const title = /^#\s+Brag Plan:\s*(.+)$/m.exec(md);
  if (title) out.__title = title[1].trim();
  const fmt = /^##\s+Format:\s*(landscape|vertical|square)/im.exec(md);
  if (fmt) out.__format = fmt[1].toLowerCase();
  return out;
}

const firstSentence = (s) => (s.split(/(?<=[.!?])\s+/)[0] ?? '').trim();
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const bullets = (s) => s.split(/\r?\n/).map((l) => /^\s*[-*]\s+(.+)$/.exec(l)?.[1]?.trim()).filter(Boolean);
const isPlaceholder = (s) => !s || /^\[.*\]$/.test(s.trim());

/** Facts (brag-facts-v1 entries) grounded in the local plan and share copy. */
export function draftFacts(plan, planPath, shareCopy) {
  const facts = [];
  const add = (kind, text, excerpt) => {
    if (isPlaceholder(text)) return;
    const t = clip(text.replace(/\s+/g, ' ').trim(), 280);
    if (!t || facts.some((f) => f.text === t)) return;
    facts.push({ id: `${kind}-${facts.filter((f) => f.kind === kind).length + 1}`, kind, text: t, evidence: [{ fileOrUrl: planPath, excerpt: clip((excerpt ?? text).replace(/\s+/g, ' ').trim(), 300) }] });
  };
  const what = plan['what is this app?'];
  if (what) add('what', firstSentence(what), what);
  for (const b of bullets(plan['key moments'] ?? '').slice(0, 3)) add('feature', b);
  const angle = plan['the angle'];
  if (angle) add('differentiator', firstSentence(angle), angle);
  const outro = plan['outro / punchline'];
  if (outro) add('cta', firstSentence(outro), outro);
  if (facts.length === 0 && shareCopy) {
    facts.push({ id: 'what-1', kind: 'what', text: clip(shareCopy, 280), evidence: [{ fileOrUrl: 'share-copy.txt', excerpt: clip(shareCopy, 300) }] });
  }
  return facts;
}

/** Music modifications evidenced by the render: the bed is always a cut of a longer track. */
function musicModifications(plan, videoMs, trackSeconds, hasSfx) {
  const mods = [];
  if (trackSeconds * 1000 > videoMs + 500) mods.push('trimmed');
  const treatment = `${plan['audio direction'] ?? ''}`.toLowerCase();
  if (/fade/.test(treatment)) mods.push('faded');
  if (/volume|duck|-\d+\s*db|\bdb\b/.test(treatment)) mods.push('volume_adjusted');
  if (hasSfx) mods.push('mixed');
  return mods;
}

/** The audio a render used, from the files brag copies into composition/assets/. */
function collectAudio(dir) {
  const music = [];
  const sfx = [];
  const musicDir = join(dir, 'composition', 'assets', 'music');
  if (existsSync(musicDir) && realTarget(musicDir, dir)) {
    for (const f of readdirSync(musicDir)) {
      const p = join(musicDir, f);
      if (!/\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(f)) continue;
      const real = realTarget(p, dir);
      if (statSync(real).isFile()) music.push({ path: p, file: f, sha256: sha256File(real) });
    }
  }
  const sfxDir = join(dir, 'composition', 'assets', 'sfx');
  if (existsSync(sfxDir) && realTarget(sfxDir, dir)) {
    for (const folder of readdirSync(sfxDir)) {
      const fp = join(sfxDir, folder);
      if (!statSync(realTarget(fp, dir)).isDirectory()) continue;
      for (const f of readdirSync(fp)) {
        const p = join(fp, f);
        if (!/\.(ogg|wav|mp3)$/i.test(f)) continue;
        const real = realTarget(p, dir);
        if (statSync(real).isFile()) sfx.push({ path: p, folder, file: f, sha256: sha256File(real) });
      }
    }
  }
  return { music, sfx };
}

/**
 * Inspect brag outputs.
 * opts: { cwd, dirs?, formats?, networks?, audio?: { music?: {...declared track} | 'none' } }
 * Returns { ok, outputs, problems, draft, credit }.
 */
export function inspect(opts = {}) {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const problems = [];
  const problem = (code, message, fix) => {
    const p = { code, message, fix };
    problems.push(p);
    return p;
  };
  const folderProblems = [];
  const dirs = (opts.dirs?.length ? opts.dirs.map((d) => resolve(cwd, d)) : findOutputDirs(cwd));
  for (const d of dirs) {
    if (isSecretPath(d)) throw new Error(`refusing to inspect ${d}: it looks like a secret or credential path`);
  }

  if (dirs.length === 0) {
    problem('no_output', `No brag output folder (brag-output/ or brag-output-<timestamp>/) in ${cwd}.`,
      'Run /brag (or /brag-slim) in the project first, e.g. `/brag --format landscape`, then run /brag-to-flayr again from the same folder.');
    return { ok: false, outputs: {}, problems, draft: null };
  }

  // One video per format: the newest folder wins; older ones are reported, not merged.
  const outputs = {};
  for (const dir of dirs) {
    const video = join(dir, 'brag.mp4');
    if (!existsSync(video)) {
      folderProblems.push(problem('no_video', `${rel(cwd, dir)} has no brag.mp4.`, 'The render did not finish. Re-run /brag for that format, or delete the incomplete folder.'));
      continue;
    }
    const realVideo = realTarget(video, dir);
    const snap = stableSnapshot(realVideo, existsSync(join(dir, 'brag.jpg')) ? realTarget(join(dir, 'brag.jpg'), dir) : null);
    if (!snap) {
      folderProblems.push(problem('video_changing', `${rel(cwd, video)} kept changing while it was being checked.`, 'Wait for the render (or copy) to finish, then run again.'));
      continue;
    }
    const probe = snap.probe;
    const format = probe.ok && probe.video ? formatOfFrame(probe.video.width, probe.video.height) : null;
    const planFormat = existsSync(join(dir, 'brag-plan.md')) ? planSections(safeRead(join(dir, 'brag-plan.md'), dir)).__format : undefined;
    const declared = format ?? planFormat;
    const why = videoProblem(probe, declared ?? 'landscape');
    if (why || !format) {
      folderProblems.push(problem('bad_video', `${rel(cwd, video)} ${why ?? 'does not have an exact brag frame size'}.`,
        `Re-render it with brag at the exact size (1920x1080 landscape, 1080x1920 vertical or 1080x1080 square), H.264, 15-25 s: \`/brag --format ${declared ?? 'landscape'}\`.`));
      continue;
    }
    if (outputs[format]) {
      problem('duplicate_format', `${rel(cwd, dir)} is an older ${format} render; using ${rel(cwd, outputs[format].dir)}.`, 'Pass --dir to choose a different folder for that format.').nonblocking = true;
      continue;
    }
    const poster = join(dir, 'brag.jpg');
    outputs[format] = {
      dir,
      video,
      sha256: snap.sha256,
      sizeBytes: snap.size,
      durationMs: probe.durationMs,
      hasAudio: probe.hasAudio,
      poster: snap.posterSha256 ? poster : null,
      posterSha256: snap.posterSha256,
      renderedAt: snap.mtimeMs,
    };
  }

  // Requested formats: explicit, else what the networks need, else what exists.
  const found = Object.keys(outputs);
  let requested = opts.formats?.length ? [...new Set(opts.formats)] : found;
  for (const f of requested) if (!FORMATS.includes(f)) problem('bad_format', `Unknown format "${f}".`, 'Use landscape, vertical or square.');
  requested = requested.filter((f) => FORMATS.includes(f));
  for (const f of requested) {
    if (!outputs[f]) {
      problem('missing_format', `No ${f} (${FRAMES[f].width}x${FRAMES[f].height}) brag render was found.`,
        `Run \`/brag --format ${f}\` in the project (brag renders one format per run), then run /brag-to-flayr again. Or drop ${f} from the request.`);
    }
  }
  const networks = [...new Set(opts.networks ?? [])];
  for (const n of networks) {
    const accepted = networkFormats(n);
    if (!accepted) problem('bad_network', `Unknown network "${n}".`, `Use one of: ${Object.keys(NETWORK_FORMATS).join(', ')}.`);
    else if (!formatForNetwork(n, requested.filter((f) => outputs[f]))) {
      problem('missing_format', `${n} needs a ${accepted.join(' or ')} video and none was found.`,
        `Run \`/brag --format ${accepted[0]}\` in the project, then run /brag-to-flayr again. Or leave ${n} out of the campaign.`);
    }
  }
  // An unfinished or bad folder found by auto-discovery doesn't block a selection it isn't part of:
  // when the user asked for formats or networks and every one of them is covered, it is only a note.
  // Folders picked with --dir always block.
  const selected = Boolean(opts.formats?.length || opts.networks?.length);
  const covered = !problems.some((p) => ['missing_format', 'bad_format', 'bad_network'].includes(p.code));
  if (!opts.dirs?.length && selected && covered && requested.length) {
    for (const p of folderProblems) p.nonblocking = true;
  }
  const usable = requested.filter((f) => outputs[f]);
  if (usable.length === 0) return { ok: false, outputs, problems, draft: null };

  // Copy and facts come from the primary (first usable) render.
  const primary = outputs[usable[0]];
  const planPath = join(primary.dir, 'brag-plan.md');
  const copyPath = join(primary.dir, 'share-copy.txt');
  const plan = existsSync(planPath) ? planSections(safeRead(planPath, primary.dir)) : {};
  if (!existsSync(planPath)) problem('no_plan', `${rel(cwd, planPath)} is missing.`, 'Facts come from brag-plan.md. Re-run /brag, or write the facts by hand into the draft before importing.');
  let shareCopy = existsSync(copyPath) ? safeRead(copyPath, primary.dir).trim() : '';
  if (!shareCopy && plan['share copy']) shareCopy = plan['share copy'].trim();
  if (!shareCopy) problem('no_share_copy', `${rel(cwd, copyPath)} is missing or empty.`, 'Write 1-2 sentences of share copy into share-copy.txt (brag writes it in its deliver step), then run again.');
  for (const [label, text] of [['share-copy.txt', shareCopy], ['brag-plan.md', JSON.stringify(plan)]]) {
    if (secretInText(text)) problem('secret_in_copy', `${label} contains something that looks like an API key or token.`, 'Remove it from the file. Nothing was uploaded.');
  }
  const planRel = rel(cwd, planPath);
  const facts = draftFacts(plan, planRel, shareCopy);

  // Audio: what each selected render used, matched against Flayr's license inventory.
  // One import carries one audio manifest, so every selected render must have used the same audio.
  const audioOf = Object.fromEntries(usable.map((f) => [f, collectAudio(outputs[f].dir)]));
  const audioSignature = (f) => JSON.stringify({
    hasAudio: outputs[f].hasAudio,
    music: audioOf[f].music.map((m) => m.sha256).sort(),
    sfx: audioOf[f].sfx.map((x) => `${x.folder}/${x.file}:${x.sha256}`).sort(),
  });
  const differing = usable.filter((f) => audioSignature(f) !== audioSignature(usable[0]));
  if (differing.length) {
    problem('audio_differs', `The ${usable[0]} render and the ${differing.join(' and ')} render${differing.length > 1 ? 's' : ''} used different audio; one import can credit only one audio set.`,
      `Import them one at a time (\`inspect --format ${usable[0]}\`, then \`--format ${differing[0]}\`), or re-render so every format uses the same track (\`/brag --format ${differing[0]}\`).`);
  }
  const audio = audioOf[usable[0]];
  const tracks = [];
  const anyAudio = usable.some((f) => outputs[f].hasAudio);
  const declared = opts.audio?.music;
  for (const s of audio.sfx) {
    if (sfxPack(s.folder)) {
      tracks.push({ kind: 'sfx', assetId: `brag-sfx-${s.folder}/${s.file}`, sha256: s.sha256, title: s.file, author: sfxPack(s.folder).author, license: 'CC0-1.0', licenseUrl: CC0_URL, modified: false });
    } else {
      problem('unknown_sfx', `Sound effect ${s.folder}/${s.file} is not from a license-checked pack.`, 'Re-render without it (brag uses only the bundled Kenney/OpenGameArt CC0 packs), or re-render with `--no-sfx`.');
    }
  }
  let musicTrack = null;
  if (declared === 'none') {
    if (anyAudio && audio.music.length) problem('music_declared_none', 'You declared no music, but the render folder holds a music file.', 'Re-render silent with `/brag --no-music`, or declare the track with --music-* flags.');
  } else if (declared) {
    musicTrack = { kind: 'music', ...declared };
    const why = audioTrackProblem(musicTrack);
    if (why) {
      problem('music_credit_missing', `The declared music cannot be credited: ${why}.`,
        'For CC BY music pass --music-author and --music-license-url (and --music-title if known); use --music-license user-provided only for audio you own or made. Or re-render silent (`/brag --no-music`).');
      musicTrack = null;
    }
  } else if (audio.music.length > 1) {
    problem('music_ambiguous', `The render folder holds ${audio.music.length} music files; Flayr credits one music bed.`, 'Remove the unused files from composition/assets/music/ (or pass --music-file), then run again.');
  } else if (audio.music.length === 1) {
    const m = audio.music[0];
    const known = musicBySha(m.sha256);
    if (known) {
      const mods = musicModifications(plan, primary.durationMs, known.durationSeconds, audio.sfx.length > 0);
      musicTrack = {
        kind: 'music', assetId: known.assetId, sha256: known.sha256, title: known.title, author: known.author,
        license: known.license, licenseUrl: known.licenseUrl, modified: mods.length > 0, ...(mods.length ? { modifications: mods } : {}),
      };
    } else {
      problem('music_credit_missing', `Music file ${m.file} is not a bundled brag track, and its license is unknown.`,
        `Flayr will not import unknown music and the skill will not strip its credit. Either declare it (\`--music-file ${rel(cwd, m.path)} --music-title <title> --music-author <author> --music-license CC-BY-4.0 --music-license-url <url>\`, or \`--music-file ${rel(cwd, m.path)} --music-license user-provided\` for audio you own or made), or re-render with a bundled track or silent (\`/brag --no-music\`).`);
    }
  } else if (anyAudio && audio.sfx.length === 0) {
    problem('music_credit_missing', 'The video has an audio track but the render folder has no record of which audio it used.',
      'Without license evidence the audio cannot be credited. Point at the audio file (`--music-file <path>` plus `--music-license ...`), or re-render silent (`/brag --no-music --no-sfx`), or with a bundled brag track so its CC BY credit can be kept.');
  }
  if (musicTrack) tracks.unshift(musicTrack);
  if (!anyAudio && tracks.length) {
    problem('audio_mismatch', 'The render folder lists audio files, but no video has an audio track.', 'Check that brag.mp4 is the final render. A silent video is imported with an empty audio manifest.');
  }
  const audioManifest = { tracks: anyAudio ? tracks : [] };

  // Credit line: kept in the caption (Library drafts carry the caption as is) and in
  // the music track's attribution (campaign posts append it and never trim it).
  let credit = null;
  let caption = shareCopy;
  const factIds = facts.map((f) => f.id);
  if (musicTrack && musicTrack.license === 'CC-BY-4.0') {
    const lines = creditLines(musicTrack);
    musicTrack.attribution = lines.full;
    const body = shareCopy.trim();
    const withFull = `${body}\n\n${lines.full}`;
    caption = withFull.length <= 500 && sentenceCount(withFull) <= 3 ? withFull : `${body}\n\n${lines.line}`;
    credit = { required: BRAG_MUSIC_CREDIT, full: lines.full, inCaption: caption.slice(body.length).trim() };
    citeCredit(facts, musicTrack.licenseUrl, credit.inCaption);
    if (caption.length > 500 || sentenceCount(caption) > 3) {
      problem('caption_too_long', 'The share copy plus the required music credit is over 3 sentences or 500 characters.', 'Shorten share-copy.txt to 1-2 sentences; the credit line is never cut.');
    }
  } else if (musicTrack && musicTrack.license !== 'CC-BY-4.0' && musicTrack.attribution) {
    credit = { required: null, full: musicTrack.attribution, inCaption: musicTrack.attribution };
    caption = `${shareCopy.trim()}\n\n${musicTrack.attribution}`;
    citeCredit(facts, musicTrack.licenseUrl || rel(cwd, primary.dir), credit.inCaption);
  }
  for (const n of numbersIn(shareCopy)) {
    if (!facts.some((f) => numbersIn(f.text).includes(n) || (f.evidence ?? []).some((e) => numbersIn(e.excerpt ?? '').includes(n)))) {
      problem('ungrounded_number', `The share copy says "${n}", but no fact from brag-plan.md backs it.`, `Add a fact containing ${n} to the draft (with its evidence), or remove the number from share-copy.txt.`);
    }
  }
  for (const p of BANNED_PHRASES) {
    if (shareCopy.toLowerCase().includes(p)) problem('banned_phrase', `The share copy uses "${p}", which Flayr refuses.`, 'Rewrite that phrase in share-copy.txt.');
  }

  const sourceUrl = opts.sourceUrl;
  const generator = opts.generator ?? (existsSync(join(primary.dir, 'composition')) ? 'brag' : 'brag-slim');
  const upstreamCommit = opts.upstreamCommit ?? (generator === 'brag' ? BRAG_UPSTREAM.commit : undefined);
  // Values typed on the command line reach the credit, caption and provenance: a credential-shaped
  // one blocks like a credential in the share copy, and is never repeated back.
  const dm = opts.audio?.music && typeof opts.audio.music === 'object' ? opts.audio.music : {};
  const typed = { 'music title': dm.title, 'music author': dm.author, 'music license link': dm.licenseUrl, 'music attribution': dm.attribution, 'music modifications': (dm.modifications ?? []).join(' '), 'source URL': sourceUrl, 'upstream commit': opts.upstreamCommit };
  for (const [label, value] of Object.entries(typed)) {
    if (typeof value === 'string' && secretInText(value)) {
      problem('secret_in_copy', `The ${label} you passed contains something that looks like an API key or token.`, 'Pass the value again without it. Nothing was uploaded.');
    }
  }
  const draft = {
    facts: { schemaVersion: 'brag-facts-v1', facts },
    shareCopy: {
      schemaVersion: 'brag-share-copy-v1',
      caption,
      factIds,
      // Campaign launch posts use perNetwork (credit appended by Flayr) instead of the caption,
      // so the credit appears once. Filled for every campaign network by `body`.
      ...(credit ? { _bodyWithoutCredit: shareCopy.trim() } : {}),
    },
    ...(plan['hook'] || plan['the angle'] ? {
      story: {
        ...(plan['hook'] && !isPlaceholder(plan['hook']) ? { hook: clip(firstSentence(plan['hook']), 280) } : {}),
        ...(plan['the angle'] && !isPlaceholder(plan['the angle']) ? { angle: clip(firstSentence(plan['the angle']), 280) } : {}),
      },
    } : {}),
    provenance: {
      generator,
      // The pinned brag commit is the default, so passing it explicitly is the same import (same key).
      ...(upstreamCommit ? { upstreamCommit } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      renderedAt: Math.max(...usable.map((f) => outputs[f].renderedAt)),
    },
    audioManifest,
  };
  // Copy that holds a credential is never handed back: no caption, facts or credit to print.
  const leaked = problems.some((p) => p.code === 'secret_in_copy');
  return {
    ok: !problems.some((p) => !p.nonblocking),
    formats: usable,
    outputs: Object.fromEntries(usable.map((f) => [f, { ...outputs[f], dir: rel(cwd, outputs[f].dir), video: rel(cwd, outputs[f].video), poster: outputs[f].poster && rel(cwd, outputs[f].poster) }])),
    problems,
    credit: leaked ? null : credit,
    upstream: BRAG_UPSTREAM,
    draft: leaked ? null : draft,
  };
}

/**
 * The credit's numbers ("4.0", "Vol. 11") must be grounded in a cited fact for Flayr's caption
 * check, so the first fact cites the exact credit the caption carries, split at word boundaries
 * into excerpts of at most 300 characters so no clipping drops a number or the license.
 */
function citeCredit(facts, source, text) {
  const anchor = facts[0];
  if (!anchor || !text) return;
  const chunks = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + 1 + word.length <= 300) chunks[last] += ` ${word}`;
    else chunks.push(word.slice(0, 300));
  }
  const keep = Math.max(1, 4 - chunks.length);
  anchor.evidence = [...(anchor.evidence ?? []).slice(0, keep), ...chunks.slice(0, 4 - keep).map((excerpt) => ({ fileOrUrl: source, excerpt }))];
}

/** Path to open the file from `cwd`: relative (with ../ when outside), absolute when on another root. */
function rel(cwd, p) {
  const r = relative(cwd, p);
  if (!r) return '.';
  return isAbsolute(r) ? p : r.split(sep).join('/');
}
