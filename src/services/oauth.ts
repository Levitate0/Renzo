import { randomBytes } from "node:crypto";
import { logger } from "../logger.js";

const log = logger("oauth");

// AniList and MyAnimeList sign-in with public clients, as Suwayomi and Mihon do:
// AniList's implicit grant and a MAL "other" app with PKCE have no client secret,
// so there is no broker. Both providers send the browser back to one static relay
// page, which forwards to the server named in the state (our /api/oauth/return).
// The client ids are public: every sign-in shows them in the address bar anyway.
export const RELAY_URL = "https://renzo-ecosystem.levitatemedia.top/oauth/";
const ANILIST_CLIENT_ID = "60947";
const MAL_CLIENT_ID = "5bc1cb61797bd992feb55dcfe0be064d";

export type Provider = "anilist" | "myanimelist";
export interface OauthTokens { accessToken: string; refreshToken: string | null; expiresAt: string | null }

interface Pending {
  userId: string;
  provider: Provider;
  verifier: string;
  at: number;
  done?: OauthTokens;
  error?: string;
}

// Pending sign-ins by one-time nonce. In memory: a restart means connecting again.
const pending = new Map<string, Pending>();
const TTL_MS = 30 * 60 * 1000;

function prune(): void {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > TTL_MS) pending.delete(k);
}

const b64url = (b: Buffer): string => b.toString("base64url");

/** The state the relay page reads: {r: return URL, n: nonce, p: provider name}. */
export function encodeState(returnUrl: string, nonce: string, provider: Provider): string {
  return b64url(Buffer.from(JSON.stringify({ r: returnUrl, n: nonce, p: provider === "anilist" ? "AniList" : "MyAnimeList" })));
}

export function nonceOf(state: unknown): string | null {
  if (typeof state !== "string" || !state) return null;
  try {
    const n = (JSON.parse(Buffer.from(state, "base64url").toString("utf8")) as { n?: unknown }).n;
    return typeof n === "string" && n ? n : null;
  } catch {
    return null;
  }
}

/** Step 1: the provider's sign-in URL, and the nonce the client polls with. */
export function start(provider: Provider, userId: string, returnUrl: string): { authUrl: string; state: string } {
  prune();
  const nonce = randomBytes(16).toString("hex");
  const verifier = b64url(randomBytes(48)); // 64 chars (PKCE allows 43-128)
  pending.set(nonce, { userId, provider, verifier, at: Date.now() });
  const state = encodeURIComponent(encodeState(returnUrl, nonce, provider));
  const authUrl = provider === "anilist"
    ? `https://anilist.co/api/v2/oauth/authorize?client_id=${ANILIST_CLIENT_ID}&response_type=token&state=${state}`
    // MAL accepts only the "plain" challenge method.
    : `https://myanimelist.net/v1/oauth2/authorize?response_type=code&client_id=${MAL_CLIENT_ID}`
      + `&code_challenge=${verifier}&code_challenge_method=plain&state=${state}`;
  return { authUrl, state: nonce };
}

/** Step 2 (public route): what the relay forwarded. Stores the result for poll(). */
export async function complete(query: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  prune();
  const nonce = nonceOf(query.state);
  const p = nonce ? pending.get(nonce) : undefined;
  if (!p || p.done || p.error) return { ok: false, message: "This sign-in link has expired or was already used. Start it again from the app." };
  const name = p.provider === "anilist" ? "AniList" : "MyAnimeList";
  if (query.error) {
    p.error = `${name} sign-in was cancelled (${String(query.error_description ?? query.error)}).`;
    return { ok: false, message: p.error };
  }
  try {
    if (p.provider === "anilist") {
      const token = typeof query.access_token === "string" ? query.access_token : "";
      if (!token) throw new Error("AniList didn't return a token.");
      const secs = Number(query.expires_in);
      p.done = { accessToken: token, refreshToken: null, expiresAt: secs > 0 ? new Date(Date.now() + secs * 1000).toISOString() : null };
    } else {
      const code = typeof query.code === "string" ? query.code : "";
      if (!code) throw new Error("MyAnimeList didn't return a code.");
      p.done = await malToken({ grant_type: "authorization_code", code, code_verifier: p.verifier });
    }
    return { ok: true, message: `${name} is connected. You can close this tab and go back to Renzo.` };
  } catch (e) {
    p.error = e instanceof Error ? e.message : String(e);
    return { ok: false, message: p.error };
  }
}

/** Step 3: the poller. 403 = not this user's; pending = keep polling. */
export function poll(nonce: string, userId: string): { forbidden: true } | { pending: true } | { error: string } | { tokens: OauthTokens; provider: Provider } {
  prune();
  const p = pending.get(nonce);
  if (!p || p.userId !== userId) return { forbidden: true };
  if (p.error) { pending.delete(nonce); return { error: p.error }; }
  if (!p.done) return { pending: true };
  pending.delete(nonce);
  return { tokens: p.done, provider: p.provider };
}

/** Refresh an expiring MAL token (AniList's last a year and can't be refreshed). Throws on failure. */
export async function refresh(provider: Provider, refreshToken: string): Promise<OauthTokens> {
  if (provider !== "myanimelist") throw new Error(`${provider} tokens can't be refreshed; connect again`);
  return malToken({ grant_type: "refresh_token", refresh_token: refreshToken });
}

async function malToken(form: Record<string, string>): Promise<OauthTokens> {
  const r = await fetch("https://myanimelist.net/v1/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...form, client_id: MAL_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) {
    log.warn(`MAL token request (${form.grant_type}) failed: HTTP ${r.status}`);
    throw new Error(`MyAnimeList refused the sign-in (HTTP ${r.status}).`);
  }
  const t = (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!t.access_token) throw new Error("MyAnimeList didn't return a token.");
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? null,
    expiresAt: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null,
  };
}
