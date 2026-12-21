import { Router, type Request, type Response } from "express";
import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import * as oauth from "../services/oauth.js";
import { logger } from "../logger.js";
import { db } from "../db.js";
import * as auth from "../services/auth.js";
import * as tvpairing from "../services/tvpairing.js";
import { clientIp } from "../services/netip.js";
import * as rd from "../services/realdebrid.js";
import * as ad from "../services/alldebrid.js";
import * as mailer from "../services/mailer.js";
import { isTrackStatus } from "../services/tracker.js";
import { jimakuKeyValid } from "../services/captions.js";
import * as library from "../services/library.js";
import { rm } from "node:fs/promises";
import type { AuthedRequest } from "../services/auth.js";
import type { Role, InviteRecord, SmtpSettings, ThemeSettings, AddDefaults } from "../types.js";

const log = logger("auth-routes");
export const authRoutes = Router();

function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      // The scrypt queue was full (setup, invite accept, a password change):
      // a temporary refusal, not a server fault.
      if (e instanceof auth.AuthBusyError) {
        if (!res.headersSent) res.status(503).set("Retry-After", "2").json({ error: e.message });
        return;
      }
      log.error(req.method, req.path, String(e));
      if (!res.headersSent) res.status(500).json({ error: String(e instanceof Error ? e.message : e) });
    });
  };
}

// clientIp(): the proxy-attested client when the socket peer is a trusted proxy
// (cloudflared on this host), else the socket peer itself. It is the only
// address these routes name — limiter keys, log lines, and the "requested from"
// shown to a person approving a TV. See services/netip.ts.

function publicUser(u: {
  id: string; username: string; role: string; email?: string;
  realDebridToken?: string; anilistToken?: string; malToken?: string; kitsuToken?: string; theme?: ThemeSettings;
  allDebridKey?: string; debrid?: "realdebrid" | "alldebrid";
  downloadsDenied?: boolean; addDefaults?: AddDefaults; autoStatus?: boolean; ccLang?: string; jimakuKey?: string;
  avatarBase64?: string; avatarContentType?: string; tourVersion?: number;
}) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    email: u.email ?? null,
    realDebridConnected: Boolean(u.realDebridToken),
    allDebridConnected: Boolean(u.allDebridKey),
    debrid: u.debrid ?? null,
    jimakuConnected: Boolean(u.jimakuKey),
    anilistConnected: Boolean(u.anilistToken),
    malConnected: Boolean(u.malToken),
    kitsuConnected: Boolean(u.kitsuToken),
    theme: u.theme ?? null,
    downloadsDenied: Boolean(u.downloadsDenied),
    addDefaults: u.addDefaults ?? null,
    autoStatus: u.autoStatus !== false, // default on
    ccLang: u.ccLang ?? "en",           // preferred caption language (default English)
    avatarBase64: u.avatarBase64 ?? null,
    avatarContentType: u.avatarContentType ?? null,
    tourVersion: u.tourVersion ?? 0,
  };
}

// --- Session state ----------------------------------------------------------
authRoutes.get("/me", wrap(async (req, res) => {
  if (config.authDisabled) {
    // Same LAN-only rule as requireAuth: a tunnel visitor is not told it is the owner.
    if (!auth.authDisabledAllowed(req)) {
      return res.status(403).json({ error: "This server has sign-in disabled and only answers its local network" });
    }
    return res.json({ user: { id: "system", username: "local", role: "owner" }, authDisabled: true });
  }
  if (auth.setupRequired()) return res.json({ setupRequired: true });
  const token = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  const user = auth.sessionUser(token);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  // The same upkeep requireAuth does. This is the call every client makes at
  // launch, so it is where a device that missed a rotation (the response that
  // carried it was lost) is handed the current token back, and where a due
  // rotation lands on a response the client is certain to read.
  const refreshed = auth.maintainSession(token, req.secure);
  if (refreshed) res.append("Set-Cookie", refreshed);
  res.json({ user: publicUser(user) });
}));

// --- First-run setup: create the admin account ------------------------------
// `setupClaimed` closes a TOCTOU: it's set synchronously before the first await
// (scrypt), so a second concurrent /setup sees it and is rejected — preventing
// two admins from being minted in the first-run window.
let setupClaimed = false;
authRoutes.post("/setup", wrap(async (req, res) => {
  if (config.authDisabled) return res.status(400).json({ error: "auth is disabled" });
  if (setupClaimed || !auth.setupRequired()) return res.status(403).json({ error: "already set up" });
  setupClaimed = true;
  try {
    const user = await auth.createUser(String(req.body?.username ?? ""), String(req.body?.password ?? ""), "owner");
    log.info(`owner account created: ${user.username}`);
    const token = await auth.createSession(user.id, deviceNameFromRequest(req));
    res.setHeader("Set-Cookie", auth.sessionCookie(token, config.sessionTtlDays * 24 * 3600, req.secure));
    res.json({ user: publicUser(user) });
  } catch (e) {
    setupClaimed = false; // allow the owner to retry after a validation error
    throw e;
  }
}));

