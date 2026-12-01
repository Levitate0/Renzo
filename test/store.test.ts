// Run: npx tsx --test test/*.test.ts
// Uses a throwaway DATA_DIR, set before anything imports config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "renzo-test-"));
process.env.DATA_DIR = dir;
process.env.LIBRARY_DIR = join(dir, "library");
process.env.AUTH_DISABLED = "false";

const { db } = await import("../src/db.js");
const auth = await import("../src/services/auth.js");
const { queue, deleteUserDownloads } = await import("../src/services/downloader.js");
const { newSeasonProbes } = await import("../src/routes/api.js");
import type { Title, UserRecord } from "../src/types.js";

await db.init();

test("db.json keeps a previous copy and init falls back to it (review finding 82)", async () => {
  await db.upsertTitle({ id: 1, type: "series", romaji: "First", addedAt: "", episodes: [], genres: [], synonyms: [] } as unknown as Title);
  await db.upsertTitle({ id: 2, type: "series", romaji: "Second", addedAt: "", episodes: [], genres: [], synonyms: [] } as unknown as Title);
  const main = join(dir, "db.json");
  assert.ok(existsSync(`${main}.bak`));
  assert.equal(JSON.parse(readFileSync(main, "utf8")).titles.length, 2);
  writeFileSync(main, '{"titles": [tru'); // torn write
  await db.init();
  assert.equal(db.titles().length, 1, "the .bak copy is one write behind");
  assert.ok(readdirSync(dir).some((f) => f.startsWith("db.json.corrupt-")), "the bad file is kept aside");
  await db.save();
  assert.equal(JSON.parse(readFileSync(main, "utf8")).titles.length, 1);
});

test("an unreadable db.json with no backup still refuses to start", async () => {
  const main = join(dir, "db.json");
  const good = readFileSync(main, "utf8");
  writeFileSync(main, "{");
  writeFileSync(`${main}.bak`, "{");
  await assert.rejects(db.init());
  writeFileSync(main, good);
  await db.init();
});

test("the AUTH_DISABLED stand-in does not close first-run setup (review finding 82)", async () => {
  assert.equal(auth.setupRequired(), true);
  await db.upsertUser({ id: "system", username: "local", passHash: "", role: "owner", createdAt: "", library: [], lists: {} } as UserRecord);
  assert.equal(auth.setupRequired(), true, "only the passwordless stand-in exists: nobody could sign in");
  await auth.createUser("owner1", "correct-horse-battery", "owner");
  assert.equal(auth.setupRequired(), false);
});

test("an episode is not left queued when its job fails before starting (review finding 82)", async () => {
  await db.upsertTitle({ id: 50, type: "series", romaji: "Show", episodeCount: 12, addedAt: "", episodes: [], genres: [], synonyms: [] } as unknown as Title);
  const user = { id: "u-nodebrid", username: "nodebrid", passHash: "", role: "user", createdAt: "", library: [], lists: {} } as UserRecord;
  await db.upsertUser(user);
  const job = await queue.enqueue(50, 3, user.id);
  for (let i = 0; i < 50 && db.getJob(job.id)?.status !== "failed"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(db.getJob(job.id)?.status, "failed");
  assert.equal(db.getUser(user.id)?.eps?.["50:3"]?.status, "failed");
});

test("Updates walks the newest library entries, one per series (review finding 82)", () => {
  const lib = Array.from({ length: 30 }, (_, i) => i + 1); // 1 = oldest
  const series = (id: number) => (id >= 28 ? 28 : id);    // 28..30 are one franchise
  const probes = newSeasonProbes(lib, series, 20);
  assert.equal(probes.length, 20);
  assert.equal(probes[0], 30);
  assert.ok(!probes.includes(29) && !probes.includes(28), "one chain walk per franchise");
  assert.ok(probes.includes(27) && probes.includes(9) && !probes.includes(8));
});

test("deleting a download removes only that user's finished files (review finding 46)", async () => {
  const { mkdirSync, writeFileSync: w, existsSync: ex } = await import("node:fs");
  const lib = await import("../src/services/library.js");
  const root = lib.userRoot("u46");
  mkdirSync(join(root, "Library/Show"), { recursive: true });
  for (const f of ["e1.mkv", "e1.en.vtt", "e2.mkv"]) w(join(root, "Library/Show", f), "x");
  const now = new Date().toISOString();
  const user = { id: "u46", eps: {
    "9:1": { number: 1, status: "downloaded", filePath: "Library/Show/e1.mkv", subs: [{ file: "Library/Show/e1.en.vtt", lang: "en", label: "English" }], updatedAt: now },
    "9:2": { number: 2, status: "downloaded", filePath: "Library/Show/e2.mkv", updatedAt: now },
    "9:3": { number: 3, status: "downloading", updatedAt: now },
    "8:1": { number: 1, status: "downloaded", filePath: "../../escape.mkv", updatedAt: now },
  } } as unknown as UserRecord;
  assert.equal(await deleteUserDownloads(user, 9, 1), 1);
  assert.ok(!ex(join(root, "Library/Show/e1.mkv")) && !ex(join(root, "Library/Show/e1.en.vtt")));
  assert.ok(ex(join(root, "Library/Show/e2.mkv")));
  assert.equal(await deleteUserDownloads(user, 9), 1, "the running job is left alone");
  assert.deepEqual(Object.keys(user.eps!).sort(), ["8:1", "9:3"]);
});
