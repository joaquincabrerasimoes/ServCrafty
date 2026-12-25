/**
 * Vanilla Tweaks (https://vanillatweaks.net): pure parts. Packs always come from their site, on the user's request, and
 * are kept exactly as downloaded; nothing is mirrored or repacked. Agreed with the Vanilla Tweaks team.
 */
export const VT_SITE = 'https://vanillatweaks.net';
export const VT_TYPES = ['resourcepacks', 'datapacks', 'craftingtweaks'] as const;
export type VtType = (typeof VT_TYPES)[number];
/** File name prefix of a type's category list on their site. */
export const VT_LIST: Record<VtType, string> = { resourcepacks: 'rp', datapacks: 'dp', craftingtweaks: 'ct' };

export interface VtPack {
  id: string;
  name: string;
  description: string;
  /** Datapacks and crafting tweaks have one; resource packs do not. */
  version: string | null;
  video: string | null;
  incompatible: string[];
  requires: string[];
}
export interface VtCategory {
  /** Path as the site names it, e.g. "gui.hotbar-selector". */
  id: string;
  name: string;
  packs: VtPack[];
}

/** Their versions are per release line: 26.4.1 uses "26.4", 1.21.4 uses "1.21". */
export function vtVersion(mc: string | null | undefined): string | null {
  const m = /^(\d+)\.(\d+)(?:\.\d+)*$/.exec(mc ?? '');
  return m ? `${m[1]}.${m[2]}` : null;
}

export const isVtVersion = (v: string) => /^\d+\.\d+$/.test(v);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const text = (v: unknown) => (typeof v === 'string' ? v.replace(/<[^>]*>/g, '').trim() : '');
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Flattens the site's nested category list. */
export function parseCategories(raw: unknown): VtCategory[] {
  const out: VtCategory[] = [];
  const walk = (cats: unknown, ids: string[], names: string[]) => {
    if (!Array.isArray(cats) || ids.length > 4) return;
    for (const c of cats as Record<string, unknown>[]) {
      const name = text(c?.category);
      if (!name) continue;
      const id = [...ids, slug(name)];
      const label = [...names, name];
      const packs = (Array.isArray(c.packs) ? (c.packs as Record<string, unknown>[]) : [])
        .filter((p) => typeof p?.name === 'string' && p.name)
        .map((p) => ({
          id: p.name as string,
          name: text(p.display) || (p.name as string),
          description: text(p.description),
          version: typeof p.version === 'string' ? p.version : null,
          video: typeof p.video === 'string' && /^https:\/\//.test(p.video) ? p.video : null,
          incompatible: list(p.incompatible),
          requires: list(p.requires),
        }));
      if (packs.length) out.push({ id: id.join('.'), name: label.join(' / '), packs });
      walk(c.categories, id, label);
    }
  };
  walk((raw as { categories?: unknown } | null)?.categories, [], []);
  return out;
}

/** The `packs` field of their zip request: ids per category, in the order of the selection. */
export function selectionFor(categories: VtCategory[], ids: string[]): { selected: Record<string, string[]>; missing: string[] } {
  const selected: Record<string, string[]> = {};
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const cat = categories.find((c) => c.packs.some((p) => p.id === id));
    if (cat) (selected[cat.id] ??= []).push(id);
    else missing.push(id);
  }
  return { selected, missing };
}

/** The finished zip on their site, or null when the answer is not one of their download links. */
export function downloadUrl(link: unknown): string | null {
  return typeof link === 'string' && /^\/download\/VanillaTweaks_[A-Za-z0-9_.-]+\.zip$/.test(link) ? VT_SITE + link : null;
}

/**
 * The ad page of their own download button (`selector.js`: same service, same account id), leading to the zip. The
 * address must not be encoded: the ad service rejects that, and their code does not do it either.
 */
export const adSupportedUrl = (zipUrl: string) => `https://adfoc.us/serve/sitelinks/?id=648471&url=${zipUrl}`;

/** "more mob heads v2.21.0 (MC 26.4).zip": the zip of one datapack. */
export function parseDatapackName(file: string): { id: string; version: string; mc: string } | null {
  const m = /^([^/\\:*?"<>|]{1,80}?) v(\d[\d.]*) \(MC (\d+\.\d+)[\d.x]*\)\.zip$/.exec(file);
  return m ? { id: m[1]!, version: m[2]!, mc: m[3]! } : null;
}

/** "Selected Packs.txt" inside resource packs and crafting tweaks: what was picked, one pack per line. */
export function parseSelectedPacks(content: string): { type: VtType | null; version: string | null; packs: string[] } {
  const head = content.split(/\r?\n/, 1)[0] ?? '';
  const type = /crafting tweak/i.test(head) ? 'craftingtweaks' : /resource pack/i.test(head) ? 'resourcepacks' : /data ?pack/i.test(head) ? 'datapacks' : null;
  const lines = content.split(/\r?\n/);
  const at = lines.findIndex((l) => /^Packs:/.test(l));
  // Indented by category: the packs are the deepest lines, categories end with a colon.
  const packs = at < 0 ? [] : lines.slice(at + 1).filter((l) => /^\s/.test(l)).map((l) => l.trim()).filter((l) => l && !l.endsWith(':'));
  return { type, version: vtVersion(/^Version: *(\S+)/m.exec(content)?.[1]?.replace(/\.x$/, '')), packs };
}

/** Their crafting tweaks file: "VanillaTweaks_c399464_MC26.4.zip" (browsers add " (1)" to a second download). */
export const isCraftingTweaksFile = (file: string) => /^VanillaTweaks_c\d+[^/\\]*\.zip$/.test(file);
