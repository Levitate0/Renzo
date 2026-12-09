// Run: npx tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "renzo-lib-"));
process.env.DATA_DIR = join(dir, "data");
process.env.LIBRARY_DIR = dir;
const library = await import("../src/services/library.js");

test("a failed download removes its .part file (review finding 123)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    const body = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(1024)); c.error(new Error("connection reset")); },
    });
    return new Response(body, { headers: { "content-length": "4096" } });
  }) as typeof fetch;
  try {
    await assert.rejects(library.downloadTo("https://example.invalid/x.mkv", join(dir, "Show", "E01.mkv")), /connection reset/);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(readdirSync(join(dir, "Show")), []);
});

test("title names always fit one file name and stay whole when they fit", () => {
  assert.equal(library.sanitize("Frieren: Beyond Journey's End"), "Frieren Beyond Journey's End");
  for (const t of ["転生したら最強の魔王だった件".repeat(10), "Épisode ".repeat(40), "A".repeat(300)]) {
    const name = library.sanitize(t);
    assert.ok(Buffer.byteLength(name) <= 240, `${Buffer.byteLength(name)} bytes`);
    assert.ok(!name.includes("�"));
    assert.ok(Buffer.byteLength(`${name} - S01E01.mkv`) <= 255);
  }
});
