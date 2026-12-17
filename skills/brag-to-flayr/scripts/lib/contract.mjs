// Local pre-flight check of a brag-import-v1 body, mirroring the rules Flayr applies
// in POST /api/v2/brag/import (firefly-events/flayr apps/dashboard/src/lib/brag/import.ts,
// planner/validate.ts, audio-license.ts). Flayr is the authority and re-checks
// everything, including the uploaded video itself; this only catches mistakes
// before the agent spends an upload or a request on them.

import { musicById, sfxPack, CREDIT_MODIFICATIONS } from './inventory.mjs';

export const IMPORT_SCHEMA = 'brag-import-v1';
export const FACTS_SCHEMA = 'brag-facts-v1';
export const SHARE_COPY_SCHEMA = 'brag-share-copy-v1';

export const FORMATS = ['landscape', 'vertical', 'square'];
export const FRAMES = {
  landscape: { width: 1920, height: 1080 },
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
};
export const MIN_DURATION_MS = 15_000;
export const MAX_DURATION_MS = 25_000;
export const MAX_FACTS = 24;
export const CAMPAIGN_MAX_DAYS = 90;

/** Which formats each campaign network accepts (network-formats.ts). */
export const NETWORK_FORMATS = {
  tiktok: ['vertical'],
  youtube_shorts: ['vertical'],
  snapchat: ['vertical'],
  instagram: ['vertical', 'square'],
  facebook: ['vertical', 'square', 'landscape'],
  pinterest: ['vertical', 'square'],
  youtube: ['landscape'],
  twitter: ['landscape', 'square'],
  linkedin: ['square', 'landscape'],
  threads: ['square', 'landscape'],
  bluesky: ['landscape', 'square'],
  reddit: ['landscape', 'square'],
  google_business: ['square', 'landscape'],
  telegram: ['square', 'landscape'],
  whatsapp: ['square', 'landscape'],
  discord: ['landscape', 'square'],
};

export const FACT_KINDS = ['what', 'audience', 'differentiator', 'feature', 'cta', 'quote'];
export const BANNED_PHRASES = [
  'excited to share', 'thrilled to announce', 'game changer', 'game-changer', 'revolutionize', 'revolutionary',
  'cutting-edge', 'cutting edge', 'next-level', 'seamless', 'leverage', 'unlock the power', 'supercharge', 'best-in-class', 'world-class',
];

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const STORAGE_ID_RE = /^[a-z0-9]{16,64}$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FACT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/;
const TOP_KEYS = new Set(['schemaVersion', 'idempotencyKey', 'brandId', 'media', 'facts', 'shareCopy', 'story', 'provenance', 'audioManifest', 'campaign']);
const MEDIA_KEYS = new Set(['format', 'mediaId', 'posterMediaId']);
const LICENSES = ['CC-BY-4.0', 'CC0-1.0', 'flayr-owned', 'user-provided'];

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

export const numbersIn = (s) => s.match(/\d[\d,.]*/g)?.map((n) => n.replace(/[,.]$/, '').replace(/,/g, '')) ?? [];
export const sentenceCount = (s) => s.split(/(?<=[.!?])\s+/).filter((x) => x.trim()).length;

/** Formats a supported network accepts, or null. Only own string keys count, so "constructor" is not a network. */
export function networkFormats(network) {
  return typeof network === 'string' && Object.hasOwn(NETWORK_FORMATS, network) ? NETWORK_FORMATS[network] : null;
}

export function formatForNetwork(network, formats) {
  return (networkFormats(network) ?? []).find((f) => formats.includes(f));
}

function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function dayNumber(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === s ? t / 86_400_000 : null;
}

function isHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Numbers and banned phrases in caption-like text, as Flayr's planner checks them. */
export function groundedTextIssues(text, factIds, facts, path) {
  const issues = [];
  const byId = new Map(facts.map((f) => [f.id, f]));
  const cited = factIds.map((id) => byId.get(id)).filter(Boolean);
  const excerpt = (e) => (isObj(e) && typeof e.excerpt === 'string' ? e.excerpt : '');
  const pool = cited.flatMap((f) => numbersIn(f.text).concat((Array.isArray(f.evidence) ? f.evidence : []).flatMap((e) => numbersIn(excerpt(e)))));
  for (const n of numbersIn(text)) if (!pool.includes(n)) issues.push({ path, message: `number "${n}" is not in a cited fact (add it to a cited fact's text or evidence excerpt)` });
  const lower = text.toLowerCase();
  for (const p of BANNED_PHRASES) if (lower.includes(p)) issues.push({ path, message: `banned phrase "${p}"` });
  return issues;
}

