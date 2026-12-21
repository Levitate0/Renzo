import { test } from "node:test";
import assert from "node:assert/strict";
import * as oauth from "../src/services/oauth.js";

// The relay page reads {r, n, p} from the state; the return route finds the
// sign-in by n. Both sides must agree, and only the starter may collect it.
test("state round-trips the nonce, and the relay sees the return URL", () => {
  const s = oauth.encodeState("https://renzo.test/api/auth/oauth/return", "abc", "anilist");
  assert.equal(oauth.nonceOf(s), "abc");
  assert.deepEqual(JSON.parse(Buffer.from(s, "base64url").toString()),
    { r: "https://renzo.test/api/auth/oauth/return", n: "abc", p: "AniList" });
  for (const bad of [undefined, "", "!!", "e30"]) assert.equal(oauth.nonceOf(bad), null);
});

test("an AniList sign-in completes once, for the user who started it", async () => {
  const { authUrl, state: nonce } = oauth.start("anilist", "u1", "https://renzo.test/api/auth/oauth/return");
  const state = decodeURIComponent(new URL(authUrl).searchParams.get("state")!);
  assert.equal(oauth.nonceOf(state), nonce);
  assert.deepEqual(oauth.poll(nonce, "u1"), { pending: true });
  assert.deepEqual(oauth.poll(nonce, "u2"), { forbidden: true });
  assert.equal((await oauth.complete({ state, access_token: "tok", expires_in: "60" })).ok, true);
  assert.equal((await oauth.complete({ state, access_token: "again" })).ok, false); // one-time
  const r = oauth.poll(nonce, "u1");
  assert.ok("tokens" in r && r.tokens.accessToken === "tok" && r.provider === "anilist");
  assert.deepEqual(oauth.poll(nonce, "u1"), { forbidden: true }); // consumed
});

test("a cancelled sign-in reports the error to the poller", async () => {
  const { authUrl, state: nonce } = oauth.start("myanimelist", "u1", "https://renzo.test/r");
  assert.match(authUrl, /code_challenge_method=plain/);
  const state = decodeURIComponent(new URL(authUrl).searchParams.get("state")!);
  assert.equal((await oauth.complete({ state, error: "access_denied" })).ok, false);
  assert.ok("error" in oauth.poll(nonce, "u1"));
});
