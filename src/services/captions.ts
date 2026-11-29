import { spawn } from "node:child_process";
import { readFile, writeFile, readdir, unlink } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { config } from "../config.js";
import { logger } from "../logger.js";
import * as library from "./library.js";
import { parseEpisode } from "./torrents.js";

const log = logger("captions");
const JIMAKU = "https://jimaku.cc/api";

export interface SubtitleTrack {
  id: string;        // opaque; encodes remote url + format for the proxy route
  label: string;
  lang: string;      // BCP-47-ish ("en", "ja")
  format: "srt" | "ass" | "vtt";
  remoteUrl: string;
}

// ---------------------------------------------------------------------------
// Jimaku — community anime subtitles, keyed by AniList id (best source for JP)
// ---------------------------------------------------------------------------
// Per-user key (Settings → Credentials) takes priority; env is a shared fallback.
async function jimaku<T>(path: string, key?: string): Promise<T | null> {
  const apiKey = key || config.jimakuApiKey;
  if (!apiKey) return null;
  try {
    const res = await fetch(`${JIMAKU}${path}`, {
      headers: { Authorization: apiKey, accept: "application/json" },
    });
    if (!res.ok) {
      log.warn("jimaku", res.status, path);
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    log.warn("jimaku failed", path, String(e));
    return null;
  }
}

/** Validate a Jimaku API key (used by the settings save). Only a definitive
 *  401 (Jimaku's "bad API key") rejects it — a rate-limit, IP/Cloudflare 403,
 *  5xx, or network blip must NOT reject a key the user actually copied, so those
 *  are accepted (the key is still stored and used at download time). */
export async function jimakuKeyValid(key: string): Promise<boolean> {
  if (!key) return false;
  try {
    const res = await fetch(`${JIMAKU}/user`, {
      headers: { Authorization: key, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401) return false;       // definitively invalid
    if (!res.ok) log.warn("jimaku key check inconclusive", res.status); // accept anyway
    return true;
  } catch (e) { log.warn("jimaku key check failed (accepting)", String(e)); return true; }
}

function fmtOf(name: string): SubtitleTrack["format"] {
  if (/\.ass$/i.test(name)) return "ass";
  if (/\.vtt$/i.test(name)) return "vtt";
  return "srt";
}

// Normalize ISO-639-2 (3-letter) + full names to a stable 2-letter code so a
// track tagged "eng"/"jpn"/"fre" is stored, labelled and matched consistently.
const LANG_ALIAS: Record<string, string> = {
  en: "en", eng: "en", english: "en",
  ja: "ja", jp: "ja", jpn: "ja", japanese: "ja",
  es: "es", spa: "es", spanish: "es",
  pt: "pt", por: "pt", portuguese: "pt",
  fr: "fr", fre: "fr", fra: "fr", french: "fr",
  de: "de", ger: "de", deu: "de", german: "de",
  it: "it", ita: "it", italian: "it",
  ru: "ru", rus: "ru", russian: "ru",
  ar: "ar", ara: "ar", arabic: "ar",
  zh: "zh", chi: "zh", zho: "zh", chinese: "zh",
  ko: "ko", kor: "ko", korean: "ko",
};
function normLang(x: string): string {
  const n = (x || "").toLowerCase().split(/[-_]/)[0];
  return LANG_ALIAS[n] || (n || "und");
}
function langOf(name: string): string {
  const n = name.toLowerCase();
  if (/(\.|_|\b)(en|eng|english)(\.|_|\b)/.test(n)) return "en";
  if (/(\.|_|\b)(ja|jp|jpn|japanese)(\.|_|\b)/.test(n)) return "ja";
  if (/(\.|_|\b)(es|spa|spanish)(\.|_|\b)/.test(n)) return "es";
  return "ja"; // Jimaku is a JAPANESE subtitle archive — unlabelled files are Japanese
}

// ---------------------------------------------------------------------------
// Embedded subtitles — extract the release's own tracks (usually English) from
// a downloaded file with ffmpeg. This is the best English source: it's the exact
// release, already perfectly synced. Bitmap subs (PGS/VobSub) are skipped (can't
// become WebVTT). Writes VTT sidecars next to the video and returns their info.
// ---------------------------------------------------------------------------
// A hung ffmpeg/ffprobe (a damaged file, a stalled mount) used to wait for
// ever and hold the download queue with it (review finding 39), as previews.ts
// already guards against.
const RUN_TIMEOUT_MS = 5 * 60 * 1000;

function run(cmd: string, args: string[], maxBytes = 16 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => p.kill("SIGKILL"), RUN_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let size = 0;
    p.stdout.on("data", (c: Buffer) => { size += c.length; if (size <= maxBytes) chunks.push(c); });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(signal === "SIGKILL" ? `${cmd} timed out` : `${cmd} exited ${code}`));
    });
  });
}

const TEXT_SUB_CODECS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);

// Bump when the extraction logic changes so cached ep.subs from an older version
// are re-extracted (see downloader.resolveStream). v2: exactly one best track per
// language — drops the duplicate/non-functional "signs & songs" English track and
// any languages the user didn't ask for.
export const SUBS_VERSION = 2;