/** Why an audio track would be refused by Flayr, or null. */
export function audioTrackProblem(t) {
  if (!isObj(t)) return 'must be an object';
  if (!['music', 'sfx', 'voice'].includes(t.kind)) return 'unknown track kind';
  if (!LICENSES.includes(t.license)) return `unknown license "${t.license ?? 'none'}"`;
  if (typeof t.sha256 !== 'string' || !SHA256_RE.test(t.sha256)) return 'missing or malformed sha256';
  if (t.modifications !== undefined && (!Array.isArray(t.modifications) || t.modifications.some((m) => !CREDIT_MODIFICATIONS.includes(m)))) {
    return `modifications must be a list of: ${CREDIT_MODIFICATIONS.join(', ')}`;
  }
  const id = typeof t.assetId === 'string' ? t.assetId : '';
  if (id.startsWith('brag-music-')) {
    const asset = musicById(id);
    if (!asset) return 'bundled music not in the license inventory';
    if (asset.sha256 !== t.sha256) return 'file hash does not match the inventoried track';
    if (t.license !== asset.license) return `license ${t.license} does not match the inventory (${asset.license})`;
    return null;
  }
  if (id.startsWith('brag-sfx-')) {
    const m = /^brag-sfx-([a-z]+)\/[\w.-]+$/.exec(id);
    if (!m || !sfxPack(m[1])) return 'sound effect not from a license-checked pack';
    if (t.license !== 'CC0-1.0') return `license ${t.license} does not match the pack (CC0-1.0)`;
    return null;
  }
  if (t.license === 'CC-BY-4.0') {
    if (!t.author || !isHttpUrl(t.licenseUrl ?? '')) return 'CC BY track without an author and license link';
    return null;
  }
  if (t.license === 'CC0-1.0') return 'CC0 audio outside the checked packs';
  return null;
}

