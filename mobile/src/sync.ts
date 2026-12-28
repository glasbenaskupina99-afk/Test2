// Sync between devices (phone ↔ computer, old phone → new phone) without an account.
// Your progress is compressed and encrypted on the device with a key made from your sync code,
// then stored on bloomko.eu under a hash of that code — the server can't read it. Every device
// with the same code merges the copy into its own data, so nothing is lost on either side.

import type { Db } from "./types.js";

export const MAX_RAINDROPS = 2; // streak freezes you can hold
export const SYNC_URL = () => window.__syncUrl || "https://bloomko.eu/api/sync";
export const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O, 1/I
const SYNCED_SETTINGS = ["section_zh", "section_ja", "section_sl", "display_name", "daily_goal", "new_per_lesson", "review_size", "sentence_count", "leniency", "hint_after_misses", "tts_rate"];

export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const chars = [...bytes].map((b) => ALPHABET[b % 32]).join("");
  return chars.match(/.{4}/g).join("-");
}

/** "abcd efgh-…" → "ABCD-EFGH-…" or "" when it isn't a valid code. */
export function cleanCode(input) {
  const s = String(input || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/I/g, "1");
  if (s.length !== 16 || [...s].some((c) => !ALPHABET.includes(c))) return "";
  return s.match(/.{4}/g).join("-");
}

export const enc = new TextEncoder();
export const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function idOf(code) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(`bloomko-sync:${code}`)));
}

/** A short mark shared by the devices that sync with each other, and by nobody else. */
export const mark = async (code: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(`bloomko-sync-mark:${code}`))).slice(0, 12);