const LANG_NAMES: Record<string, string> = {
  en: "English", ja: "Japanese", es: "Spanish", pt: "Portuguese", fr: "French",
  de: "German", it: "Italian", ru: "Russian", ar: "Arabic", zh: "Chinese", ko: "Korean",
};
function langName(lang: string): string {
  return LANG_NAMES[lang] || (lang ? lang.toUpperCase() : "Subtitles");
}

export interface EmbeddedSub { suffix: string; lang: string; label: string }

/** Extract embedded text subtitles into VTT sidecars — ALL languages the release
 *  carries, but exactly ONE track per language: the stream with the most cues (the
 *  real dialogue track, not a sparse "signs & songs" overlay), and none for a
 *  language whose only track is empty. Stale sidecars from older/broken extractions
 *  are deleted. `config.subtitleLangs`, if set, restricts to those languages. */
export async function extractEmbedded(videoAbs: string): Promise<EmbeddedSub[]> {
  let probe: string;
  try {
    probe = await run("ffprobe", [
      "-v", "error", "-select_streams", "s",
      "-show_entries", "stream=codec_name:stream_tags=language,title",
      "-of", "json", videoAbs,
    ]);
  } catch (e) { log.warn("ffprobe", String(e)); return []; }
  let streams: { codec_name?: string; tags?: { language?: string; title?: string } }[];
  try { streams = JSON.parse(probe).streams ?? []; } catch { return []; }

  // Keep every language by default; config.subtitleLangs restricts it if set.
  const want = config.subtitleLangs.length ? new Set(config.subtitleLangs.map(normLang)) : null;
  const base = videoAbs.replace(/\.[^.]+$/, "");

  // Group the text-subtitle stream indices by language (the i-th subtitle stream
  // in probe order maps to ffmpeg's `0:s:i`).
  const byLang = new Map<string, number[]>();
  for (let i = 0; i < streams.length; i++) {
    if (!TEXT_SUB_CODECS.has((streams[i].codec_name || "").toLowerCase())) continue;
    const lang = normLang(streams[i].tags?.language || "");
    if (want && !want.has(lang)) continue;
    const arr = byLang.get(lang); if (arr) arr.push(i); else byLang.set(lang, [i]);
  }

  const out: EmbeddedSub[] = [];
  for (const [lang, idxs] of byLang) {
    // A release can ship two same-language tracks (full dialogue + a signs/songs
    // overlay). Extract each candidate and keep the one with the MOST cues — the
    // dialogue track. A track with no cues is broken and gets dropped entirely.
    let best: string | null = null;
    let bestCues = 0;
    for (const i of idxs) {
      try {
        const vtt = await run("ffmpeg", ["-v", "error", "-i", videoAbs, "-map", `0:s:${i}`, "-f", "webvtt", "-"]);
        const cues = (vtt.match(/-->/g) || []).length;
        if (cues > bestCues) { best = vtt; bestCues = cues; }
      } catch (e) { log.warn("extract sub", String(e)); }
    }
    if (!best) continue; // no cues in any candidate for this language
    const suffix = `.${lang}.embedded.vtt`;
    await writeFile(`${base}${suffix}`, best.startsWith("WEBVTT") ? best : `WEBVTT\n\n${best}`);
    out.push({ suffix, lang, label: langName(lang) });
  }

  // Clean out stale sidecars from older/broken extractions (the duplicate ".en.1."
  // tracks, languages dropped this run, etc.) so only the current set stays on disk.
  try {
    const dir = dirname(videoAbs);
    const prefix = basename(base) + ".";
    const keep = new Set(out.map((e) => basename(base) + e.suffix));
    for (const f of await readdir(dir)) {
      if (f.startsWith(prefix) && f.endsWith(".embedded.vtt") && !keep.has(f)) {
        await unlink(join(dir, f)).catch(() => {});
      }
    }
  } catch (e) { log.warn("clean embedded", String(e)); }

  return out;
}

/** Read a user's extracted VTT sidecar, path-scoped to their library (SSRF/traversal-safe). */
export async function readUserVtt(userId: string, rel: string): Promise<string | null> {
  if (!rel || rel.includes("..") || !/\.vtt$/i.test(rel)) return null; // traversal + type guard
  const abs = library.userAbs(userId, rel);
  if (!abs.startsWith(library.userRoot(userId))) return null;          // containment guard
  try { return await readFile(abs, "utf8"); } catch { return null; }
}

/** Find subtitle tracks for a given AniList id + optional episode. `key` is the
 *  requesting user's Jimaku API key (per-user credential). */