// --- Login / logout ---------------------------------------------------------
authRoutes.post("/login", wrap(async (req, res) => {
  if (config.authDisabled) return res.status(400).json({ error: "auth is disabled" });
  const ip = clientIp(req);
  const username = typeof req.body?.username === "string" ? req.body.username : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const user = db.getUserByName(username);
  // A network this account has signed in from with its password: exempt from
  // the per-account throttle
  // and served in scrypt's priority lane, so a flood of strangers guessing
  // this name can neither lock its owner out nor crowd them out.
  const trusted = user ? auth.trustedClient(user, ip) : false;
  // Checked before the attempt is reserved, and nothing awaits between here
  // and verifyPassword taking its scrypt slot, so a login that passes this
  // check is never refused for load half-way through.
  if (auth.authBusy(trusted)) return res.status(503).json({ error: "Server is busy — try again in a moment" });
  // Reserved synchronously (counted as a failure until proven otherwise), so
  // parallel requests cannot all slip past one "allowed" check.
  const gate = auth.beginLogin(ip, username, trusted);
  if (!gate.ok) {
    const mins = Math.ceil(gate.retryAfterSec / 60);
    return res.status(429).set("Retry-After", String(gate.retryAfterSec)).json({
      error: gate.retryAfterSec > 90
        ? `Too many failed attempts — try again in ${mins} minutes`
        : `Too many failed attempts — try again in ${gate.retryAfterSec} seconds`,
    });
  }
  const ok = user
    ? await auth.verifyPassword(password, user.passHash, trusted)
    : (await auth.dummyVerify(password), false); // equalize timing for unknown users
  if (!ok || !user) {
    return res.status(401).json({ error: "Invalid username or password" });
  }
  auth.loginSucceeded(gate.ticket, user, ip); // persisted by createSession's save below
  log.info(`login ok: ${user.username} from ${ip}`);
  // "Remember me" (default on): a persistent cookie kept for the full session
  // TTL. Unchecked: a session cookie the browser drops when it closes. Recorded
  // on the session so a later rotation re-issues the same kind of cookie.
  const remember = req.body?.remember !== false;
  const token = await auth.createSession(user.id, deviceNameFromRequest(req), remember);
  const maxAge = remember ? config.sessionTtlDays * 24 * 3600 : null;
  res.setHeader("Set-Cookie", auth.sessionCookie(token, maxAge, req.secure));
  res.json({ user: publicUser(user) });
}));

authRoutes.post("/logout", wrap(async (req, res) => {
  const token = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  await auth.destroySession(token);
  res.setHeader("Set-Cookie", auth.sessionCookie("", 0, req.secure));
  res.json({ ok: true });
}));

// --- TV pairing (OAuth device-authorisation shape) ---------------------------
// /code and /poll are UNAUTHENTICATED: they run on a device that has no session
// yet. /lookup, /approve and /deny require a normal session, because the
// approver's identity IS the identity granted — a username in the body is never
// read for any of them.
const TV_ERRORS: Record<tvpairing.PairError, { status: number; error: string }> = {
  unknown:   { status: 404, error: "That code isn't recognised — check it and try again" },
  expired:   { status: 410, error: "That code has expired — start pairing again on the TV" },
  locked:    { status: 429, error: "Too many attempts for that code — start pairing again on the TV" },
  used:      { status: 409, error: "That code has already been used" },
  throttled: { status: 429, error: "Too many attempts — try again in 15 minutes" },
};

// TV pairing is a permanent part of the API — there is no TV_PAIRING flag any
// more (removed 2026-08-18). It used to ship opt-in while the controls in
// RENZO-TV-PAIRING-REPLY.md §3 were unfinished; those are fixed and verified
// (see RENZO-TV-PAIRING-REPLY-2.md), so the endpoints always exist.
//
// Note what this means for clients: they feature-detect the flow by looking for
// a 404, so the option is now always offered. Nothing here can grant anything
// without an approval from a signed-in user — /tv/code and /tv/poll are the
// only unauthenticated routes, and neither mints a session on its own.

// Bodies here are JSON from an UNAUTHENTICATED caller, so a field can be any
// JSON value. `String(x)` is not safe on all of them: `{"deviceName":{"toString":1}}`
// makes String() throw ("Cannot convert object to primitive value"), which used
// to come back as a 500 with the raw exception text in it. A non-string field is
// simply not a value we accept.
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

// A best-effort label so "your devices" isn't a column of blanks. Direct port
// of Shiori's AuthController.DeviceNameFromRequest (AuthController.cs:481-494),
// same order and same strings, so a row means the same thing in both apps.
//
// Order matters: "Renzo" is tested first because the Hub's User-Agent also
// contains "Android"/"Windows", and "Renzo app" is the more useful label. The
// Hub has always sent an identifying User-Agent for exactly this purpose —
// nothing on this side was reading it.
function deviceNameFromRequest(req: Request): string | undefined {
  const ua = str(req.headers["user-agent"]);
  if (!ua.trim()) return undefined;
  const has = (needle: string) => ua.toLowerCase().includes(needle.toLowerCase());
  if (has("Renzo")) return "Renzo app";
  if (has("Android")) return "Android";
  if (has("iPhone") || has("iPad")) return "iOS";
  if (has("Windows")) return "Windows";
  if (has("Macintosh")) return "Mac";
  if (has("Linux")) return "Linux";
  return "Browser";
}

// Absolute, because the TV prints it verbatim. Prefer the configured public URL
// — but only when it is actually reachable from another device: .env.example
// ships PUBLIC_URL=http://localhost:8787, and printing "localhost" on a
// television is worse than useless, so a loopback value falls through to the
// host this request really arrived on. The Host header is client-controlled, so
// it is only echoed back to the caller (never used for a redirect) and is
// shape-checked first.
function verificationUrl(req: Request): string {
  if (config.publicUrlUsable) return `${config.publicUrl}/tv`;
  const host = str(req.headers.host).trim();
  const safe = /^[A-Za-z0-9.\-:[\]]{1,255}$/.test(host) ? host : `localhost:${config.port}`;
  return `${req.protocol}://${safe}/tv`;
}

