import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { db } from "../db.js";
import type { Title, EpisodeRecord, DownloadJob, DownloadStatus, TorrentResult, UserRecord } from "../types.js";
import * as anilist from "./anilist.js";
import * as torrents from "./torrents.js";
import * as rd from "./realdebrid.js";
import * as debrid from "./debrid.js";
import type { DebridApi } from "./debrid.js";
import * as library from "./library.js";
import * as captions from "./captions.js";
import * as jellyfin from "./jellyfin.js";

const log = logger("downloader");

// ---------------------------------------------------------------------------
// Title / episode helpers
// ---------------------------------------------------------------------------
export async function getOrCreateTitle(anilistId: number): Promise<Title> {
  const existing = db.getTitle(anilistId);
  if (existing) return existing;
  const media = await anilist.getById(anilistId).catch((e) => {
    if (String(e).includes("anilist_unavailable")) throw new Error("AniList is rate-limiting right now — try again in a moment");
    throw e;
  });
  if (!media) throw new Error(`AniList id ${anilistId} not found`);
  return db.upsertTitle(anilist.toTitle(media));
}

/** Highest episode number anything will create per-user state for. Long
 *  runners (Sazae-san, Doraemon) sit in the low thousands; without a ceiling
 *  every distinct ?ep= on a real title was a new persisted EpisodeRecord. */
export const MAX_EPISODE = 5000;
export function validEpisode(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_EPISODE;
}

// MAX_EPISODE is the same for every title, so a 12-episode show still accepted
// 5000 distinct episode numbers. Once the title's own length is known the
// ceiling is that, plus slack for releases that run ahead of AniList (a final
// episode posted before AniList bumps the count, a bonus episode 13). A title
// whose length is unknown (an open-ended long runner) keeps MAX_EPISODE.
const EPISODE_SLACK = 10;
export function episodeInRange(t: Title, n: number): boolean {
  if (!validEpisode(n)) return false;
  const known = Math.max(t.episodeCount ?? 0, t.nextAiringEpisode ?? 0);
  return known > 0 ? n <= known + EPISODE_SLACK : true;
}

// A hard backstop on persisted per-user episode rows. Every row is written to
// db.json on every save, and the per-title ceiling above still allows ~N+10
// rows for each of the thousands of real AniList titles a user can name. Past
// the cap the stalest rows that hold nothing (no file, no job) make room; a
// cap made only of real downloads refuses new rows instead.
const MAX_USER_EPS = 20_000;
function makeRoomForEp(user: UserRecord): void {
  const eps = user.eps!;
  const keys = Object.keys(eps);
  if (keys.length < MAX_USER_EPS) return;
  const idle = keys
    .filter((k) => !eps[k].filePath && (eps[k].status === "wanted" || eps[k].status === "failed"))
    .sort((a, b) => eps[a].updatedAt.localeCompare(eps[b].updatedAt));
  const drop = idle.slice(0, keys.length - MAX_USER_EPS + 1 + 100); // free a little headroom at once
  for (const k of drop) delete eps[k];
  if (Object.keys(eps).length >= MAX_USER_EPS) throw new Error("Too many episodes tracked on this account");
}

// Download state is isolated PER USER (UserRecord.eps), keyed "titleId:ep".
// Title objects only hold shared AniList metadata.
function epKey(titleId: number, num: number): string {
  return `${titleId}:${num}`;
}
function getUserEp(user: UserRecord, titleId: number, num: number): EpisodeRecord {
  user.eps ??= {};
  const k = epKey(titleId, num);
  let ep = user.eps[k];
  if (!ep) {
    makeRoomForEp(user);
    ep = { number: num, status: "wanted", updatedAt: new Date().toISOString() };
    user.eps[k] = ep;
  }
  return ep;
}
/** Persist a record built off-book (see resolveStreamNow), unless a parallel
 *  request stored one first — that one wins, it may carry more. */
function adoptUserEp(user: UserRecord, titleId: number, ep: EpisodeRecord): EpisodeRecord {
  user.eps ??= {};
  const k = epKey(titleId, ep.number);
  if (user.eps[k]) return user.eps[k];
  makeRoomForEp(user);
  user.eps[k] = ep;
  return ep;
}
export function peekUserEp(user: UserRecord, titleId: number, num: number): EpisodeRecord | undefined {
  return user.eps?.[epKey(titleId, num)];
}

/** Another account's downloaded copy of (title, episode) whose file exists on
 *  disk — the household-dedupe source for resolveStream and previews. */
export async function sharedCopy(
  titleId: number, episode: number, excludeUserId: string,
): Promise<{ owner: UserRecord; ownerEp: EpisodeRecord } | null> {
  for (const owner of db.users()) {
    if (owner.id === excludeUserId) continue;
    const ownerEp = peekUserEp(owner, titleId, episode);
    if (ownerEp?.status === "downloaded" && ownerEp.filePath
        && (await library.exists(library.userAbs(owner.id, ownerEp.filePath)))) {
      return { owner, ownerEp };
    }
  }
  return null;
}

