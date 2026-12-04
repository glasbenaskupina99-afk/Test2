// The bloomko.eu sync / backup endpoints (worker/sync.js), run in Node with an in-memory Durable Object.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "bloomko-worker-"));
writeFileSync(join(dir, "stub.js"), "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
await build({
  entryPoints: [fileURLToPath(new URL("../../worker/sync.js", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: join(dir, "sync.mjs"),
  alias: { "cloudflare:workers": join(dir, "stub.js") },
  logLevel: "silent",
});
const { SyncStore, handleAccount, handleBackup, handleFriends, handleSync } = await import(pathToFileURL(join(dir, "sync.mjs")).href);

/** Durable Object storage in memory (get/put/delete with single keys, arrays and objects). */
function memoryStorage() {
  const m = new Map<string, any>();
  return {
    async get(k: any) {
      if (Array.isArray(k)) return new Map(k.filter((x) => m.has(x)).map((x) => [x, structuredClone(m.get(x))]));
      return structuredClone(m.get(k));
    },
    async put(k: any, v?: any) {
      if (typeof k === "object") for (const [a, b] of Object.entries(k)) m.set(a, structuredClone(b));
      else m.set(k, structuredClone(v));
    },
    async delete(k: any) {
      for (const x of [].concat(k)) m.delete(x);
    },
    size: () => m.size,
  };
}

function env() {
  const objects = new Map<string, any>();
  return {
    SYNC: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        if (!objects.has(id)) objects.set(id, new SyncStore({ storage: memoryStorage() }, {}));
        return objects.get(id);
      },
    },
    objects,
  };
}

const ID = "a".repeat(64);
const req = (method: string, body?: unknown) => new Request("https://bloomko.eu/x", { method, body: body ? JSON.stringify(body) : undefined, headers: { "Content-Type": "application/json" } });
const call = async (r: Response) => ({ status: r.status, body: await r.json() });

test("backups: store, list, fetch one; only the newest 10 are kept", async () => {
  const e = env();
  assert.deepEqual((await call(await handleBackup(req("GET"), e, ID))).body, { backups: [] });
  for (let i = 1; i <= 12; i++) {
    const r = await call(await handleBackup(req("POST", { data: btoa(`backup ${i}`), meta: btoa("m") }), e, ID));
    assert.equal(r.status, 200);
    assert.equal(r.body.n, i);
  }
  const listed = (await call(await handleBackup(req("GET"), e, ID))).body.backups;
  assert.deepEqual(listed.map((b: any) => b.n), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const one = await call(await handleBackup(req("GET"), e, `${ID}/12`));
  assert.equal(atob(one.body.data), "backup 12");
  assert.equal((await handleBackup(req("GET"), e, `${ID}/1`)).status, 404, "the oldest was dropped");
  // Old chunks are deleted, not left behind.
  const storage = e.objects.get(`backup:${ID}`).ctx.storage;
  assert.equal(storage.size(), 10 + 2, "10 one-chunk backups + index + counter");
});

test("backups: bad ids and bad data are refused", async () => {
  const e = env();
  assert.equal((await handleBackup(req("GET"), e, "nope")).status, 400);
  assert.equal((await handleBackup(req("POST", { data: "not base64!" }), e, ID)).status, 400);
  assert.equal((await handleBackup(req("POST", {}), e, ID)).status, 400);
  assert.equal((await handleBackup(req("PATCH"), e, ID)).status, 405);
  // Deleting removes every backup of the key.
  await handleBackup(req("POST", { data: btoa("x") }), e, ID);
  assert.equal((await handleBackup(req("DELETE"), e, ID)).status, 200);
  assert.deepEqual((await call(await handleBackup(req("GET"), e, ID))).body, { backups: [] });
});

test("sync and backup with the same id don't touch each other", async () => {
  const e = env();
  await handleBackup(req("POST", { data: btoa("b") }), e, ID);
  const s = await call(await handleSync(req("GET"), e, ID));
  assert.deepEqual(s.body, { version: 0 });
  const put = await call(await handleSync(req("PUT", { base: 0, data: btoa("s") }), e, ID));
  assert.equal(put.body.version, 1);
  const conflict = await handleSync(req("PUT", { base: 0, data: btoa("s2") }), e, ID);
  assert.equal(conflict.status, 409, "a stale base version is a conflict");
});

test("accounts: register, sign in, wrong password, lock-out, new password, delete", async () => {
  const e = env();
  const auth = "1".repeat(64);
  const other = "2".repeat(64);
  const post = (action: string, body: unknown) => handleAccount(req("POST", body), e, action).then(call);
  assert.equal((await post("register", { email: "Ana@Example.com", auth, vault: btoa("v1") })).status, 200);
  assert.equal((await post("register", { email: "ana@example.com", auth, vault: btoa("v") })).status, 409, "one account per email (case doesn't matter)");
  const ok = await post("login", { email: "ana@example.com", auth });
  assert.equal(ok.status, 200);
  assert.equal(atob(ok.body.vault), "v1");
  assert.equal((await post("login", { email: "ana@example.com", auth: other })).status, 401);
  assert.equal((await post("login", { email: "nobody@example.com", auth })).status, 401, "same answer for an unknown email");
  for (let i = 0; i < 7; i++) await post("login", { email: "ana@example.com", auth: other });
  assert.equal((await post("login", { email: "ana@example.com", auth })).status, 429, "8 wrong tries lock the account");
  // A fresh account to check password change and deletion.
  await post("register", { email: "bo@example.com", auth, vault: btoa("v2") });
  assert.equal((await post("update", { email: "bo@example.com", auth, new_auth: other, vault: btoa("v3") })).status, 200);
  assert.equal((await post("login", { email: "bo@example.com", auth })).status, 401, "the old password no longer works");
  assert.equal(atob((await post("login", { email: "bo@example.com", auth: other })).body.vault), "v3");
  assert.equal((await post("delete", { email: "bo@example.com", auth: other })).status, 200);
  assert.equal((await post("login", { email: "bo@example.com", auth: other })).status, 401);
  assert.equal((await post("login", { email: "not-an-email", auth })).status, 400);
  // The server never stores the login key itself.
  const stored = JSON.stringify([...e.objects.values()].map((o: any) => o.ctx.storage));
  assert.ok(!stored.includes(auth));
});

test("friends: publish a garden card, visit it, water it once a day, see who watered", async () => {
  const e = env();
  const code = "ABCD-EFGH";
  const secret = "0".repeat(32);
  const call2 = async (method: string, path: string, body?: unknown) => call(await handleFriends(req(method, body), e, path));
  assert.equal((await call2("GET", code)).status, 404);
  assert.equal((await call2("PUT", code, { secret, profile: { name: "Ana", streak: 3 } })).status, 200);
  assert.equal((await call2("PUT", code, { secret: "1".repeat(32), profile: { name: "Mallory" } })).status, 403, "only the owner can change the card");
  assert.equal((await call2("GET", code)).body.profile.name, "Ana");
  // Bo has a card of his own; only he (with his secret) can water in its name.
  const bo = "2".repeat(32);
  await call2("PUT", "JKLM-NPQR", { secret: bo, profile: { name: "Bo" } });
  assert.equal((await call2("POST", `${code}/water`, { from: "JKLM-NPQR", name: "Bo", secret: "3".repeat(32) })).status, 403, "can't water in someone else's name");
  assert.equal((await call2("POST", `${code}/water`, { from: "KLMN-PQRS", name: "Ghost", secret: bo })).status, 403, "the sender's garden must exist");
  assert.equal((await call2("POST", `${code}/water`, { from: "JKLM-NPQR", name: "Bo", secret: bo })).status, 200);
  assert.equal((await call2("POST", `${code}/water`, { from: "JKLM-NPQR", name: "Bo", secret: bo })).status, 409, "once a day per friend");
  assert.equal((await call2("POST", `${code}/water`, { from: code, name: "Ana" })).status, 400, "not your own garden");
  const r = await call2("PUT", code, { secret, profile: { name: "Ana", streak: 4 } });
  assert.deepEqual(r.body.inbox.map((w: any) => w.name), ["Bo"]);
  assert.equal((await call2("GET", "nope")).status, 400);
  assert.equal((await call2("DELETE", code, { secret: "1".repeat(32) })).status, 403);
  assert.equal((await call2("DELETE", code, { secret })).status, 200);
  assert.equal((await call2("GET", code)).status, 404, "the card is gone");
});

test("rate limits: a flood from one address is refused, others carry on", async () => {
  const { tooMany, soft, strict, LIMITS } = await import(pathToFileURL(join(dir, "sync.mjs")).href);
  // The counter in memory: `max` in a window, then no more until the window is over.
  const t0 = 1_000_000;
  for (let i = 0; i < 5; i++) assert.equal(tooMany("a|x", 5, 1000, t0 + i), false);
  assert.equal(tooMany("a|x", 5, 1000, t0 + 10), true, "the sixth is too many");
  assert.equal(tooMany("b|x", 5, 1000, t0 + 10), false, "another address is not affected");
  assert.equal(tooMany("a|x", 5, 1000, t0 + 2000), false, "a new window starts clean");

  const from = (ip: string) => new Request("https://bloomko.eu/api/x", { method: "POST", headers: { "CF-Connecting-IP": ip } });
  const [max] = LIMITS.write;
  for (let i = 0; i < max; i++) assert.equal(await soft(from("203.0.113.9"), "write"), null);
  assert.equal((await soft(from("203.0.113.9"), "write"))?.status, 429);
  assert.equal(await soft(from("203.0.113.10"), "write"), null);

  // The exact counter (new accounts, sign-ups) lives in a Durable Object per address.
  const e = env();
  const [n] = LIMITS.register;
  for (let i = 0; i < n; i++) assert.equal(await strict(from("198.51.100.7"), e, "register"), null);
  const over = await strict(from("198.51.100.7"), e, "register");
  assert.equal(over?.status, 429);
  assert.match((await over!.json()).error, /Too many requests/);
  assert.equal(await strict(from("198.51.100.8"), e, "register"), null, "another address can still register");
  // Registering really is refused once the limit is used up.
  const body = { email: "x@example.com", auth: "a".repeat(64), vault: "QUJD" };
  const reg = (ip: string) => handleAccount(new Request("https://bloomko.eu/api/account/register", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip } }), e, "register");
  assert.equal((await reg("198.51.100.7")).status, 429);
  assert.equal((await reg("198.51.100.99")).status, 200);
});

test("speech recognition for Safari: the recording goes to Azure with the key, the words come back", async () => {
  await build({ entryPoints: [fileURLToPath(new URL("../../worker/speech.js", import.meta.url))], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "speech.mjs"), logLevel: "silent" });
  const { handleSpeech, MAX_AUDIO } = await import(pathToFileURL(join(dir, "speech.mjs")).href);
  const wav = (bytes = 32000) => {
    const b = new Uint8Array(44 + bytes);
    b.set([..."RIFF"].map((c) => c.charCodeAt(0)), 0);
    b.set([..."WAVE"].map((c) => c.charCodeAt(0)), 8);
    return b;
  };
  const req = (lang: string, body: Uint8Array | string = wav()) => new Request(`https://bloomko.eu/api/speech?lang=${lang}`, { method: "POST", body, headers: { "Content-Type": "audio/wav" } });
  const env = { AZURE_SPEECH_KEY: "test-key" };
  const calls: any[] = [];
  const azure = (reply: any, status = 200) => async (url: string, init: any) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status });
  };
  const ok = azure({ RecognitionStatus: "Success", DisplayText: "Dober dan.", NBest: [{ Display: "Dober dan.", Lexical: "dober dan" }, { Display: "Dobro dan.", Lexical: "dobro dan" }] });

  const r = await handleSpeech(req("sl-SI"), env, ok);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).alternatives, ["Dober dan.", "dober dan", "Dobro dan.", "dobro dan"]);
  assert.match(calls[0].url, /^https:\/\/northeurope\.stt\.speech\.microsoft\.com\/.*language=sl-SI/);
  assert.equal(calls[0].init.headers["Ocp-Apim-Subscription-Key"], "test-key");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "*", "the web app on another origin may call it");

  // Nothing heard → no alternatives (the app asks to try again).
  assert.deepEqual((await (await handleSpeech(req("zh-CN"), env, azure({ RecognitionStatus: "NoMatch" }))).json()).alternatives, []);
  // Refused: unknown language, not WAV, too long, no key, Azure down.
  const n = calls.length;
  assert.equal((await handleSpeech(req("de-DE"), env, ok)).status, 400);
  assert.equal((await handleSpeech(req("sl-SI", "x".repeat(2000)), env, ok)).status, 400);
  assert.equal((await handleSpeech(req("sl-SI", wav(MAX_AUDIO)), env, ok)).status, 413);
  assert.equal((await handleSpeech(req("sl-SI"), {}, ok)).status, 503);
  assert.equal(calls.length, n, "nothing refused reaches Azure");
  assert.equal((await handleSpeech(req("ja-JP"), env, azure({}, 401))).status, 502);
  assert.equal((await handleSpeech(new Request("https://bloomko.eu/api/speech?lang=sl-SI"), env, ok)).status, 405);
  assert.equal((await handleSpeech(new Request("https://bloomko.eu/api/speech", { method: "OPTIONS" }), env, ok)).status, 204);
});

