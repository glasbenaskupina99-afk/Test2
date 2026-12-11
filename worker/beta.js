// Usage totals of the people testing a preview (their personal access code, /test/east/ and /test/heritage/).
// The preview sends a small summary now and then: counts and minutes per day, never answers, words or names.
// Stored in the NOTIFY KV namespace under "beta:<app>:<number of the code>". Read by the owner on /test/admin/.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin",
  "Access-Control-Max-Age": "86400",
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });

// SHA-256 of the owner's codes (the codes that open everything): they may read the statistics.
export const ADMIN_HASHES = [
  "ed5b1fad431ccb9d82a56cad5ae54e5712d0106f72d82849165a60533a86646b",
  "21e6db0f64ef6a9162cbffa00f36ecd59295c97f6710a0aa95362d3958335b88",
];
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

/** The summary a preview sends, cleaned up: only numbers and dates, bounded. */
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
    const rec = { app: who.app, n: who.n, first: old?.first || now, last: now, pings: (old?.pings || 0) + 1, ...cleanSnapshot(body.snap) };
    await env.NOTIFY.put(key, JSON.stringify(rec));
    return json(200, { ok: true });
  }

  if (action === "stats" && request.method === "GET") {
    if (!ADMIN_HASHES.includes(String(request.headers.get("X-Admin") || ""))) return json(403, { error: "no access" });
    const list = await env.NOTIFY.list({ prefix: "beta:", limit: 200 });
    const testers = (await Promise.all(list.keys.map((k) => env.NOTIFY.get(k.name).then((v) => JSON.parse(v || "null"))))).filter(Boolean);
    return json(200, { testers, now: Date.now() });
  }
  return json(404, { error: "not found" });
}
