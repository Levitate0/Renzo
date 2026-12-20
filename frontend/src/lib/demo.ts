"use client";

import type {
  AutodlStatus,
  CardItem,
  DeviceSession,
  EpisodeInfo,
  FolderInfo,
  Health,
  HistoryItem,
  InvitePublic,
  Job,
  ProviderOption,
  PublicUser,
  SeasonRef,
  SmtpPublic,
  TitleDetail,
  Tracking,
  UpdateItem,
} from "@/lib/types";

/**
 * Tour demo mode — Shiori's lib/demo/demo-mode.ts + demo-fixtures.ts, for
 * Renzo. While the walkthrough runs, every api() call is answered from
 * made-up example titles, users and downloads, and writes are dropped, so the
 * tour opens each page without showing anyone's real library and nothing a
 * click does reaches the server. Hub twin: feature-renzo .../demo/.
 */

/** Set while a tour is running (the walkthrough keeps its step here). */
export const TOUR_STATE_KEY = "renzo:tour";
export const DEMO_MODE_EVENT = "renzo:demo-mode";

// A page load in the middle of a tour starts in demo mode straight away, so
// no real data is fetched before the walkthrough resumes.
let active = (() => {
  try { return typeof window !== "undefined" && sessionStorage.getItem(TOUR_STATE_KEY) !== null; } catch { return false; }
})();

export function isDemoMode(): boolean {
  return active;
}

export function setDemoMode(on: boolean): void {
  if (active === on) return;
  active = on;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(DEMO_MODE_EVENT, { detail: on }));
}

/** The placeholder answer for an api() call; `{ value }` so a dropped write (null) differs from "not handled". */
export function demoResponse(path: string, opts: RequestInit): { value: unknown } | undefined {
  if (!active) return undefined;
  if ((opts.method ?? "GET").toUpperCase() !== "GET") return { value: null };
  const [p = "", q = ""] = path.split("?");
  return { value: demoGet(p, new URLSearchParams(q)) };
}

// --- placeholder images -------------------------------------------------------

function hue(text: string): number {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/** A gradient with a label, as a data: URL — stands in for every poster and thumbnail. */
export function demoImage(label: string, sub = "Placeholder", w = 300, h = 450): string {
  const a = hue(label);
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const body =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${a},45%,32%)"/><stop offset="1" stop-color="hsl(${(a + 50) % 360},50%,14%)"/>` +
    `</linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>` +
    `<text x="50%" y="48%" fill="#fff" fill-opacity=".9" font-family="sans-serif" font-size="${Math.round(Math.min(w, h) / 9)}" font-weight="600" text-anchor="middle">${esc(label)}</text>` +
    `<text x="50%" y="58%" fill="#fff" fill-opacity=".55" font-family="sans-serif" font-size="${Math.round(Math.min(w, h) / 16)}" text-anchor="middle">${esc(sub)}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(body)}`;
}

// --- placeholder data -----------------------------------------------------------

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
/** Ids far above AniList's, so nothing here can match a real title. */
const ID0 = 990_000_000;

interface DemoShow {
  n: number;
  letter: string;
  episodes: number;
  watched: number;
  downloaded: number;
  airing: boolean;
  genres: string[];
  year: number;
  movie?: boolean;
}

const SHOWS: DemoShow[] = [
  { n: 1, letter: "A", episodes: 12, watched: 4, downloaded: 8, airing: true, genres: ["Action", "Fantasy"], year: 2026 },
  { n: 2, letter: "B", episodes: 24, watched: 24, downloaded: 24, airing: false, genres: ["Romance", "Drama"], year: 2025 },
  { n: 3, letter: "C", episodes: 13, watched: 9, downloaded: 13, airing: true, genres: ["Comedy", "Slice of Life"], year: 2026 },
  { n: 4, letter: "D", episodes: 1, watched: 0, downloaded: 1, airing: false, genres: ["Adventure"], year: 2024, movie: true },
  { n: 5, letter: "E", episodes: 25, watched: 2, downloaded: 6, airing: false, genres: ["Sci-Fi", "Mystery"], year: 2023 },
  { n: 6, letter: "F", episodes: 11, watched: 11, downloaded: 0, airing: false, genres: ["Sports"], year: 2022 },
  { n: 7, letter: "G", episodes: 10, watched: 0, downloaded: 0, airing: true, genres: ["Fantasy", "Comedy"], year: 2026 },
  { n: 8, letter: "H", episodes: 26, watched: 13, downloaded: 13, airing: false, genres: ["Drama", "Music"], year: 2021 },
];

const at = <T,>(list: readonly T[], i: number): T => list[((i % list.length) + list.length) % list.length]!;
const titleOf = (s: DemoShow) => (s.movie ? `Example Movie ${s.letter}` : `Example Show ${s.letter}`);
const poster = (s: DemoShow) => demoImage(s.movie ? `Movie ${s.letter}` : `Show ${s.letter}`);
/** True for an id that only exists in the tour's placeholder data. */
export const isDemoId = (v: unknown): boolean => typeof v === "number" && v >= ID0 && v < ID0 + 1000;
const showById = (id: number) => SHOWS.find((s) => ID0 + s.n === id) ?? at(SHOWS, 0);