/** AES key from a code (sync code or backup key); the salt keeps sync and backup keys apart. */
async function keyOf(code: string, salt = "bloomko-sync-v1") {
  const base = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

/** Compress and encrypt: the result is base64 of IV + AES-GCM ciphertext. */
export async function seal(code: string, obj: unknown, salt?: string): Promise<string> {
  const zipped = await pipe(enc.encode(JSON.stringify(obj)), new CompressionStream("gzip"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(code, salt), zipped));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

export async function open(code: string, data: string, salt?: string): Promise<any> {
  const bytes = unb64(data);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await keyOf(code, salt), bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(await pipe(new Uint8Array(plain), new DecompressionStream("gzip"))));
}

// ------------------------------------------------------------------ what gets synced

export const wordKey = (w) => `${w.lang}|${w.hanzi}|${w.source === "custom" ? `c:${w.section}` : "b"}`;
const later = (a, b) => String(a || "") > String(b || "");

/** The parts of the database that are your progress, with words referenced by content (ids differ per device). */
export function snapshot(db: Db) {
  const byId = new Map(db.words.map((w) => [w.id, w]));
  return {
    v: 1,
    at: db.sync?.changed_at || "",
    words: db.words.filter((w) => w.source === "custom" || w.extras).map(({ id: _id, ...w }) => (w.source === "custom" ? w : { lang: w.lang, hanzi: w.hanzi, source: w.source, extras: w.extras })),
    cards: [
      ...db.cards.filter((c) => byId.has(c.word_id)).map(({ word_id, ...c }) => ({ ...c, w: wordKey(byId.get(word_id)) })),
      ...Object.values(db.sync?.foreign || {}),
    ],
    deleted: db.sync?.deleted || [],
    activity: db.activity,
    sentenceLog: db.sentenceLog,
    garden: { raindrops: db.garden.raindrops, saved: db.garden.saved, awarded: db.garden.awarded },
    lookalikes: db.lookalikes,
    grammar: db.grammar,
    stories: db.stories || {},
    storiesAi: db.storiesAi || [],
    forest: db.forest || { weeks: {}, glade: [] },
    exams: db.exams || [],
    friends: db.friends ? { code: db.friends.code, secret: db.friends.secret, list: db.friends.list, removed: db.friends.removed || [] } : null,
    placement: db.placement || {},
    settings: Object.fromEntries(SYNCED_SETTINGS.filter((k) => k in (db.settings || {})).map((k) => [k, db.settings[k]])),
  };
}

/** Merges another device's snapshot into db (in place). Newer reviews win; nothing is dropped. */
export function merge(db: Db, r: any) {
  if (!r || r.v !== 1) return;
  // Deleted words ("key\ttime"): the latest deletion of each key counts; a word added after it stays.
  const when = new Map<string, string>();
  for (const t of [...(db.sync.deleted || []), ...(r.deleted || [])]) {
    const [k, at = ""] = String(t).split("\t");
    if (!when.has(k) || at > when.get(k)) when.set(k, at);
  }
  db.sync.deleted = [...when].map(([k, at]) => (at ? `${k}\t${at}` : k)).slice(-5000);
  const isDeleted = (w) => {
    const k = wordKey(w);
    if (!when.has(k)) return false;
    const at = when.get(k);
    return !at || !w.created_at || at >= w.created_at;
  };

  // Words: your own words from the other device are added; memory hooks are kept.
  const local = new Map(db.words.map((w) => [wordKey(w), w]));
  for (const w of r.words || []) {
    const k = wordKey(w);
    if (isDeleted(w)) continue;
    const mine = local.get(k);
    if (mine) {
      if (w.extras && !mine.extras) mine.extras = w.extras;
    } else if (w.source === "custom") {
      const nw = { ...w, id: db.nextId++ };
      db.words.push(nw);
      local.set(k, nw);
    }
  }
  const gone = new Set(db.words.filter((w) => w.source === "custom" && isDeleted(w)).map((w) => w.id));
  if (gone.size) {
    db.words = db.words.filter((w) => !gone.has(w.id));
    db.cards = db.cards.filter((c) => !gone.has(c.word_id));
  }

  // Review cards: the one reviewed more recently wins.
  const cards = new Map(db.cards.map((c) => [`${c.word_id}|${c.skill}`, c]));
  db.sync.foreign ||= {};
  for (const { w, ...c } of r.cards || []) {
    const word = local.get(w);
    if (!word) {
      // A word this app doesn't have (the other app's language): keep its card for the next sync.
      const fk = `${w}|${c.skill}`;
      const prev = db.sync.foreign[fk];
      if (!prev || later(c.last_review, prev.last_review)) db.sync.foreign[fk] = { ...c, w };
      continue;
    }
    if (gone.has(word.id)) continue;
    const k = `${word.id}|${c.skill}`;
    const mine = cards.get(k);
    if (!mine) {
      const nc = { ...c, word_id: word.id };
      db.cards.push(nc);
      cards.set(k, nc);
    } else if (later(c.last_review, mine.last_review)) {
      Object.assign(mine, c, { word_id: word.id });
    }
  }

  // Daily activity: the higher number per day (the same day may have been synced before).
  for (const [day, a] of Object.entries<any>(r.activity || {})) {
    const mine = (db.activity[day] ||= { xp: 0, new_words: 0, reviews: 0, sentences: 0 });
    for (const [f, v] of Object.entries(a)) if (typeof v === "number") mine[f] = Math.max(mine[f] || 0, v);
  }

  const seen = new Set(db.sentenceLog.map((x) => `${x.lang}|${x.hanzi}|${x.created_at}`));
  for (const x of r.sentenceLog || []) if (!seen.has(`${x.lang}|${x.hanzi}|${x.created_at}`)) db.sentenceLog.push(x);
  db.sentenceLog.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  db.sentenceLog = db.sentenceLog.slice(-300);

  const newer = later(r.at, db.sync.changed_at);
  if (r.garden) {
    // Raindrops: what the other device earned or used since the two last agreed is added to
    // (or taken from) this device's count — not simply overwritten by whichever synced later,
    // which could lose a raindrop or bring a used one back.
    const fresh = (mine: string[], theirs: string[]) => {
      const have = new Set(mine);
      const oldest = mine.length >= 60 ? mine[0] : ""; // a full list may have dropped older days
      return (theirs || []).filter((d) => !have.has(d) && d > oldest);
    };
    const earned = fresh(db.garden.awarded, r.garden.awarded);
    const used = fresh(db.garden.saved, r.garden.saved);
    if (typeof r.garden.raindrops === "number") {
      // A device that just joined has nothing of its own yet: it takes the count as it is.
      db.garden.raindrops = db.sync.changed_at ? Math.max(0, Math.min(MAX_RAINDROPS, db.garden.raindrops + earned.length - used.length)) : r.garden.raindrops;
    }
    db.garden.saved = [...new Set([...db.garden.saved, ...(r.garden.saved || [])])].sort();
    db.garden.awarded = [...new Set([...db.garden.awarded, ...(r.garden.awarded || [])])].sort();
  }
  for (const [k, v] of Object.entries<any>(r.lookalikes || {})) {
    const mine = (db.lookalikes[k] ||= { seen: 0, wrong: 0 });
    mine.seen = Math.max(mine.seen, v.seen || 0);
    mine.wrong = Math.max(mine.wrong, v.wrong || 0);
  }
  for (const [id, c] of Object.entries<any>(r.grammar?.learned || {})) {
    const mine = db.grammar.learned[id];
    if (!mine || later(c.last_review, mine.last_review)) db.grammar.learned[id] = c;
  }
  // Forest: weekly counters take the higher value, flowering trees from both devices are kept.
  if (r.forest) {
    db.forest ||= { weeks: {}, glade: [] };
    for (const [wk, w] of Object.entries<any>(r.forest.weeks || {})) {
      const mine = (db.forest.weeks[wk] ||= { write_perfect: 0, revived: 0, revived_ids: [], spoken: 0, finished: 0 });
      for (const k of ["write_perfect", "revived", "spoken", "finished"]) mine[k] = Math.max(Number(mine[k]) || 0, Number(w[k]) || 0);
      mine.revived_ids = [...new Set([...(mine.revived_ids || []), ...(w.revived_ids || [])])];
    }
    const key = (g) => `${g.week}|${g.kind}|${g.lang}`;
    const have = new Set(db.forest.glade.map(key));
    for (const g of r.forest.glade || []) if (!have.has(key(g))) db.forest.glade.push(g);
  }
  // Friends: the same friend code on every device, and everyone you added anywhere.
  if (r.friends?.code) {
    db.friends ||= { code: r.friends.code, secret: r.friends.secret, list: [], watered: {}, inbox: [] };
    // Removed friends stay removed on every device.
    const removed = new Set([...(db.friends.removed || []), ...(r.friends.removed || [])]);
    db.friends.removed = [...removed].slice(-200);
    const have = new Set(db.friends.list.map((x) => x.code));
    for (const x of r.friends.list || []) if (!have.has(x.code) && x.code !== db.friends.code) db.friends.list.push(x);
    db.friends.list = db.friends.list.filter((x) => !removed.has(x.code));
  }
  if (r.placement) db.placement = { ...r.placement, ...(db.placement || {}) };
  // Mock exam results from both devices.
  if (r.exams?.length) {
    db.exams ||= [];
    const have = new Set(db.exams.map((e) => `${e.lang}|${e.level}|${e.at}`));
    for (const e of r.exams) if (!have.has(`${e.lang}|${e.level}|${e.at}`)) db.exams.push(e);
    db.exams = db.exams.sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-50);
  }
  db.stories ||= {};
  for (const [id, s] of Object.entries<any>(r.stories || {})) {
    const mine = (db.stories[id] ||= { done: false, best: 0 });
    mine.done = mine.done || !!s.done;
    mine.best = Math.max(mine.best || 0, s.best || 0);
  }
  const ai = new Map((db.storiesAi || []).map((s) => [s.id, s]));
  for (const s of r.storiesAi || []) if (!ai.has(s.id)) ai.set(s.id, s);
  db.storiesAi = [...ai.values()].sort((a, b) => String(b.id).localeCompare(String(a.id))).slice(0, 6);

  // Settings: the newer device wins; on a fresh device, anything not set here yet comes across.
  for (const [k, v] of Object.entries<any>(r.settings || {})) if (newer || (db.settings[k] == null || db.settings[k] === "")) db.settings[k] = v;
}