// Household-copy URLs and subtitle ids name only the EPISODE, never the owning
// account: they used to be /sharedfiles/<ownerId>/<folder>/… and
// base64("lshare::<ownerId>::<path>"), which handed every account the other
// accounts' user ids and private folder names. The server re-runs sharedCopy()
// on each request, so the URL needs nothing else.
export const SHARED_EP_PREFIX = "/sharedfiles/ep/";
export function sharedFileUrl(titleId: number, episode: number, filePath: string): string {
  const name = filePath.split("/").pop() ?? "video";
  return `${SHARED_EP_PREFIX}${titleId}/${episode}/${encodeURIComponent(name)}`;
}
function sharedSubId(titleId: number, episode: number, ownerEp: EpisodeRecord, file: string): string {
  const relBase = ownerEp.filePath!.replace(/\.[^.]+$/, "");
  const suffix = file.startsWith(relBase) ? file.slice(relBase.length) : file.split("/").pop() ?? "";
  return Buffer.from(`lsh::${titleId}::${episode}::${suffix}`).toString("base64url");
}

/**
 * Read a household-copy subtitle for `requester`. Returns undefined when `id`
 * is not a shared-copy id (caller handles it normally), null when it is one but
 * nothing matches. Only sidecars recorded on the owner's episode record are
 * served. The legacy "lshare::<ownerId>::<relpath>" form is still accepted so
 * already-saved offline entries keep loading; it reaches nothing the new form
 * doesn't.
 */
export async function readSharedSub(id: string, requester: UserRecord): Promise<string | null | undefined> {
  const decoded = Buffer.from(id, "base64url").toString("utf8");
  if (decoded.startsWith("lsh::")) {
    const [, tStr, eStr, suffix = ""] = decoded.split("::");
    const shared = await sharedCopy(Number(tStr), Number(eStr), requester.id);
    if (!shared || !suffix) return null;
    const relBase = shared.ownerEp.filePath!.replace(/\.[^.]+$/, "");
    const sub = (shared.ownerEp.subs ?? []).find((s) => s.file === relBase + suffix);
    return sub ? captions.readUserVtt(shared.owner.id, sub.file) : null;
  }
  if (decoded.startsWith("lshare::")) {
    const [, ownerId, ...relParts] = decoded.split("::");
    const rel = relParts.join("::");
    const owner = db.users().find((u) => u.id === ownerId);
    const known = owner && Object.values(owner.eps ?? {}).some(
      (e) => (e.subs ?? []).some((s) => s.file === rel),
    );
    return known ? captions.readUserVtt(ownerId, rel) : null;
  }
  return undefined;
}

export function userDownloadedCount(user: UserRecord, titleId: number): number {
  const prefix = `${titleId}:`;
  return Object.entries(user.eps ?? {}).filter(([k, e]) => k.startsWith(prefix) && e.status === "downloaded").length;
}

// ---------------------------------------------------------------------------
// Folders (per-user named collections; physical on disk)
// ---------------------------------------------------------------------------
export const DEFAULT_FOLDER = "Library";
export function userFolders(user: UserRecord): string[] {
  return user.folders?.length ? user.folders : [DEFAULT_FOLDER];
}
export function folderOf(user: UserRecord, titleId: number): string {
  return user.titleFolder?.[String(titleId)] ?? userFolders(user)[0];
}

/** The user's chosen release group for a title (applied to all eps/seasons). */
export function providerFor(user: UserRecord, titleId: number): string | undefined {
  return user.titleProvider?.[String(titleId)];
}

/** Last episode the user finished (for "up next"). */
export function watchedEp(user: UserRecord, titleId: number): number {
  return user.progress?.[String(titleId)] ?? 0;
}
export function setWatched(user: UserRecord, titleId: number, episode: number): void {
  user.progress ??= {};
  user.progress[String(titleId)] = Math.max(user.progress[String(titleId)] ?? 0, episode);
}
/** Next episode number to watch, or null if caught up. */
export function upNextFor(user: UserRecord, t: Title): number | null {
  const avail = availableEpisodes(t);
  const w = watchedEp(user, t.id);
  if (t.type === "movie") return avail >= 1 && w < 1 ? 1 : null;
  return avail > w ? w + 1 : null;
}

/** List available release-group providers for a title (for the picker). */
export async function listProviders(anilistId: number): Promise<torrents.ProviderInfo[]> {
  const t = await getOrCreateTitle(anilistId);
  return torrents.listProviders(t);
}

/** Refresh title metadata from AniList (episode count, airing state, art). */
export async function refreshTitle(t: Title): Promise<Title> {
  const media = await anilist.getById(t.id);
  if (media) {
    const fresh = anilist.toTitle(media);
    Object.assign(t, fresh, {
      addedAt: t.addedAt,
      episodes: t.episodes,
      autoDownload: t.autoDownload,
      autoFromTracker: t.autoFromTracker,
    });
    await db.upsertTitle(t);
  }
  return t;
}