/** Every problem Flayr would report for this body, as [{ path, message }]. Empty = looks valid. */
export function validateImportBody(raw) {
  const issues = [];
  const add = (path, message) => issues.push({ path, message });
  if (!isObj(raw)) return [{ path: '', message: 'must be an object' }];
  if (raw.schemaVersion !== IMPORT_SCHEMA) add('schemaVersion', `must be '${IMPORT_SCHEMA}'`);
  for (const k of Object.keys(raw)) if (!TOP_KEYS.has(k)) add(k, 'is not a brag-import-v1 field');
  if (typeof raw.idempotencyKey !== 'string' || !KEY_RE.test(raw.idempotencyKey)) add('idempotencyKey', 'must be 8-128 characters of A-Z, a-z, 0-9, _ or -');
  if (typeof raw.brandId !== 'string' || raw.brandId.length < 1 || raw.brandId.length > 64) add('brandId', 'is required');

  // media
  const media = Array.isArray(raw.media) ? raw.media : [];
  if (!Array.isArray(raw.media) || media.length === 0 || media.length > 3) add('media', 'needs 1 to 3 videos');
  media.forEach((m, i) => {
    const p = `media[${i}]`;
    if (!isObj(m)) return add(p, 'must be an object');
    const extra = Object.keys(m).filter((k) => !MEDIA_KEYS.has(k));
    if (extra.length) add(p, `only uploaded media ids are accepted (unknown: ${extra.join(', ')})`);
    if (!FORMATS.includes(m.format)) add(`${p}.format`, "must be 'landscape', 'vertical' or 'square'");
    if (typeof m.mediaId !== 'string' || !STORAGE_ID_RE.test(m.mediaId)) add(`${p}.mediaId`, 'must be a storageId from the media upload tool (remote URLs are not accepted)');
    if (m.posterMediaId !== undefined && (typeof m.posterMediaId !== 'string' || !STORAGE_ID_RE.test(m.posterMediaId))) add(`${p}.posterMediaId`, 'must be a storageId from the media upload tool');
  });
  const formats = media.map((m) => m?.format);
  if (new Set(formats).size !== formats.length) add('media', 'one video per format');
  if (new Set(media.map((m) => m?.mediaId)).size !== media.length) add('media', 'each video must be a different upload');

  // campaign
  let networks = [];
  if (raw.campaign !== undefined && raw.campaign !== null) {
    const c = raw.campaign;
    if (!isObj(c)) add('campaign', 'must be an object');
    else {
      const s = dayNumber(c.startDate);
      const e = dayNumber(c.endDate);
      if (s === null) add('campaign.startDate', 'must be a YYYY-MM-DD date');
      if (e === null) add('campaign.endDate', 'must be a YYYY-MM-DD date');
      if (s !== null && e !== null && (e < s || e - s > CAMPAIGN_MAX_DAYS)) add('campaign.endDate', `must be on or after startDate and at most ${CAMPAIGN_MAX_DAYS} days later`);
      if (typeof c.timezone !== 'string' || !isValidTimezone(c.timezone)) add('campaign.timezone', 'must be an IANA timezone');
      networks = Array.isArray(c.networks) ? [...new Set(c.networks)] : [];
      if (networks.length === 0 || networks.length > 16) add('campaign.networks', 'needs 1 to 16 networks');
      for (const n of networks) {
        if (!networkFormats(n)) add('campaign.networks', `unknown network: ${String(n).slice(0, 40)}`);
        else if (formats.length && !formatForNetwork(n, formats)) add('campaign.networks', `${n} needs a format that was not imported (${NETWORK_FORMATS[n].join(' or ')})`);
      }
    }
  }

  // facts
  const facts = [];
  const f = raw.facts;
  if (!isObj(f) || f.schemaVersion !== FACTS_SCHEMA || !Array.isArray(f.facts)) add('facts', `must be a ${FACTS_SCHEMA} object`);
  else {
    if (f.facts.length === 0 || f.facts.length > MAX_FACTS) add('facts.facts', `needs 1 to ${MAX_FACTS} facts`);
    f.facts.slice(0, MAX_FACTS).forEach((x, i) => {
      const p = `facts.facts[${i}]`;
      if (!isObj(x)) return add(p, 'must be an object');
      if (typeof x.id !== 'string' || !FACT_ID_RE.test(x.id)) return add(`${p}.id`, 'must be 1-40 characters of A-Z, a-z, 0-9, _ or -');
      if (!FACT_KINDS.includes(x.kind)) return add(`${p}.kind`, `must be one of ${FACT_KINDS.join(', ')}`);
      if (typeof x.text !== 'string' || !x.text.trim()) return add(`${p}.text`, 'is required');
      if (x.text.trim().length > 280) return add(`${p}.text`, 'must be at most 280 characters');
      if (UNSAFE_TEXT_RE.test(x.text)) return add(`${p}.text`, 'contains control characters');
      if (x.evidence !== undefined && !Array.isArray(x.evidence)) add(`${p}.evidence`, 'must be a list');
      if (Array.isArray(x.evidence) && x.evidence.length > 4) add(`${p}.evidence`, 'keeps only the first 4 entries');
      // Only well-formed entries feed the grounding check; bad ones are reported at their own path.
      const evidence = [];
      (Array.isArray(x.evidence) ? x.evidence.slice(0, 4) : []).forEach((e, j) => {
        const ep = `${p}.evidence[${j}]`;
        if (!isObj(e)) return add(ep, 'must be an object');
        if (typeof e.fileOrUrl !== 'string' || !e.fileOrUrl.trim()) return add(`${ep}.fileOrUrl`, 'is required');
        if (e.excerpt !== undefined && typeof e.excerpt !== 'string') return add(`${ep}.excerpt`, 'must be text');
        evidence.push({ fileOrUrl: e.fileOrUrl, ...(e.excerpt !== undefined ? { excerpt: e.excerpt } : {}) });
      });
      facts.push({ id: x.id, kind: x.kind, text: x.text.trim(), evidence });
    });
    if (new Set(facts.map((x) => x.id)).size !== facts.length) add('facts.facts', 'fact ids must be unique');
  }

  // share copy
  const sc = raw.shareCopy;
  if (!isObj(sc) || sc.schemaVersion !== SHARE_COPY_SCHEMA) add('shareCopy', `must be a ${SHARE_COPY_SCHEMA} object`);
  else if (typeof sc.caption !== 'string' || UNSAFE_TEXT_RE.test(sc.caption)) add('shareCopy.caption', 'is required');
  else {
    const caption = sc.caption.trim();
    if (!caption || caption.length > 500) add('shareCopy.caption', 'must be 1-500 chars');
    else if (sentenceCount(caption) > 3) add('shareCopy.caption', 'must be 1-3 sentences');
    const factIds = Array.isArray(sc.factIds) ? sc.factIds.filter((x) => typeof x === 'string') : [];
    if (!factIds.length) add('shareCopy.factIds', 'must cite at least one fact');
    for (const id of factIds) if (!facts.some((x) => x.id === id)) add('shareCopy.factIds', `unknown fact "${id}"`);
    issues.push(...groundedTextIssues(caption, factIds, facts, 'shareCopy.caption'));
    if (sc.perNetwork !== undefined && !isObj(sc.perNetwork)) add('shareCopy.perNetwork', 'must be an object');
    for (const [n, text] of Object.entries(isObj(sc.perNetwork) ? sc.perNetwork : {})) {
      if (!networks.includes(n)) add(`shareCopy.perNetwork.${n}`, 'is not a requested network');
      else if (typeof text !== 'string' || text.length > 500) add(`shareCopy.perNetwork.${n}`, 'must be <= 500 chars');
      else issues.push(...groundedTextIssues(text, factIds, facts, `shareCopy.perNetwork.${n}`));
    }
  }

  // story
  if (raw.story !== undefined) {
    if (!isObj(raw.story)) add('story', 'must be an object');
    else for (const k of ['hook', 'angle']) if (typeof raw.story[k] === 'string' && raw.story[k].trim().length > 280) add(`story.${k}`, 'must be at most 280 characters');
  }

  // provenance
  const pv = raw.provenance;
  if (!isObj(pv)) add('provenance', 'is required');
  else {
    if (pv.generator !== 'brag' && pv.generator !== 'brag-slim') add('provenance.generator', "must be 'brag' or 'brag-slim'");
    if (pv.upstreamCommit !== undefined && (typeof pv.upstreamCommit !== 'string' || !COMMIT_RE.test(pv.upstreamCommit))) add('provenance.upstreamCommit', 'must be a git commit sha');
    if (pv.sourceUrl !== undefined) {
      let ok = false;
      try {
        const u = new URL(String(pv.sourceUrl));
        ok = u.protocol === 'https:' && !u.username && !u.password && String(pv.sourceUrl).length <= 500;
      } catch { /* invalid */ }
      if (!ok) add('provenance.sourceUrl', 'must be an https URL without credentials (it is recorded, never fetched)');
    }
    if (typeof pv.renderedAt !== 'number' || !Number.isFinite(pv.renderedAt) || pv.renderedAt <= 0) add('provenance.renderedAt', 'must be a timestamp in milliseconds');
  }

  // audio
  const am = raw.audioManifest;
  if (!isObj(am) || !Array.isArray(am.tracks)) add('audioManifest', 'must be a brag-audio-manifest-v1 object ({ tracks: [] } for a silent video)');
  else am.tracks.forEach((t) => {
    const why = audioTrackProblem(t);
    if (why) add('audioManifest.tracks', `${(isObj(t) && t.assetId) || '(missing id)'}: ${why}`);
  });

  return issues;
}

/** Why a probed local video does not fit `format`, or null. Same rule as Flayr's server probe. */
export function videoProblem(probe, format) {
  if (!probe.ok) return probe.error;
  if (!probe.video) return 'has no video track';
  if (probe.video.codec !== 'avc1') return `is ${probe.video.codec ?? 'an unknown codec'}, not H.264 (avc1)`;
  const frame = FRAMES[format];
  if (!frame) return `has an unknown format "${format}"`;
  if (probe.video.width !== frame.width || probe.video.height !== frame.height) {
    return `is ${probe.video.width}x${probe.video.height}, not ${frame.width}x${frame.height}`;
  }
  if (probe.durationMs < MIN_DURATION_MS || probe.durationMs > MAX_DURATION_MS) {
    return `is ${(probe.durationMs / 1000).toFixed(1)} s long, not 15-25 s`;
  }
  return null;
}

/** Format implied by exact frame dimensions, or null. */
export function formatOfFrame(width, height) {
  return FORMATS.find((f) => FRAMES[f].width === width && FRAMES[f].height === height) ?? null;
}
