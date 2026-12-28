// Usage totals of the people testing a preview (their personal access code, /test/east/ and /test/heritage/).
// The preview sends a small summary now and then: counts and minutes per day and the friend code (if friends are on),
// never answers, words or names. Stored in the NOTIFY KV namespace under "beta:<app>:<number of the code>", one summary
// per device; put together into one line per tester when the owner reads them on /test/admin/.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin",
  "Access-Control-Max-Age": "86400",
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });

// SHA-256 of the statistics code. This file is public, so the page sends the code itself and it is hashed here: the hash
// alone opens nothing. The code is 20 random characters (100 bits), far too many to guess from the hash; the short
// codes that open the previews are not accepted. A STATS_HASH variable on the Worker replaces it.
export const STATS_HASH = "5be6d9ad285a6835dd48f18ef5c102bd10f89f6eaf0b8196ba07a675a81d016a";
const MAX_DEVICES = 6; // kept per tester, the most recently seen
const HEX = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const num = (v, max = 1e7) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(Math.round(Number(v)), max)) : 0);

/** Which personal code a hash is: { app, n } (n counts from 1, as in the owner's list), or null. */
async function whichCode(request, env, h) {
  try {
    const res = await env.ASSETS.fetch(new URL("/test/codes.json", request.url));
    const codes = await res.json();
    for (const app of ["east", "heritage"]) {
      const i = (codes[app] || []).indexOf(h);
      if (i >= 0) return { app, n: i + 1 };
    }
  } catch {
    /* no list: nobody is accepted */
  }
  return null;
}

const hashOf = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A stored record's devices, { id: summary }; records from before devices were told apart count as one, "old". */
const devicesOf = (rec) => (rec?.devices ? rec.devices : rec ? { old: rec } : {});

/**
 * One line per tester from all their devices. Devices that sync with each other (the same `sync`) hold the same
 * progress, so each day counts once; the days of devices on their own are added up. Words, stones and grammar are
 * how far the tester got: the furthest device, not a sum (it would count the same words twice).
 */
export function mergeDevices(rec) {
  const devs = Object.entries(devicesOf(rec)).sort((a, b) => (b[1].last || 0) - (a[1].last || 0));
  if (!devs.length) return null;
  const groups = new Map();
  for (const [id, d] of devs) {
    const key = d.sync || `device:${id}`;
    const g = groups.get(key) || { xp: 0, sentences: 0, days: new Map() };
    g.xp = Math.max(g.xp, d.xp || 0);
    g.sentences = Math.max(g.sentences, d.sentences || 0);
    for (const [day, ...v] of d.days || []) g.days.set(day, v.map((x, i) => Math.max(x, g.days.get(day)?.[i] || 0)));
    groups.set(key, g);
  }
  const days = new Map();
  for (const g of groups.values()) for (const [day, v] of g.days) days.set(day, v.map((x, i) => x + (days.get(day)?.[i] || 0)));
  const list = devs.map(([, d]) => d);
  const most = (f) => Math.max(...list.map((d) => d[f] || 0));
  const total = (f) => [...groups.values()].reduce((a, g) => a + g[f], 0);
  const furthest = list.reduce((a, d) => ((d.stones || 0) > (a.stones || 0) ? d : a));
  return {
    app: rec.app,
    n: rec.n,
    first: rec.first,
    last: most("last"),
    pings: rec.pings || 0,
    devices: devs.length,
    learned: most("learned"),
    xp: total("xp"),
    level: most("level"),
    streak: most("streak"),
    best: most("best"),
    sentences: total("sentences"),
    grammar: most("grammar"),
    stones: furthest.stones || 0,
    stonesTotal: furthest.stonesTotal || 0,
    section: furthest.section || "",
    friend: list.find((d) => d.friend)?.friend || "",
    days: [...days].map(([day, v]) => [day, ...v]).sort((a, b) => (a[0] < b[0] ? 1 : -1)),
  };
}

/** The summary a preview sends, cleaned up: only bounded numbers, dates and codes. */
export function cleanSnapshot(s) {
  s = s && typeof s === "object" ? s : {};
  const days = (Array.isArray(s.days) ? s.days : [])
    .slice(0, 90)
    .filter((d) => Array.isArray(d) && DAY.test(String(d[0])))
    .map((d) => [String(d[0]), num(d[1]), num(d[2], 86400), num(d[3], 5000), num(d[4], 50000)]); // day, xp, seconds, new words, reviews
  return {
    learned: num(s.learned, 20000),
    xp: num(s.xp),
    level: num(s.level, 500),
    streak: num(s.streak, 5000),
    best: num(s.best, 5000),
    sentences: num(s.sentences),
    grammar: num(s.grammar, 5000),
    stones: num(s.stones, 5000),
    stonesTotal: num(s.stonesTotal, 5000),
    friend: /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(s.friend || "")) ? String(s.friend) : "",
    sync: /^[0-9a-f]{12}$/.test(String(s.sync || "")) ? String(s.sync) : "", // the same on devices that sync with each other
    section: typeof s.section === "string" ? s.section.slice(0, 40) : "",
    days,
  };
}

export async function handleBeta(request, env, action) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!env.NOTIFY) return json(503, { error: "not set up" });

  if (action === "ping" && request.method === "POST") {
    let body;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return json(400, { error: "bad request" });
    }
    const h = String(body?.h || "");
    if (!HEX.test(h)) return json(400, { error: "bad request" });
    const who = await whichCode(request, env, h);
    if (!who) return json(403, { error: "unknown code" });
    const key = `beta:${who.app}:${who.n}`;
    const old = JSON.parse((await env.NOTIFY.get(key)) || "null");
    const now = Date.now();
    const dev = /^[0-9a-f]{16}$/.test(String(body.dev || "")) ? String(body.dev) : "old";
    const snap = cleanSnapshot(body.snap);
    const devices = { ...devicesOf(old) };
    // The summary from before devices were told apart is this device's own, unless it had got further than this one.
    const before = devices.old;
    if (dev !== "old" && before && ((before.learned || 0) <= snap.learned && (before.xp || 0) <= snap.xp)) delete devices.old;
    devices[dev] = { last: now, ...snap };
    const kept = Object.entries(devices).sort((a, b) => (b[1].last || 0) - (a[1].last || 0)).slice(0, MAX_DEVICES);
    const rec = { app: who.app, n: who.n, first: old?.first || now, pings: (old?.pings || 0) + 1, devices: Object.fromEntries(kept) };
    await env.NOTIFY.put(key, JSON.stringify(rec));
    return json(200, { ok: true });
  }

  if (action === "stats" && request.method === "GET") {
    const code = String(request.headers.get("X-Admin") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if ((await hashOf(code)) !== (env.STATS_HASH || STATS_HASH)) return json(403, { error: "no access" });
    const list = await env.NOTIFY.list({ prefix: "beta:", limit: 200 });
    const testers = (await Promise.all(list.keys.map((k) => env.NOTIFY.get(k.name).then((v) => mergeDevices(JSON.parse(v || "null")))))).filter(Boolean);
    return json(200, { testers, now: Date.now() });
  }
  return json(404, { error: "not found" });
}
