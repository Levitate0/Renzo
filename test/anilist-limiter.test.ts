import { test } from "node:test";
import assert from "node:assert/strict";
import {
  gqlAuthed, searchAnime, asInteractive, asUser, AniListRateLimited, _resetLimiterForTests,
} from "../src/services/anilist.js";

// AniList allows 30 requests per rolling minute. The old token bucket sent ~57
// in a cold minute (real 429s, then every search failed). Background work must
// stop short of the limit and leave slots for what a person is waiting on.
test("background stops short; interactive work still gets through", async () => {
  _resetLimiterForTests();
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
    _resetLimiterForTests();
    await Promise.all(bg);
    assert.equal(calls, 23);
  } finally {
    globalThis.fetch = realFetch;
    _resetLimiterForTests();
  }
});
