/**
 * Games whose files the user supplies (`steam.source: "files"`): Steam only gives them to accounts that own the game.
 * What each one needs from the user, and the free community server the panel downloads for it. Pure helpers.
 */

/** A file of the game's folder and where it goes in the server. `match` is applied to the lower-case path with `/`. */
export interface FilePattern {
  match: string;
  to: string;
}

export interface ServerDownload {
  url: string;
  sha256: string;
  /** Files taken from the zip at `url` (below `root`), or the name of the file itself. */
  zip?: { root: string; files: string[] };
  file?: string;
}

export interface OwnGame {
  /** Name and version of the game as sold. */
  name: string;
  gameVersion: string;
  /** Community server: name, version and files. */
  server: string;
  version: string;
  downloads: ServerDownload[];
  executables: string[];
  patterns: FilePattern[];
  /** Highest number of the `iw_NN.iwd` archives, when it is the same in every copy. */
  lastArchive?: number;
  /** Zones without which the server stops (Call of Duty 4). */
  zones: string[];
  /** Folder of the user's own files next to `game/`, and the folders in it. */
  dir: string;
  userDirs: string[];
  /** Setting that takes the number of the language; CoD4x finds the language by itself. */
  languageCvar?: string;
}

const IWD: FilePattern = { match: '(?:^|/)main/((?:iw_[0-9]{2}|localized_[a-z]+_iw[0-9]{2})\\.iwd)$', to: 'main/$1' };

export const OWN_GAMES = {
  cod2: {
    name: 'Call of Duty 2',
    gameVersion: '1.3',
    server: 'CoD2x',
    version: '1.4.6.8',
    downloads: [
      {
        url: 'https://github.com/callofduty2x/CoD2x/releases/download/v1.4.6.8/CoD2x_1.4.6.8_linux.zip',
        sha256: 'f16fecc3e1be1aa33adecd2735ad24b1ad1329c46c4512e85af166fa835f965f',
        zip: { root: '', files: ['cod2_lnxded', 'libCoD2x.so'] },
      },
    ],
    executables: ['cod2_lnxded', 'libCoD2x.so'],
    patterns: [IWD],
    // iw_15 came with patch 1.3; without it players with the current game are refused.
    lastArchive: 15,
    zones: [],
    dir: 'cod2',
    userDirs: ['mods'],
    languageCvar: 'loc_language',
  },
  cod4: {
    name: 'Call of Duty 4',
    gameVersion: '1.7',
    server: 'CoD4x',
    version: '21.3',
    downloads: [
      {
        url: 'https://github.com/callofduty4x/CoD4x_Server/releases/download/21.3/cod4x18_dedrun',
        sha256: 'e23593123e84631a31b0324012e806feb49c7fc1e161c3086ac80545062ed02f',
        file: 'cod4x18_dedrun',
      },
      // The last full package. Newer releases only publish the program, which stops without these files. Players must
      // have the same cod4x_patchv2.ff: it has not changed up to client 21.8.
      {
        url: 'https://cod4x.ovh/uploads/short-url/59kvOM9hBabZjPJRlLX029BcskI.zip',
        sha256: 'feae346d6b4a2cc9e861e170e9072a2b72ae1afa9c3be6771515ad6a4d732451',
        zip: {
          root: 'cod4x_server-linux_21.2/cod4x-linux-server/',
          files: ['main/xbase_00.iwd', 'main/jcod4x_00.iwd', 'zone/cod4x_patchv2.ff', 'steam_api.so', 'steamclient.so'],
        },
      },
    ],
    executables: ['cod4x18_dedrun'],
    // Only the multiplayer zones.
    patterns: [IWD, { match: '(?:^|/)zone/([a-z]+)/((?:[a-z0-9_]*_)?mp(?:_[a-z0-9_]*)?\\.ff)$', to: 'zone/$1/$2' }],
    zones: ['code_post_gfx_mp', 'localized_code_post_gfx_mp', 'common_mp'],
    dir: 'cod4',
    userDirs: ['mods', 'usermaps'],
  },
} satisfies Record<string, OwnGame>;

