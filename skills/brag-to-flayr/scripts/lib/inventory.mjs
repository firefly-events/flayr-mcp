// The audio Flayr accepts from a brag render, mirrored from Flayr's license
// inventory (firefly-events/flayr apps/dashboard/src/lib/brag/audio-inventory.ts,
// FFE-2254). Flayr re-checks every track server-side; this copy only lets the
// skill spot a missing or unknown track before anything is uploaded.
// If Flayr's inventory changes, update this file to match it.

export const BRAG_UPSTREAM = {
  repo: 'https://github.com/latent-spaces/brag',
  commit: '06379432a9243c951dfcc051153be18d2d261044',
  release: '0.6.0',
  license: 'MIT',
};

export const CC_BY_4_URL = 'https://creativecommons.org/licenses/by/4.0/';

const ENDE = { author: 'Sascha Ende', site: 'ende.app', url: 'https://ende.app/en' };
const music = (vol, sha256, durationSeconds) => ({
  assetId: `brag-music-ende-hbbm-vol-${vol}`,
  fileName: `happy-beats-business-moves-vol-${vol}-by-ende-dot-app.mp3`,
  sha256,
  title: `Happy Beats / Business Moves Vol. ${vol}`,
  ...ENDE,
  license: 'CC-BY-4.0',
  licenseUrl: CC_BY_4_URL,
  durationSeconds,
});

export const BRAG_MUSIC = [
  music(1, 'aa56ab1cdcbef6b05566c6a7c114323078580ccf6a740a9e6c6b6c4b40b4389f', 164),
  music(9, 'f5793597e520aa8fa9cce91086816fc1e15e3aac0128bcf375df51ba70c0dc63', 114),
  music(10, 'f9912f2c962ada1e579f5ccc5a7d854d67e5e81ee96a7dd8c885a8480ae58d09', 60),
  music(11, '364a546834db4c0c2e3b3240eb6df03e98b7362230154b04c5c614442f6660d7', 88),
  music(12, '5888d4bd2ba0119b87a94e502ae2cc401c08192945cc5e5c2f8e8a33aa47a0a1', 118),
];

/** The credit the bundled music asks for, exactly as upstream states it. */
export const BRAG_MUSIC_CREDIT = 'Music: Sascha Ende, ende.app (CC BY 4.0)';

export const BRAG_SFX_PACKS = [
  { folder: 'casino', pack: 'Casino Audio', author: 'Kenney', sourceUrl: 'https://kenney.nl/assets/casino-audio' },
  { folder: 'impact', pack: 'Impact Sounds', author: 'Kenney', sourceUrl: 'https://kenney.nl/assets/impact-sounds' },
  { folder: 'interface', pack: 'Interface Sounds', author: 'Kenney', sourceUrl: 'https://kenney.nl/assets/interface-sounds' },
  { folder: 'ui', pack: 'UI Audio', author: 'Kenney', sourceUrl: 'https://kenney.nl/assets/ui-audio' },
  { folder: 'keyboard', pack: 'Keyboard Soundpack #1', author: 'unicae_games', sourceUrl: 'https://opengameart.org/content/keyboard-soundpack-1-typing-and-single-keystrokes' },
];

export const CC0_URL = 'https://creativecommons.org/publicdomain/zero/1.0/';

/** Flayr's credit modification words (content-credits CREDIT_MODIFICATIONS). */
export const CREDIT_MODIFICATIONS = ['trimmed', 'mixed', 'looped', 'faded', 'volume_adjusted', 'remixed', 'edited'];
const MOD_WORDS = { volume_adjusted: 'volume adjusted' };
export const modificationText = (mods) => (mods ?? []).map((m) => MOD_WORDS[m] ?? m).join(', ');

export const musicBySha = (sha256) => BRAG_MUSIC.find((t) => t.sha256 === sha256);
export const musicById = (assetId) => BRAG_MUSIC.find((t) => t.assetId === assetId);
export const sfxPack = (folder) => BRAG_SFX_PACKS.find((p) => p.folder === folder);

/**
 * Credit lines for a CC BY track, in Flayr's own forms (required-credits.ts):
 *  full: Music: "<title>" by <author>, <site> (CC BY 4.0 <licenseUrl>; <changes>)
 *  line: Music: <author>, <site> (CC BY 4.0 <licenseUrl>; <changes>)  (no title, so no "Vol. N" sentence break)
 */
export function creditLines(track) {
  const site = musicById(track.assetId)?.site;
  const who = [track.author, site].filter(Boolean).join(', ');
  const mods = modificationText(track.modifications);
  const tail = `(CC BY 4.0 ${track.licenseUrl}${mods ? `; ${mods}` : ''})`;
  return {
    full: `Music: ${track.title ? `"${track.title}" by ` : ''}${who} ${tail}`,
    line: `Music: ${who} ${tail}`,
  };
}
