// Run: npx tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEpisode } from "../src/services/torrents.js";

test("episodes past 999 parse (review finding 10)", () => {
  assert.equal(parseEpisode("[SubsPlease] One Piece - 1122 (1080p) [ABCD1234].mkv"), 1122);
  assert.equal(parseEpisode("One.Piece.S01E1122.1080p.WEB.mkv"), 1122);
  assert.equal(parseEpisode("[Group] Show - 05 [1080p].mkv"), 5);
});

test("years and resolutions are not episodes", () => {
  assert.equal(parseEpisode("[Group] Movie Title (2023) [1080p].mkv"), undefined);
  assert.equal(parseEpisode("Show Title 2024 [1080p].mkv"), undefined);
});
