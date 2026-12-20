// Search from the browser. AniList allows 30 requests a minute PER IP, and the
// server's IP is shared by every user plus its own background work, so typing
// used to fail with "AniList is rate-limiting". The browser now sends the same
// query itself (its own quota) and the server only ranks and groups the page
// it posts back (GET /discover/search-query, POST /discover/search-results).
// Anything going wrong on the direct path falls back to the server search.
import { api } from "@/lib/api";
import { demoSearch, isDemoMode } from "@/lib/demo";
import type { CardItem } from "@/lib/types";

interface QuerySpec { endpoint: string; query: string; variables: Record<string, unknown> }
const specs = new Map<string, Promise<QuerySpec>>();

function spec(type: string): Promise<QuerySpec> {
  let p = specs.get(type);
  if (!p) {
    p = api<QuerySpec>(`/discover/search-query?type=${encodeURIComponent(type)}`);
    p.catch(() => specs.delete(type)); // retry next time instead of caching a failure
    specs.set(type, p);
  }
  return p;
}

async function anilistPage(q: string, type: string): Promise<Record<string, unknown>[]> {
  const { endpoint, query, variables } = await spec(type);
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables: { ...variables, search: q } }),
  });
  if (!res.ok) throw new Error(`AniList ${res.status}`);
  const json = (await res.json()) as { data?: { Page?: { media?: Record<string, unknown>[] } } };
  const media = json.data?.Page?.media;
  if (!Array.isArray(media)) throw new Error("AniList: no results page");
  // Only what ranking and the cards use, so the post stays small.
  return media.map(({ description: _d, bannerImage: _b, nextAiringEpisode: _n, ...m }) => m);
}

export async function searchCards(q: string, type: string): Promise<CardItem[]> {
  if (isDemoMode()) return demoSearch(q);
  let media: Record<string, unknown>[];
  try {
    media = await anilistPage(q, type);
  } catch {
    // Blocked, offline or rate-limited on this device: the server searches instead.
    return api<CardItem[]>(`/discover/search?q=${encodeURIComponent(q)}&type=${type}`);
  }
  return api<CardItem[]>("/discover/search-results", {
    method: "POST",
    body: JSON.stringify({ q, type, media }),
  });
}