// Every pairing endpoint is keyed on clientIp(): the RESOLVED client, i.e. the
// socket peer for a direct LAN device and the Cloudflare-attested visitor for
// anything that came down the tunnel. The transport peer alone cannot do this
// job here — cloudflared runs on this host, so every internet request has peer
// 127.0.0.1: one shared rate-limit bucket for the entire internet, and a
// "Requested from" line that reads 127.0.0.1 for the living-room TV and for an
// attacker abroad alike. Trusting only loopback (config.trustProxy) is what
// makes the resolved value unforgeable from the LAN — see services/netip.ts.
authRoutes.post("/tv/code", wrap(async (req, res) => {
  const ip = clientIp(req);
  let refused: tvpairing.RefuseReason | undefined;
  const p = tvpairing.createRequest(str(req.body?.deviceName), ip, (why) => { refused = why; });
  if (!p) {
    // 503 for a full instance, 429 for this caller asking too often — see
    // RefuseReason. Clients hide the feature on an unexpected status, so a
    // transient capacity limit must not look like "not supported".
    return refused === "full"
      ? res.status(503).json({ error: "Too many devices are pairing right now — try again in a minute" })
      : res.status(429).json({ error: "Too many pairing requests — try again later" });
  }
  // Log the device and where it came from, NEVER either code: the deviceCode is
  // a credential, and the userCode is enough for someone to approve a device.
  log.info(`tv pairing requested: "${p.deviceName}" from ${ip}`);
  res.json({
    userCode: p.userCode,
    deviceCode: p.deviceCode,
    verificationUrl: verificationUrl(req),
    expiresIn: tvpairing.EXPIRES_IN_S,
    interval: tvpairing.INTERVAL_S,
  });
}));

authRoutes.post("/tv/poll", wrap(async (req, res) => {
  const r = tvpairing.poll(str(req.body?.deviceCode));
  if (r.status !== "approved") return res.json({ status: r.status });
  const user = db.getUser(r.userId);
  if (!user) return res.json({ status: "expired" }); // approver disappeared between approve and poll
  // A TV session, not a browser one: same shape and the same instant
  // revocation, but its own (longer) lifetime, because nobody is sitting at a
  // television to sign it in again. Persistent cookie for the same reason — its
  // browser process restarting must not end the pairing.
  const token = await auth.createSession(user.id, r.deviceName, true, true);
  res.setHeader("Set-Cookie", auth.sessionCookie(token, config.tvSessionTtlDays * 24 * 3600, req.secure));
  log.info(`tv paired: "${r.deviceName}" as ${user.username}`);
  res.json({ status: "approved", user: publicUser(user) });
}));

// What am I about to approve? Shown before anything is granted.
authRoutes.post("/tv/lookup", auth.requireAuth, wrap(async (req: AuthedRequest, res) => {
  const r = tvpairing.lookup(str(req.body?.userCode), clientIp(req));
  if (!r.ok) return res.status(TV_ERRORS[r.error].status).json({ error: TV_ERRORS[r.error].error });
  res.json(r.view);
}));

authRoutes.post("/tv/approve", auth.requireAuth, wrap(async (req: AuthedRequest, res) => {
  const r = tvpairing.approve(str(req.body?.userCode), req.user!.id, clientIp(req));
  if (!r.ok) return res.status(TV_ERRORS[r.error].status).json({ error: TV_ERRORS[r.error].error });
  res.json({ ok: true, deviceName: r.view.deviceName });
}));

authRoutes.post("/tv/deny", auth.requireAuth, wrap(async (req: AuthedRequest, res) => {
  const r = tvpairing.deny(str(req.body?.userCode), clientIp(req));
  if (!r.ok) return res.status(TV_ERRORS[r.error].status).json({ error: TV_ERRORS[r.error].error });
  res.json({ ok: true });
}));

// --- Invite acceptance (public) ---------------------------------------------
authRoutes.get("/invite/:token", wrap(async (req, res) => {
  const inv = db.getInvite(req.params.token);
  if (!inv || inv.usedAt || new Date(inv.expiresAt).getTime() < Date.now()) {
    return res.status(404).json({ valid: false, error: "This invite is invalid or has expired" });
  }
  res.json({ valid: true, role: inv.role, username: inv.username ?? null, presetUsername: Boolean(inv.username) });
}));

authRoutes.post("/invite/accept", wrap(async (req, res) => {
  const inv = db.getInvite(String(req.body?.token ?? ""));
  if (!inv || inv.usedAt || new Date(inv.expiresAt).getTime() < Date.now()) {
    return res.status(404).json({ error: "This invite is invalid or has expired" });
  }
  // Claimed synchronously, before the scrypt await: marking it used only after
  // createUser let parallel accepts of one link each mint an account. A failed
  // accept (bad password shape, taken name) releases it for another try.
  inv.usedAt = new Date().toISOString();
  let user;
  try {
    const username = inv.username || String(req.body?.username ?? "");
    user = await auth.createUser(username, String(req.body?.password ?? ""), inv.role, inv.email);
  } catch (e) {
    inv.usedAt = undefined;
    throw e;
  }
  await db.save();
  const token = await auth.createSession(user.id, deviceNameFromRequest(req));
  res.setHeader("Set-Cookie", auth.sessionCookie(token, config.sessionTtlDays * 24 * 3600, req.secure));
  log.info(`invite accepted: ${user.username} (${inv.role})`);
  res.json({ user: publicUser(user) });
}));

// --- Password reset (public; username-gated + no account enumeration) -------
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