/** How many episodes have actually aired (movies = 1). */
export function availableEpisodes(t: Title): number {
  if (t.type === "movie") return t.airingStatus === "NOT_YET_RELEASED" ? 0 : 1;
  // nextAiringEpisode === 1 means the premiere hasn't aired: 0 available.
  if (t.nextAiringEpisode) return t.nextAiringEpisode - 1;
  if (t.airingStatus === "NOT_YET_RELEASED") return 0;
  // Between cours AniList can drop the schedule while the count is still
  // unknown; the dated episodes up to today are the ones that have aired.
  return t.episodeCount ?? datedEpisodes(t, new Date().toISOString().slice(0, 10));
}

/** Highest episode number with a known air date (on or before `upTo`, a
 *  "YYYY-MM-DD", when given); 0 when none. */
function datedEpisodes(t: Title, upTo?: string): number {
  let best = 0;
  for (const [k, date] of Object.entries(t.airDates ?? {})) {
    const n = Number(k);
    if (Number.isInteger(n) && n > best && (!upTo || date <= upTo)) best = n;
  }
  return best;
}

/** How many episodes a title has, as far as anything actually says. Seasons
 *  run anywhere from 1 to 24+ episodes, so an unknown total is never guessed:
 *  AniList's count, else what has aired while it is releasing, else the
 *  highest episode with a known air date (MAL/AniList schedule), else 0 for a
 *  season that hasn't premiered. A released title with no data at all still
 *  has its first episode (or whatever was already downloaded). This replaced a
 *  flat 12, which gave an unaired 1-episode special or a 24-episode season the
 *  same twelve placeholder episodes. */
export function episodeTotal(t: Title): number {
  if (t.type === "movie") return 1;
  if (t.episodeCount) return t.episodeCount;
  if (t.nextAiringEpisode) return t.nextAiringEpisode - 1;
  const dated = datedEpisodes(t);
  if (dated) return dated;
  if (t.airingStatus === "NOT_YET_RELEASED") return 0;
  return Math.max(1, ...(t.episodes ?? []).map((e) => e.number));
}

/** A debrid provider (Real-Debrid or AllDebrid) is mandatory: none -> hard stop. */
export function requireDebrid(user: UserRecord | undefined): debrid.Resolved {
  const d = debrid.resolveDebrid(user);
  if (!d) throw new Error("realdebrid_required"); // frontend maps this to "connect a debrid service"
  return d;
}
/** Back-compat presence check — any debrid provider connected. */
export function requireToken(user: UserRecord | undefined): string {
  return requireDebrid(user).token;
}

async function candidatesFor(t: Title, episode: number, preferredGroup?: string): Promise<TorrentResult[]> {
  if (t.type === "movie") return torrents.findForMovie(t, preferredGroup);
  const single = await torrents.findForEpisode(t, episode, preferredGroup);
  if (single.length) return single;
  return torrents.findBatch(t, preferredGroup); // fall back to a season pack that contains it
}

// ---------------------------------------------------------------------------
// Resolve a playable source: local file if we have it, else Real-Debrid link
// ---------------------------------------------------------------------------
/** The job fields a client may see — /api/jobs strips the same set. */
export interface PublicDownloadJob {
  id: string;
  status: DownloadStatus;
  /** 0..1 fraction, NOT a percentage. */
  progress: number;
  message?: string;
}

/** Never hand a raw DownloadJob to a client: it carries the magnet, the debrid
 *  torrent id and the owning userId. /api/jobs has always stripped these; the
 *  play responses were shipping them verbatim. */
function publicJob(j: DownloadJob | undefined): PublicDownloadJob | undefined {
  if (!j) return undefined;
  return { id: j.id, status: j.status, progress: j.progress, message: j.message };
}

export interface ResolvedStream {
  source: "local" | "realdebrid" | "alldebrid";
  url: string;
  filename: string;
  subtitles: { id: string; label: string; lang: string }[];
  downloading?: PublicDownloadJob;
}

// Short-lived cache of resolved streams so the player can prefetch the next
// episode and make in-player transitions instant (the real play reuses the
// warmed link instead of re-resolving through Real-Debrid).
const streamCache = new Map<string, { at: number; data: ResolvedStream }>();
const STREAM_TTL_MS = 8 * 60_000;
function cacheStream(key: string, data: ResolvedStream): ResolvedStream {
  streamCache.set(key, { at: Date.now(), data });
  return data;
}
/** Drop cached stream(s) for a user's title — one episode or all of them. */
export function invalidateStream(userId: string, titleId: number, episode?: number): void {
  if (episode != null) { streamCache.delete(`${userId}:${titleId}:${episode}`); return; }
  const prefix = `${userId}:${titleId}:`;
  for (const k of [...streamCache.keys()]) if (k.startsWith(prefix)) streamCache.delete(k);
}
// A cached entry is only reusable if it still reflects reality: a cached local
// file must still exist at that exact path (guards folder moves / deletes), and
// a cached RD link is stale once the episode is available locally (prefer the
// local handoff instead of continuing to stream from Real-Debrid).
async function cachedStillValid(data: ResolvedStream, ep: EpisodeRecord, userId: string): Promise<boolean> {
  if (data.source === "local") {
    if (!ep.filePath) return false;
    const expected = `/files/${ep.filePath.split("/").map(encodeURIComponent).join("/")}`;
    return data.url === expected && (await library.exists(library.userAbs(userId, ep.filePath)));
  }
  return !(ep.status === "downloaded" && ep.filePath);
}

