// Dependency-free MP4 (ISO BMFF) probe: enough to tell whether a local brag render
// is a playable H.264 video of the right frame size and length, without ffprobe.
// Reads box headers and the `moov` box only; never loads the media data.

import { openSync, readSync, fstatSync, closeSync } from 'node:fs';


function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  const n = readSync(fd, buf, 0, len, pos);
  return n === len ? buf : buf.subarray(0, n);
}

/** Top-level boxes: [{ type, start, headerSize, size }]. */
function topLevelBoxes(fd, fileSize) {
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= fileSize) {
    const h = readAt(fd, pos, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let headerSize = 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = Number(h.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerSize || pos + size > fileSize) {
      boxes.push({ type, start: pos, headerSize, size: fileSize - pos, truncated: true });
      break;
    }
    boxes.push({ type, start: pos, headerSize, size });
    pos += size;
  }
  return boxes;
}

/** Child boxes of an in-memory box payload. */
function children(buf, from, to) {
  const out = [];
  let pos = from;
  while (pos + 8 <= to) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > to) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < headerSize || pos + size > to) break;
    out.push({ type, start: pos, body: pos + headerSize, end: pos + size });
    pos += size;
  }
  return out;
}

function find(buf, box, type) {
  return children(buf, box.body, box.end).find((c) => c.type === type);
}

function readDuration(buf, box) {
  // mvhd / mdhd: version(1) flags(3), then v0: ctime(4) mtime(4) timescale(4) duration(4); v1: 8,8,4,8.
  // Every read stays inside the declared box, so a short box can't borrow the next box's bytes.
  if (box.body + 1 > box.end) return null;
  const v = buf.readUInt8(box.body);
  if (v === 1) {
    if (box.body + 32 > box.end) return null;
    return { timescale: buf.readUInt32BE(box.body + 20), duration: Number(buf.readBigUInt64BE(box.body + 24)) };
  }
  if (box.body + 20 > box.end) return null;
  return { timescale: buf.readUInt32BE(box.body + 12), duration: buf.readUInt32BE(box.body + 16) };
}

/** Sample count from stsz (or stz2), or null when neither table is readable. */
function sampleCount(buf, stbl) {
  const stsz = find(buf, stbl, 'stsz') ?? find(buf, stbl, 'stz2');
  if (!stsz || stsz.body + 12 > stsz.end) return null;
  return buf.readUInt32BE(stsz.body + 8);
}

/** Chunk offsets from stco (32-bit) or co64 (64-bit), or null when neither table is readable. */
function chunkOffsets(buf, stbl) {
  const co = find(buf, stbl, 'stco') ?? find(buf, stbl, 'co64');
  if (!co || co.body + 8 > co.end) return null;
  const n = buf.readUInt32BE(co.body + 4);
  const width = co.type === 'co64' ? 8 : 4;
  if (co.body + 8 + n * width > co.end) return null;
  const out = [];
  for (let i = 0; i < n; i++) {
    const at = co.body + 8 + i * width;
    out.push(width === 8 ? Number(buf.readBigUInt64BE(at)) : buf.readUInt32BE(at));
  }
  return out;
}

function readTkhdSize(buf, box) {
  // width/height are the last 8 bytes of tkhd, 16.16 fixed point
  return { width: Math.round(buf.readUInt32BE(box.end - 8) / 65536), height: Math.round(buf.readUInt32BE(box.end - 4) / 65536) };
}

/**
 * Probe an MP4 file.
 * Returns { ok, error?, brand, durationMs, video: {codec, width, height} | null, hasAudio, audioCodec }.
 * `ok:false` means the file is not a readable MP4 (missing ftyp/moov, truncated, unknown layout).
 */
export function probeMp4(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch (e) {
    return { ok: false, error: `cannot open: ${e.code || e.message}` };
  }
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 16) return { ok: false, error: 'file is too small to be an MP4' };
    const boxes = topLevelBoxes(fd, fileSize);
    const ftyp = boxes.find((b) => b.type === 'ftyp');
    if (!ftyp || boxes[0].type !== 'ftyp') return { ok: false, error: 'not an MP4 (no ftyp box at the start)' };
    const brand = readAt(fd, ftyp.start + ftyp.headerSize, 4).toString('latin1');
    const moovBox = boxes.find((b) => b.type === 'moov');
    if (!moovBox) return { ok: false, error: 'no moov box (render did not finish, or the file is a fragment)' };
    if (moovBox.truncated) return { ok: false, error: 'moov box is truncated (incomplete file)' };
    if (moovBox.size > 64 * 1024 * 1024) return { ok: false, error: 'moov box is implausibly large' };
    const mdats = boxes.filter((b) => b.type === 'mdat' && !b.truncated);
    if (mdats.length === 0) return { ok: false, error: 'no complete mdat box (media data missing or truncated)' };
    const buf = readAt(fd, moovBox.start, moovBox.size);
    const moov = { type: 'moov', start: 0, body: moovBox.headerSize, end: buf.length };

    const mvhd = find(buf, moov, 'mvhd');
    if (!mvhd) return { ok: false, error: 'no mvhd box' };
    const mv = readDuration(buf, mvhd);
    if (!mv) return { ok: false, error: 'mvhd box is too short' };
    let durationMs = mv.timescale > 0 ? Math.round((mv.duration / mv.timescale) * 1000) : 0;

    let video = null;
    let hasAudio = false;
    let audioCodec = null;
    for (const trak of children(buf, moov.body, moov.end).filter((c) => c.type === 'trak')) {
      const tkhd = find(buf, trak, 'tkhd');
      const mdia = find(buf, trak, 'mdia');
      if (!mdia) continue;
      const hdlr = find(buf, mdia, 'hdlr');
      const handler = hdlr ? buf.toString('latin1', hdlr.body + 8, hdlr.body + 12) : '';
      const mdhd = find(buf, mdia, 'mdhd');
      const minf = find(buf, mdia, 'minf');
      const stbl = minf && find(buf, minf, 'stbl');
      const stsd = stbl && find(buf, stbl, 'stsd');
      // stsd: version/flags(4) entry_count(4), then the first sample entry box
      const codec = stsd && stsd.body + 16 <= stsd.end ? buf.toString('latin1', stsd.body + 12, stsd.body + 16) : null;
      if (handler === 'vide' && !video) {
        const size = tkhd ? readTkhdSize(buf, tkhd) : { width: 0, height: 0 };
        video = { codec, ...size };
        // A sample description alone is not a playable video: the track must list samples
        // whose chunks start inside a complete media data box.
        const samples = stbl ? sampleCount(buf, stbl) : null;
        const offsets = stbl ? chunkOffsets(buf, stbl) : null;
        if (!samples || !offsets || offsets.length === 0) return { ok: false, error: 'video track has no samples (no playable frames)' };
        const inMdat = (o) => mdats.some((m) => o >= m.start + m.headerSize && o < m.start + m.size);
        if (!offsets.every(inMdat)) return { ok: false, error: 'video samples point outside the media data (incomplete or corrupt file)' };
        if (mdhd && durationMs === 0) {
          const md = readDuration(buf, mdhd);
          if (md && md.timescale > 0) durationMs = Math.round((md.duration / md.timescale) * 1000);
        }
      } else if (handler === 'soun') {
        hasAudio = true;
        audioCodec = audioCodec ?? codec;
      }
    }
    return { ok: true, brand, durationMs, video, hasAudio, audioCodec };
  } catch (e) {
    return { ok: false, error: `unreadable MP4 structure: ${e.message}` };
  } finally {
    closeSync(fd);
  }
}
