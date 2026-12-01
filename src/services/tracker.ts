import { config } from "../config.js";
import { logger } from "../logger.js";
import { db } from "../db.js";
import * as anilist from "./anilist.js";
import * as authsite from "./authsite.js";
import type { Title, UserRecord } from "../types.js";

const log = logger("tracker");
const MAL = "https://api.myanimelist.net/v2";
const KITSU = "https://kitsu.io/api/edge";
const KITSU_JSONAPI = "application/vnd.api+json";

// Token resolution, highest priority first:
//   1. the user's own connected token (per-user, from Settings)
//   2. an env override (ANILIST_TOKEN / MAL_TOKEN / KITSU_TOKEN)  — owner only
//   3. the self-hosted auth site's central token                  — owner only
export async function anilistTokenFor(user?: UserRecord): Promise<string> {
  if (user?.anilistToken) return (await freshUserToken(user, "anilist")) ?? user.anilistToken;
  if (!mayUseSharedTokens(user)) return "";
  return config.anilistToken || (await authsite.getToken("anilist")) || "";
}
export async function malTokenFor(user?: UserRecord): Promise<string> {
  if (user?.malToken) return (await freshUserToken(user, "myanimelist")) ?? user.malToken;
  if (!mayUseSharedTokens(user)) return "";
  return config.malToken || (await authsite.getToken("myanimelist")) || "";
}
export async function kitsuTokenFor(user?: UserRecord): Promise<string> {
  if (user?.kitsuToken) return (await freshUserToken(user, "kitsu")) ?? user.kitsuToken;
  if (!mayUseSharedTokens(user)) return "";
  return config.kitsuToken || (await authsite.getToken("kitsu")) || "";
}

/** The env tokens and the auth site's central token are ONE tracker account
 *  each, so they belong to the instance owner alone. They used to be lent to
 *  every user without a token of their own, which scrobbled everybody's
 *  watching onto that one account; now other users simply don't scrobble
 *  until they connect their own.
 *
 *  "The owner" is the earliest-created role:"owner" account. Normally there is
 *  exactly one — first-run setup creates it and no route can grant the role —
 *  but a db migrated from the old multi-"admin" model can hold several, and
 *  only one of them can be the person whose account these tokens are. With
 *  AUTH_DISABLED there is no login and every request is the "system" stand-in,
 *  so that is the owner. */
function mayUseSharedTokens(user?: UserRecord): boolean {
  if (!user) return false;
  if (user.id === "system") return config.authDisabled;
  const owner = db.users()
    .filter((u) => u.role === "owner" && u.id !== "system")
    .reduce<UserRecord | undefined>((a, u) => (!a || u.createdAt < a.createdAt ? u : a), undefined);
  return owner?.id === user.id;
}

/** Per-user OAuth tokens carry an expiry + refresh token (auth-site machine
 *  flow). Refresh through the auth site shortly before expiry; on any failure
 *  fall back to the stored token (the API call itself will surface a real 401).
 *  Manually-pasted tokens have no expiry recorded and pass straight through. */
async function freshUserToken(user: UserRecord, provider: authsite.Provider): Promise<string | null> {
  // A table rather than a ternary: with three providers the "else" branch
  // silently became wrong for the third.
  const [tok, refresh, expiresAt] =
    provider === "anilist" ? [user.anilistToken, user.anilistRefresh, user.anilistExpiresAt]
    : provider === "kitsu" ? [user.kitsuToken, user.kitsuRefresh, user.kitsuExpiresAt]
    : [user.malToken, user.malRefresh, user.malExpiresAt];
  if (!tok || !refresh || !expiresAt) return tok ?? null;
  const exp = Date.parse(expiresAt);
  if (!Number.isFinite(exp) || Date.now() < exp - 5 * 60_000) return tok;
  try {
    const t = await authsite.oauthRefresh(provider, refresh);
    if (provider === "anilist") {
      user.anilistToken = t.accessToken;
      user.anilistRefresh = t.refreshToken ?? refresh;
      user.anilistExpiresAt = t.expiresAt ?? undefined;
    } else if (provider === "kitsu") {
      user.kitsuToken = t.accessToken;
      user.kitsuRefresh = t.refreshToken ?? refresh;
      user.kitsuExpiresAt = t.expiresAt ?? undefined;
    } else {
      user.malToken = t.accessToken;
      user.malRefresh = t.refreshToken ?? refresh;
      user.malExpiresAt = t.expiresAt ?? undefined;
    }
    await db.save();
    log.info(`refreshed ${provider} token for ${user.username}`);
    return t.accessToken;
  } catch (e) {
    log.warn(`token refresh failed for ${user.username}/${provider}`, String(e));
    return tok; // let the real API call decide
  }
}
export async function anilistConnected(user?: UserRecord): Promise<boolean> {
  return Boolean(await anilistTokenFor(user));
}
export async function malConnected(user?: UserRecord): Promise<boolean> {
  return Boolean(await malTokenFor(user));
}
export async function kitsuConnected(user?: UserRecord): Promise<boolean> {
  return Boolean(await kitsuTokenFor(user));
}