// Coalesce concurrent resolves of the SAME episode. Two things make this worth
// having: the batch endpoint abandons a resolve at its deadline and the client
// retries (which would otherwise start a second magnet add for the same file),
// and two devices playing the same episode used to hit the debrid API twice.
// The stream cache only fills once a resolve COMPLETES, so it can't help here.
const inFlight = new Map<string, Promise<ResolvedStream>>();

export function resolveStream(anilistId: number, episode: number, user: UserRecord): Promise<ResolvedStream> {
  if (!validEpisode(episode)) return Promise.reject(new Error("invalid episode number"));
  const key = `${user.id}:${anilistId}:${episode}`;
  const running = inFlight.get(key);
  if (running) return running;
  const p = resolveStreamNow(anilistId, episode, user).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function resolveStreamNow(anilistId: number, episode: number, user: UserRecord): Promise<ResolvedStream> {
  const t = await getOrCreateTitle(anilistId);
  if (!episodeInRange(t, episode)) throw new Error("invalid episode number");
  // Not stored yet: a play that resolves nothing (no debrid, no release) used
  // to leave a persisted row behind for every episode number it was asked
  // about. The record is adopted into user.eps only once a debrid link exists.
  const known = peekUserEp(user, anilistId, episode);
  const ep: EpisodeRecord = known ?? { number: episode, status: "wanted", updatedAt: new Date().toISOString() };
  const cacheKey = `${user.id}:${anilistId}:${episode}`;
  const cached = streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_TTL_MS && (await cachedStillValid(cached.data, ep, user.id))) {
    return cached.data;
  }
  streamCache.delete(cacheKey); // expired or no longer valid -> re-resolve below
  log.info(`▶ play ${t.romaji} E${episode} (${user.username})`);

  // 1) Already in MY library -> serve MY local file (Crunchyroll-style handoff).
  if (ep.status === "downloaded" && ep.filePath && (await library.exists(library.userAbs(user.id, ep.filePath)))) {
    // The release's own (usually English) subtitles: extract them lazily on first
    // play so episodes downloaded before this feature also get them; cached on ep.
    if (ep.subs === undefined || ep.subsV !== captions.SUBS_VERSION) {
      try {
        const emb = await captions.extractEmbedded(library.userAbs(user.id, ep.filePath));
        const relBase = ep.filePath.replace(/\.[^.]+$/, "");
        ep.subs = emb.map((e) => ({ file: relBase + e.suffix, lang: e.lang, label: e.label }));
      } catch (e) { ep.subs = []; log.warn("extract embedded", String(e)); }
      ep.subsV = captions.SUBS_VERSION;
      await db.save();
    }
    const localSubs = (ep.subs ?? []).map((s) => ({
      id: Buffer.from(`local::${s.file}`).toString("base64url"), label: s.label, lang: s.lang,
    }));
    return cacheStream(cacheKey, {
      source: "local",
      url: `/files/${ep.filePath.split("/").map(encodeURIComponent).join("/")}`,
      filename: ep.filePath.split("/").pop() ?? "",
      // Extracted release subs (English) first, then Jimaku (Japanese) as a fallback.
      subtitles: [...localSubs, ...await subtitleList(anilistId, episode, user.jimakuKey)],
      downloading: publicJob(activeJobFor(anilistId, episode, user.id)),
    });
  }

  // 1b) Someone ELSE on this server already downloaded it -> stream THEIR file.
  // Household dedupe (user request): a file that already exists on disk always
  // beats burning a fresh debrid resolve — and it lets debrid-less accounts
  // (e.g. the TV login) play anything the household has saved. Served through
  // /sharedfiles/ep/<titleId>/<ep>/<name> (sharedFileUrl), which re-resolves
  // the copy server-side (see server.ts). Deliberately NOT cached: local
  // resolves are cheap and the owner can delete the file at any time.
  const shared = await sharedCopy(anilistId, episode, user.id);
  if (shared) {
    const { owner, ownerEp } = shared;
    // Reuse the owner's extracted release subs; extract lazily if missing —
    // the same maintenance the owner's own first play would have done.
    if (ownerEp.subs === undefined || ownerEp.subsV !== captions.SUBS_VERSION) {
      try {
        const emb = await captions.extractEmbedded(library.userAbs(owner.id, ownerEp.filePath!));
        const relBase = ownerEp.filePath!.replace(/\.[^.]+$/, "");
        ownerEp.subs = emb.map((e) => ({ file: relBase + e.suffix, lang: e.lang, label: e.label }));
      } catch (e) { ownerEp.subs = []; log.warn("extract embedded (shared)", String(e)); }
      ownerEp.subsV = captions.SUBS_VERSION;
      await db.save();
    }
    const sharedSubs = (ownerEp.subs ?? []).map((s) => ({
      id: sharedSubId(anilistId, episode, ownerEp, s.file), label: s.label, lang: s.lang,
    }));
    log.info(`▶ shared local file: ${owner.username} -> ${user.username}`);
    return {
      source: "local",
      url: sharedFileUrl(anilistId, episode, ownerEp.filePath!),
      filename: ownerEp.filePath!.split("/").pop() ?? "",
      subtitles: [...sharedSubs, ...await subtitleList(anilistId, episode, user.jimakuKey)],
      downloading: publicJob(activeJobFor(anilistId, episode, user.id)),
    };
  }

  // 2) Otherwise resolve an instant debrid stream — mandatory: all torrent traffic
  // goes through the user's debrid account, never their own IP. Skips the
  // per-title lock so playback stays responsive during a season grab.
  const dbr = requireDebrid(user);
  const link = await resolveDebridLinkInner(dbr.api, dbr.token, t, ep, 45_000, undefined, user);
  if (!known) adoptUserEp(user, anilistId, ep); // keeps rdTorrentId for the next play
  await db.save();
  return cacheStream(cacheKey, {
    source: dbr.name,
    url: link.download,
    filename: link.filename,
    subtitles: await subtitleList(anilistId, episode, user.jimakuKey), // use the user's key while streaming too
    downloading: publicJob(activeJobFor(anilistId, episode, user.id)),
  });
}

