import { test } from "node:test";
import assert from "node:assert/strict";
import { scrobbleAction } from "../src/services/tracker.js";

// Review finding 40: rewatching must not knock a completed entry back to "watching".
test("scrobble leaves completed and rewatching statuses alone", () => {
  assert.equal(scrobbleAction("completed"), "skip");
  assert.equal(scrobbleAction("rewatching"), "progress");
  assert.equal(scrobbleAction("planning"), "watching");
  assert.equal(scrobbleAction(null), "watching");
  assert.equal(scrobbleAction(undefined), "watching");
});