// ---------------------------------------------------------------------------
// AniList
// ---------------------------------------------------------------------------
// Delegates to anilist.gqlAuthed rather than fetching directly. The old local
// fetch bypassed the rate-limit state, the retry policy and the token bucket:
// a 429 here threw a JSON parse error (AniList's 429 body is not JSON), so it
// was reported as a generic failure and never marked the quota as spent.
async function aniGql<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
  return anilist.gqlAuthed<T>(token, query, variables);
}

const LIST_FIELDS = `
  progress
  status
  media { ${anilist.MEDIA_FIELDS} }`; // the same fields toTitle reads: a shorter list cleared isAdult and the airing time on import

/**
 * Merge freshly-fetched AniList metadata into the library IN PLACE — running
 * download jobs hold references to the live Title objects, so replacing them
 * would let a job's later save silently revert this update.
 */
/** Puts an imported title in the importing user's library. "Import from
 *  trackers" used to report a count and add nothing (review finding 41).
 *  Saved by the caller's next db.save (mergeTitle saves each title). */
function intoLibrary(user: UserRecord | undefined, id: number): void {
  if (!user) return;
  user.library ??= [];
  if (!user.library.includes(id)) user.library.push(id);
}

async function mergeTitle(
  media: anilist.AniListMedia,
  opts: { watching?: boolean } = {},
): Promise<number> {
  const title = anilist.toTitle(media);
  const existing = db.getTitle(title.id);
  if (existing) {
    Object.assign(existing, title, {
      addedAt: existing.addedAt,
      episodes: existing.episodes,
      autoDownload: existing.autoDownload,
      autoFromTracker: existing.autoFromTracker,
    });
    if (opts.watching && existing.autoDownload === undefined) {
      existing.autoDownload = true;      // manual off (false) always wins
      existing.autoFromTracker = true;
    }
    await db.save();
  } else {
    await db.upsertTitle({
      ...title,
      autoDownload: opts.watching ? true : undefined,
      autoFromTracker: opts.watching ? true : undefined,
    });
  }
  return title.id;
}

/**
 * Import CURRENT/REPEATING/PLANNING anime from the linked AniList account.
 * Watching entries flag global auto-download; PLANNING entries land on the
 * importing user's watchlist (when a user record is provided). Returns the
 * set of actively-watched ids so the auto-downloader can retire flags for
 * shows that were dropped/completed on AniList.
 */
export async function importAniList(user?: UserRecord): Promise<{ imported: number; watchingIds: number[] }> {
  const token = await anilistTokenFor(user);
  if (!token) throw new Error("AniList not connected");
  const viewer = await aniGql<{ Viewer: { id: number } }>(token, `query { Viewer { id } }`, {});
  const data = await aniGql<{
    MediaListCollection: { lists: { entries: { progress: number; status: string; media: anilist.AniListMedia }[] }[] };
  }>(
    token,
    `query ($userId: Int) {
       MediaListCollection(userId: $userId, type: ANIME, status_in: [CURRENT, PLANNING, REPEATING]) {
         lists { entries { ${LIST_FIELDS} } }
       }
     }`,
    { userId: viewer.Viewer.id },
  );

  let imported = 0;
  const watchingIds: number[] = [];
  const watchlist = new Set(user?.lists?.watchlist ?? []);
  for (const list of data.MediaListCollection.lists) {
    for (const entry of list.entries) {
      const watching = entry.status === "CURRENT" || entry.status === "REPEATING";
      const id = await mergeTitle(entry.media, { watching });
      intoLibrary(user, id);
      if (watching) watchingIds.push(id);
      if (entry.status === "PLANNING" && user) watchlist.add(id);
      imported++;
    }
  }
  if (user) {
    user.lists ??= {};
    user.lists.watchlist = [...watchlist];
    await db.save();
  }
  log.info(`imported ${imported} titles from AniList${user ? ` for ${user.username}` : ""}`);
  return { imported, watchingIds };
}