export async function findSubtitles(anilistId: number, episode?: number, key?: string): Promise<SubtitleTrack[]> {
  const entries = await jimaku<{ id: number; name: string }[]>(
    `/entries/search?anilist_id=${anilistId}`, key,
  );
  if (!entries?.length) return [];

  const tracks: SubtitleTrack[] = [];
  for (const entry of entries.slice(0, 3)) {
    const files = await jimaku<{ name: string; url: string; size: number }[]>(
      `/entries/${entry.id}/files`, key,
    );
    if (!files) continue;
    for (const f of files) {
      if (!/\.(srt|ass|ssa|vtt)$/i.test(f.name)) continue;
      const ep = parseEpisode(f.name);
      if (episode !== undefined && ep !== undefined && ep !== episode) continue;
      const lang = langOf(f.name);
      if (config.subtitleLangs.length && !config.subtitleLangs.includes(lang)) continue;
      tracks.push({
        id: Buffer.from(`${f.url}::${fmtOf(f.name)}`).toString("base64url"),
        label: `${entry.name} — ${f.name}`.slice(0, 80),
        lang,
        format: fmtOf(f.name),
        remoteUrl: f.url,
      });
    }
  }
  return tracks;
}

// ---------------------------------------------------------------------------
// Fetch + convert to WebVTT (what the built-in HTML5 player understands)
// ---------------------------------------------------------------------------
export function decodeTrackId(id: string): { url: string; format: string } {
  const [url, format] = Buffer.from(id, "base64url").toString("utf8").split("::");
  return { url, format: format || "srt" };
}

// The track id encodes a remote URL; without a host allowlist this endpoint
// would be an SSRF proxy ("fetch any URL as the server"). Lock it to known
// subtitle sources over https.
const ALLOWED_SUB_HOSTS = ["jimaku.cc", "opensubtitles.com", "opensubtitles.org"];
function assertAllowedSubtitleUrl(raw: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("invalid subtitle url");
  }
  const ok =
    u.protocol === "https:" &&
    ALLOWED_SUB_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  if (!ok) throw new Error("subtitle host not allowed");
}

/** Fetch with manual redirects, re-validating the allowlist on every hop (SSRF-safe). */
async function fetchAllowlisted(startUrl: string, key?: string): Promise<Response> {
  let url = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    assertAllowedSubtitleUrl(url);
    const u = new URL(url);
    // jimaku.cc download links may require the user's key; other allowlisted CDNs don't.
    const headers = (key && (u.hostname === "jimaku.cc" || u.hostname.endsWith(".jimaku.cc"))) ? { Authorization: key } : undefined;
    const res = await fetch(url, { redirect: "manual", headers });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("redirect without location");
      url = new URL(loc, url).toString(); // resolve relative, re-check next loop
      continue;
    }
    return res;
  }
  throw new Error("too many redirects");
}

export async function fetchAsVtt(
  id: string,
  key?: string,
  readLocal?: (rel: string) => Promise<string | null>,
): Promise<string> {
  // Extracted-from-download tracks are stored locally as VTT (id = "local::<relpath>").
  const decoded = Buffer.from(id, "base64url").toString("utf8");
  if (decoded.startsWith("local::")) {
    const vtt = readLocal ? await readLocal(decoded.slice("local::".length)) : null;
    if (vtt == null) throw new Error("local subtitle unavailable");
    return vtt.startsWith("WEBVTT") ? vtt : `WEBVTT\n\n${vtt}`;
  }
  const { url, format } = decodeTrackId(id);
  const res = await fetchAllowlisted(url, key);
  if (!res.ok) throw new Error(`subtitle fetch ${res.status}`);
  const raw = await res.text();
  if (format === "vtt") return raw.startsWith("WEBVTT") ? raw : `WEBVTT\n\n${raw}`;
  if (format === "ass" || format === "ssa") return assToVtt(raw);
  return srtToVtt(raw);
}

function srtToVtt(srt: string): string {
  const body = srt
    .replace(/\r+/g, "")
    .replace(/^﻿/, "")
    // 00:00:01,000 --> 00:00:04,000  =>  use dots for ms
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${body}`.trim() + "\n";
}

/** Minimal ASS -> VTT: extract Dialogue lines, strip styling override tags. */
function assToVtt(ass: string): string {
  const lines = ass.replace(/\r+/g, "").split("\n");
  const cues: string[] = [];
  const fmtLine = lines.find((l) => l.startsWith("Format:") && /Start/.test(l));
  const cols = fmtLine ? fmtLine.replace(/^Format:\s*/, "").split(",").map((s) => s.trim()) : [];
  const iStart = cols.indexOf("Start");
  const iEnd = cols.indexOf("End");
  const iText = cols.indexOf("Text");
  for (const l of lines) {
    if (!l.startsWith("Dialogue:")) continue;
    const parts = l.replace(/^Dialogue:\s*/, "").split(",");
    const start = assTime(parts[iStart >= 0 ? iStart : 1]);
    const end = assTime(parts[iEnd >= 0 ? iEnd : 2]);
    const text = parts.slice(iText >= 0 ? iText : 9).join(",")
      .replace(/\{[^}]*\}/g, "")  // drawing/override tags
      .replace(/\\N/gi, "\n")
      .trim();
    if (start && end && text) cues.push(`${start} --> ${end}\n${text}`);
  }
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function assTime(t: string): string | null {
  // H:MM:SS.cc -> HH:MM:SS.mmm
  const m = t?.trim().match(/(\d+):(\d{2}):(\d{2})\.(\d{2})/);
  if (!m) return null;
  const [, h, mm, ss, cc] = m;
  return `${h.padStart(2, "0")}:${mm}:${ss}.${cc}0`;
}