// Requires the USERNAME. Always responds identically so it can't be used to
// discover which accounts (or emails) exist. Only sends a link when the account
// exists, has an email, and SMTP is configured.
authRoutes.post("/forgot", wrap(async (req, res) => {
  const startedAt = Date.now();
  const ip = clientIp(req);
  // Limited per /64, per /48 and globally (see forgotAllowed). A refusal does
  // no work at all, so it is answered at once — it reveals nothing about the
  // account, only about the caller's own rate.
  if (!auth.forgotAllowed(ip)) {
    return res.status(429).set("Retry-After", "900").json({ error: "Too many requests — try again in 15 minutes" });
  }
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const user = username ? db.getUserByName(username) : undefined;
  // A link mailed in the last few minutes is left alone (resetTokenFresh):
  // not replaced, not re-sent.
  if (user && user.id !== "system" && user.email && mailer.smtpConfigured() && !auth.resetTokenFresh(user)) {
    const token = randomBytes(24).toString("base64url");
    user.resetToken = token;
    user.resetExpires = Date.now() + auth.RESET_TTL_MS;
    // Not awaited: a slow disk write would make "this account exists and has
    // an email" measurable. The token is live in memory either way.
    db.save().catch((e) => log.warn("reset token save failed", String(e)));
    const link = `${config.publicUrl}/?reset=${token}`;
    mailer.sendMail(
      user.email,
      "Reset your Renzo password",
      `<p>A password reset was requested for <b>${escapeHtml(user.username)}</b>.</p>
       <p><a href="${link}">Reset your password</a> — valid for 30 minutes.</p>
       <p>If you didn't request this, ignore this email.</p>`,
      `Reset your Renzo password: ${link} (valid 30 minutes). If you didn't request this, ignore this email.`,
    ).catch((e) => log.warn("reset mail failed", String(e)));
  }
  // Every accepted request is answered after the same padded delay, whatever
  // happened above — a timer, not a scrypt, so a /forgot flood can never take
  // sign-ins' scrypt slots.
  await auth.forgotPace(startedAt);
  res.json({ ok: true });
}));

// Validate a reset token for the reset page.
authRoutes.get("/reset/:token", wrap(async (req, res) => {
  const user = db.users().find((u) => u.resetToken === req.params.token && (u.resetExpires ?? 0) > Date.now());
  if (!user) return res.status(404).json({ valid: false, error: "This reset link is invalid or has expired" });
  res.json({ valid: true, username: user.username });
}));

authRoutes.post("/reset", wrap(async (req, res) => {
  const token = String(req.body?.token ?? "");
  const user = token
    ? db.users().find((u) => u.resetToken === token && (u.resetExpires ?? 0) > Date.now())
    : undefined;
  if (!user) return res.status(400).json({ error: "This reset link is invalid or has expired" });
  const password = String(req.body?.password ?? "");
  const shapeErr = auth.validCredentialShape(user.username, password);
  if (shapeErr) return res.status(400).json({ error: shapeErr });
  user.passHash = await auth.hashPassword(password);
  user.resetToken = undefined;
  user.resetExpires = undefined;
  await db.removeSessionsForUser(user.id); // a reset invalidates every existing session
  await db.save();
  const session = await auth.createSession(user.id, deviceNameFromRequest(req));
  res.setHeader("Set-Cookie", auth.sessionCookie(session, config.sessionTtlDays * 24 * 3600, req.secure));
  log.info(`password reset completed: ${user.username}`);
  res.json({ user: publicUser(user) });
}));

// --- Authenticated self-service ---------------------------------------------
// Where the relay page sends the browser after an AniList/MAL sign-in. Public:
// it often finishes in a browser that isn't signed in here (Hub opens the system
// browser); only a one-time random nonce this server minted is accepted.
authRoutes.get("/oauth/return", wrap(async (req, res) => {
  const r = await oauth.complete(req.query as Record<string, unknown>);
  const esc = r.message.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  res.status(r.ok ? 200 : 400).type("html").send(
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Renzo</title></head><body style="font-family:system-ui,sans-serif;background:#0b0b0f;color:#e6e6ea;display:grid;place-items:center;min-height:100vh;margin:0">'
    + `<main style="max-width:28rem;padding:2rem;text-align:center"><p>${esc}</p><p><a style="color:#9ab4ff" href="/">Open Renzo</a></p></main></body></html>`,
  );
}));

// (mounted behind requireAuth in server.ts via the /api/account prefix)
export const accountRoutes = Router();

accountRoutes.post("/password", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.id === "system") return res.status(400).json({ error: "auth is disabled" });
  // Rate-limited per account: the current password is the only thing between
  // a borrowed session and a permanent takeover (see beginReauth).
  if (auth.authBusy(true)) return res.status(503).json({ error: "Server is busy — try again in a moment" });
  const reauth = auth.beginReauth(user.id);
  if (!reauth) return res.status(429).json({ error: "Too many wrong passwords — try again in 15 minutes" });
  const ok = await auth.verifyPassword(String(req.body?.currentPassword ?? ""), user.passHash, true);
  if (!ok) return res.status(403).json({ error: "Current password is incorrect" });
  auth.reauthSucceeded(reauth);
  const next = String(req.body?.newPassword ?? "");
  const shapeErr = auth.validCredentialShape(user.username, next);
  if (shapeErr) return res.status(400).json({ error: shapeErr });
  user.passHash = await auth.hashPassword(next);
  // A reset link mailed before the change must not undo it.
  user.resetToken = undefined;
  user.resetExpires = undefined;
  await db.save();
  // Revoke every other session, then reissue a fresh cookie for this caller so
  // a stolen/old session can't survive a password change.
  const currentToken = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  // Read the caller's own session BEFORE revoking, and carry its identity into
  // the replacement. Minting a bare createSession(user.id) took the defaults
  // (remember = true, tv = false), which silently DEMOTED a paired TV that
  // changed its own password: it lost `tv`, lost its deviceName, and dropped
  // from tvSessionTtlDays (365) to sessionTtlDays (30) — while an unchecked
  // "remember me" was promoted to a persistent cookie, the exact swap the
  // `remember` field exists to prevent. Match prevToken too: the caller may be
  // on the token its session most recently replaced.
  const mine = currentToken
    ? db.getSession(currentToken) ?? db.getSessionByPrevToken(currentToken)
    : undefined;
  await db.removeSessionsForUser(user.id, currentToken);
  const wasTv = Boolean(mine?.tv);
  const remember = mine?.remember !== false;
  const fresh = await auth.createSession(user.id, mine?.deviceName, remember, wasTv);
  await db.removeSession(currentToken ?? "");
  // Derive the cookie's lifetime from the session we actually minted rather
  // than hardcoding sessionTtlDays, or a TV's 365-day session would sit behind
  // a 30-day cookie.
  const ttlDays = wasTv ? config.tvSessionTtlDays : config.sessionTtlDays;
  const maxAge = remember ? ttlDays * 24 * 3600 : null;
  res.setHeader("Set-Cookie", auth.sessionCookie(fresh, maxAge, req.secure));
  res.json({ ok: true });
}));