async function anilistScrobble(token: string, mediaId: number, progress: number, how: "progress" | "watching"): Promise<void> {
  await aniGql(
    token,
    how === "watching"
      ? `mutation ($mediaId: Int, $progress: Int) {
           SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: CURRENT) { id progress }
         }`
      : `mutation ($mediaId: Int, $progress: Int) {
           SaveMediaListEntry(mediaId: $mediaId, progress: $progress) { id progress }
         }`,
    { mediaId, progress },
  );
}

// ---------------------------------------------------------------------------
// MyAnimeList
// ---------------------------------------------------------------------------
export async function importMal(user?: UserRecord): Promise<{ imported: number }> {
  const token = await malTokenFor(user);
  if (!token) throw new Error("MAL not connected");
  const res = await fetch(
    `${MAL}/users/@me/animelist?status=watching&limit=100&fields=list_status`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`MAL ${res.status}`);
  const data = (await res.json()) as { data: { node: { id: number; title: string } }[] };

  // MAL doesn't give AniList ids; resolve each via an AniList search by title.
  let imported = 0;
  // Debt mode (see anilist.asDebt): past an invited user's burst every
  // remaining search used to fail instantly and be swallowed below, so the
  // import silently stopped a third of the way through the list.
  await anilist.asDebt(async () => {
    for (const item of data.data.slice(0, 60)) {
      try {
        const [match] = await anilist.searchAnime(item.node.title);
        if (!match) continue;
        intoLibrary(user, await mergeTitle(match, { watching: true }));
        imported++;
      } catch (e) {
        log.warn("mal import item", item.node.title, String(e));
      }
    }
  });
  if (user) await db.save(); // the library additions after the last title's own save
  log.info(`imported ${imported} titles from MAL${user ? ` for ${user.username}` : ""}`);
  return { imported };
}

