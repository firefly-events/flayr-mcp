// Test fixtures: minimal but structurally real MP4 files and brag output folders.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(body.length + 8, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
};
const u32 = (...n) => { const b = Buffer.alloc(4 * n.length); n.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4)); return b; };

function mvhd(timescale, duration) {
  return box('mvhd', u32(0, 0, 0, timescale, duration), Buffer.alloc(80));
}
function tkhd(width, height) {
  // v0: flags(4) ctime mtime trackId reserved duration(4 each) reserved(8) layer/alt(4) volume/res(4) matrix(36) w h
  return box('tkhd', u32(0, 0, 0, 1, 0, 0), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(36), u32(width * 65536, height * 65536));
}
function trak(handler, codec, width = 0, height = 0, timescale = 1000, duration = 0, chunkOffset = 0, samples = 1) {
  const stsd = box('stsd', u32(0, 1), box(codec, Buffer.alloc(16)));
  // stsz: version/flags, sample_size, sample_count (+ one size per sample when sample_size is 0)
  const stsz = box('stsz', u32(0, 16, samples));
  // stco: version/flags, entry_count, then the chunk offsets
  const stco = samples ? box('stco', u32(0, 1, chunkOffset)) : box('stco', u32(0, 0));
  return box('trak',
    tkhd(width, height),
    box('mdia',
      box('mdhd', u32(0, 0, 0, timescale, duration), Buffer.alloc(4)),
      box('hdlr', u32(0, 0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from('h\0')),
      box('minf', box('stbl', stsd, stsz, stco))));
}

/** An MP4 with an H.264 (or other) video track, optional AAC audio, and a small mdat. */
export function mp4({ width = 1920, height = 1080, durationMs = 20000, codec = 'avc1', audio = true, noMoov = false, salt = '', samples = 1, shortMvhd = false, offsetPastMdat = false } = {}) {
  const ftyp = box('ftyp', Buffer.from('isom'), u32(512), Buffer.from('isomavc1'));
  // The moov size doesn't depend on the offset value, so build it once to find where mdat starts.
  const head = shortMvhd ? box('mvhd', u32(0, 0, 0)) : mvhd(1000, durationMs);
  const moovAt = (offset) => box('moov', head, trak('vide', codec, width, height, 1000, durationMs, offset, samples), ...(audio ? [trak('soun', 'mp4a', 0, 0, 48000, durationMs * 48, offset, samples)] : []));
  const moov = moovAt(ftyp.length + moovAt(0).length + 8 + (offsetPastMdat ? 4096 : 0));
  const mdat = box('mdat', Buffer.from(`media-${width}x${height}-${salt}`.padEnd(64, '.')));
  return Buffer.concat(noMoov ? [ftyp, mdat] : [ftyp, moov, mdat]);
}

export const PLAN = `# Brag Plan: Horse Tinder

## What is this app?
Horse Tinder is a dating app for horses that matches them by pasture proximity and hay preferences. It is earnest about it.

## The angle
A real dating app, built for the wrong species.

## Hook (first 2-3 seconds)
A horse swipes right.

## Key moments (the middle)
- Profile cards show hay preferences and stable distance
- Matches are filtered by a 5 mile pasture radius
- Verified neigh-bors get a badge

## Outro / punchline
Find your herd at horsetinder.example.

## Tone
Earnest

## Format: landscape (1920x1080)

## Duration
20 seconds

## Share copy (draft)
Horse Tinder matches horses by pasture proximity and hay preferences.

## Audio direction
- Music: Vol. 11, warm and bright
- Music treatment: fade in 0.5 s, fade out over the last second
`;

/** A project folder holding brag output folders. Returns the project path. */
export function project({ formats = ['landscape'], music = null, sfx = [], shareCopy = 'Horse Tinder matches horses within a 5 mile pasture radius. Swipe right on your herd.', audio = true, plan = PLAN } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brag-to-flayr-'));
  const frames = { landscape: [1920, 1080], vertical: [1080, 1920], square: [1080, 1080] };
  formats.forEach((f, i) => {
    const dir = join(root, i === 0 ? 'brag-output' : `brag-output-2026-12-0${i}-120000`);
    mkdirSync(join(dir, 'composition', 'assets', 'music'), { recursive: true });
    writeFileSync(join(dir, 'brag.mp4'), mp4({ width: frames[f][0], height: frames[f][1], audio, salt: f }));
    writeFileSync(join(dir, 'brag.jpg'), Buffer.from(`jpeg-${f}`));
    writeFileSync(join(dir, 'brag-plan.md'), plan.replace('## Format: landscape (1920x1080)', `## Format: ${f}`));
    writeFileSync(join(dir, 'share-copy.txt'), `${shareCopy}\n`);
    if (music) writeFileSync(join(dir, 'composition', 'assets', 'music', music.name), music.bytes);
    for (const s of sfx) {
      mkdirSync(join(dir, 'composition', 'assets', 'sfx', s.folder), { recursive: true });
      writeFileSync(join(dir, 'composition', 'assets', 'sfx', s.folder, s.file), Buffer.from(`sfx-${s.file}`));
    }
  });
  return root;
}
