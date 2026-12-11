// Tester usage statistics (worker/beta.js): who may send, who may read, what is kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "bloomko-beta-"));
await build({ entryPoints: [fileURLToPath(new URL("../../worker/beta.js", import.meta.url))], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "beta.mjs"), logLevel: "silent" });
const { handleBeta, cleanSnapshot, ADMIN_HASHES } = await import(pathToFileURL(join(dir, "beta.mjs")).href);

const EAST = "a".repeat(64);
const HERITAGE = "b".repeat(64);
function env() {
  const kv = new Map<string, string>();
  return {
    NOTIFY: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), list: async ({ prefix }: any) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) },
    ASSETS: { fetch: async () => new Response(JSON.stringify({ east: ["0".repeat(64), EAST], heritage: [HERITAGE] })) },
  };
}
const post = (h: string, snap: any) => new Request("https://bloomko.eu/api/beta/ping", { method: "POST", body: JSON.stringify({ h, snap }) });
const stats = (admin?: string) => new Request("https://bloomko.eu/api/beta/stats", { headers: admin ? { "X-Admin": admin } : {} });

test("a personal code can send its totals; the second code of East is tester 2", async () => {
  const e = env();
  assert.equal((await handleBeta(post(EAST, { learned: 12, xp: 300, days: [["2026-12-01", 50, 600, 5, 10]] }), e, "ping")).status, 200);
  assert.equal((await handleBeta(post(EAST, { learned: 15 }), e, "ping")).status, 200);
  const r = await (await handleBeta(stats(ADMIN_HASHES[0]), e, "stats")).json();
  assert.equal(r.testers.length, 1);
  assert.equal(r.testers[0].app, "east");
  assert.equal(r.testers[0].n, 2);
  assert.equal(r.testers[0].pings, 2);
  assert.equal(r.testers[0].learned, 15);
});

test("unknown codes are refused, and only the owner reads the statistics", async () => {
  const e = env();
  assert.equal((await handleBeta(post("c".repeat(64), {}), e, "ping")).status, 403);
  assert.equal((await handleBeta(post("not a hash", {}), e, "ping")).status, 400);
  await handleBeta(post(HERITAGE, { learned: 1 }), e, "ping");
  assert.equal((await handleBeta(stats(), e, "stats")).status, 403);
  assert.equal((await handleBeta(stats(EAST), e, "stats")).status, 403, "a tester code is not an owner code");
  assert.equal((await handleBeta(stats(ADMIN_HASHES[1]), e, "stats")).status, 200);
});

test("only bounded numbers and dates are kept", () => {
  const c = cleanSnapshot({ learned: -5, xp: "9".repeat(30), section: "x".repeat(200), answers: ["secret"], days: [["2026-12-01", 1, 2, 3, 4], ["<script>", 1], "x"] });
  assert.equal(c.learned, 0);
  assert.ok(c.xp <= 1e7);
  assert.equal(c.section.length, 40);
  assert.equal(c.days.length, 1);
  assert.equal((c as any).answers, undefined);
  assert.equal(cleanSnapshot({ friend: "K7QM-4TRA" }).friend, "K7QM-4TRA");
  assert.equal(cleanSnapshot({ friend: "<b>x</b>" }).friend, "");
});