async function malScrobble(token: string, malId: number, episode: number, how: "progress" | "watching"): Promise<void> {
  const body = new URLSearchParams({ num_watched_episodes: String(episode) });
  if (how === "watching") body.set("status", "watching");
  await fetch(`${MAL}/anime/${malId}/my_list_status`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
}

// ---------------------------------------------------------------------------
// Unified per-user operations
// ---------------------------------------------------------------------------
/**
 * What a watched episode may change on a tracker entry already in this state:
 * a completed show being rewatched stays completed (review finding 40), a
 * rewatch keeps its status, anything else becomes "watching". Unknown (the
 * read failed, or no entry yet) counts as not completed.
 */
export function scrobbleAction(current: TrackStatus | null | undefined): "skip" | "progress" | "watching" {
  if (current === "completed") return "skip";
  if (current === "rewatching") return "progress";
  return "watching";
}

export async function scrobble(title: Title, episode: number, user?: UserRecord): Promise<void> {
  const jobs: Promise<void>[] = [];
  const [aniToken, malToken] = await Promise.all([anilistTokenFor(user), malTokenFor(user)]);
  if (!aniToken && !(malToken && title.malId)) return;
  const now = await getTracking(title, user);
  const ani = scrobbleAction(now.anilist?.status);
  if (aniToken && ani !== "skip") {
    jobs.push(anilistScrobble(aniToken, title.id, episode, ani).catch((e) => log.warn("anilist scrobble", String(e))));
  }
  const mal = scrobbleAction(now.mal?.status);
  if (malToken && title.malId && mal !== "skip") {
    jobs.push(malScrobble(malToken, title.malId, episode, mal).catch((e) => log.warn("mal scrobble", String(e))));
  }
  await Promise.allSettled(jobs);
}

// --- Per-title tracking (status / progress / score), synced both ways -------
export type TrackStatus = "watching" | "completed" | "planning" | "paused" | "dropped" | "rewatching";
export const TRACK_STATUSES: TrackStatus[] = ["watching", "completed", "planning", "paused", "dropped", "rewatching"];
export function isTrackStatus(s: string): s is TrackStatus {
  return (TRACK_STATUSES as string[]).includes(s);
}
const TO_ANILIST: Record<TrackStatus, string> = {
  watching: "CURRENT", completed: "COMPLETED", planning: "PLANNING", paused: "PAUSED", dropped: "DROPPED", rewatching: "REPEATING",
};
const FROM_ANILIST: Record<string, TrackStatus> = {
  CURRENT: "watching", COMPLETED: "completed", PLANNING: "planning", PAUSED: "paused", DROPPED: "dropped", REPEATING: "rewatching",
};
const TO_MAL: Record<TrackStatus, string> = {
  watching: "watching", completed: "completed", planning: "plan_to_watch", paused: "on_hold", dropped: "dropped", rewatching: "watching",
};
const FROM_MAL: Record<string, TrackStatus> = {
  watching: "watching", completed: "completed", plan_to_watch: "planning", on_hold: "paused", dropped: "dropped",
};

// Kitsu's own vocabulary. "rewatching" is not a status there — it is the
// `reconsuming` boolean on top of `current`, the same shape MAL uses for
// is_rewatching.
const TO_KITSU: Record<TrackStatus, string> = {
  watching: "current", completed: "completed", planning: "planned",
  paused: "on_hold", dropped: "dropped", rewatching: "current",
};
const FROM_KITSU: Record<string, TrackStatus> = {
  current: "watching", completed: "completed", planned: "planning",
  on_hold: "paused", dropped: "dropped",
};

/**
 * Kitsu's id for a title, resolved from the MAL id and then cached on the
 * Title.
 *
 * AniList returns no Kitsu id, so unlike malId there is no free source. Kitsu
 * publishes its own cross-service mappings unauthenticated, which means this
 * costs nothing against AniList's quota — the point that matters, since the
 * whole reason a third tracker is useful is to keep working when AniList is
 * rate-limited.
 */
export async function kitsuIdFor(title: Title): Promise<number | null> {
  if (title.kitsuId) return title.kitsuId;
  if (!title.malId) return null;
  try {
    const url =
      `${KITSU}/mappings?filter%5BexternalSite%5D=myanimelist/anime` +
      `&filter%5BexternalId%5D=${title.malId}&include=item`;
    const res = await fetch(url, { headers: { accept: KITSU_JSONAPI }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Kitsu ${res.status}`);
    const j = (await res.json()) as {
      data?: { relationships?: { item?: { data?: { id?: string; type?: string } } } }[];
    };
    const item = j.data?.[0]?.relationships?.item?.data;
    if (!item?.id || item.type !== "anime") return null;
    const id = Number(item.id);
    if (!Number.isFinite(id)) return null;
    title.kitsuId = id;
    await db.upsertTitle(title);
    return id;
  } catch (e) {
    log.warn("kitsuIdFor", title.romaji, String(e));
    return null;
  }
}

/** The caller's own Kitsu user id — needed to scope a library-entry lookup. */
async function kitsuUserId(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${KITSU}/users?filter%5Bself%5D=true`, {
      headers: { accept: KITSU_JSONAPI, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Kitsu ${res.status}`);
    const j = (await res.json()) as { data?: { id?: string }[] };
    return j.data?.[0]?.id ?? null;
  } catch (e) {
    log.warn("kitsuUserId", String(e));
    return null;
  }
}

export interface TrackEntry { status: TrackStatus | null; progress: number; score: number; total: number | null; }
// key present+null = connected but failed; absent = not connected
export interface Tracking { anilist?: TrackEntry | null; mal?: TrackEntry | null; kitsu?: TrackEntry | null }

/** Read MY current list entry (status/progress/score) for a title from each connected tracker. */
export async function getTracking(title: Title, user?: UserRecord): Promise<Tracking> {
  const out: Tracking = {};
  const [aniToken, malToken, kitsuToken] = await Promise.all([
    anilistTokenFor(user), malTokenFor(user), kitsuTokenFor(user),
  ]);

  if (aniToken) {
    try {
      const d = await aniGql<{ Media: { episodes: number | null; mediaListEntry: { status: string; progress: number; score: number } | null } | null }>(
        aniToken,
        `query ($id: Int) { Media(id: $id, type: ANIME) { episodes mediaListEntry { status progress score(format: POINT_10) } } }`,
        { id: title.id },
      );
      const e = d.Media?.mediaListEntry;
      out.anilist = {
        status: e ? FROM_ANILIST[e.status] ?? null : null,
        progress: e?.progress ?? 0,
        score: e?.score ?? 0,
        total: d.Media?.episodes ?? null,
      };
    } catch (e) { log.warn("anilist getTracking", String(e)); out.anilist = null; }
  }

  if (malToken && title.malId) {
    try {
      const res = await fetch(`${MAL}/anime/${title.malId}?fields=num_episodes,my_list_status`, {
        headers: { Authorization: `Bearer ${malToken}` },
      });
      if (!res.ok) throw new Error(`MAL ${res.status}`);
      const j = (await res.json()) as { num_episodes?: number; my_list_status?: { status: string; num_episodes_watched: number; score: number } };
      const s = j.my_list_status;
      out.mal = {
        status: s ? FROM_MAL[s.status] ?? null : null,
        progress: s?.num_episodes_watched ?? 0,
        score: s?.score ?? 0,
        total: j.num_episodes ?? null,
      };
    } catch (e) { log.warn("mal getTracking", String(e)); out.mal = null; }
  }

  if (kitsuToken) {
    try {
      const [kid, uid] = await Promise.all([kitsuIdFor(title), kitsuUserId(kitsuToken)]);
      if (!kid || !uid) throw new Error("no kitsu id for this title");
      const url =
        `${KITSU}/library-entries?filter%5BuserId%5D=${uid}&filter%5BanimeId%5D=${kid}` +
        `&include=anime&fields%5Banime%5D=episodeCount`;
      const res = await fetch(url, {
        headers: { accept: KITSU_JSONAPI, authorization: `Bearer ${kitsuToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Kitsu ${res.status}`);
      const j = (await res.json()) as {
        data?: { attributes?: { status?: string; progress?: number; ratingTwenty?: number | null; reconsuming?: boolean } }[];
        included?: { type?: string; attributes?: { episodeCount?: number | null } }[];
      };
      const a = j.data?.[0]?.attributes;
      const total = j.included?.find((i) => i.type === "anime")?.attributes?.episodeCount ?? null;
      out.kitsu = {
        // reconsuming turns Kitsu's "current" back into our "rewatching",
        // the only status the two vocabularies disagree on.
        status: a?.status
          ? (a.reconsuming && a.status === "current" ? "rewatching" : FROM_KITSU[a.status] ?? null)
          : null,
        progress: a?.progress ?? 0,
        // ratingTwenty is a 2..20 scale; ours is 0..10.
        score: a?.ratingTwenty ? a.ratingTwenty / 2 : 0,
        total,
      };
    } catch (e) { log.warn("kitsu getTracking", String(e)); out.kitsu = null; }
  }
  return out;
}

/** Push a status/progress/score change to every connected tracker. */
export async function setTracking(
  title: Title,
  user: UserRecord | undefined,
  patch: { status?: TrackStatus; progress?: number; score?: number },
): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  const [aniToken, malToken, kitsuToken] = await Promise.all([
    anilistTokenFor(user), malTokenFor(user), kitsuTokenFor(user),
  ]);

  if (aniToken) {
    const decls = ["$mediaId: Int"], fields = ["mediaId: $mediaId"];
    const vars: Record<string, unknown> = { mediaId: title.id };
    if (patch.status) { decls.push("$status: MediaListStatus"); fields.push("status: $status"); vars.status = TO_ANILIST[patch.status]; }
    if (patch.progress != null) { decls.push("$progress: Int"); fields.push("progress: $progress"); vars.progress = Math.max(0, Math.floor(patch.progress)); }
    if (patch.score != null) { decls.push("$scoreRaw: Int"); fields.push("scoreRaw: $scoreRaw"); vars.scoreRaw = Math.max(0, Math.min(100, Math.round(patch.score * 10))); }
    const q = `mutation (${decls.join(", ")}) { SaveMediaListEntry(${fields.join(", ")}) { id } }`;
    jobs.push(aniGql(aniToken, q, vars).catch((e) => log.warn("anilist setTracking", String(e))));
  }

  if (malToken && title.malId) {
    const body = new URLSearchParams();
    if (patch.status) { body.set("status", TO_MAL[patch.status]); if (patch.status === "rewatching") body.set("is_rewatching", "true"); }
    if (patch.progress != null) body.set("num_watched_episodes", String(Math.max(0, Math.floor(patch.progress))));
    if (patch.score != null) body.set("score", String(Math.max(0, Math.min(10, Math.round(patch.score)))));
    jobs.push(
      fetch(`${MAL}/anime/${title.malId}/my_list_status`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${malToken}`, "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      }).then((r) => { if (!r.ok) throw new Error(`MAL ${r.status}`); }).catch((e) => log.warn("mal setTracking", String(e))),
    );
  }

  if (kitsuToken) jobs.push(kitsuSetTracking(title, kitsuToken, patch).catch((e) => log.warn("kitsu setTracking", String(e))));

  await Promise.allSettled(jobs);
}

/**
 * Kitsu writes are JSON:API, so a change is either a PATCH of an existing
 * library entry or a POST creating one — there is no upsert. Both need the
 * entry id, so the lookup comes first.
 */
async function kitsuSetTracking(
  title: Title,
  token: string,
  patch: { status?: TrackStatus; progress?: number; score?: number },
): Promise<void> {
  const [kid, uid] = await Promise.all([kitsuIdFor(title), kitsuUserId(token)]);
  if (!kid || !uid) throw new Error("no kitsu id for this title");

  const attrs: Record<string, unknown> = {};
  if (patch.status) {
    attrs.status = TO_KITSU[patch.status];
    // Kitsu has no "rewatching" status — it is `current` plus this flag. Set
    // it explicitly either way, or a title stays flagged as a rewatch after
    // being moved back to plain watching.
    attrs.reconsuming = patch.status === "rewatching";
  }
  if (patch.progress != null) attrs.progress = Math.max(0, Math.floor(patch.progress));
  if (patch.score != null) {
    // 0..10 -> ratingTwenty 2..20. Zero means "no rating", which Kitsu wants
    // as null rather than 0.
    const twenty = Math.round(Math.max(0, Math.min(10, patch.score)) * 2);
    attrs.ratingTwenty = twenty > 0 ? Math.max(2, twenty) : null;
  }
  if (!Object.keys(attrs).length) return;

  const headers = {
    accept: KITSU_JSONAPI,
    "content-type": KITSU_JSONAPI,
    authorization: `Bearer ${token}`,
  };
  const findUrl = `${KITSU}/library-entries?filter%5BuserId%5D=${uid}&filter%5BanimeId%5D=${kid}`;
  const found = await fetch(findUrl, { headers, signal: AbortSignal.timeout(10_000) });
  if (!found.ok) throw new Error(`Kitsu ${found.status}`);
  const existing = ((await found.json()) as { data?: { id?: string }[] }).data?.[0]?.id ?? null;

  const res = existing
    ? await fetch(`${KITSU}/library-entries/${existing}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ data: { id: existing, type: "libraryEntries", attributes: attrs } }),
        signal: AbortSignal.timeout(10_000),
      })
    : await fetch(`${KITSU}/library-entries`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          data: {
            type: "libraryEntries",
            // A new entry must say what it is about and whose it is.
            attributes: { status: "current", ...attrs },
            relationships: {
              user: { data: { id: uid, type: "users" } },
              anime: { data: { id: String(kid), type: "anime" } },
            },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
  if (!res.ok) throw new Error(`Kitsu ${res.status}`);
}

export async function importAll(user?: UserRecord): Promise<{ anilist: number; mal: number }> {
  let a = 0;
  let m = 0;
  if (await anilistConnected(user)) a = (await importAniList(user).catch(() => ({ imported: 0 }))).imported;
  if (await malConnected(user)) m = (await importMal(user).catch(() => ({ imported: 0 }))).imported;
  return { anilist: a, mal: m };
}

/** Every user with an AniList connection (for the auto-downloader's sync).
 *  Must mirror anilistTokenFor()'s resolution order — the owner linked through
 *  the auth site (or a server-wide env token) has NO u.anilistToken, and gating
 *  on that raw field silently excluded them from the sync, so their Watching
 *  list never auto-downloaded. The shared token is the owner's only. */
export async function usersWithAniList(): Promise<UserRecord[]> {
  const shared = Boolean(config.anilistToken) || Boolean(await authsite.getToken("anilist"));
  return db.users().filter((u) =>
    u.id !== "system" && (Boolean(u.anilistToken) || (shared && mayUseSharedTokens(u))));
}
