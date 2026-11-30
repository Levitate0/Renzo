// Run: npx tsx --test test/*.test.ts
// fetch is stubbed: no debrid API is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as rd from "../src/services/realdebrid.js";

test("a Real-Debrid torrent is deleted when preparing it fails (review finding 82)", async () => {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^.*\/rest\/1\.0/, "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/torrents/addMagnet") return new Response(JSON.stringify({ id: "T1", uri: "" }));
    if (path.startsWith("/torrents/info/")) return new Response("busy", { status: 503 });
    return new Response("");
  }) as typeof fetch;
  try {
    await assert.rejects(rd.addAndPrepare("tok", "magnet:?xt=urn:btih:x"), /503/);
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(calls.includes("DELETE /torrents/delete/T1"), calls.join(", "));
});