// Serialize RD preparation per title so concurrent episode jobs (e.g. a season
// grab) don't add duplicate torrents; the first job's batch is shared with the
// rest via ep.rdTorrentId (see the sibling-sharing block below).
const titleLocks = new Map<string, Promise<unknown>>();
async function withTitleLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = titleLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const guard = run.catch(() => {});
  titleLocks.set(key, guard);
  try {
    return await run;
  } finally {
    if (titleLocks.get(key) === guard) titleLocks.delete(key);
  }
}

/** Prepare (or reuse) a debrid torrent and return the direct link for the episode. */
function resolveDebridLink(
  api: DebridApi,
  token: string,
  t: Title,
  ep: EpisodeRecord,
  timeoutMs: number,
  wantedEpisodes: number[] | undefined,
  user: UserRecord,
): Promise<rd.RdLink> {
  // Lock per (user,title): one user's season grab shouldn't block another's playback.
  return withTitleLock(`${user.id}:${t.id}`, () => resolveDebridLinkInner(api, token, t, ep, timeoutMs, wantedEpisodes, user));
}

async function resolveDebridLinkInner(
  api: DebridApi,
  token: string,
  t: Title,
  ep: EpisodeRecord,
  timeoutMs: number,
  wantedEpisodes: number[] | undefined,
  user: UserRecord,
): Promise<rd.RdLink> {
  if (!token) throw new Error("No debrid service connected — add Real-Debrid or AllDebrid in Settings");
  // Reuse a previously prepared debrid torrent when possible (id is provider-specific;
  // a stale id from a switched provider just fails getInfo and we re-resolve).
  if (ep.rdTorrentId) {
    try {
      const info = await api.getInfo(token, ep.rdTorrentId);
      if (info.status === "downloaded") {
        return await api.resolveEpisodeLink(token, info, t.type === "movie" ? undefined : ep.number);
      }
    } catch {
      ep.rdTorrentId = undefined;
    }
  }

  const preferredGroup = providerFor(user, t.id);
  const list = await candidatesFor(t, ep.number, preferredGroup);
  if (!list.length) {
    log.warn(`no torrents for ${t.romaji} E${ep.number}`);
    throw new Error("No torrents found for this title/episode");
  }
  log.info(`${t.romaji} E${ep.number}: ${list.length} candidates${preferredGroup ? ` (provider: ${preferredGroup})` : ""}, top: [${list[0].source}] ${list[0].title.slice(0, 54)}`);

  let lastErr: unknown;
  // Try more candidates so DMCA'd (RD 451 infringing_file) or uncached releases
  // are skipped for the next available one.
  // The whole job gets twice one candidate's wait: ten uncached candidates at
  // 8 minutes each held the download queue for 80 (review finding 38).
  const until = Date.now() + 2 * timeoutMs;
  for (const cand of list.slice(0, 10)) {
    const left = until - Date.now();
    if (left < 5_000) { lastErr = lastErr ?? new Error("ran out of time trying releases"); break; }
    try {
      const info = await api.addAndPrepare(token, cand.magnet, {
        episode: t.type === "movie" ? undefined : ep.number,
        // Download jobs select every still-wanted episode a batch contains, so
        // one debrid torrent serves the whole season grab (sibling sharing below).
        episodes: t.type === "movie" ? undefined : wantedEpisodes,
        timeoutMs: Math.min(timeoutMs, left),
      });
      if (info.status !== "downloaded") {
        await api.deleteTorrent(token, info.id);
        continue; // not cached / still downloading — try the next candidate
      }
      // Before anything points at this torrent: a release without this episode
      // is deleted, not left on the account while the next candidate is tried.
      let link: rd.RdLink;
      try {
        link = await api.resolveEpisodeLink(token, info, t.type === "movie" ? undefined : ep.number);
      } catch (e) {
        await api.deleteTorrent(token, info.id);
        throw e;
      }
      ep.rdTorrentId = info.id;
      ep.magnet = cand.magnet;
      ep.updatedAt = new Date().toISOString();
      log.info(`✓ debrid ready: [${cand.releaseGroup ?? cand.source}] ${cand.resolution || "?"}p — ${cand.title.slice(0, 54)}`);

      // Sibling sharing: if this torrent is a batch, point every other episode
      // in THIS user's library at the same RD torrent so their jobs skip search.
      const selected = info.files.filter((f) => f.selected === 1);
      if (t.type === "series" && selected.length > 1) {
        for (const f of selected) {
          const n = torrents.parseEpisode(f.path);
          if (n && n !== ep.number) {
            const sib = getUserEp(user, t.id, n);
            if (sib.status !== "downloaded" && !sib.rdTorrentId) {
              sib.rdTorrentId = info.id;
              sib.magnet = cand.magnet;
              sib.updatedAt = new Date().toISOString();
            }
          }
        }
      }
      return link;
    } catch (e) {
      lastErr = e;
      log.warn("candidate failed", cand.title, String(e));
    }
  }
  throw new Error(
    `Could not get an instant stream (nothing cached on your debrid service yet). ${lastErr ? String(lastErr) : ""}`.trim(),
  );
}