test("accounts: forgot password — a code by email sets a new password; wrong codes and old codes don't work", async () => {
  const e: any = env();
  const auth = "1".repeat(64);
  const fresh = "3".repeat(64);
  const post = (action: string, body: unknown, ip = "9.9.9.9") =>
    handleAccount(new Request(`https://bloomko.eu/api/account/${action}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip } }), e, action).then(call);
  await post("register", { email: "eva@example.com", auth, vault: btoa("old") });
  // Not set up (no email service): an honest error, nothing sent.
  assert.equal((await post("forgot", { email: "eva@example.com" })).status, 503);
  e.RESEND_API_KEY = "test-key";
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.Authorization });
    return new Response("{}", { status: 200 });
  }) as any;
  try {
    // The same answer for an account and for a stranger; only the account gets an email.
    assert.deepEqual((await post("forgot", { email: "eva@example.com" })).body, { ok: true });
    assert.deepEqual((await post("forgot", { email: "nobody@example.com" })).body, { ok: true });
    assert.equal(sent.length, 1, "no email to an address without an account");
    assert.deepEqual(sent[0].body.to, ["eva@example.com"]);
    const code = sent[0].body.text.match(/: ([2-9A-HJ-NP-Z]{4})-([2-9A-HJ-NP-Z]{4})/).slice(1).join("");
    // A wrong code does nothing; the right one sets the new password and a new vault.
    const wrong = code[0] === "2" ? "3" + code.slice(1) : "2" + code.slice(1);
    assert.equal((await post("reset", { email: "eva@example.com", code: wrong, new_auth: fresh, vault: btoa("new") })).status, 400);
    assert.equal((await post("login", { email: "eva@example.com", auth: fresh })).status, 401, "still the old password");
    assert.equal((await post("reset", { email: "eva@example.com", code, new_auth: fresh, vault: btoa("new") })).status, 200);
    assert.equal(atob((await post("login", { email: "eva@example.com", auth: fresh })).body.vault), "new");
    assert.equal((await post("login", { email: "eva@example.com", auth })).status, 401, "the old password is gone");
    assert.equal((await post("reset", { email: "eva@example.com", code, new_auth: auth, vault: btoa("x") })).status, 400, "a code works once");
    // Five wrong tries burn the code; and only three codes an hour per account.
    await post("forgot", { email: "eva@example.com" }, "8.8.8.1");
    for (let i = 0; i < 5; i++) await post("reset", { email: "eva@example.com", code: wrong, new_auth: auth, vault: btoa("x") }, "8.8.8.2");
    const code2 = sent[1].body.text.match(/: ([2-9A-HJ-NP-Z]{4})-([2-9A-HJ-NP-Z]{4})/).slice(1).join("");
    assert.equal((await post("reset", { email: "eva@example.com", code: code2, new_auth: auth, vault: btoa("x") }, "8.8.8.3")).status, 400, "the code is used up after 5 wrong tries");
    await post("forgot", { email: "eva@example.com" }, "8.8.8.4");
    await post("forgot", { email: "eva@example.com" }, "8.8.8.5");
    assert.equal(sent.length, 3, "a fourth code within the hour is not sent");
    // The code itself isn't stored, only a hash.
    const stored = JSON.stringify([...e.objects.values()].map((o: any) => o.ctx.storage));
    assert.ok(!stored.includes(code));
  } finally {
    globalThis.fetch = realFetch;
  }
});