// --- My devices (active sessions) -------------------------------------------
// A paired TV in a shared room stays signed in indefinitely by design, so the
// account surface has to be able to see and kill it. `id` is a sha256-derived
// handle, never the session token — the page can list and revoke devices
// without ever holding a live credential.
accountRoutes.get("/sessions", wrap(async (req: AuthedRequest, res) => {
  const current = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  const now = Date.now();
  const mine = db.sessions().filter(
    (s) => s.userId === req.user!.id && new Date(s.expiresAt).getTime() > now,
  );
  res.json(
    mine
      .map((s) => ({
        id: auth.stableSessionId(s),
        deviceName: s.deviceName ?? null,
        // A paired television, so the list can say so rather than showing it as
        // an anonymous browser that has been signed in for a year.
        tv: Boolean(s.tv),
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastSeenAt: auth.sessionLastSeen(s),
        // `current` must also match the token this session most recently
        // replaced — a request can legitimately arrive on it during the
        // rotation grace, and marking the wrong row "this device" would invite
        // someone to revoke the one they are actually using.
        current: Boolean(current) && (s.token === current || s.prevToken === current),
      }))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)),
  );
}));

accountRoutes.delete("/sessions/:id", wrap(async (req: AuthedRequest, res) => {
  // Scoped to the caller's OWN sessions, so a handle from another account (or a
  // guessed one) can never revoke someone else's device.
  const target = db.sessions().find(
    (s) => s.userId === req.user!.id && auth.stableSessionId(s) === req.params.id,
  );
  if (!target) return res.status(404).json({ error: "no such device" });
  const current = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
  await auth.destroySession(target.token);
  // Revoking the session you're using is effectively a logout — clear the cookie
  // too, or the browser keeps sending a token that no longer exists.
  // `current` may be the token this session most recently REPLACED — a request
  // can legitimately arrive on it during the rotation grace — so match both, or
  // revoking the device you're holding would leave its cookie in place.
  if (target.token === current || (current && target.prevToken === current)) {
    res.setHeader("Set-Cookie", auth.sessionCookie("", 0, req.secure));
  }
  log.info(`session revoked for ${req.user!.username}${target.deviceName ? ` ("${target.deviceName}")` : ""}`);
  res.json({ ok: true });
}));

// Save my appearance/theme (validated; applied client-side).
// --- Profile avatar (Shiori model: small base64 image on the user record) ---
const AVATAR_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const AVATAR_MAX_BYTES = 256 * 1024; // client resizes to ~128px, so this is generous
function avatarBytesValid(buf: Buffer, contentType: string): boolean {
  if (buf.length < 12) return false;
  if (contentType === "image/png") return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8;
  if (contentType === "image/webp") return buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

accountRoutes.post("/avatar", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  const { avatarBase64, contentType } = (req.body ?? {}) as { avatarBase64?: string | null; contentType?: string };
  if (avatarBase64 == null || avatarBase64 === "") {         // clear -> back to the initial
    user.avatarBase64 = undefined;
    user.avatarContentType = undefined;
    await db.save();
    return res.json({ ok: true, avatarBase64: null, avatarContentType: null });
  }
  const ct = String(contentType ?? "image/png").toLowerCase();
  if (!AVATAR_TYPES.has(ct)) return res.status(400).json({ error: "avatar must be png, jpeg or webp" });
  let buf: Buffer;
  try { buf = Buffer.from(avatarBase64, "base64"); } catch { return res.status(400).json({ error: "invalid image data" }); }
  if (!buf.length || buf.length > AVATAR_MAX_BYTES) return res.status(400).json({ error: "image too large (max 256KB — it should be resized client-side)" });
  if (!avatarBytesValid(buf, ct)) return res.status(400).json({ error: "image data does not match its type" });
  user.avatarBase64 = buf.toString("base64"); // re-encode: normalizes padding/whitespace
  user.avatarContentType = ct;
  await db.save();
  res.json({ ok: true, avatarBase64: user.avatarBase64, avatarContentType: ct });
}));

