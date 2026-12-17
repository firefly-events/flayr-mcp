---
name: brag-to-flayr
description: Bring a launch video you rendered locally with brag (/brag or /brag-slim) into flayr as Library drafts and a campaign draft. Checks the local MP4s, share copy and music credits, uploads the videos with the flayr MCP media tools, imports them with video_brag_import (free, no re-render) and returns the Library and campaign links. Drafts only; nothing is scheduled or published. Use when the user says "brag to flayr", "put my brag video in flayr", or "make a campaign from my brag video".
---

# /brag-to-flayr

Take what [brag](https://github.com/latent-spaces/brag) rendered on this machine and hand it to flayr: one Library draft per video and, if asked, a campaign draft built from it. **Draft only.** This skill never schedules, publishes or approves anything, and it never re-renders a video the user already made.

All server logic (upload checks, license checks, the campaign builder) lives in flayr itself. This skill is the client side: a local checker (`scripts/brag-to-flayr.mjs`, Node 18+, no dependencies, no network) plus the MCP calls below.

## Before you start

- **flayr MCP server, full endpoint.** The import tool is an AI-media tool, so it is only on the bare endpoint `https://flayr.social/api/mcp` (best: `https://flayr.social/api/mcp?toolsets=video,content`), not on the store endpoints (`/api/mcp/claude`, `/api/mcp/openai`, …). Sign in with OAuth or a flayr API key; see the repo README. Pro plan or higher.
- **Brag import must be live on the account's flayr environment.** `video_brag_import` ships with flayr's brag release (FFE-2259). Until it reaches production it exists only on staging; a server without it answers "unknown tool" or 503 `release_disabled`. Say so plainly; don't fake the result.
- **Run from the project folder that holds the brag output** (`brag-output/` or `brag-output-<timestamp>/`). Set `S=<path to this skill>/scripts/brag-to-flayr.mjs`.

## Rules (do not bend)

1. **Never invent an output.** If a video, a format, share copy or a music credit is missing, stop and give the user the exact fix the checker prints (for example `/brag --format vertical`). Never pass a placeholder or a remote URL as media.
2. **Never send secrets.** Only `brag.mp4` and `brag.jpg` from brag output folders are uploaded. Never read, upload or paste `.env*`, keys, `secrets/`, `credentials/` or the API key itself. Never echo the API key into a command, log, file or reply. The checker refuses secret-looking paths and key-shaped text (`flayr_sk_…`, `sk-…`, `ghp_…`, `AKIA…`).
3. **Keep every credit.** The music credit (title, author, license, link and changes such as trimmed / faded / mixed) goes into every Library caption and every campaign post. If the license of the audio is unknown, do not strip or shorten the credit to make it pass: offer the three options the checker gives (declare the license, swap to a bundled brag track, or re-render silent with `/brag --no-music`). See NOTICE.md for the brag license.
4. **No duplicates.** Reuse remembered uploads and the same `idempotencyKey`. If the checker reports an earlier job for this exact import, poll that job; don't import again. This covers only uploads whose ids were remembered: if a run stopped between an upload and its `remember`, the checker cannot know about that upload, so check the brand's flayr media / Library for it before uploading the file again.
5. **Never call** `video_brag_start` or `video_brag_retry` with a `quoteFingerprint` (they render and charge Embers), and never call any schedule, publish or approve tool. Retrying an *imported* job is free and needs no fingerprint.

## Supported local brag output

| File (in `brag-output*/`) | Used for | Required |
|---|---|---|
| `brag.mp4` | The video. H.264 MP4, exactly 1920x1080 (landscape), 1080x1920 (vertical) or 1080x1080 (square), 15-25 s. The format is read from the frame size. | yes |
| `brag.jpg` | Poster frame | no |
| `share-copy.txt` | Caption (1-2 sentences; the credit line is added) | yes (or the plan's "Share copy" section) |
| `brag-plan.md` | Facts (what, features, angle, CTA), hook and angle | recommended |
| `composition/assets/music/*.mp3`, `composition/assets/sfx/<pack>/*` | Audio provenance: hashed against flayr's license inventory (brag's bundled Sascha Ende tracks, CC BY 4.0; Kenney / OpenGameArt SFX, CC0) | when the video has sound |

brag renders one format per run, so each format is its own folder: run `/brag --format vertical` again for a vertical cut. Up to 3 formats (one each) per import. `/brag-slim` output works the same way, but its synthesized audio has no inventory record: declare it with `--music-file <file> --music-license user-provided` or re-render silent.

## Workflow

### 1. Inspect locally (no network)

```bash
node "$S" inspect [--format vertical --format square] [--network linkedin --network instagram]
```

It probes every `brag.mp4` (container, codec, frame, length, audio track), reads the plan and share copy, hashes the audio and drafts the caption with the full credit. Exit 2 = a problem: show each `PROBLEM` line and its `fix:` to the user and stop until it is fixed. Requested formats default to whatever was rendered; with `--network`, every network must have a matching format (TikTok, YouTube Shorts and Snapchat need vertical; YouTube needs landscape; see `scripts/lib/contract.mjs`).

Show the user the formats found, the caption and the credit line.

### 2. Resolve the account and brand

- `account_get` (older servers: `whoami`) confirms the sign-in, plan and which brands the connection can reach.
- `brands_list` (older: `list_brands`). Use the brand the user names. If the connection is limited to one brand (OAuth brand pick or a brand-scoped key), use that one. If the user's brand is not in the list, stop: the key or sign-in does not cover it. Don't pick another brand.
- Load the tools: `video_brag_import` is in the `video` toolset and `content_job_get` / the large-upload tools are in the `content` toolset. Either connect with `?toolsets=video,content`, or call `enable_toolset` with `{"name": "video"}` and then `{"name": "content"}` (`search_tools` with "brag import" finds them too). If `video_brag_import` is not offered, stop and tell the user brag import is not available on their flayr server yet.

A 401 means sign in again. A 402 means the plan is too low. A 403 means the key lacks the `write` scope, the brand is out of reach, or the brag feature is off for the account. Report it as is; never retry a 403 with another brand.

### 3. Price and consent

Importing is free: `video_brag_import` charges **0 Embers** and renders nothing (there is no estimate step for it; `video_brag_estimate` prices *new* renders only). Uploading uses account storage. Tell the user exactly this, list what will be created ("N Library drafts" plus "1 campaign draft for <networks>, <start> to <end>" if a campaign was asked for, all drafts and nothing posted), and **wait for their OK** before uploading.

### 4. Upload each video

For each format the checker found (and its poster, if any):

1. Stage the file: `node "$S" stage brag-output/brag.mp4` copies it to `.brag-to-flayr/staged/<sha256>.mp4` and prints `<sha256>  <staged path>`. Upload that staged copy, not the render itself, so the bytes sent are exactly the bytes hashed even if brag rewrites the render meanwhile. The sha256 must equal `outputs.<format>.sha256` (or `posterSha256`) from `inspect --json`; if it differs, the render changed: run `inspect` again.
2. `content_media_upload` (older: `upload_media`) with the brand and `contentType` `video/mp4` (`image/jpeg` for the poster) returns a single-use `uploadUrl`.
3. Send the raw bytes, no auth header:
   ```bash
   curl -sS -X POST -H "Content-Type: video/mp4" --data-binary @.brag-to-flayr/staged/<sha256>.mp4 "$UPLOAD_URL"
   ```
   The JSON answer has `storageId`. Files over 60 MB use `content_media_upload_large_start` / `content_media_upload_large_finish`. A 413 means the account's storage is full.
4. Remember it at once, under the render's path and with the hash from step 1, so a retry never uploads twice:
   ```bash
   node "$S" remember --brand <brandId> --upload brag-output/brag.mp4=<storageId>@<sha256>
   ```
   If the file changed since you hashed it (a re-render), `remember` refuses and records nothing: run `inspect` again and upload the current file.

Run `node "$S" state --brand <brandId>` first: files already remembered (same sha256) are not uploaded again. State lives in `./.brag-to-flayr/state.json` (git-ignored, holds only ids, never keys).

### 5. Build, check and import

```bash
node "$S" body --brand <brandId> \
  [--campaign-start 2026-12-10 --campaign-end 2026-12-24 --timezone America/New_York --network linkedin --network instagram] \
  --out auto
```

`--out auto` writes `.brag-to-flayr/imports/<idempotencyKey>.json` and prints that path, so two runs in the same project never submit each other's body.

This assembles the `brag-import-v1` body from the inspection and the remembered uploads, derives a stable `idempotencyKey` (brand + video and poster hashes + facts, share copy, story, audio manifest, provenance + campaign; corrected copy gives a new key, a retry of the same draft the same key), and runs the same checks flayr applies (fact grounding, caption length, banned phrases, network formats, audio licenses). Fix anything it prints. Campaign length is at most 90 days. If it prints `NOTE: this exact import was already submitted as job …`, skip to step 6 with that job.

Call `video_brag_import` with the JSON of the file it printed as the body. Then remember the job under the key from that same file (its name and its `idempotencyKey`):

```bash
node "$S" remember --brand <brandId> --job <idempotencyKey>=<jobId>
```

A repeat with the same key and body answers 200 `replayed: true` with the first job, which is expected on a retry. 409 `idempotency_conflict` means this key was already used with a different body (usually uploads that were redone after the state file was lost). The import already exists: find it in the flayr Library instead of importing again. 404 means an upload is not this user's or brand's (or the id is wrong); re-upload with the same brand. 422 lists field problems.

### 6. Follow the job (bounded)

Poll `content_job_get` (older: `get_job_status`) with the `jobId`: wait `poll.intervalSeconds` (10 s), double after each unchanged answer (10, 20, 40, 60, 60, … s), honor `Retry-After` on 429, and give up after about 15 minutes. Stop at `completed` or `failed`. On a timeout, tell the user the job id and that it keeps running in flayr. On `failed` with `error.retryable: true`, `video_brag_retry` with just the `jobId` (free for an import); otherwise report the error.

### 7. Report (draft only)

Give the user:

- each Library draft id per format (`libraryIds`) and the link `https://flayr.social/library` (the drafts carry the caption with the credit),
- the campaign draft id (`campaignDraftId`) and the link `https://flayr.social/campaigns/<campaignDraftId>` for review, if a campaign was requested,
- `partial: true` if only some formats made it, and which,
- the sentence: **"Everything is a draft. Nothing is scheduled or published; review and schedule it in flayr."**

Do not offer to publish. If the user later asks to schedule or publish, that is a separate request that needs the `publish` scope and the brand's approval rules.

## Audio credits in detail

| Render audio | What the skill sends | Credit shown |
|---|---|---|
| brag bundled music (`brag-music-ende-hbbm-vol-*`, matched by sha256) | `license: CC-BY-4.0`, `modifications` (trimmed when the track is longer than the video; faded when the plan's music treatment mentions fades; mixed when SFX were used), `attribution` = the full credit | Library caption: credit line at the end. Campaign posts: flayr appends `attribution`, never trimmed |
| brag SFX packs (`brag-sfx-<pack>/<file>`) | `license: CC0-1.0` | none required |
| Your own or Flayr-owned audio | `--music-file … --music-license user-provided` (or `flayr-owned`) | none |
| Other CC BY music | `--music-file … --music-license CC-BY-4.0 --music-title … --music-author … --music-license-url … [--music-modification trimmed]` | full credit, as above |
| Unknown | refused: declare it, swap to a bundled track, or `/brag --no-music` | never stripped |
| No audio track | `{ "tracks": [] }` | none |

flayr re-checks every track against its own inventory and refuses (422) anything it can't verify.

## Files

- `scripts/brag-to-flayr.mjs`: the CLI (`inspect`, `body`, `validate`, `hash`, `stage`, `remember`, `state`).
- `scripts/lib/`: MP4 probe, flayr's audio inventory mirror, `brag-import-v1` checks.
- `examples/import-body.example.json`: a complete body (fake ids, no keys). `examples/audio-manifest.*.json`: music and silent manifests.
- `tests/`: `node --test skills/brag-to-flayr/tests/*.test.mjs`.
- `NOTICE.md`: brag's MIT license and what this skill changed.
