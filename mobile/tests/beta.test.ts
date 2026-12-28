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
const { handleBeta, cleanSnapshot, mergeDevices, STATS_HASH } = await import(pathToFileURL(join(dir, "beta.mjs")).href);

const EAST = "a".repeat(64);
const HERITAGE = "b".repeat(64);
const CODE = "TESTTESTTESTTESTTEST"; // only for these tests
const sha = async (t: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex");
const CODE_HASH = await sha(CODE);
function env() {
  const kv = new Map<string, string>();
  return {
    STATS_HASH: CODE_HASH,
    NOTIFY: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), list: async ({ prefix }: any) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) },
    ASSETS: { fetch: async () => new Response(JSON.stringify({ east: ["0".repeat(64), EAST], heritage: [HERITAGE] })) },
  };
}
const post = (h: string, snap: any, dev?: string) => new Request("https://bloomko.eu/api/beta/ping", { method: "POST", body: JSON.stringify({ h, dev, snap }) });
const stats = (admin?: string) => new Request("https://bloomko.eu/api/beta/stats", { headers: admin ? { "X-Admin": admin } : {} });

test("a personal code can send its totals; the second code of East is tester 2", async () => {
  const e = env();
  assert.equal((await handleBeta(post(EAST, { learned: 12, xp: 300, days: [["2026-12-01", 50, 600, 5, 10]] }), e, "ping")).status, 200);
  assert.equal((await handleBeta(post(EAST, { learned: 15 }), e, "ping")).status, 200);
  const r = await (await handleBeta(stats(CODE), e, "stats")).json();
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
  assert.equal((await handleBeta(stats("test-test-test-test-test"), e, "stats")).status, 200);
  assert.equal((await handleBeta(stats(CODE_HASH), e, "stats")).status, 403, "the hash of the code (public) opens nothing");
  const real = { ...e, STATS_HASH: undefined };
  assert.equal((await handleBeta(stats(STATS_HASH), real, "stats")).status, 403, "nor does the hash in the repository");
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

const D1 = "1".repeat(16);
const D2 = "2".repeat(16);
const read = async (e: any) => (await (await handleBeta(stats(CODE), e, "stats")).json()).testers;

test("two devices on their own with one code are added up", async () => {
  const e = env();
  await handleBeta(post(EAST, { learned: 120, xp: 900, stones: 20, days: [["2026-12-14", 800, 3600, 60, 300], ["2026-12-15", 100, 600, 60, 0]] }, D1), e, "ping");
  await handleBeta(post(EAST, { learned: 3, xp: 10, stones: 1, days: [["2026-12-15", 10, 60, 3, 0]] }, D2), e, "ping");
  const [t] = await read(e);
  assert.equal(t.devices, 2);
  assert.equal(t.learned, 120);
  assert.equal(t.stones, 20);
  assert.equal(t.xp, 910);
  assert.deepEqual(t.days, [["2026-12-15", 110, 660, 63, 0], ["2026-12-14", 800, 3600, 60, 300]]);
});

test("devices that sync with each other count each day once", async () => {
  const e = env();
  const snap = { learned: 50, xp: 400, sync: "abcdef012345", days: [["2026-12-15", 400, 1200, 50, 10]] };
  await handleBeta(post(EAST, snap, D1), e, "ping");
  await handleBeta(post(EAST, snap, D2), e, "ping");
  const [t] = await read(e);
  assert.equal(t.xp, 400);
  assert.deepEqual(t.days, [["2026-12-15", 400, 1200, 50, 10]]);
});

test("a summary from before devices were told apart is carried over, not counted twice", async () => {
  const e = env();
  await handleBeta(post(EAST, { learned: 423, xp: 37 }), e, "ping");
  assert.equal((await read(e))[0].learned, 423);
  await handleBeta(post(EAST, { learned: 2, xp: 5 }, D2), e, "ping"); // another device: the old one stays
  assert.equal((await read(e))[0].learned, 423);
  await handleBeta(post(EAST, { learned: 430, xp: 60 }, D1), e, "ping"); // the same device, further on
  const [t] = await read(e);
  assert.equal(t.devices, 2);
  assert.equal(t.xp, 65);
  // A record as the previous version stored it.
  assert.equal(mergeDevices({ app: "east", n: 1, first: 1, last: 5, pings: 3, learned: 9, xp: 7, days: [] }).last, 5);
});