// ---------------------------------------------------------------------------
// Background download queue
// ---------------------------------------------------------------------------
class DownloadQueue {
  private pending: string[] = [];
  private active = new Set<string>();

  /**
   * Job rows are a log nobody trimmed: each auto-download retry added a row
   * and left the failed one behind, so one install held 1,321 failed rows for
   * 49 episodes (up to 48 apiece), 47 of which had since downloaded fine —
   * and /jobs sent every one to the Downloads page on each poll. Keeps the
   * newest failed row per episode, drops failures the episode has outlived,
   * and drops finished rows after a week (the page shows them for a minute).
   */
  private pruneJobs(): number {
    const before = db.jobs().length;
    const now = Date.now();
    const newestFailed = new Map<string, DownloadJob>();
    for (const j of db.jobs()) {
      if (j.status !== "failed") continue;
      const k = `${j.userId}:${j.titleId}:${j.episode}`;
      const cur = newestFailed.get(k);
      if (!cur || cur.updatedAt < j.updatedAt) newestFailed.set(k, j);
    }
    const keep = db.jobs().filter((j) => {
      if (j.status === "downloaded") return now - new Date(j.updatedAt).getTime() < 7 * 86_400_000;
      if (j.status !== "failed") return true;
      if (newestFailed.get(`${j.userId}:${j.titleId}:${j.episode}`) !== j) return false;
      const user = db.getUser(j.userId);
      return !user || peekUserEp(user, j.titleId, j.episode)?.status !== "downloaded";
    });
    db.replaceJobs(keep);
    return before - keep.length;
  }

  /** A new attempt supersedes the episode's earlier failures (Retry already did this). */
  private dropFailed(userId: string, titleId: number, episode: number): void {
    db.replaceJobs(db.jobs().filter(
      (j) => !(j.status === "failed" && j.userId === userId && j.titleId === titleId && j.episode === episode),
    ));
  }

  async resume(): Promise<void> {
    const pruned = this.pruneJobs();
    if (pruned > 0) log.info(`pruned ${pruned} stale download job row(s)`);
    for (const j of db.jobs()) {
      if (j.status === "queued" || j.status === "downloading" || j.status === "searching") {
        j.status = "queued";
        this.pending.push(j.id);
      }
    }
    // Reconcile orphans: an episode stuck in an active status with no matching
    // job (crash between the two writes) would otherwise be skipped forever.
    for (const u of db.users()) {
      for (const [k, ep] of Object.entries(u.eps ?? {})) {
        if (!["queued", "searching", "downloading"].includes(ep.status)) continue;
        const titleId = Number(k.split(":")[0]);
        const hasJob = db.jobs().some(
          (j) => j.userId === u.id && j.titleId === titleId && j.episode === ep.number &&
            ["queued", "searching", "downloading"].includes(j.status),
        );
        if (!hasJob) {
          ep.status = "wanted";
          ep.updatedAt = new Date().toISOString();
        }
      }
    }
    await db.save();
    this.pump();
  }

  private findActive(anilistId: number, episode: number, userId: string): DownloadJob | undefined {
    return db.jobs().find(
      (j) => j.userId === userId && j.titleId === anilistId && j.episode === episode &&
        ["queued", "searching", "downloading"].includes(j.status),
    );
  }

  private static readonly MAX_ACTIVE_PER_USER = 100;

