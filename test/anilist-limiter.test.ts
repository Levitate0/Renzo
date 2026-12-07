import { test } from "node:test";
import assert from "node:assert/strict";
import { gqlAuthed, searchAnime, _resetLimiterForTests } from "../src/services/anilist.js";

// AniList allows 30 requests per rolling minute. The old token bucket sent ~57
// in a cold minute (real 429s, then every search failed). Background work must
// stop short of the limit and leave slots for typing.
test("background work never fills the window; a search still gets through", async () => {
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
    // 25 distinct background queries (distinct, so none coalesce).
    const bg = Array.from({ length: 25 }, (_, i) => gqlAuthed(`tok${i}`, "{x}", { i }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls, 24, "background stops at the window minus the search reserve");
    await searchAnime("frieren");
    assert.equal(calls, 25, "a search uses the reserve straight away");
    // Let the queued one through while fetch is still mocked.
    _resetLimiterForTests();
    await Promise.all(bg);
    assert.equal(calls, 26);
  } finally {
    globalThis.fetch = realFetch;
    _resetLimiterForTests();
  }
});
