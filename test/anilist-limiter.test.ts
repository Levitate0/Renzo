import { test } from "node:test";
import assert from "node:assert/strict";
import {
  gqlAuthed, searchAnime, asInteractive, asUser, AniListRateLimited, _resetLimiterForTests,
} from "../src/services/anilist.js";

// AniList allows 30 requests per rolling minute. The old token bucket sent ~57
// in a cold minute (real 429s, then every search failed). Background work must
// stop short of the limit and leave slots for what a person is waiting on.
test("background stops short; interactive work still gets through", async () => {
  _resetLimiterForTests(0);
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ data: { Page: { media: [] }, x: calls } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    // 21 distinct untagged background queries (distinct, so none coalesce).
    const bg = Array.from({ length: 21 }, (_, i) => gqlAuthed(`tok${i}`, "{x}", { i }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls, 20, "background stops at the window minus the interactive reserve");

    // A user's feed walk does not queue for a minute: it fails fast.
    await assert.rejects(asUser("u1", () => gqlAuthed("feed", "{x}", {})), AniListRateLimited);

    await searchAnime("frieren");
    assert.equal(calls, 21, "a search uses the reserve straight away");
    await asInteractive(() => gqlAuthed("title", "{x}", {}));
    assert.equal(calls, 22, "opening a title uses the reserve too");

    // Let the queued one through while fetch is still mocked.
    _resetLimiterForTests(0);
    await Promise.all(bg);
    assert.equal(calls, 23);
  } finally {
    globalThis.fetch = realFetch;
    _resetLimiterForTests();
  }
});

// Caches survive a restart: a saved snapshot answers getById without a request,
// and entries older than the keep window are dropped.
test("on-disk cache round trip", async () => {
  const { getById, serializeCaches, restoreCaches } = await import("../src/services/anilist.js");
  _resetLimiterForTests();
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ data: { Media: { id: 991001, idMal: null, status: "FINISHED", title: { romaji: "X" } } } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await getById(991001);
    assert.equal(calls, 1);
    const snap = serializeCaches();
    assert.ok(snap.includes("991001"));
    // Restoring into the same process must not duplicate or fetch.
    assert.ok(restoreCaches(snap) > 0);
    await getById(991001);
    assert.equal(calls, 1, "served from the restored cache");
    // Eight days later every entry is past the keep window.
    assert.equal(restoreCaches(snap, Date.now() + 8 * 24 * 60 * 60_000), 0);
  } finally {
    globalThis.fetch = realFetch;
    _resetLimiterForTests();
  }
});

// AniList's burst limiter: sends are spaced out, never fired together.
test("sends are spaced by the minimum gap", async () => {
  _resetLimiterForTests(200);
  const at: number[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    at.push(Date.now());
    return new Response(JSON.stringify({ data: { x: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await Promise.all([0, 1, 2].map((i) => gqlAuthed(`gap${i}`, "{x}", {})));
    assert.equal(at.length, 3);
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 190, `gap ${at[i] - at[i - 1]}ms`);
  } finally {
    globalThis.fetch = realFetch;
    _resetLimiterForTests();
  }
});