// Fetch a Gravatar for an email and return it as base64 (NOT stored until the
// user saves). Server-side because the web app's CSP (connect-src 'self')
// rightly blocks the browser from calling gravatar.com directly.
accountRoutes.post("/avatar/gravatar", wrap(async (req: AuthedRequest, res) => {
  const email = String((req.body as { email?: string })?.email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) return res.status(400).json({ error: "enter an email address" });
  const hash = createHash("md5").update(email).digest("hex");
  // d=404: no silhouette fallback — a missing gravatar is reported, not stored.
  const r = await fetch(`https://www.gravatar.com/avatar/${hash}?s=128&d=404`, { signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return res.status(404).json({ error: "no Gravatar found for that email" });
  if (!r.ok) return res.status(502).json({ error: `Gravatar returned ${r.status}` });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > AVATAR_MAX_BYTES) return res.status(502).json({ error: "Gravatar image unusable" });
  const ct = (r.headers.get("content-type") ?? "image/png").split(";")[0]!.trim().toLowerCase();
  if (!AVATAR_TYPES.has(ct)) return res.status(502).json({ error: "Gravatar returned an unsupported format" });
  res.json({ avatarBase64: buf.toString("base64"), avatarContentType: ct });
}));

accountRoutes.post("/theme", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.id === "system") return res.status(400).json({ error: "auth is disabled" });
  const body = req.body ?? {};
  const hex = (v: unknown) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined);
  const theme: ThemeSettings = {
    preset: (String(body.preset ?? "renzo").replace(/[^\w-]/g, "").slice(0, 32)) || "renzo",
  };
  const accent = hex(body.accent); if (accent) theme.accent = accent;
  const bg = hex(body.bg); if (bg) theme.bg = bg;
  user.theme = theme;
  await db.save();
  res.json(publicUser(user));
}));

// Remember that I finished (or skipped) the walkthrough, so it shows once per
// account on every device — Shiori keeps the same flag in its preferences blob.
accountRoutes.post("/tour", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.id === "system") return res.status(400).json({ error: "auth is disabled" });
  const version = Number((req.body ?? {}).version);
  if (!Number.isInteger(version) || version < 0 || version > 1000) return res.status(400).json({ error: "bad version" });
  user.tourVersion = version;
  await db.save();
  res.json(publicUser(user));
}));

// Change my own email (used for password-reset delivery).
// Requires the current password: the email is where reset links go, so a
// session alone (a stolen cookie, an unlocked device) could otherwise point it
// at an attacker's inbox and turn a borrowed session into a permanent account.
accountRoutes.post("/email", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.id === "system") return res.status(400).json({ error: "auth is disabled" });
  const email = String(req.body?.email ?? "").trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: "Invalid email address" });
  }
  if ((email || undefined) !== user.email) {
    const current = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!current) return res.status(403).json({ error: "Enter your current password to change your email" });
    if (auth.authBusy(true)) return res.status(503).json({ error: "Server is busy — try again in a moment" });
    const reauth = auth.beginReauth(user.id); // same per-account limit as /password
    if (!reauth) return res.status(429).json({ error: "Too many wrong passwords — try again in 15 minutes" });
    if (!(await auth.verifyPassword(current, user.passHash, true))) {
      return res.status(403).json({ error: "Current password is incorrect" });
    }
    auth.reauthSucceeded(reauth);
    // A reset link already mailed to the old address stops working.
    user.resetToken = undefined;
    user.resetExpires = undefined;
  }
  user.email = email || undefined;
  await db.save();
  res.json(publicUser(user));
}));

// Per-user "on add" defaults (tracking status / auto-download / folder). All
// inputs validated; the folder is checked against the user's own folders at
// apply time, so a stale value can never leak or mis-file.
accountRoutes.post("/add-defaults", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.id === "system") return res.status(400).json({ error: "auth is disabled" });
  const body = req.body ?? {};
  const defaults: AddDefaults = {};
  const track = String(body.track ?? "").trim();
  if (track) {
    if (!isTrackStatus(track)) return res.status(400).json({ error: "invalid tracking status" });
    defaults.track = track;
  }
  if (body.autoDownload === true) defaults.autoDownload = true;
  const folder = String(body.folder ?? "").trim();
  if (folder) {
    if (!/^[A-Za-z0-9 _-]{1,48}$/.test(folder)) return res.status(400).json({ error: "invalid folder name" });
    defaults.folder = folder;
  }
  user.addDefaults = Object.keys(defaults).length ? defaults : undefined;
  if ("autoStatus" in body) user.autoStatus = Boolean(body.autoStatus); // auto-update tracking status
  if ("ccLang" in body) {
    const cc = String(body.ccLang ?? "").trim().toLowerCase();
    user.ccLang = /^(off|[a-z]{2,3})$/.test(cc) ? cc : "en"; // preferred caption language
  }
  await db.save();
  res.json(publicUser(user));
}));

// --- Per-user AniList/MAL OAuth, no broker (services/oauth.ts) ---------------
// start mints the provider URL; the provider returns through the static relay
// page to the public /api/auth/oauth/return below; the client polls until the
// tokens land on THIS user. Kitsu is deliberately absent: it uses the OAuth2
// password grant and has no authorize URL (its /api/oauth/authorize answers
// HTTP 500 for third parties), so it is connected by pasting a token below.
const OAUTH_PROVIDERS: Record<string, oauth.Provider> = { anilist: "anilist", mal: "myanimelist" };

accountRoutes.post("/oauth/:provider/start", wrap(async (req: AuthedRequest, res) => {
  const p = OAUTH_PROVIDERS[String(req.params.provider)];
  if (!p) return res.status(400).json({ error: "unknown provider" });
  // PUBLIC_URL when set: behind a proxy we don't trust req.protocol may say http.
  const base = config.publicUrlUsable ? config.publicUrl : `${req.protocol}://${req.get("host")}`;
  res.json(oauth.start(p, req.user!.id, `${base}/api/auth/oauth/return`)); // { authUrl, state }
}));

accountRoutes.post("/oauth/:provider/poll", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (!OAUTH_PROVIDERS[String(req.params.provider)]) return res.status(400).json({ error: "unknown provider" });
  const state = String((req.body as { state?: string })?.state ?? "");
  if (!state) return res.status(400).json({ error: "state required" });
  const r = oauth.poll(state, user.id);
  if ("forbidden" in r) return res.status(403).json({ error: "this sign-in was not started by you; start it again" });
  if ("pending" in r) return res.json({ pending: true });
  if ("error" in r) return res.status(502).json({ error: r.error });
  const t = r.tokens;
  if (r.provider === "anilist") {
    user.anilistToken = t.accessToken;
    user.anilistRefresh = t.refreshToken ?? undefined;
    user.anilistExpiresAt = t.expiresAt ?? undefined;
  } else {
    user.malToken = t.accessToken;
    user.malRefresh = t.refreshToken ?? undefined;
    user.malExpiresAt = t.expiresAt ?? undefined;
  }
  await db.save();
  res.json({ connected: true, user: publicUser(user) });
}));