function card(s: DemoShow, extra: Partial<CardItem> = {}): CardItem {
  return {
    id: ID0 + s.n,
    type: s.movie ? "movie" : "series",
    title: titleOf(s),
    year: s.year,
    poster: poster(s),
    genres: s.genres,
    content: [],
    inLibrary: true,
    lists: s.n % 3 === 0 ? ["watchlist", "favorites"] : ["watchlist"],
    folder: s.n % 4 === 0 ? "Weekend" : "Anime",
    downloaded: s.downloaded,
    upNext: s.watched < s.episodes ? s.watched + 1 : null,
    seasonCount: s.n === 1 ? 2 : 1,
    ...extra,
  };
}

const discover = (offset: number): CardItem[] =>
  Array.from({ length: 12 }, (_, i) => {
    const s = at(SHOWS, i + offset);
    const k = i + offset * 12;
    return i < 4
      ? card(s, { inLibrary: i % 2 === 0 })
      : {
          id: ID0 + 100 + k,
          type: "series" as const,
          title: `Example Discovery ${String.fromCharCode(65 + (k % 26))}${k}`,
          year: 2026,
          poster: demoImage(`Discovery ${String.fromCharCode(65 + (k % 26))}`),
          genres: s.genres,
          content: [],
          inLibrary: false,
        };
  });

function seasons(s: DemoShow): SeasonRef[] {
  if (s.n !== 1) return [];
  return [1, 2].map((num) => ({
    id: ID0 + (num === 1 ? 1 : 50),
    title: num === 1 ? titleOf(s) : `${titleOf(s)} Season 2`,
    year: s.year + num - 1,
    format: "TV",
    episodes: 12,
    poster: num === 1 ? poster(s) : demoImage("Show A · S2"),
    relation: num === 1 ? "SOURCE" : "SEQUEL",
    status: num === 1 ? "RELEASING" : "NOT_YET_RELEASED",
    num,
    part: null,
    kind: "season" as const,
  }));
}

function episodes(s: DemoShow): EpisodeInfo[] {
  const aired = s.airing ? s.episodes - 2 : s.episodes;
  return Array.from({ length: s.episodes }, (_, i) => {
    const n = i + 1;
    const has = n <= s.downloaded;
    return {
      number: n,
      status: has ? "downloaded" : n === s.downloaded + 1 && n <= aired ? "downloading" : "wanted",
      hasFile: has,
      progress: n === s.downloaded + 1 ? 0.4 : has ? 1 : 0,
      aired: n <= aired,
      thumbnail: demoImage(`Episode ${n}`, titleOf(s), 320, 180),
      epTitle: `Episode ${n}`,
      airDate: ago((s.episodes - n) * 7 - (s.airing ? 14 : -30)).slice(0, 10),
    };
  });
}

function detail(id: number): TitleDetail {
  const s = id === ID0 + 50 ? { ...at(SHOWS, 0), n: 50, watched: 0, downloaded: 0 } : showById(id);
  const base = showById(id);
  return {
    id,
    type: base.movie ? "movie" : "series",
    format: base.movie ? "MOVIE" : "TV",
    romaji: titleOf(base) + (s.n === 50 ? " Season 2" : ""),
    english: titleOf(base) + (s.n === 50 ? " Season 2" : ""),
    synonyms: [],
    year: base.year,
    episodeCount: base.episodes,
    description: `A placeholder description for ${titleOf(base)}. Your own titles show their real synopsis, genres and episodes here.`,
    genres: base.genres,
    content: [],
    isAdult: false,
    poster: poster(base),
    banner: demoImage(titleOf(base), "Placeholder banner", 1200, 300),
    airingStatus: base.airing ? "RELEASING" : "FINISHED",
    nextAiringEpisode: base.airing ? base.episodes - 1 : undefined,
    seriesKey: base.n === 1 ? ID0 + 1 : null,
    autoDownload: base.airing,
    episodesTotal: base.episodes,
    airedEpisodes: base.airing ? base.episodes - 2 : base.episodes,
    episodeList: episodes(s),
    resumePoint: s.watched < s.episodes ? { episode: s.watched + 1, positionMs: 512_000, durationMs: 1_420_000, updatedAt: ago(1) } : undefined,
    seasons: seasons(base),
    seasonNum: s.n === 50 ? 2 : 1,
    seasonPart: null,
    seasonKind: "season",
    seasonFormat: "TV",
    nextUp: null,
    duration: 24,
    watchedThrough: s.watched,
    lists: ["watchlist"],
    inLibrary: true,
    folder: "Anime",
    folders: ["Anime", "Weekend"],
    provider: "Example Group",
  };
}

const updates = (): UpdateItem[] =>
  SHOWS.filter((s) => !s.movie).map((s, i) => ({
    kind: i === 6 ? ("season" as const) : ("episode" as const),
    id: ID0 + s.n,
    type: "series",
    title: titleOf(s),
    poster: poster(s),
    ep: s.downloaded || 1,
    latest: s.episodes,
    releasing: s.airing,
    upcoming: i === 2,
    year: s.year,
    season: 1,
    seasonPart: null,
  }));