// ------------------------------------------------------------------ talking to bloomko.eu

async function request(method: string, id: string, body?: unknown) {
  const r = await fetch(`${SYNC_URL()}/${id}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 409) return { conflict: true, ...data };
  if (!r.ok) throw new Error(data.error || `Sync server error ${r.status}`);
  return data;
}

/** Delete the synced copy on bloomko.eu (when the account is deleted). */
export async function wipe(code: string) {
  await request("DELETE", await idOf(code));
}

/**
 * Pull, merge, push. Returns { changed } — true when the other device brought something new.
 * `db.sync` holds { code, version, hash, last, changed_at, deleted }.
 */
export async function syncNow(db: Db) {
  const s = db.sync;
  if (!s?.code) throw new Error("Sync is off");
  const id = await idOf(s.code);
  let changed = false;
  let done = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remote = await request("GET", id);
    if (remote.data && remote.version !== s.version && !s.replace) {
      let snap;
      try {
        snap = await open(s.code, remote.data);
      } catch {
        throw new Error("Couldn't read the synced data — is the code right?");
      }
      const before = JSON.stringify(snapshot(db));
      merge(db, snap);
      changed = changed || JSON.stringify(snapshot(db)) !== before;
    }
    const snap = snapshot(db);
    const json = JSON.stringify(snap);
    const hash = hex(await crypto.subtle.digest("SHA-256", enc.encode(json)));
    if (!s.replace && remote.version && hash === s.hash && remote.version === s.version) { done = true; break; } // nothing new on either side
    if (!s.replace && remote.version && hash === s.hash) { s.version = remote.version; done = true; break; }
    const put = await request("PUT", id, { base: remote.version || 0, data: await seal(s.code, snap) });
    if (put.conflict) continue; // another device synced in between: merge again
    s.version = put.version;
    s.hash = hash;
    s.replace = false;
    done = true;
    break;
  }
  if (!done) throw new Error("Other devices kept syncing at the same time — try again in a moment");
  s.last = new Date().toISOString();
  return { changed };
}