export type OwnGameId = keyof typeof OWN_GAMES;
export const ownGame = (profile: string | null | undefined): OwnGame | null => (profile && Object.hasOwn(OWN_GAMES, profile) ? OWN_GAMES[profile as OwnGameId] : null);

export const serverFiles = (g: OwnGame): string[] => g.downloads.flatMap((d) => d.zip?.files ?? (d.file ? [d.file] : []));

const MAX_FILE = 2 * 1024 ** 3;
export const validFileSize = (size: number): boolean => Number.isInteger(size) && size > 0 && size <= MAX_FILE;

/**
 * Where a file of the game's folder goes in the server, or null when the server does not need it (single player,
 * videos, the game itself). Names are lower case: Linux tells them apart and copies of the game differ.
 */
export function gameFileTarget(g: OwnGame, rel: string): string | null {
  const p = rel.replace(/\\/g, '/').toLowerCase();
  for (const { match, to } of g.patterns) {
    const m = new RegExp(match).exec(p);
    if (m) return to.replace(/\$(\d)/g, (_, n: string) => m[Number(n)] ?? '');
  }
  return null;
}

/** Do the first bytes belong to a file of the PC game (an .iwd is a zip; .ff version 5)? */
export function validGameFile(target: string, head: Buffer): boolean {
  if (target.endsWith('.iwd')) return head.length >= 4 && head.readUInt32LE(0) === 0x04034b50;
  return head.length >= 12 && head.toString('latin1', 0, 8) === 'IWffu100' && head.readUInt32LE(8) === 5;
}

/** Language of the game files: the one with the most files. */
export function gameLanguage(files: string[]): string | null {
  const n = new Map<string, number>();
  for (const f of files) {
    const l = /^(?:zone\/|main\/localized_)([a-z]+)[/_]/.exec(f)?.[1];
    if (l) n.set(l, (n.get(l) ?? 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** The languages of the engine, by number. */
const LANGUAGES = ['english', 'french', 'german', 'italian', 'spanish', 'british', 'russian', 'polish', 'korean', 'taiwanese', 'japanese', 'chinese', 'thai', 'leet', 'czech'];

/** Start arguments that depend on the user's files. */
export function languageArgs(g: OwnGame, files: string[]): string[] {
  const n = LANGUAGES.indexOf(gameLanguage(files) ?? 'english');
  return g.languageCvar && n > 0 ? ['+set', g.languageCvar, String(n)] : [];
}

/** Files the server cannot start without. */
export function missingGameFiles(g: OwnGame, files: string[]): string[] {
  const have = new Set(files);
  const l = gameLanguage(files) ?? 'english';
  const missing: string[] = [];
  // Archives are numbered from 00; a gap means a file that was not copied.
  const series = (prefix: string, min = 0) => {
    const last = Math.max(min, ...files.filter((f) => f.startsWith(prefix)).map((f) => Number(f.slice(prefix.length, prefix.length + 2)) || 0));
    for (let i = 0; i <= last; i++) {
      const f = `${prefix}${String(i).padStart(2, '0')}.iwd`;
      if (!have.has(f)) missing.push(f);
    }
  };
  series('main/iw_', g.lastArchive);
  series(`main/localized_${l}_iw`);
  for (const z of g.zones) if (!have.has(`zone/${l}/${z}.ff`)) missing.push(`zone/${l}/${z}.ff`);
  if (g.zones.length && !zoneMaps(files).length) missing.push(`zone/${l}/mp_*.ff`);
  return missing;
}

/** Call of Duty 4: a map is a zone. */
export function zoneMaps(files: string[]): string[] {
  const maps = files.flatMap((f) => /^zone\/[a-z]+\/(mp_[a-z0-9_]+)\.ff$/.exec(f)?.[1] ?? []).filter((m) => !m.endsWith('_load'));
  return [...new Set(maps)].sort();
}

/** Call of Duty 2: a map is a file inside an archive. */
export const archiveMap = (entry: string): string | null => /^maps\/mp\/(mp_[a-z0-9_]+)\.d3dbsp$/i.exec(entry)?.[1]?.toLowerCase() ?? null;