accountRoutes.post("/trackers", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  // A pasted token replaces the whole connection: the old refresh token and
  // expiry belonged to the previous account, and the next refresh used them,
  // so writes went back to that account (review finding 45).
  if ("anilistToken" in (req.body ?? {})) {
    user.anilistToken = String(req.body.anilistToken ?? "").trim() || undefined;
    user.anilistRefresh = undefined;
    user.anilistExpiresAt = undefined;
  }
  if ("malToken" in (req.body ?? {})) {
    user.malToken = String(req.body.malToken ?? "").trim() || undefined;
    user.malRefresh = undefined;
    user.malExpiresAt = undefined;
  }
  if ("kitsuToken" in (req.body ?? {})) {
    user.kitsuToken = String(req.body.kitsuToken ?? "").trim() || undefined;
    user.kitsuRefresh = undefined;
    user.kitsuExpiresAt = undefined;
  }
  await db.save();
  res.json(publicUser(user));
}));

// Connect / update Real-Debrid (validated before saving; premium is required
// for actual downloads but we still store a valid free token).
accountRoutes.post("/realdebrid", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  const token = String(req.body?.token ?? "").trim();
  if (!token) {
    user.realDebridToken = undefined;
    await db.save();
    return res.json({ ...publicUser(user), premium: false });
  }
  // Trust the pasted token and persist it FIRST — a flaky/rate-limited validation
  // call must never discard a key the user just entered (the "not persisting" bug).
  user.realDebridToken = token;
  await db.save();
  // Refused outright = not saved: a wrong key was kept and shown as connected
  // (review finding 111). A failed check (timeout, outage) still keeps it.
  const { acct, invalid } = await rd.checkToken(token);
  if (invalid) {
    user.realDebridToken = undefined;
    await db.save();
    return res.status(400).json({ error: "Real-Debrid didn't accept that token" });
  }
  res.json({ ...publicUser(user), premium: acct ? rd.isPremium(acct) : false, username_rd: acct?.username });
}));

// Connect / update the per-user AllDebrid API key (alternative debrid provider).
accountRoutes.post("/alldebrid", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  const key = String(req.body?.key ?? "").trim();
  if (!key) { user.allDebridKey = undefined; await db.save(); return res.json(publicUser(user)); }
  // Persist first (see /realdebrid) so a flaky validation call can't drop the key.
  user.allDebridKey = key;
  await db.save();
  const { acct, invalid } = await ad.checkKey(key);
  if (invalid) {
    user.allDebridKey = undefined;
    await db.save();
    return res.status(400).json({ error: "AllDebrid didn't accept that key" });
  }
  res.json({ ...publicUser(user), premium: acct ? ad.isPremium(acct) : false, username_ad: acct?.username });
}));

// Preferred debrid provider when both are connected.
accountRoutes.post("/debrid", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  const p = String(req.body?.provider ?? "");
  user.debrid = p === "alldebrid" ? "alldebrid" : p === "realdebrid" ? "realdebrid" : undefined;
  await db.save();
  res.json(publicUser(user));
}));

// Connect / update the per-user Jimaku API key (anime subtitles). Validated.
accountRoutes.post("/jimaku", wrap(async (req: AuthedRequest, res) => {
  const user = req.user!;
  const key = String(req.body?.key ?? "").trim();
  if (!key) { user.jimakuKey = undefined; await db.save(); return res.json(publicUser(user)); }
  if (!(await jimakuKeyValid(key))) return res.status(400).json({ error: "Invalid Jimaku API key" });
  user.jimakuKey = key;
  await db.save();
  res.json(publicUser(user));
}));

// --- Staff: user management (owner + manager) -------------------------------
export const userAdminRoutes = Router();

function assignableRole(actorRole: string, requested: unknown): Role {
  const r = requested === "manager" ? "manager" : "user";
  // Only the owner can create managers; managers can only create plain users.
  return actorRole === "owner" ? r : "user";
}

userAdminRoutes.get("/", wrap(async (_req, res) => {
  res.json(db.users().filter((u) => u.id !== "system").map(publicUser));
}));

userAdminRoutes.post("/", wrap(async (req: AuthedRequest, res) => {
  const role = assignableRole(req.user!.role, req.body?.role);
  const user = await auth.createUser(
    String(req.body?.username ?? ""), String(req.body?.password ?? ""), role, String(req.body?.email ?? "") || undefined,
  );
  log.info(`${role} added: ${user.username} by ${req.user!.username}`);
  res.json(publicUser(user));
}));

// Owner-only: change a user's role.
userAdminRoutes.post("/:id/role", wrap(async (req: AuthedRequest, res) => {
  if (req.user!.role !== "owner") return res.status(403).json({ error: "owner only" });
  const target = db.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: "no such user" });
  if (target.role === "owner") return res.status(400).json({ error: "cannot change the owner's role" });
  const role: Role = req.body?.role === "manager" ? "manager" : "user";
  target.role = role;
  await db.save();
  log.info(`role changed: ${target.username} -> ${role}`);
  res.json(publicUser(target));
}));