  async enqueue(anilistId: number, episode: number, userId: string): Promise<DownloadJob> {
    const user = db.getUser(userId);
    if (!user) throw new Error("unknown user");
    if (!validEpisode(episode)) throw new Error("invalid episode number");
    const t = await getOrCreateTitle(anilistId); // ensure shared metadata exists
    if (!episodeInRange(t, episode)) throw new Error("invalid episode number");
    const early = this.findActive(anilistId, episode, userId);
    if (early) return early;

    // Bound shared-disk / RD abuse: cap simultaneous active jobs per user.
    const activeForUser = db.jobs().filter(
      (j) => j.userId === userId && ["queued", "searching", "downloading"].includes(j.status),
    ).length;
    if (activeForUser >= DownloadQueue.MAX_ACTIVE_PER_USER) {
      throw new Error(`Too many active downloads (max ${DownloadQueue.MAX_ACTIVE_PER_USER}) — wait for some to finish`);
    }

    // Created only once the job is allowed, so a refused enqueue stores nothing.
    const ep = getUserEp(user, anilistId, episode);
    ep.status = "queued";
    ep.updatedAt = new Date().toISOString();
    await db.save();

    // Re-check after the await: two concurrent enqueues for the same episode
    // could both pass the early check. The check + insert below happen with no
    // await between them, so they're atomic on the event loop.
    const existing = this.findActive(anilistId, episode, userId);
    if (existing) return existing;

    const job: DownloadJob = {
      id: randomUUID(),
      titleId: anilistId,
      userId,
      episode,
      status: "queued",
      progress: 0,
      magnet: ep.magnet ?? "",
      rdTorrentId: ep.rdTorrentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.dropFailed(userId, anilistId, episode);
    void db.upsertJob(job);
    this.pending.push(job.id);
    this.pump();
    return job;
  }

  // Move a queued job to the front of the line ("Download now"). No-op if it's
  // already active (can't preempt) or unknown. Returns true if it's now next up.
  prioritize(jobId: string): boolean {
    const i = this.pending.indexOf(jobId);
    if (i < 0) return false;
    if (i > 0) { this.pending.splice(i, 1); this.pending.unshift(jobId); }
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.active.size < config.downloadConcurrency && this.pending.length) {
      const id = this.pending.shift()!;
      this.active.add(id);
      this.run(id).finally(() => {
        this.active.delete(id);
        this.pump();
      });
    }
  }

  private async run(jobId: string): Promise<void> {
    const job = db.getJob(jobId);
    if (!job) return;
    const t = db.getTitle(job.titleId);
    const user = db.getUser(job.userId);
    const dbr = debrid.resolveDebrid(user);
    if (!t || !user || !dbr) {
      // The episode was marked "queued" at enqueue; left there, autodl skips it
      // and the UI shows it queued until the next restart.
      const ep = user && peekUserEp(user, job.titleId, job.episode);
      if (ep) { ep.status = "failed"; ep.updatedAt = new Date().toISOString(); }
      return void (await this.fail(job, !t ? "title missing" : !user ? "account removed" : "No debrid service connected for this account"));
    }
    const ep = getUserEp(user, job.titleId, job.episode);

    try {
      await this.update(job, { status: "searching", message: `Finding & preparing on ${dbr.name === "alldebrid" ? "AllDebrid" : "Real-Debrid"}…` });
      // Every still-wanted episode in THIS user's library: if we prepare a batch,
      // select them all so this user's sibling jobs reuse the same RD torrent.
      const avail = availableEpisodes(t);
      const wanted: number[] = [];
      for (let n = 1; n <= avail; n++) {
        if (peekUserEp(user, t.id, n)?.status !== "downloaded") wanted.push(n);
      }
      if (!wanted.includes(job.episode)) wanted.push(job.episode);

      const link = await resolveDebridLink(dbr.api, dbr.token, t, ep, 8 * 60_000, wanted, user); // allow the debrid time to cache
      await db.save();

      const folder = folderOf(user, t.id);
      const { abs, rel } = library.targetFor(user.id, folder, t, job.episode, link.filename);
      await this.update(job, { status: "downloading", message: "Downloading to library…", progress: 0 });
      ep.status = "downloading";
      await db.save();

      let lastPersist = 0;
      await library.downloadTo(link.download, abs, async (frac) => {
        job.progress = frac;
        ep.progress = frac;
        const now = Date.now();
        // Live progress is read from memory (job/ep are the stored objects);
        // this only bounds what a crash loses, so it need not be frequent.
        if (now - lastPersist > 10_000) {
          lastPersist = now;
          await db.upsertJob(job).catch(() => {});
        }
      });

      ep.status = "downloaded";
      ep.filePath = rel;
      ep.progress = 1;
      ep.updatedAt = new Date().toISOString();
      await db.save();
      invalidateStream(job.userId, job.titleId, job.episode); // serve the local file now, not the stale RD link

      // Post-processing: artwork, captions (per-user dir), Jellyfin scan (best-effort).
      await library.saveArtwork(user.id, folder, t).catch(() => {});
      await saveCaptionsNextTo(t, job.episode, abs, user.jimakuKey).catch((e) => log.warn("captions", String(e)));
      // Extract the release's embedded (usually English) subtitles now so they're
      // ready at first play (resolveStream falls back to lazy extraction otherwise).
      try {
        const emb = await captions.extractEmbedded(abs);
        const relBase = rel.replace(/\.[^.]+$/, "");
        ep.subs = emb.map((e) => ({ file: relBase + e.suffix, lang: e.lang, label: e.label }));
        ep.subsV = captions.SUBS_VERSION;
        await db.save();
      } catch (e) { log.warn("extract embedded", String(e)); }
      await jellyfin.triggerScan().catch(() => {});

      await this.update(job, { status: "downloaded", message: "Done", progress: 1, filePath: rel });
      log.info(`downloaded ${t.romaji} E${job.episode} for ${user.username}`);
    } catch (e) {
      ep.status = "failed";
      ep.updatedAt = new Date().toISOString();
      await db.save().catch(() => {});
      await this.fail(job, String(e));
    }
  }

