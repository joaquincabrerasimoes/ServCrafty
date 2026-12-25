import { fetchJson, TtlCache } from '../lib/http.js';
import { SOULSHALE_IMAGE, soulshaleBuildsOf, type SoulshaleBuild } from '../lib/soulshale.js';

const cache = new TtlCache<SoulshaleBuild[]>(10 * 60_000);
const MAX_PAGES = 5;

/** Published Soulshale builds (the fixed tags of its Docker Hub repository), newest first. */
export async function soulshaleBuilds(): Promise<SoulshaleBuild[]> {
  return cache.get('builds', async () => {
    const tags: string[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await fetchJson<{ next: string | null; results: { name: string }[] }>(
        `https://hub.docker.com/v2/repositories/${SOULSHALE_IMAGE}/tags?page_size=100&page=${page}`,
      );
      tags.push(...r.results.map((t) => t.name));
      if (!r.next) break;
    }
    return soulshaleBuildsOf(tags);
  });
}