// Deny / allow a user's downloads (streaming stays allowed). Same permission
// model as delete: managers may only touch plain users; the owner can't be denied.
userAdminRoutes.post("/:id/downloads", wrap(async (req: AuthedRequest, res) => {
  const actor = req.user!;
  const target = db.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: "no such user" });
  if (target.role === "owner") return res.status(400).json({ error: "cannot deny the owner" });
  if (actor.role !== "owner" && target.role !== "user") return res.status(403).json({ error: "managers can only manage users" });
  target.downloadsDenied = Boolean(req.body?.denied);
  await db.save();
  log.info(`downloads ${target.downloadsDenied ? "denied" : "allowed"}: ${target.username} by ${actor.username}`);
  res.json(publicUser(target));
}));

userAdminRoutes.delete("/:id", wrap(async (req: AuthedRequest, res) => {
  const actor = req.user!;
  if (req.params.id === actor.id) return res.status(400).json({ error: "cannot delete yourself" });
  const target = db.getUser(req.params.id);
  if (!target) return res.status(404).json({ error: "no such user" });
  if (target.role === "owner") return res.status(400).json({ error: "cannot delete the owner" });
  // Managers may only remove plain users.
  if (actor.role !== "owner" && target.role !== "user") return res.status(403).json({ error: "managers can only remove users" });
  await db.removeUser(target.id);
  // Their downloaded videos go with them: nothing else could ever reach or
  // delete those files again (review finding 46).
  const root = library.userRoot(target.id);
  if (/^[\w-]+$/.test(target.id)) {
    await rm(root, { recursive: true, force: true }).catch((e) => log.warn("user files", target.id, String(e)));
  }
  log.info(`user removed: ${target.username} by ${actor.username}`);
  res.json({ ok: true });
}));

// --- Invites (staff create; public accept) ----------------------------------
export const inviteRoutes = Router();

// Managers see and revoke only the invites they created themselves, which are
// always user-role ones. Listing every pending link handed a manager the
// owner's manager-role invites — redeemable by anyone holding the URL.
function inviteVisibleTo(actor: AuthedRequest["user"], i: InviteRecord): boolean {
  if (actor?.role === "owner") return true;
  return i.createdBy === actor?.id && i.role === "user";
}

inviteRoutes.get("/", wrap(async (req: AuthedRequest, res) => {
  const now = Date.now();
  res.json(db.invites()
    .filter((i) => !i.usedAt && new Date(i.expiresAt).getTime() > now && inviteVisibleTo(req.user, i))
    .map((i) => ({ token: i.token, role: i.role, email: i.email ?? null, username: i.username ?? null,
      expiresAt: i.expiresAt, url: `${config.publicUrl}/invite/${i.token}` })));
}));

inviteRoutes.post("/", wrap(async (req: AuthedRequest, res) => {
  const role: Role = req.user!.role === "owner" && req.body?.role === "manager" ? "manager" : "user";
  const invite: InviteRecord = {
    token: randomBytes(24).toString("base64url"),
    role,
    email: String(req.body?.email ?? "").trim() || undefined,
    username: String(req.body?.username ?? "").trim() || undefined,
    createdBy: req.user!.id,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
  };
  await db.addInvite(invite);
  const url = `${config.publicUrl}/invite/${invite.token}`;
  let emailed = false;
  if (invite.email && mailer.smtpConfigured()) {
    try {
      await mailer.sendMail(invite.email, "You're invited to Renzo",
        `<p>You've been invited to <b>Renzo</b>.</p><p><a href="${url}">Click here to set your password and join</a>.</p><p>This link expires in 7 days.</p>`);
      emailed = true;
    } catch (e) { log.warn("invite email failed", String(e)); }
  }
  log.info(`invite created (${role})${invite.email ? ` for ${invite.email}` : ""} by ${req.user!.username}`);
  res.json({ token: invite.token, role, url, emailed });
}));

inviteRoutes.delete("/:token", wrap(async (req: AuthedRequest, res) => {
  const inv = db.getInvite(req.params.token);
  if (!inv) return res.json({ ok: true }); // already gone: deleting stays idempotent
  if (!inviteVisibleTo(req.user, inv)) return res.status(404).json({ error: "no such invite" });
  await db.removeInvite(inv.token);
  res.json({ ok: true });
}));

// --- SMTP (owner-only) ------------------------------------------------------
export const smtpRoutes = Router();

function readSmtp(body: Record<string, unknown>, keepPass?: string): SmtpSettings {
  const passIn = String(body.pass ?? "");
  return {
    host: String(body.host ?? "").trim(),
    port: Number.parseInt(String(body.port ?? "587"), 10) || 587,
    secure: Boolean(body.secure),
    user: String(body.user ?? "").trim(),
    pass: passIn || keepPass || "", // blank keeps the existing password
    from: String(body.from ?? "").trim(),
  };
}

smtpRoutes.get("/", wrap(async (_req, res) => {
  res.json(mailer.smtpPublic());
}));

smtpRoutes.post("/", wrap(async (req, res) => {
  const b = req.body ?? {};
  if (!String(b.host ?? "").trim()) { await db.setSmtp(undefined); return res.json({ ok: true, cleared: true }); }
  const settings = readSmtp(b, db.smtp()?.pass);
  if (!settings.from) return res.status(400).json({ error: "From Address is required" });
  await db.setSmtp(settings);
  log.info("SMTP settings saved");
  res.json({ ok: true });
}));

smtpRoutes.post("/test", wrap(async (req: AuthedRequest, res) => {
  const to = String(req.body?.to ?? "").trim();
  if (!to) return res.status(400).json({ error: "recipient required" });
  if (!mailer.smtpConfigured()) return res.status(400).json({ error: "Save SMTP settings first" });
  await mailer.sendMail(to, "Renzo SMTP test", "<p>✅ Your Renzo SMTP settings work.</p>");
  res.json({ ok: true });
}));