  private async update(job: DownloadJob, patch: Partial<DownloadJob>): Promise<void> {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    await db.upsertJob(job);
  }
  private async fail(job: DownloadJob, message: string): Promise<void> {
    log.error("job failed", job.id, message);
    await this.update(job, { status: "failed", message });
  }
}

export const queue = new DownloadQueue();

// ---------------------------------------------------------------------------
// Subtitles
// ---------------------------------------------------------------------------
async function subtitleList(anilistId: number, episode: number, key?: string) {
  try {
    const subs = await captions.findSubtitles(anilistId, episode, key);
    return subs.map((s) => ({ id: s.id, label: s.label, lang: s.lang }));
  } catch (e) {
    log.warn("subtitle search", String(e));
    return [];
  }
}

/** Auto-download captions next to the video for Jellyfin + offline use. */
async function saveCaptionsNextTo(t: Title, episode: number, videoAbs: string, key?: string): Promise<void> {
  const subs = await captions.findSubtitles(t.id, episode, key);
  const base = videoAbs.replace(/\.[^.]+$/, "");
  const seen = new Set<string>();
  for (const s of subs) {
    if (seen.has(s.lang)) continue; // one per language is enough
    try {
      const vtt = await captions.fetchAsVtt(s.id);
      await fs.writeFile(`${base}.${s.lang}.vtt`, vtt);
      seen.add(s.lang);
    } catch (e) {
      log.warn("save caption", String(e));
    }
  }
}

// ---------------------------------------------------------------------------
// Season grab — enqueue every missing aired episode; jobs coordinate through
// the per-title lock + sibling sharing, so a season pack is prepared once.
// ---------------------------------------------------------------------------
export async function downloadSeason(anilistId: number, user: UserRecord): Promise<{ queued: number; episodes: number[] }> {
  requireToken(user);
  let t = await getOrCreateTitle(anilistId);
  if (t.type === "series" && (!t.episodeCount || t.airingStatus === "RELEASING")) {
    t = await refreshTitle(t); // make sure the aired-episode count is current
  }
  const total = availableEpisodes(t);
  if (!total) throw new Error("Episode count unknown for this title (AniList has no data yet)");

  // Only count episodes actually enqueued now (skip already active/downloaded).
  const enqueued: number[] = [];
  for (let n = 1; n <= total; n++) {
    if (peekUserEp(user, anilistId, n)?.status === "downloaded") continue;
    if (activeJobFor(anilistId, n, user.id)) continue;
    await queue.enqueue(anilistId, n, user.id);
    enqueued.push(n);
  }
  log.info(`season grab: ${t.romaji} -> queued ${enqueued.length}/${total} for ${user.username}`);
  return { queued: enqueued.length, episodes: enqueued };
}

function activeJobFor(anilistId: number, episode: number, userId: string): DownloadJob | undefined {
  return db.jobs().find(
    (j) => j.userId === userId && j.titleId === anilistId && j.episode === episode &&
      ["queued", "searching", "downloading"].includes(j.status),
  );
}

/**
 * Delete this user's own downloaded file(s) for a title — one episode, or all
 * of them — with their subtitle sidecars, and forget the download (review
 * finding 46). Only finished downloads: a running job keeps its record. Other
 * accounts are untouched; a household copy they streamed from is looked up
 * again on each request, so they simply fall back to streaming.
 */
export async function deleteUserDownloads(user: UserRecord, titleId: number, episode?: number): Promise<number> {
  const root = library.userRoot(user.id);
  let removed = 0;
  for (const [k, ep] of Object.entries(user.eps ?? {})) {
    if (!k.startsWith(`${titleId}:`) || (episode != null && ep.number !== episode)) continue;
    if (ep.status !== "downloaded") continue;
    for (const rel of [ep.filePath, ...(ep.subs ?? []).map((s) => s.file)]) {
      if (!rel) continue;
      const abs = library.userAbs(user.id, rel);
      if (!abs.startsWith(root + "/")) continue; // containment guard
      await fs.unlink(abs).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    }
    delete user.eps![k];
    removed++;
  }
  if (removed) await db.save();
  return removed;
}