const history = (): HistoryItem[] =>
  SHOWS.filter((s) => s.watched > 0).map((s, i) => ({ ...card(s), id: ID0 + s.n, ep: s.watched, at: ago(i * 1.3) }));

const jobs = (): Job[] =>
  SHOWS.slice(0, 5).flatMap((s, i) =>
    [0, 1].map((k) => ({
      id: `demo-job-${i}-${k}`,
      titleId: ID0 + s.n,
      episode: s.downloaded + k + 1,
      status: (i === 0 && k === 0 ? "downloading" : i === 1 ? "queued" : i === 2 ? "searching" : i === 4 ? "failed" : "downloaded") as Job["status"],
      progress: i === 0 && k === 0 ? 0.62 : i === 3 ? 1 : 0,
      message: i === 4 ? "No release found yet" : undefined,
      title: titleOf(s),
      mine: true,
    })),
  );

const user = (id: string, username: string, role: PublicUser["role"], rd: boolean): PublicUser => ({
  id, username, role, email: null,
  realDebridConnected: rd, allDebridConnected: false, debrid: rd ? "realdebrid" : null,
  jimakuConnected: false, anilistConnected: rd, kitsuConnected: false, malConnected: false,
  theme: null, downloadsDenied: false, addDefaults: null, autoStatus: true, ccLang: "en",
  avatarBase64: null, avatarContentType: null,
});

/** Who the tour runs as, so the Users page lists the viewer first. */
let viewer: PublicUser | null = null;
export function setDemoViewer(u: PublicUser | null): void {
  viewer = u;
}

const folders = (): FolderInfo[] => [
  { name: "Anime", count: 6, default: true },
  { name: "Weekend", count: 2, default: false },
];

function demoGet(path: string, q: URLSearchParams): unknown {
  switch (path) {
    case "/discover/trending": return discover(0);
    case "/discover/recommended": return discover(3);
    case "/discover/new-season": return discover(5);
    case "/discover/search": return discover(1).map((c, i) => ({ ...c, title: `Example result ${i + 1} for “${q.get("q") ?? ""}”` }));
    case "/library": {
      const list = q.get("list");
      const folder = q.get("folder");
      return SHOWS.map((s) => card(s)).filter((c) => (!list || c.lists?.includes(list)) && (!folder || c.folder === folder));
    }
    case "/lists": return { watchlist: 8, favorites: 2 };
    case "/folders": return folders();
    case "/updates": return updates();
    case "/history": return history();
    case "/jobs": return jobs();
    case "/health": return { ok: true, realdebrid: "premium", alldebrid: "not-connected", debrid: "realdebrid", jellyfin: "", trackers: { anilist: true, mal: false, kitsu: false }, authsite: { enabled: false, url: null } } satisfies Health;
    case "/autodl/status": return { enabled: true, intervalMin: 30, maxPerTick: 10, running: false, lastRun: ago(0.02), lastQueued: 2, trackedTitles: 3, scope: "you", canRun: true, checks: [] } satisfies AutodlStatus;
    case "/users": return [viewer ?? user("demo-me", "you", "owner", true), user("demo-2", "example-manager", "manager", true), user("demo-3", "example-viewer", "user", false)];
    case "/invites": return [{ token: "demo-invite", role: "user", email: null, username: "invited-friend", expiresAt: ago(-6), url: "https://anime.example.com/?invite=example" }] satisfies InvitePublic[];
    case "/smtp": return { host: "smtp.example.com", port: 587, secure: false, user: "renzo@example.com", from: "Renzo <renzo@example.com>", hasPassword: true } satisfies SmtpPublic;
    case "/account/sessions": return [
      { id: "demo-s1", deviceName: "This browser", tv: false, createdAt: ago(10), lastSeenAt: ago(0), current: true },
      { id: "demo-s2", deviceName: "Example phone", tv: false, createdAt: ago(30), lastSeenAt: ago(1), current: false },
      { id: "demo-s3", deviceName: "Living-room TV", tv: true, createdAt: ago(40), lastSeenAt: ago(3), current: false },
    ] satisfies DeviceSession[];
  }
  const m = /^\/titles\/(\d+)(?:\/(\w+))?/.exec(path);
  if (m) {
    const id = Number(m[1]);
    switch (m[2]) {
      case undefined: return detail(id);
      case "providers": return [{ group: "Example Group", count: 12, resolutions: [1080, 720] }, { group: "Sample Subs", count: 8, resolutions: [1080] }] satisfies ProviderOption[];
      case "tracking": return { anilist: { status: "watching", progress: showById(id).watched, score: 8, total: showById(id).episodes } } satisfies Tracking;
      case "resume": return {};
      default: return null;
    }
  }
  if (path.startsWith("/library/")) return card(at(SHOWS, 0));
  return null;
}

/** Search results for the tour (lib/search.ts never leaves the page in demo mode). */
export function demoSearch(q: string): CardItem[] {
  return demoGet("/discover/search", new URLSearchParams({ q })) as CardItem[];
}
