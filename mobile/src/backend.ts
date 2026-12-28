// The app's own "server": every /api route, running inside the app.
// Data is a single JSON document persisted on the phone.
import seedZh from "../../app/data/hsk1.json";
import seedJa from "../../app/data/japanese_n5.json";
import seedJaN3 from "../../app/data/japanese_n3.json";
import seedJaN4 from "../../app/data/japanese_n4.json";
import seedKana from "../../app/data/japanese_kana.json";
import KANA_GATE from "../../app/data/kana_gate.json";
import seedZh2 from "../../app/data/hsk2.json";
import seedZh3 from "../../app/data/hsk3.json";
import FALLBACK_ZH from "../../app/data/sentences.json";
import FALLBACK_JA from "../../app/data/japanese_sentences.json";
import FALLBACK_JA_N3 from "../../app/data/japanese_n3_sentences.json";
import seedSl from "../../app/data/slovenian_a1.json";
import FALLBACK_SL from "../../app/data/slovenian_sentences.json";
import type { Activity, Card, Db, Extras, Lang, Settings, Skill } from "./types.js";
import { compareSpelling, compareSpokenSl, dynamicSlExamples, gradeSentenceSl, lemmaSl, normSl } from "./slovenian.js";
import * as ai from "./ai.js";
import * as sync from "./sync.js";
import * as cloud from "./backup.js";
import * as account from "./account.js";
import * as friends from "./friends.js";
import * as locale from "./locale.js";
import { FEATURES } from "../../app/static/js/features.js";
import { EXAMS, makePaper, scorePaper } from "./exams.js";
import * as fsrs from "./fsrs.js";
import LOOKALIKES from "../../app/data/lookalikes.json";
import { compareSpoken, comparePinyin, hanziOnly, toPinyin } from "./pinyin.js";
import { compareReading, compareSpokenJa, isKanji, normKana, writable } from "./japanese.js";
import { buildPlan, wordsNeeded, type Plan, type Stone } from "./journey.js";
import { cutCjk, cutSl, extraTile, goodCut } from "./tiles.js";

// Two apps from one code base: Bloomko East (Chinese, Japanese) and Bloomko Heritage
// (lesser-known languages, for now Slovenian). The build picks one (__EDITION__).
const HERITAGE = typeof __EDITION__ !== "undefined" && __EDITION__ === "heritage";
export const EDITION = HERITAGE ? "heritage" : "east";
const EDITION_LANGS: Lang[] = HERITAGE ? ["sl"] : ["zh", "ja"];

// Built-in word lists. Each is a "section" of its course (e.g. JLPT N5 / JLPT N3).
const SEED_SETS = HERITAGE
  ? [{ lang: "sl", data: seedSl, section: "A1", source: "sl_a1", base: 0 }]
  : [
      { lang: "zh", data: seedZh, section: "HSK 1", source: "hsk1", base: 0 },
      { lang: "zh", data: seedZh2, section: "HSK 2", source: "hsk2", base: 1000 },
      { lang: "zh", data: seedZh3, section: "HSK 3", source: "hsk3", base: 2000 },
      { lang: "ja", data: seedKana, section: "Kana", source: "kana", base: -10000 },
      { lang: "ja", data: seedJa, section: "JLPT N5", source: "n5", base: 0 },
      { lang: "ja", data: seedJaN4, section: "JLPT N4", source: "n4", base: 5000 },
      { lang: "ja", data: seedJaN3, section: "JLPT N3", source: "n3", base: 10000 },
    ];
const SECTION_OF_SOURCE: Record<string, string> = {
  hsk1: "HSK 1", hsk2: "HSK 2", hsk3: "HSK 3",
  kana: "Kana", n5: "JLPT N5", n4: "JLPT N4", n3: "JLPT N3",
  sl_a1: "A1",
};
const MY_WORDS = "My words";
// Fallback sentences as [english, text, reading]
const keyed = (rows, file) => rows.map((r, i) => Object.assign([...r], { key: `${file}|${i}` }));
const FALLBACK_EN = HERITAGE
  ? { sl: keyed(FALLBACK_SL, "slovenian_sentences") }
  : {
      zh: keyed(FALLBACK_ZH, "sentences").map((r) => Object.assign([r[0], r[1], null], { key: r.key })),
      ja: [...keyed(FALLBACK_JA, "japanese_sentences"), ...keyed(FALLBACK_JA_N3, "japanese_n3_sentences")],
    };
/** Other accepted answers of the built-in Slovenian sentences ("Lačna sem" for "Lačen sem"). */
const SL_ALTS = new Map<string, string[]>(HERITAGE ? (FALLBACK_SL as any[]).map((r) => [normSl(r[1]), r[3] || []]) : []);
const slAlts = (expected) => SL_ALTS.get(normSl(expected)) || [];
const LOOKALIKES_BY_LANG = HERITAGE ? {} : LOOKALIKES;
/** Built-in sentences with the translation in the interface language. */
const FALLBACK = new Proxy({}, { get: (_, lang) => (FALLBACK_EN[lang] || []).map((r) => Object.assign([locale.sentence(r.key) || r[0], r[1], r[2]], { key: r.key })) });

const SKILLS: Skill[] = ["write", "speak", "recall"];

const DEFAULTS = {
  course: EDITION_LANGS[0] as Lang, // "zh" Mandarin, "ja" Japanese (East) · "sl" Slovenian (Heritage)
  section_zh: "", // section chosen for "Learn new words" ("" = first unfinished)
  section_ja: "",
  section_sl: "",
  ai_enabled: true,
  gemma_backend: "cpu",
  display_name: "",
  gemma_card_hidden: false,
  reminder_on: false, // daily practice reminder (Android app)
  reminder_time: "19:00", // "Add your AI tutor" card on the home screen dismissed
  gemma_preload: true, // load the model in the background when the app starts
  // Browser version: Gemma through an OpenAI-compatible server (e.g. Ollama on this computer).
  llm_base_url: "http://localhost:11434/v1",
  llm_model: "gemma4:e4b",
  llm_api_key: "",
  hf_repo: "litert-community/gemma-4-E2B-it-litert-lm",
  hf_token: "",
  speech_mode: "browser",
  ui_lang: "", // interface language: "" / "en", "fr", "es", "ja"
  daily_goal: 30,
  new_per_lesson: 5,
  review_size: 15,
  sentence_count: 4,
  leniency: 1.0,
  hint_after_misses: 3,
  tts_rate: 0.8,
};

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

// ------------------------------------------------------------------ time helpers

const pad = (n) => String(n).padStart(2, "0");
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const now = () => new Date();
const addMs = (ms) => new Date(Date.now() + ms);
const DAY = 86400000;

// ------------------------------------------------------------------ storage

let db: Db = null;
let store = null;
let saveTimer = null;

function seedWords(set, startId) {
  const words = [];
  let id = startId;
  let pos = set.base;
  for (const unit of set.data.units) {
    for (const [hanzi, pinyin, english, gender] of unit.words) {
      words.push({ id: id++, lang: set.lang, section: set.section, hanzi, pinyin, english, gender: gender || null, unit: unit.name, position: pos++, source: set.source, extras: null, created_at: fmt(now()) });
    }
  }
  return words;
}

/** Streak plant: raindrops (streak freezes) and the days they saved. */
function freshGarden() {
  return { raindrops: 1, saved: [], awarded: [], notice: null, lostNoticed: null };
}

/** Parts an older save (or an older backup) may not have yet. */
function ensureShape() {
  db.garden ||= freshGarden();
  db.lookalikes ||= {};
  db.grammar ||= { learned: {} };
  db.grammar.learned ||= {};
  db.stories ||= {};
  db.activity ||= {};
  db.sentenceLog ||= [];
  db.settings ||= {};
}

function freshDb() {
  return { version: 3, nextId: 1, words: [], cards: [], activity: {}, sentenceLog: [], settings: {}, garden: freshGarden(), lookalikes: {}, grammar: { learned: {} } };
}

/** Bring older saves up to date: tag languages/sections and add any new built-in word lists. */
function migrate() {
  for (const w of db.words) {
    w.lang ||= "zh";
    w.section ||= w.source === "custom" ? MY_WORDS : SECTION_OF_SOURCE[w.source] || "HSK 1";
  }
  for (const r of db.sentenceLog) r.lang ||= "zh";
  // Someone already studying keeps their level when new levels (e.g. Kana before N5) arrive.
  db.settings ||= {};
  const learned = new Set(db.cards.map((c) => c.word_id));
  for (const lang of new Set(SEED_SETS.map((x) => x.lang))) {
    const key = `section_${lang}`;
    const ws = db.words.filter((w) => w.lang === lang && w.source !== "custom").sort(byPosition);
    if (db.settings[key] || !ws.some((w) => learned.has(w.id))) continue;
    const open = ws.find((w) => !learned.has(w.id));
    if (open) db.settings[key] = open.section;
  }
  // Built-in words follow the current lists (matched by the word itself): a word an update moves
  // to another level (e.g. HSK 3 → new HSK 2) moves there with its progress; new words are added.
  const seeded = new Map();
  for (const set of SEED_SETS) for (const w of seedWords(set, 0)) if (!seeded.has(w.lang + w.hanzi)) seeded.set(w.lang + w.hanzi, w);
  const have = new Set();
  for (const w of db.words) {
    if (w.source === "custom") continue;
    const s = seeded.get(w.lang + w.hanzi);
    if (s) Object.assign(w, { section: s.section, source: s.source, unit: s.unit, position: s.position, pinyin: s.pinyin, english: s.english, gender: s.gender });
    have.add(w.lang + w.hanzi);
  }
  for (const w of seeded.values()) {
    if (have.has(w.lang + w.hanzi)) continue;
    w.id = db.nextId++;
    db.words.push(w);
  }
  db.version = 3;
}

export async function init(storage) {
  store = storage;
  const raw = await store.load();
  try {
    db = raw ? JSON.parse(raw) : null;
  } catch {
    db = null;
  }
  if (!db || !Array.isArray(db.words)) db = freshDb();
  migrate();
  ensureShape();
  ai.configure(settingsAll);
  await applyLocale();
  // Don't hold up the start for a model server that takes its time to (not) answer.
  await Promise.race([checkAi(), new Promise((r) => setTimeout(r, 700))]);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flush();
      autoSync();
      autoBackup();
      autoFriends(true);
    } else if (db.sync?.code && Date.now() - Date.parse(db.sync.last || "0") > 5 * 60 * 1000) {
      autoSync();
    }
  });
  if (db.sync?.code) setTimeout(autoSync, 2500);
  if (db.backup?.key) setTimeout(autoBackup, 8000);
  if (db.friends?.code) setTimeout(() => autoFriends(true), 1500);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && autoFriends(false));
}

// ------------------------------------------------------------------ friends (2.1)

/** Your public garden card: name, streak, practised today, and how the garden looks. */
function friendCard() {
  const beds = gardenBeds();
  return {
    name: String(settingsAll().display_name || "").trim().slice(0, 40) || "A friend",
    streak: streak(),
    today: practiced(dayKey()),
    plants: forestSummary().trees,
    season: season().name,
    lang: course(),
    edition: EDITION,
    beds: beds.slice(0, 60).map((b) => ({ n: b.name, s: friends.encodeBed(b.spots, course()) })),
  };
}

let friending: Promise<unknown> | null = null;
/** Publish your card (and collect who watered your garden). `force`: also right after a change. */
function autoFriends(force: boolean) {
  const f = db.friends;
  if (!f?.code || !navigator.onLine || friending) return friending;
  if (!force && f.published && Date.now() - Date.parse(f.published) < 2 * 60 * 1000) return null;
  friending = friends
    .publish(f.code, f.secret, friendCard())
    .then((r) => {
      f.published = new Date().toISOString();
      const known = new Set((f.inbox || []).map((w) => `${w.name}|${w.at}`));
      const fresh = (r.inbox || []).filter((w) => !known.has(`${w.name}|${w.at}`));
      if (fresh.length) f.inbox = [...(f.inbox || []), ...fresh.map((w) => ({ name: w.name, at: w.at, seen: false }))].slice(-30);
      flush();
    })
    .catch((e) => console.warn("friends", e.message))
    .finally(() => (friending = null));
  return friending;
}

// ------------------------------------------------------------------ encrypted cloud backup (2.0)

const BACKUP_EVERY = 20 * 3600 * 1000; // about once a day, when you open or leave the app
let backingUp: Promise<unknown> | null = null;

function backupInfo() {
  const b = db.backup;
  return b?.key ? { on: true, key: b.key, last: b.last, error: b.error || "", auto: b.auto !== false } : { on: false };
}

/** Which kind of device made a backup, so the list can say "Android · 3 Nov". */
const deviceName = () => {
  const ua = navigator.userAgent || "";
  return /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Browser";
};

function runBackup() {
  if (!db.backup?.key) return Promise.reject(new HttpError(400, "Cloud backup is off"));
  if (!navigator.onLine) return Promise.reject(new HttpError(503, "No internet connection"));
  backingUp ||= cloud
    .upload(db.backup.key, db, {
      at: new Date().toISOString(),
      edition: EDITION,
      learned: new Set(db.cards.map((c) => c.word_id)).size,
      streak: streak(),
      device: deviceName(),
      version: window.__appVersion || "",
    })
    .then(
      (r) => {
        db.backup.last = new Date().toISOString();
        db.backup.error = "";
        flush();
        return r;
      },
      (e) => {
        db.backup.error = e.message;
        flush();
        throw e;
      }
    )
    .finally(() => (backingUp = null));
  return backingUp;
}

function autoBackup() {
  const b = db.backup;
  if (!b?.key || b.auto === false || !navigator.onLine) return;
  if (b.last && Date.now() - Date.parse(b.last) < BACKUP_EVERY) return;
  runBackup().catch((e) => console.warn("backup", e.message));
}

// ------------------------------------------------------------------ sync between devices

let syncing = null;
/** Called when sync merged something new from another device (the app redraws the screen). */
export let onSynced = () => {};
export function setOnSynced(fn) { onSynced = fn; }

// ------------------------------------------------------------------ is the AI really there?
// The AI counts as "on" only when it can answer: switched on in Settings AND a model on the phone
// (Android app) or a model server that responds (browser). Without this the app offers AI
// buttons that can only fail — for everyone who skipped the Gemma download.
let aiReady = false;
let aiSeq = 0;
let onAi = () => {};
export function setOnAi(fn) { onAi = fn; }
const aiOn = () => !!settingsAll().ai_enabled && aiReady;
async function checkAi(known?: { ok?: boolean }) {
  const seq = ++aiSeq;
  let ok = false;
  try {
    ok = settingsAll().ai_enabled ? !!(known || (await ai.status())).ok : false;
  } catch {
    ok = false;
  }
  if (seq !== aiSeq) return aiReady; // a newer check is under way
  const changed = ok !== aiReady;
  aiReady = ok;
  if (changed) onAi();
  return ok;
}

function runSync() {
  if (!db.sync?.code) return Promise.reject(new HttpError(400, "Sync is off"));
  if (!navigator.onLine) return Promise.reject(new HttpError(503, "No internet connection"));
  syncing ||= sync.syncNow(db).then((r) => {
    db.sync.error = "";
    flush();
    if (r.changed) { onSynced(); pushWidget(); }
    return r;
  }, (e) => {
    db.sync.error = e.message;
    flush();
    throw e;
  }).finally(() => { syncing = null; });
  return syncing;
}

function autoSync() {
  if (db.sync?.code) runSync().catch((e) => console.warn("sync", e.message));
}

/** Home-screen widget (Android): a handful of learned words, review times and the streak. */
function pushWidget() {
  const widget = window.__native?.widget;
  if (!widget) return;
  try {
    const learned = new Set(db.cards.map((c) => c.word_id));
    const words = W().filter((w) => learned.has(w.id));
    const firstDue = new Map();
    for (const c of db.cards) if (!firstDue.has(c.word_id) || c.due < firstDue.get(c.word_id)) firstDue.set(c.word_id, c.due);
    const due = words
      .map((w) => Date.parse(String(firstDue.get(w.id) || "").replace(" ", "T")))
      .filter((t) => !Number.isNaN(t))
      .sort((a, b) => a - b)
      .slice(0, 1500);
    const pickFrom = words.length ? words : W().filter((w) => w.source !== "custom").sort(byPosition).slice(0, 7);
    const sample = shuffled(pickFrom).slice(0, 40).map((w) => ({ w: w.hanzi, r: w.pinyin || "", m: w.english || "" }));
    const days = [...Object.keys(db.activity).filter(practiced), ...db.garden.saved].sort();
    const data = {
      label: words.length ? "Word of the day" : "Coming up next",
      words: sample,
      due,
      streak: streak(),
      last_day: days[days.length - 1] || "",
    };
    widget.update({ json: JSON.stringify(data) }).catch(() => {});
  } catch (e) {
    console.warn("widget", e);
  }
}

function syncInfo() {
  const s = db.sync;
  return s?.code ? { on: true, code: s.code, last: s.last || null, error: s.error || "" } : { on: false };
}

// ------------------------------------------------------------------ interface language

let seedEnglish = null;
/** Meanings, sentences, grammar, stories and hooks in the interface language (English if missing). */
async function applyLocale() {
  await locale.setLang(settingsAll().ui_lang);
  seedEnglish ||= new Map(SEED_SETS.flatMap((set) => seedWords(set, 0).map((w) => [w.lang + w.hanzi, w.english])));
  for (const w of db.words) {
    if (w.source === "custom") continue;
    const en = seedEnglish.get(w.lang + w.hanzi);
    if (en !== undefined) w.english = locale.meaning(w.lang, w.hanzi) || en;
  }
  // Loaded content is cached per level: load it again in the new language.
  for (const cache of [grammarJobs, GRAMMAR, storyJobs, STORIES, readyJobs, READY, PLANS]) for (const k of Object.keys(cache)) delete cache[k];
}

function persist() {
  if (db.sync?.code && !syncing) db.sync.changed_at = new Date().toISOString();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}

function flush() {
  clearTimeout(saveTimer);
  if (store && db) store.save(JSON.stringify(db));
}

// ------------------------------------------------------------------ helpers

function settingsAll(): Settings {
  const s = { ...DEFAULTS, ...db.settings } as Settings;
  // A course from the other app (e.g. Slovenian in an old East save) falls back to this app's first.
  if (!EDITION_LANGS.includes(s.course)) s.course = EDITION_LANGS[0];
  return s;
}

function settingsUpdate(values) {
  for (const [k, v] of Object.entries(values || {})) {
    if (!(k in DEFAULTS)) continue;
    const d = DEFAULTS[k];
    db.settings[k] = typeof d === "boolean" ? !!v : typeof d === "number" ? Number(v) : String(v ?? "").trim();
  }
  persist();
  return settingsAll();
}

function addActivity({ xp = 0, new_words = 0, reviews = 0, sentences = 0, seconds = 0 }) {
  const k = dayKey();
  const a = (db.activity[k] ||= { xp: 0, new_words: 0, reviews: 0, sentences: 0 });
  a.seconds = (a.seconds || 0) + seconds;
  a.xp += xp;
  a.new_words += new_words;
  a.reviews += reviews;
  a.sentences += sentences;
  if (xp > 0) awardRaindrop();
  persist();
}

/**
 * A day counts as practised with a stone of the journey walked. Days without a stone waiting
 * (before 3.0, your own word lists, a finished level) count with any practice, as before.
 */
const practiced = (k) => {
  const a = db.activity[k];
  return !!a && ((a.stones || 0) > 0 || (!a.path && a.xp > 0));
};
/** A day keeps the streak alive if you practised or a raindrop watered it. */
const covered = (k) => practiced(k) || db.garden.saved.includes(k);
const shiftDay = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

function streak() {
  let d = new Date();
  if (!covered(dayKey(d))) d = shiftDay(d, -1);
  let n = 0;
  while (covered(dayKey(d))) {
    if (practiced(dayKey(d))) n++;
    d = shiftDay(d, -1);
  }
  return n;
}

/** Longest streak ever (days saved by raindrops bridge the gap but don't count). */
function bestStreak() {
  const keys = [...new Set([...Object.keys(db.activity).filter(practiced), ...db.garden.saved])].sort();
  let best = 0, run = 0, prev: Date | null = null;
  for (const k of keys) {
    const d = new Date(k + "T12:00:00");
    if (!(prev && Math.round((d.getTime() - prev.getTime()) / DAY) === 1)) run = 0;
    if (practiced(k)) run++;
    best = Math.max(best, run);
    prev = d;
  }
  return Math.max(best, streak());
}

const MAX_RAINDROPS = sync.MAX_RAINDROPS;
function awardRaindrop() {
  const g = db.garden;
  const today = dayKey();
  const s = streak();
  if (s > 0 && s % 7 === 0 && !g.awarded.includes(today) && g.raindrops < MAX_RAINDROPS) {
    g.raindrops++;
    g.awarded.push(today);
    g.notice = { kind: "earned", streak: s, raindrops: g.raindrops };
  }
}

/**
 * Called when the app opens: if you missed days since your last practice and have enough
 * raindrops to cover all of them, they water the plant on those days and the streak lives on.
 * Otherwise the streak is lost (raindrops are kept for next time).
 */
function waterMissedDays() {
  const g = db.garden;
  const today = new Date();
  let last = null;
  for (let i = 1; i <= 60; i++) {
    const k = dayKey(shiftDay(today, -i));
    if (covered(k)) { last = shiftDay(today, -i); break; }
  }
  if (!last) return;
  const missed = [];
  for (let d = shiftDay(last, 1); dayKey(d) < dayKey(today); d = shiftDay(d, 1)) missed.push(dayKey(d));
  if (!missed.length) return;
  const before = (() => { let n = 0, d = last; while (covered(dayKey(d))) { if (practiced(dayKey(d))) n++; d = shiftDay(d, -1); } return n; })();
  if (!before) return;
  if (missed.length <= g.raindrops) {
    g.raindrops -= missed.length;
    g.saved.push(...missed);
    g.saved = g.saved.slice(-60);
    g.notice = { kind: "saved", days: missed.length, streak: before, raindrops: g.raindrops };
  } else if (g.lostNoticed !== dayKey(last)) {
    g.lostNoticed = dayKey(last);
    g.notice = { kind: "lost", streak: before, raindrops: g.raindrops };
  } else return; // nothing changed: don't rewrite the whole database
  persist();
}

/** healthy (watered today) · thirsty (streak waiting for today's practice) · seed (no streak) */
function plantState() {
  if (practiced(dayKey())) return "healthy";
  return streak() > 0 ? "thirsty" : "seed";
}

const course = () => settingsAll().course;
/** Words / cards of the course being studied. */
const W = () => {
  const lang = course(); // once, not for every word (settingsAll() builds a new object each time)
  return db.words.filter((w) => w.lang === lang);
};
/** Sections of the current course in path order, with the one picked for new words. */
function sections() {
  const ids = learnedIds();
  const list = [];
  for (const w of W().sort(byPosition)) {
    let sec = list.find((x) => x.name === w.section);
    if (!sec) list.push((sec = { name: w.section, total: 0, learned: 0, custom: w.source === "custom" }));
    sec.total++;
    if (ids.has(w.id)) sec.learned++;
  }
  const chosen = settingsAll()[`section_${course()}`];
  const current = list.find((x) => x.name === chosen) || list.find((x) => x.learned < x.total && !x.custom) || list[0];
  return { list, current: current?.name };
}
const C = () => {
  const ids = new Set(W().map((w) => w.id));
  return db.cards.filter((c) => ids.has(c.word_id));
};
/** Cards of the selected level only (e.g. JLPT N3), so Practice doesn't repeat another level. */
const SC = () => {
  const secs = sections();
  if (secs.list.length < 2) return C();
  const ids = new Set(W().filter((w) => w.section === secs.current).map((w) => w.id));
  return db.cards.filter((c) => ids.has(c.word_id));
};
const wordById = (id) => db.words.find((w) => w.id === id);
/** The word's memory hook: one generated earlier, else the ready-made one for course words. */
// Ready-made hooks shipped with the app; Chinese examples get their pinyin here.
// Ready-made memory hooks + examples for every course word (www/extras/<lang>.json), loaded
// per language the first time they're needed so app start stays fast.
const READY = {};
const readyJobs = {};
function loadReady(lang) {
  readyJobs[lang] ||= Promise.all([
    fetch(`extras/${lang}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<Record<string, any>>,
    locale.overlay(`extras-${lang}`),
  ]).then(([x, ov]) => {
    if (!x) {
      delete readyJobs[lang]; // try again next time instead of keeping an empty list
      return {};
    }
    if (ov) {
      for (const [word, e] of Object.entries<any>(x)) {
        x[word] = { ...e, mnemonic: ov[`${word}|m`] || e.mnemonic, components: ov[`${word}|c`] || e.components, example_en: ov[`${word}|e`] || e.example_en };
      }
    }
    return (READY[lang] = x);
  });
  return readyJobs[lang];
}
function prebuilt(w) {
  const x = READY[w.lang]?.[w.hanzi];
  if (!x) return null;
  return w.lang === "zh" && x.example_zh && !x.example_pinyin ? { ...x, example_pinyin: toPinyin(x.example_zh) } : x;
}
const extrasOf = (w) => w.extras || prebuilt(w);
// Character map: which parts each character is built from (www/charmap.json), loaded the
// first time the map is opened. CHILDREN is the reverse: the characters a part appears in.
let CHARMAP = null;
let CHILDREN = null;
let charmapJob = null;
let CHAR_OV: Record<string, string> = {}; // character meanings in the interface language (i18n/<lang>/charmap.json)
async function loadCharmap() {
  CHAR_OV = (await locale.overlay("charmap")) || {};
  charmapJob ||= fetch("charmap.json")
    .then((r) => (r.ok ? r.json() : { chars: {} }))
    .catch(() => ({ chars: {} }))
    .then((x) => {
      CHARMAP = x.chars || {};
      CHILDREN = {};
      for (const [ch, e] of Object.entries(CHARMAP)) for (const p of e[2] || "") (CHILDREN[p] ||= []).push(ch);
      return CHARMAP;
    });
  return charmapJob;
}
const HAN_CHAR = /[\u3400-\u9fff\uf900-\ufaff]/;
/** Course characters in path order, the ones you know, and the course words each appears in. */
function charIndex() {
  const ids = learnedIds();
  const order = new Map();
  const known = new Set();
  const words = new Map();
  for (const w of W().sort(byPosition)) {
    for (const c of w.hanzi) {
      if (!HAN_CHAR.test(c)) continue;
      if (!order.has(c)) order.set(c, { i: order.size, section: w.section });
      if (ids.has(w.id)) known.add(c);
      if (!words.has(c)) words.set(c, []);
      words.get(c).push(w);
    }
  }
  return { order, known, words, ids };
}
function charNode(ch, idx) {
  const e = CHARMAP[ch];
  const ja = course() === "ja";
  const own = (idx.words.get(ch) || []).find((w) => w.hanzi === ch);
  return {
    ch,
    meaning: own?.english?.split(/[;,；]/)[0] || CHAR_OV[`${ja ? "ja" : "zh"}|${ch}`] || (e ? (ja ? e[3] : e[0]) : ""),
    reading: e ? (ja ? e[4] : e[1]) : "",
    state: idx.known.has(ch) ? "known" : idx.order.has(ch) ? "course" : "part",
  };
}
const charParts = (ch) => [...(CHARMAP[ch]?.[2] || "")];

const cardsOf = (id) => db.cards.filter((c) => c.word_id === id);

// ------------------------------------------------------------------ forest (1.10)
// Every learned word is a tree. A tree whose reviews are overdue starts to wilt, and practising
// the word brings it back. The season follows how regularly you practise, and three weekly
// challenges (instead of points for points) each plant a flowering tree in your glade.

/** Monday of this week, as a day key: weekly challenges run Monday to Sunday. */
function weekKey(d = new Date()) {
  const x = new Date(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return dayKey(x);
}
function forestDb() {
  db.forest ||= { weeks: {}, glade: [] };
  return db.forest;
}
function weekStats(k = weekKey()) {
  return (forestDb().weeks[k] ||= { write_perfect: 0, revived: 0, revived_ids: [], spoken: 0, finished: 0 });
}
function forestBump(kind, n = 1) {
  const w = weekStats();
  w[kind] = (Number(w[kind]) || 0) + n;
  checkChallenges();
  persist();
}

/**
 * Health from the most overdue card, size from how well the word is known (0–3).
 * healthy → thirsty (due) → wilting (overdue, or just forgotten) → gone (long forgotten: the
 * plant has disappeared from the garden until you practise the word again).
 */
const GONE_AFTER = 3; // overdue by three times its interval: the plant is gone
function treeOf(cards, nowMs = Date.now()) {
  let worst = -Infinity;
  let strength = 0;
  let forgotten = false;
  for (const c of cards) {
    if (c.lapses > 0 && (c.interval || 0) < 0.05) forgotten = true; // answered wrong last time
    const due = new Date(String(c.due).replace(" ", "T")).getTime();
    worst = Math.max(worst, (nowMs - due) / (Math.max(c.interval || 0, 1) * DAY));
    strength += c.interval || 0;
  }
  strength /= Math.max(cards.length, 1);
  return {
    health: worst >= GONE_AFTER ? "gone" : worst >= 1 || forgotten ? "wilting" : worst >= 0 ? "thirsty" : "healthy",
    size: strength < 3 ? 0 : strength < 10 ? 1 : strength < 30 ? 2 : 3,
  };
}

/** Practise on 11 of the last 14 days for summer, 7 for spring, 3 for autumn; fewer is winter. */
function season() {
  let days = 0;
  for (let i = 0; i < 14; i++) {
    const k = dayKey(shiftDay(new Date(), -i));
    if (practiced(k) || db.garden.saved.includes(k)) days++;
  }
  const name = days >= 11 ? "summer" : days >= 7 ? "spring" : days >= 3 ? "autumn" : "winter";
  const nextAt = { winter: 3, autumn: 7, spring: 11 }[name];
  return { name, days, next: nextAt ? nextAt - days : 0 };
}

const latinCourse = () => course() === "sl";
const CHALLENGES = {
  write_perfect: () => (latinCourse() ? { goal: 30, title: "Spell {0} words without a mistake", icon: "✍️" } : { goal: 50, title: "Write {0} characters without a mistake", icon: "✍️" }),
  revived: () => ({ goal: 15, title: "Bring {0} wilting trees back to life", icon: "💧" }),
  days: () => ({ goal: 5, title: "Practise on {0} days this week", icon: "📅" }),
  planted: () => ({ goal: 25, title: "Plant {0} new trees", icon: "🌱" }),
  spoken: () => ({ goal: 20, title: "Say {0} words out loud", icon: "🗣️" }),
  finished: () => ({ goal: 2, title: FEATURES.talk ? "Finish {0} stories or chats" : "Finish {0} stories", icon: "📖" }),
};
const ROTATING = ["revived", "days", "planted", "spoken", "finished"];

/** This week's three challenges: writing every week, plus two that change from week to week. */
function weekChallenges(wk = weekKey()) {
  const n = Math.floor(new Date(wk + "T12:00:00").getTime() / (7 * DAY)); // a real week counter
  const a = n % ROTATING.length;
  const kinds = ["write_perfect", ROTATING[a], ROTATING[(a + 2) % ROTATING.length]];
  const w = weekStats(wk);
  const monday = new Date(wk + "T00:00:00");
  let days = 0;
  let planted = 0;
  for (let i = 0; i < 7; i++) {
    const k = dayKey(shiftDay(monday, i));
    if (practiced(k)) days++;
    planted += db.activity[k]?.new_words || 0;
  }
  const value = { write_perfect: w.write_perfect, revived: w.revived, days, planted, spoken: w.spoken, finished: w.finished };
  return kinds.map((kind) => {
    const c = CHALLENGES[kind]();
    const v = Math.min(value[kind] || 0, c.goal);
    return { kind, ...c, value: v, done: v >= c.goal };
  });
}

/** Finished challenges plant a flowering tree in the glade (once per challenge and week). */
function checkChallenges() {
  const wk = weekKey();
  const f = forestDb();
  for (const c of weekChallenges(wk)) {
    if (c.done && !f.glade.some((g) => g.week === wk && g.kind === c.kind && g.lang === course())) {
      f.glade.push({ week: wk, kind: c.kind, lang: course(), at: fmt(now()) });
    }
  }
}

/**
 * The garden (2.1): one bed per unit you've started (and the one you're on), a spot for every word
 * of it. Learned words grow there; words not learned yet, or long forgotten, leave bare soil.
 */
function gardenBeds(byWord = null, nowMs = Date.now()) {
  if (!byWord) {
    byWord = new Map();
    for (const c of C()) {
      if (!byWord.has(c.word_id)) byWord.set(c.word_id, []);
      byWord.get(c.word_id).push(c);
    }
  }
  const current = sections().current; // once: it walks every word
  const next = W().filter((w) => !byWord.has(w.id) && w.section === current).sort(byPosition)[0];
  const beds = [];
  for (const w of W().sort(byPosition)) {
    const key = `${w.section}|${w.unit}`;
    let bed = beds.at(-1);
    if (!bed || bed.key !== key) beds.push((bed = { key, name: w.unit || w.section, section: w.section, spots: [], learned: 0, current: false }));
    if (next && next.id === w.id) bed.current = true;
    const cs = byWord.get(w.id);
    if (cs) bed.learned++;
    bed.spots.push(cs ? { id: w.id, t: w.hanzi, r: w.pinyin, m: w.english, ...treeOf(cs, nowMs) } : { id: w.id, health: "empty" });
  }
  return beds.filter((b) => b.learned || b.current).map(({ key: _k, ...b }) => b);
}

function forestSummary() {
  const nowMs = Date.now();
  const byWord = new Map();
  for (const c of C()) {
    if (!byWord.has(c.word_id)) byWord.set(c.word_id, []);
    byWord.get(c.word_id).push(c);
  }
  const counts = { trees: 0, healthy: 0, thirsty: 0, wilting: 0, gone: 0 };
  for (const cs of byWord.values()) {
    const health = treeOf(cs, nowMs).health;
    counts[health]++;
    if (health !== "gone") counts.trees++;
  }
  return { ...counts, season: season().name };
}
const learnedIds = () => new Set(C().map((c) => c.word_id));
const byPosition = (a, b) => a.position - b.position || a.id - b.id;
const pick = ({ id, hanzi, pinyin, english, gender = null, source }) => ({ id, hanzi, pinyin, english, gender: gender || null, source });
const shuffled = (arr) => arr.map((x) => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);

function getWord(id) {
  const w = wordById(Number(id));
  if (!w) throw new HttpError(404, "word not found");
  return { ...w };
}

function learnedWords() {
  const ids = learnedIds();
  return W().filter((w) => ids.has(w.id)).sort(byPosition).map(pick);
}

/** FSRS scheduling. grade 0..3 = Again, Hard, Good, Easy. */
function schedule(card, grade) {
  const rating = grade + 1;
  let { reps = 0, lapses = 0 } = card;
  // Cards reviewed with the old SM-2 scheduler carry over their interval and ease.
  const prev: any = card.stability ? card : card.reps > 0 ? fsrs.fromSm2(card) : {};
  const last = card.last_review ? new Date(card.last_review.replace(" ", "T")) : null;
  const elapsed = last ? (Date.now() - last.getTime()) / DAY : 0;
  const { stability, difficulty } = fsrs.next(prev, rating, elapsed);
  let interval;
  let due;
  if (rating === 1) {
    lapses++;
    interval = 0;
    due = addMs(10 * 60000); // see it again later in the day
  } else {
    interval = fsrs.scheduleDays(stability, rating);
    due = addMs(interval * DAY);
    reps++;
  }
  return {
    stability: +stability.toFixed(4), difficulty: +difficulty.toFixed(3), interval: +interval.toFixed(3),
    reps, lapses, due: fmt(due), last_review: fmt(now()),
  };
}

// ------------------------------------------------------------------ sentences

// Sentences keep the field names zh (target text) and pinyin (reading) for both courses.
function decorate(sent, knownChars, source) {
  if (course() === "sl") {
    // Latin script: no handwriting guide, no separate reading.
    return { en: sent.en, zh: sent.zh, chars: [], pinyin: sent.reading || "", source };
  }
  if (course() === "ja") {
    return {
      en: sent.en,
      zh: sent.zh,
      // Kana are assumed known; kanji you haven't learned get a tracing guide.
      chars: [...writable(sent.zh)].map((c) => ({ c, known: !isKanji(c) || knownChars.has(c) })),
      pinyin: sent.reading || "",
      source,
    };
  }
  return {
    en: sent.en,
    zh: sent.zh,
    chars: [...hanziOnly(sent.zh)].map((c) => ({ c, known: knownChars.has(c) })),
    pinyin: toPinyin(sent.zh),
    source,
  };
}

function fallbackSentences(knownChars, count, avoid) {
  const all = FALLBACK[course()];
  const coverage = ([, zh]) => {
    if (course() === "sl") return 1;
    const chars = [...zh].filter(isKanji);
    return chars.length ? chars.filter((c) => knownChars.has(c)).length / chars.length : 1;
  };
  let cands = all.filter((s) => !avoid.has(s[1]));
  if (!cands.length) cands = all;
  cands = shuffled(cands).sort((a, b) => coverage(b) - coverage(a));
  return cands.slice(0, count).map(([en, zh, reading]) => ({ en, zh, reading }));
}



// ------------------------------------------------------------------ grammar

// Grammar points per level (www/grammar/<file>.json), loaded when first needed.
const GRAMMAR_FILE = { "HSK 1": "hsk1", "HSK 2": "hsk2", "HSK 3": "hsk3", "JLPT N5": "n5", "JLPT N4": "n4", "JLPT N3": "n3", A1: "sl_a1" };
const GRAMMAR = {};
const grammarJobs = {};
function loadGrammar(section) {
  const file = GRAMMAR_FILE[section];
  if (!file) return Promise.resolve(null);
  grammarJobs[file] ||= Promise.all([
    fetch(`grammar/${file}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    locale.overlay(`grammar-${file}`),
  ]).then(([g, ov]) => {
    const points = g?.points || null;
    if (points && ov) {
      for (const p of points) {
        for (const f of ["title", "short", "explain"]) p[f] = ov[`${p.id}|${f}`] || p[f];
        p.examples.forEach((e, i) => (e.en = ov[`${p.id}|ex${i}`] || e.en));
      }
    }
    return (GRAMMAR[section] = points);
  });
  return grammarJobs[file];
}
const PER_LESSON = 3;
/** The preview opened with the tester code has every grammar lesson open. */
const tester = () => {
  try { return localStorage.getItem("bloomko-tester") === "1"; } catch { return false; }
};
/** What a grammar example highlights: its marked words, or its [bracketed] parts (Slovenian). */
const exMark = (x) => (x?.mark?.length ? x.mark : [...String(x?.text ?? "").matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]));
/** Whether that highlight is a word ending (hiš[a]) rather than a whole word ([Kje]). */
const exEnding = (x) => /\p{L}\[/u.test(String(x?.text ?? ""));

/** How a learned grammar point is doing: "weak" after repeated slips, "due" when it's waiting for practice. */
function grammarState(c) {
  const lapses = c.lapses || 0;
  const due = c.due <= fmt(now());
  return { lapses, reps: c.reps || 0, due, status: lapses >= 2 || (lapses >= 1 && !c.reps) ? "weak" : due ? "due" : "ok" };
}

/** Where grammar stands at the current level: lessons unlock as you learn the level's words. */
async function grammarStatus() {
  const sec = sections().current;
  const points = await loadGrammar(sec);
  if (!points?.length) return { available: false, section: sec };
  const words = W().filter((w) => w.section === sec);
  const ids = learnedIds();
  const learnedWords_ = words.filter((w) => ids.has(w.id)).length;
  const lessons = Math.ceil(points.length / PER_LESSON);
  // Spread the lessons over the level's words, so grammar and vocabulary finish together.
  const interval = Math.max(8, Math.floor(words.length / lessons));
  const first = Math.min(10, interval);
  const done = points.filter((p) => db.grammar.learned[p.id]).length;
  const lessonNo = Math.floor(done / PER_LESSON); // lessons finished
  const needed = first + lessonNo * interval;
  const finished = done >= points.length;
  const due = Object.entries(db.grammar.learned).filter(([id, c]) => c.due <= fmt(now()) && points.some((p) => p.id === id)).length;
  return {
    available: true, section: sec, total: points.length, learned: done, lessons, lesson: lessonNo + 1, finished,
    unlocked: !finished && (learnedWords_ >= needed || tester()), words_to_next: Math.max(0, needed - learnedWords_), due,
  };
}

/** Characters of the words you've learned, to pick examples you can read. */
const knownChars = () => new Set(learnedWords().flatMap((w) => [...w.hanzi]));
function grammarPoint(p, known) {
  const score = (t) => { const cs = [...t].filter((c) => /[㐀-鿿]/.test(c)); return cs.length ? cs.filter((c) => known.has(c)).length / cs.length : 1; };
  const examples = p.examples
    .map((x) => ({ ...x, reading: course() === "zh" ? toPinyin(x.text) : x.reading || "" }))
    .sort((a, b) => score(b.text) - score(a.text));
  const dynamic = course() === "sl" ? dynamicSlExamples(p.id, W().filter((w) => learnedIds().has(w.id)), 6) : [];
  return { ...p, examples, dynamic };
}


// ------------------------------------------------------------------ listening & reading

const STORY_FILE = GRAMMAR_FILE; // stories exist for the same levels as grammar
const STORIES = {};
const storyJobs = {};
function loadStories(section) {
  const file = STORY_FILE[section];
  if (!file) return Promise.resolve(null);
  storyJobs[file] ||= Promise.all([
    fetch(`stories/${file}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    locale.overlay(`stories-${["hsk1", "hsk2", "hsk3"].includes(file) ? "zh" : file === "sl_a1" ? "sl" : "ja"}`),
  ]).then(([d, ov]) => {
    const stories = d?.stories || null;
    if (stories && ov) {
      for (const st of stories) {
        st.title_en = ov[`${st.id}|title`] || st.title_en;
        st.sentences.forEach((x, i) => {
          x.en = ov[`${st.id}|s${i}`] || x.en;
          if (x.who) x.who = ov[`who|${x.who}`] || x.who;
          for (const t of x.tokens || []) if (t[2]) t[2] = ov[`tok|${t[2]}`] || t[2];
        });
        (st.questions || []).forEach((q, i) => {
          q.q = ov[`${st.id}|q${i}`] || q.q;
          q.options = q.options.map((o, j) => ov[`${st.id}|q${i}o${j}`] || o);
        });
      }
    }
    return (STORIES[section] = stories);
  });
  return storyJobs[file];
}
const isPunct = (c) => /^[\s。、，！？!?,.:;：；「」『』（）()…—"“”„'‘’·・»«]+$/.test(c);
const WRITABLE_CHAR = /[㐀-鿿ぁ-ヿー]/;

/** Words of this course by spelling, for glossing text (longest match first). */
function courseLexicon() {
  const ids = learnedIds();
  const map = new Map();
  for (const w of W()) if (!map.has(w.hanzi)) map.set(w.hanzi, { id: w.id, reading: w.pinyin, meaning: w.english, learned: ids.has(w.id), level: w.section });
  return map;
}
// Scenes for Talk. Gemma plays the other person.
const TALK_TOPICS = [
  { id: "meet", icon: "👋", title: "Meeting someone", sub: "Names, where you're from", scene: "two people meet for the first time at a friend's party", role: "a friendly new acquaintance" },
  { id: "cafe", icon: "☕", title: "At a café", sub: "Order a drink and a snack", scene: "a small café; the student wants to order", role: "the waiter" },
  { id: "shop", icon: "🛍️", title: "Shopping", sub: "Ask for things and prices", scene: "a small shop selling fruit, clothes and everyday things", role: "the shop assistant" },
  { id: "way", icon: "🧭", title: "Asking the way", sub: "Station, shop, toilet…", scene: "on the street; the student is looking for a place", role: "a helpful local" },
  { id: "family", icon: "👨‍👩‍👧", title: "Family & friends", sub: "Who is in your family", scene: "two friends chatting about their families", role: "a curious friend" },
  { id: "weekend", icon: "🌳", title: "Free time", sub: "Hobbies and the weekend", scene: "two friends talking about hobbies and plans for the weekend", role: "a friend" },
  { id: "food", icon: "🍜", title: "Food", sub: "What you like to eat", scene: "two friends deciding what to eat for dinner", role: "a hungry friend" },
  { id: "day", icon: "⏰", title: "My day", sub: "Time, work and school", scene: "a chat about daily routine, time, work and school", role: "a classmate" },
];

/** Split text into tokens using the course's words (for stories Gemma writes). */
function tokenize(text, lex) {
  if (course() === "sl") {
    // Words change their endings: look the basic form up too (kavo → kava) and keep it as the "reading".
    return text.split(/(\s+|[.,!?;:„“”"»«()…—–])/).filter(Boolean).map((t) => {
      const low = t.toLowerCase();
      const lemma = lex.has(low) ? low : lemmaSl(low, (x) => lex.has(x));
      return [t, lemma && lemma !== low ? lemma : "", lex.get(lemma)?.meaning || ""];
    });
  }
  const out = [];
  for (let i = 0; i < text.length; ) {
    let len = Math.min(6, text.length - i);
    for (; len > 1; len--) if (lex.has(text.slice(i, i + len))) break;
    const t = text.slice(i, i + len);
    const w = lex.get(t);
    out.push([t, w?.reading || (course() === "zh" && !isPunct(t) ? toPinyin(t) : ""), w?.meaning || ""]);
    i += len;
  }
  return out;
}
/** Tokens annotated with whether the word is in the course and learned (for tap-to-look-up). */
/** The course word a story token belongs to (Slovenian tokens name their basic form: kavo → kava). */
const tokenWord = (lex, t, r) => lex.get(t) || (course() === "sl" ? lex.get(t.toLowerCase()) || (r ? lex.get(r) : null) : null);
function annotate(tokens, lex) {
  return tokens.map(([t, r, m]) => {
    const w = tokenWord(lex, t, r);
    return { t, r, m: m || w?.meaning || "", punct: isPunct(t), word_id: w?.id || null, learned: !!w?.learned, level: w?.level || null };
  });
}
// ------------------------------------------------------------------ the journey (3.0)
// The home screen is a path through the level: chapters of themed units and, on them, stones of
// 5 new words, grammar lessons and stories (planned in journey.ts), plus watering when 10 or more
// reviews wait. A stone is done when its words are learned, its grammar learned, its story read,
// so older progress and placement tests show as stones already walked.
const WATER_AT = 10;
const PLANS: Record<string, Plan> = {};

/**
 * Words that don't count when judging whether a story can be read yet: proper names (Ana, 王明),
 * which the course doesn't teach, and in Slovenian the little words (in, v, na, moj, kje …) and
 * the verb biti, which A1 teaches in its last units but every example sentence uses from the start.
 */
const GLUE_UNITS = new Set(["Little words", "Question words"]);
const isName = (t, gloss) => /\(name\)/.test(String(gloss || "")) || (course() === "sl" && /^\p{Lu}/u.test(t) && t !== t.toUpperCase());

async function journeyPlan(sec): Promise<Plan | null> {
  const words = W().filter((w) => w.section === sec).sort(byPosition);
  if (!words.length || words.some((w) => w.source === "custom")) return null;
  const [points, stories] = await Promise.all([loadGrammar(sec), loadStories(sec)]);
  const key = `${course()}|${sec}|${words.length}|${points?.length || 0}|${stories?.length || 0}`;
  if (PLANS[key]) return PLANS[key];
  const lex = courseLexicon();
  const byIdAll = new Map(W().map((w) => [w.id, w]));
  const order = new Map(words.map((w, i) => [w.id, i + 1]));
  const secs = sections().list.map((s) => s.name);
  const earlier = new Set(secs.slice(0, Math.max(0, secs.indexOf(sec))));
  const need = (st) =>
    wordsNeeded(
      st.sentences.flatMap((s) => s.tokens || []).filter(([t]) => !isPunct(t)).map(([t, r, gloss]) => {
        const hit = tokenWord(lex, t, r);
        if (hit && course() === "sl" && (GLUE_UNITS.has(byIdAll.get(hit.id)?.unit) || byIdAll.get(hit.id)?.hanzi === "biti")) return 0;
        if (hit) return order.get(hit.id) ?? (earlier.has(hit.level) ? 0 : Infinity);
        return isName(t, gloss) ? 0 : Infinity;
      })
    );
  return (PLANS[key] = buildPlan({
    section: sec,
    words: words.map((w) => ({ id: w.id, unit: w.unit })),
    points: (points || []).map((p) => ({ id: p.id, title: p.title })),
    stories: (stories || []).map((st) => ({ id: st.id, title: st.title, title_en: st.title_en, need: need(st), chapter: st.chapter })),
    perLesson: PER_LESSON,
  }));
}

const todayActivity = () => (db.activity[dayKey()] ||= { xp: 0, new_words: 0, reviews: 0, sentences: 0 });

/** The path of the current level with every stone's state; also records stones walked today. */
async function journey() {
  const sec = sections().current;
  const plan = await journeyPlan(sec);
  if (!plan) return null;
  const ids = learnedIds();
  const points = GRAMMAR[sec] || [];
  const learnedPoints = points.filter((p) => db.grammar.learned[p.id]).length;
  const j = (db.journey ||= { done: {}, water: {}, seen: {} });
  // A gate is passed, or left behind: someone whose words already reach a later chapter (older
  // progress, a placement test) isn't sent back to it.
  const wordsWalked = plan.chapters.map((c) => c.stones.some((s) => s.kind === "words" && s.ids.every((id) => ids.has(id))));
  const done = (s: Stone) =>
    s.kind === "words" ? s.ids.every((id) => ids.has(id))
    : s.kind === "grammar" ? learnedPoints >= Math.min(points.length, (s.lesson + 1) * PER_LESSON)
    : s.kind === "story" ? !!db.stories?.[s.story]?.done
    : s.kind === "gate" ? !!j.gates?.[s.id] || wordsWalked.slice(s.chapter + 1).some(Boolean)
    : false;
  const today = dayKey();
  // The first time a level is shown, what's already done is older progress, not today's walk.
  const first = !j.seen[sec];
  let walked = 0;
  const stones = plan.chapters.flatMap((c) => c.stones);
  for (const s of stones) {
    if (done(s) && !j.done[s.id]) {
      j.done[s.id] = first ? "before" : today;
      if (!first) walked++;
    }
  }
  j.seen[sec] = true;
  const current = stones.find((s) => !done(s)) || null;
  const n = fmt(now());
  const due = SC().filter((c) => c.due <= n).length;
  const water = due >= WATER_AT && !j.water[today] ? { id: "water", kind: "water", due } : null;
  const a = todayActivity();
  if (walked) a.stones = (a.stones || 0) + walked;
  const changed = walked > 0 || first || ((current || water) && !a.path);
  if (current || water) a.path = true;
  if (changed) persist();
  const byId = new Map(W().map((w) => [w.id, w]));
  const view = (s: Stone) => {
    const v: any = { id: s.id, kind: s.kind, done: done(s) };
    if (s.kind === "words") {
      v.ids = s.ids;
      v.words = s.ids.map((id) => byId.get(id)?.hanzi).filter(Boolean);
      v.left = s.ids.filter((id) => !ids.has(id));
    }
    if (s.kind === "grammar") Object.assign(v, { lesson: s.lesson, title: s.title });
    if (s.kind === "story") Object.assign(v, { story: s.story, title: s.title, title_en: s.title_en });
    if (s.kind === "gate") v.chapter = s.chapter;
    return v;
  };
  return {
    available: true,
    section: sec,
    current: current?.id || null,
    complete: !current,
    water,
    stones_today: a.stones || 0,
    chapters: plan.chapters.map((c) => ({ n: c.n, units: c.units, words: c.ids.length, stones: c.stones.map(view) })),
  };
}

/** Names in the Slovenian examples (written with a capital in mid-sentence): Ana, Ljubljana, Novak. */
let SL_NAMES: Set<string> | null = null;
function slNames(ready) {
  if (SL_NAMES) return SL_NAMES;
  SL_NAMES = new Set();
  for (const x of Object.values<any>(ready || {})) for (const t of String(x?.example_zh || "").split(/\s+/).slice(1)) if (/^\p{Lu}\p{Ll}/u.test(t)) SL_NAMES.add(t.replace(/[.,!?;:]+$/, ""));
  return SL_NAMES;
}

/** Kana gate: eight short words (English shown, read aloud), built from single-kana tiles. From the dakuten chapters on, one tile is the same kana without its marks. */
function kanaGateItems(n: number) {
  const pool: string[][] = (KANA_GATE as any)[String(n)] || [];
  const items = shuffled(pool)
    .slice(0, 8)
    .map(([text, en], i) => {
      const answer = [...text];
      const marked = answer.map((c) => c.normalize("NFD")).find((d) => d.length > 1 && /[\u3099\u309a]/.test(d.slice(1)));
      const extra = n % 2 === 1 && marked ? marked[0].normalize("NFC") : null;
      return { text, en, answer, end: "", lang: "ja", extra: extra && !answer.includes(extra) ? extra : null, tiles: [] as string[], i };
    });
  for (const it of items) it.tiles = it.extra ? [...it.answer, it.extra] : it.answer;
  return { chapter: n, lang: "ja", items };
}

/** Three sentences with the chapter's words, cut into tiles; from the third chapter on, one tile is extra. */
async function gateItems(n: number) {
  const sec = sections().current;
  const plan = await journeyPlan(sec);
  const c = plan?.chapters[n];
  if (!c) throw new HttpError(404, "No such chapter");
  const lang = course();
  if (sec === "Kana") return kanaGateItems(n);
  await loadReady(lang);
  const ready = READY[lang] || {};
  const byId = new Map(W().map((w) => [w.id, w]));
  const lex = new Set(W().filter((w) => w.section !== "Kana").map((w) => w.hanzi));
  const cut = (t) => (lang === "sl" ? cutSl(t, slNames(ready)) : cutCjk(t, lex, lang));
  const found = [];
  const seen = new Set();
  // The chapter's own words first; examples of earlier chapters if it has too few.
  for (const pool of [c.ids, plan.chapters.slice(0, n).reverse().flatMap((x) => x.ids)]) {
    for (const id of shuffled(pool)) {
      const x = ready[byId.get(id)?.hanzi];
      const text = x?.example_zh;
      if (!text || seen.has(text)) continue;
      const k = cut(text);
      if (!goodCut(k, lang)) continue;
      seen.add(text);
      found.push({ text, en: x.example_en || "", answer: k.tiles, end: k.end });
      if (found.length === 3) break;
    }
    if (found.length === 3) break;
  }
  return {
    chapter: n,
    lang,
    items: found.map((f, i) => {
      const extra = n >= 2 ? extraTile(f.answer, lang, i + n) : null;
      return { ...f, lang, extra, tiles: extra ? [...f.answer, extra] : f.answer };
    }),
  };
}

function knownShare(story, lex) {
  const toks = story.sentences.flatMap((s) => s.tokens).filter(([t]) => !isPunct(t));
  if (!toks.length) return 0;
  return Math.round((100 * toks.filter(([t, r]) => tokenWord(lex, t, r)?.learned).length) / toks.length);
}

/** Remembers deleted words so sync doesn't bring them back from another device. */
function tombstone(words) {
  if (!db.sync?.code || !words.length) return;
  const at = fmt(now());
  db.sync.deleted = [...(db.sync.deleted || []), ...words.map((w) => `${sync.wordKey(w)}\t${at}`)].slice(-5000);
}

// ------------------------------------------------------------------ your own words

/** A word you add yourself (one at a time or from an imported list). Throws with a readable reason. */
/** The word as it's stored for the current course (only characters, normalised spelling …). */
const normWord = (text) => (course() === "sl" ? normSl(text) : course() === "ja" ? writable(text) : hanziOnly(text));

function makeWord(text, readingIn, englishIn, list = MY_WORDS, seen = new Set()) {
  const ja = course() === "ja";
  const sl = course() === "sl";
  const hanzi = normWord(text);
  const english = String(englishIn || "").trim();
  if (!hanzi) throw new HttpError(400, sl ? "No Slovenian word" : `No ${ja ? "Japanese" : "Chinese characters"} found`);
  if (!english) throw new HttpError(400, "Missing the English meaning");
  if (seen.has(hanzi) || W().some((w) => w.hanzi === hanzi)) throw new HttpError(409, `${hanzi} is already in your words`);
  let reading = String(readingIn || "").trim();
  if (ja) {
    reading = normKana(reading || (/^[\u3041-\u30ff]+$/.test(hanzi) ? hanzi : "")).replace(/[^\u3041-\u3096ー]/g, "");
    if (!reading) throw new HttpError(400, "Missing the reading (hiragana or romaji)");
  }
  return {
    id: 0, lang: course(), hanzi, pinyin: ja || sl ? reading : reading || toPinyin(hanzi), english,
    unit: list, section: list, position: 100000, source: "custom", extras: null, created_at: fmt(now()),
  };
}

/** One line of an imported list → [word, reading, meaning]. Tabs, ; | = " - " or commas separate the fields. */
function splitLine(line) {
  const sep = ["\t", ";", "|", "=", " - ", " – ", ","].find((x) => line.includes(x));
  const parts = (sep ? line.split(sep) : [line]).map((x) => x.trim()).filter(Boolean);
  const [word, ...rest] = parts;
  if (rest.length >= 2 && looksLikeReading(rest[0])) return [word, rest[0], rest.slice(1).join(sep === "," ? ", " : "; ")];
  return [word, "", rest.join(sep === "," ? ", " : "; ")];
}

/** Pinyin (tone marks or numbers), kana, romaji, or a Slovenian pronunciation such as ZDRA-vo. */
function looksLikeReading(x) {
  if (/^[\u3041-\u30ffー\s]+$/.test(x)) return true;
  if (course() === "zh") return /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]|[a-z]+[1-5]/i.test(x) && x.split(/\s+/).length <= 6;
  if (course() === "ja") return /^[a-z' ]+$/i.test(x) && !/\b(to|the|a|an|of)\b/i.test(x) && x.split(/\s+/).length <= 3;
  return /^[A-ZČŠŽ]+(-[a-zčšžA-ZČŠŽ]+)+$|^[a-zčšž]+(-[A-ZČŠŽ]+)/.test(x);
}

// ------------------------------------------------------------------ routes

// ------------------------------------------------------------------ weak spots & placement (1.9)
// Weak spots: words (and grammar points) grouped by what they share — a character part, a tone,
// a script, a gender, a topic or a skill — and ranked by how much trouble they give you, from
// lapses (forgotten after learning) and the scheduler's difficulty estimate.

/** 0 (easy) … 1 (keeps slipping) for one card or grammar point; null if never reviewed. */
function trouble(c) {
  if (!c || !(c.reps || c.lapses)) return null;
  const slips = Math.min(1, (c.lapses || 0) / ((c.reps || 0) + 1));
  const diff = c.difficulty ? Math.max(0, Math.min(1, (c.difficulty - 1) / 9)) : 0.3;
  return +(0.6 * slips + 0.4 * diff).toFixed(3);
}
const TONE_MARK = { "̄": 1, "́": 2, "̌": 3, "̀": 4 };
/** Tones of a pinyin string ("nǐ hǎo" → [3, 3]); neutral syllables are 5. */
function tonesOf(py) {
  return String(py || "")
    .normalize("NFD")
    .toLowerCase()
    .split(/[\s'’-]+/)
    .filter((s) => /[a-zü]/.test(s))
    .map((s) => [...s].map((c) => TONE_MARK[c]).find(Boolean) || 5);
}
const TONE_NAME = { 1: "1st tone ā", 2: "2nd tone á", 3: "3rd tone ǎ", 4: "4th tone à", 5: "Neutral tone" };
const GENDER_NAME = { m: "Masculine nouns", ž: "Feminine nouns", s: "Neuter nouns", mn: "Plural-only nouns" };
const SKILL_NAME = { write: ["✍️", "Writing"], speak: ["🗣️", "Speaking"], recall: ["👁️", "Recognising"] };
const scriptOf = (w) => (w.source === "kana" ? "kana" : HAN_CHAR.test(w.hanzi) ? "kanji" : /[ァ-ヺ]/.test(w.hanzi) ? "katakana" : "hiragana");
const SCRIPT_NAME = { kana: "The kana themselves", kanji: "Words with kanji", katakana: "Katakana words", hiragana: "Words in hiragana only" };

async function weakSpots() {
  const lang = course();
  const words = W();
  const byWord = new Map();
  for (const c of C()) (byWord.get(c.word_id) || byWord.set(c.word_id, []).get(c.word_id)).push(c);
  const scoreOf = (id: number, skill?: string) => {
    const cs = (byWord.get(id) || []).filter((c) => !skill || c.skill === skill);
    const t = cs.map(trouble).filter((x) => x != null);
    return t.length ? Math.max(...t) : null;
  };
  const reviewed = words.filter((w) => scoreOf(w.id) != null);
  const multi = sections().list.length > 1; // once, not for every word
  const byId = new Map(words.map((w) => [w.id, w]));
  if (lang !== "sl") await loadCharmap();
  const idx = lang !== "sl" ? charIndex() : null;

  const groups = new Map(); // key → {cat, label, sub, ch, ids:Set, skill}
  const add = (key, info, w) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, ...info, ids: new Set() }));
    g.ids.add(w.id);
  };
  for (const w of reviewed) {
    if (lang !== "sl") {
      const parts = new Set([...w.hanzi].filter((c) => HAN_CHAR.test(c)).flatMap((c) => [c, ...charParts(c)]));
      for (const p of parts) if (!groups.has(`part:${p}`)) add(`part:${p}`, { cat: "parts", ch: p, label: charNode(p, idx).meaning || "" }, w); else groups.get(`part:${p}`).ids.add(w.id);
    }
    if (lang === "zh") for (const t of new Set(tonesOf(w.pinyin))) add(`tone:${t}`, { cat: "sounds", label: TONE_NAME[t] }, w);
    if (lang === "ja") add(`script:${scriptOf(w)}`, { cat: "sounds", label: SCRIPT_NAME[scriptOf(w)] }, w);
    if (lang === "sl" && w.gender) add(`gender:${w.gender}`, { cat: "forms", label: GENDER_NAME[w.gender] || w.gender }, w);
    add(`unit:${w.section}|${w.unit}`, { cat: "topics", label: w.unit, sub: multi ? w.section : "" }, w);
  }
  for (const s of SKILLS) for (const w of reviewed) if (scoreOf(w.id, s) != null) add(`skill:${s}`, { cat: "skills", icon: SKILL_NAME[s][0], label: SKILL_NAME[s][1], skill: s }, w);

  const out = [];
  for (const g of groups.values()) {
    const ids = [...g.ids];
    if (ids.length < (g.cat === "parts" ? 3 : 4)) continue;
    if (g.cat === "parts" && ids.length === reviewed.length) continue; // a part in every word says nothing
    const scored = ids.map((id) => [id, scoreOf(id, g.skill)]).sort((a, b) => b[1] - a[1]);
    const score = scored.reduce((a, x) => a + x[1], 0) / scored.length;
    const tricky = scored.filter((x) => x[1] >= 0.35);
    out.push({
      key: g.key, cat: g.cat, label: g.label, sub: g.sub || "", ch: g.ch || null, icon: g.icon || null, skill: g.skill || null,
      score: +score.toFixed(3), words: ids.length, tricky: tricky.length,
      ids: scored.slice(0, 15).map((x) => x[0]),
      examples: scored.slice(0, 4).map((x) => byId.get(x[0])?.hanzi).filter(Boolean),
    });
  }

  // Grammar points (and, for Slovenian, cases) of every level you've studied.
  const grammar = [];
  for (const sec of [...new Set(W().map((w) => w.section))]) {
    const points = await loadGrammar(sec);
    for (const p of points || []) {
      const t = trouble(db.grammar.learned[p.id]);
      if (t != null) grammar.push({ key: `grammar:${p.id}`, cat: "grammar", label: p.title.replace(/[[\]]/g, ""), sub: p.short, gid: p.id, score: t, words: 1, tricky: t >= 0.35 ? 1 : 0, examples: [p.examples?.[0]?.mark || ""].filter(Boolean) });
    }
  }
  out.push(...grammar);

  const CATS = lang === "sl"
    ? [["grammar", "Cases & grammar"], ["forms", "Gender"], ["topics", "Topics"], ["skills", "Skills"]]
    : [["parts", lang === "ja" ? "Kanji parts" : "Character parts"], ["sounds", lang === "zh" ? "Tones" : "Scripts & readings"], ["grammar", "Grammar"], ["topics", "Topics"], ["skills", "Skills"]];
  const cats = CATS.map(([id, title]) => ({
    id, title,
    groups: out.filter((g) => g.cat === id).sort((a, b) => b.score - a.score || b.words - a.words).slice(0, id === "parts" ? 24 : 12),
  })).filter((c) => c.groups.length);
  const worst = [...out].filter((g) => g.score >= 0.3 && (g.cat !== "parts" || g.words >= 4)).sort((a, b) => b.score - a.score).slice(0, 3);
  return { enough: reviewed.length >= 8, reviewed: reviewed.length, cats, worst };
}

const placeKey = (sec) => `${course()}|${sec}`;
/** Offer a placement test when you open a level you haven't started (once per level). */
function placementOffer(secs) {
  const sec = secs.list.find((x) => x.name === secs.current);
  if (!sec || sec.custom || sec.learned > 0 || sec.total < 20) return null;
  if ((db.placement || {})[placeKey(sec.name)]) return null;
  return { section: sec.name, total: sec.total };
}

const routes = {
  // The journey (3.0): the path of the current level, stone by stone.
  "GET /api/journey": async () => (await journey()) || { available: false },

  // The chapter gate: its sentences, and passing it.
  "GET /api/journey/gate": (_, __, query) => gateItems(Number(query.get("chapter")) || 0),
  "POST /api/journey/gate": async (_, body) => {
    const sec = sections().current;
    const j = (db.journey ||= { done: {}, water: {}, seen: {} });
    (j.gates ||= {})[`x${sec}:${Number(body.chapter) || 0}`] = dayKey();
    persist();
    await journey();
    return { ok: true, streak: streak() };
  },

  // Watering from the path: done for today once a practice session has been finished.
  "POST /api/journey/water": () => {
    const j = (db.journey ||= { done: {}, water: {}, seen: {} });
    const today = dayKey();
    if (!j.water[today]) {
      j.water[today] = true;
      const a = todayActivity();
      a.stones = (a.stones || 0) + 1;
      persist();
    }
    return { ok: true, streak: streak() };
  },

  "GET /api/home": async () => {
    waterMissedDays();
    pushWidget();
    const grammar = await grammarStatus();
    const s = settingsAll();
    const n = fmt(now());
    const ids = learnedIds();
    const secs = sections();
    const units = [];
    for (const w of W().filter((x) => x.section === secs.current).sort(byPosition)) {
      let u = units.find((x) => x.name === w.unit);
      if (!u) units.push((u = { name: w.unit, pos: w.position, total: 0, learned: 0 }));
      u.total++;
      if (ids.has(w.id)) u.learned++;
    }
    const weekStart = new Date();
    weekStart.setDate(weekStart.getDate() - 6);
    const ws = dayKey(weekStart);
    const cards = SC();
    const future = cards.filter((c) => c.due > n).map((c) => c.due).sort();
    const all = new Set(db.cards.map((c) => c.word_id));
    const courses = EDITION_LANGS.map((lang) => {
      const ws = db.words.filter((w) => w.lang === lang).sort(byPosition);
      // Levels of this course (e.g. JLPT N5, N3) for the level step after picking a language.
      const levels = [];
      for (const w of ws) {
        let l = levels.find((x) => x.name === w.section);
        if (!l) levels.push((l = { name: w.section, total: 0, learned: 0 }));
        l.total++;
        if (all.has(w.id)) l.learned++;
      }
      return { lang, total: ws.length, learned: ws.filter((w) => all.has(w.id)).length, levels, level: lang === course() ? secs.current : s[`section_${lang}`] || "" };
    });
    const today: Partial<Activity> = db.activity[dayKey()] || {};
    const due = cards.filter((c) => c.due <= n).length;
    const newLeft = W().filter((w) => !ids.has(w.id) && w.section === secs.current).length;
    const plan: Record<string, number> = {
      reviews_done: today.reviews || 0,
      reviews_left: due,
      new_done: today.new_words || 0,
      new_left: Math.min(newLeft, Math.max(0, s.new_per_lesson - (today.new_words || 0))),
    };
    // ~15 s per review, ~1 min per new word (see, trace, write, quiz)
    plan.minutes = Math.ceil((plan.reviews_left * 15 + plan.new_left * 60) / 60);
    const notice = db.garden.notice;
    if (notice) { db.garden.notice = null; persist(); }
    return {
      forest: forestSummary(),
      challenges: weekChallenges(),
      placement: placementOffer(secs),
      friend_waterings: (db.friends?.inbox || []).filter((w) => !w.seen),
      exams: W().some((w) => EXAMS[w.section]),
      streak: streak(),
      plant: plantState(),
      raindrops: db.garden.raindrops,
      saved_days: db.garden.saved.slice(-14),
      garden_notice: notice,
      plan,
      lookalikes: (LOOKALIKES_BY_LANG[course()] || []).length,
      grammar,
      xp_today: db.activity[dayKey()]?.xp || 0,
      daily_goal: s.daily_goal,
      course: course(),
      courses,
      sections: secs.list,
      section: secs.current,
      due,
      due_by_skill: Object.fromEntries(SKILLS.map((k) => [k, cards.filter((c) => c.skill === k && c.due <= n).length])),
      next_due: future[0] || null,
      learned: ids.size,
      total: W().length,
      units,
      week: Object.entries(db.activity).filter(([d]) => d >= ws).map(([day, a]) => ({ day, xp: a.xp })),
    };
  },

  "GET /api/words": () => {
    // Group cards by word once (a course has thousands of words and cards).
    const byWord = new Map();
    for (const c of db.cards) {
      if (!byWord.has(c.word_id)) byWord.set(c.word_id, []);
      byWord.get(c.word_id).push(c);
    }
    return W().sort(byPosition).map((w) => {
      const cs = byWord.get(w.id) || [];
      return {
        id: w.id, hanzi: w.hanzi, pinyin: w.pinyin, english: w.english, gender: w.gender || null, unit: w.unit, section: w.section, source: w.source,
        cards: cs.length,
        due: cs.length ? cs.map((c) => c.due).sort()[0] : null,
        strength: cs.length ? cs.reduce((a, c) => a + c.interval, 0) / cs.length : null,
        lapses: cs.length ? cs.reduce((a, c) => a + c.lapses, 0) : null,
      };
    });
  },

  "POST /api/words": (_, body) => {
    const w = makeWord(body.hanzi, body.pinyin, body.english);
    w.id = db.nextId++;
    db.words.push(w);
    persist();
    return { ...w };
  },

  // Import a list (pasted or from a .txt/.csv file): one word per line, e.g. "朋友, péng you, friend".
  // preview: true only parses and reports; otherwise the words are added as their own level.
  "POST /api/words/import": (_, body) => {
    const list = String(body.list || "").trim().slice(0, 40) || MY_WORDS;
    if (SEED_SETS.some((x) => x.section === list)) throw new HttpError(400, `“${list}” is a built-in level — pick another name`);
    const added = [];
    const skipped = [];
    const seen = new Set();
    for (const raw of String(body.text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      try {
        const [word, reading, english] = splitLine(line);
        const w = makeWord(word, reading, english, list, seen);
        seen.add(w.hanzi);
        added.push(w);
      } catch (e) {
        skipped.push({ line, reason: e.message });
      }
    }
    if (!body.preview) {
      added.forEach((w, i) => { w.id = db.nextId++; w.position = 100000 + i; });
      db.words.push(...added);
      persist();
    }
    return { list, added: added.map(pick), skipped };
  },

  // After an Anki import: words you had studied in Anki count as learned, scheduled from Anki's intervals.
  "POST /api/words/anki-progress": (_, body) => {
    const list = String(body.list || "");
    // The imported list first; words that were already in the course (and so not imported again) too.
    const byHanzi = new Map(W().map((w) => [w.hanzi, w]));
    for (const w of W()) if (w.section === list && w.source === "custom") byHanzi.set(w.hanzi, w);
    const have = new Set(db.cards.map((c) => `${c.word_id}|${c.skill}`));
    let learned = 0;
    for (const it of Array.isArray(body.items) ? body.items : []) {
      const w = byHanzi.get(normWord(String(it.word || "")));
      if (!w || !(Number(it.type) > 0 || Number(it.ivl) > 0)) continue;
      const ivl = Math.max(1, Math.min(3650, Number(it.ivl) || 1));
      // Spread the first reviews over the interval, so a big deck doesn't all come due at once.
      const days = Math.max(1, ivl * (0.3 + 0.7 * Math.random()));
      let added = 0;
      for (const skill of SKILLS) {
        if (have.has(`${w.id}|${skill}`)) continue;
        db.cards.push({ word_id: w.id, skill, ease: 2.5, interval: ivl, stability: ivl, difficulty: 5, due: fmt(addMs(days * DAY)), reps: Math.max(1, Number(it.reps) || 1), lapses: Math.max(0, Number(it.lapses) || 0), last_review: fmt(now()) });
        added++;
      }
      if (added) learned++;
    }
    persist();
    return { learned };
  },

  // Words found in a photo's text (read on the phone): which you know, which are in the course, which are new.
  "POST /api/photo/words": (_, body) => {
    const text = String(body.text || "").slice(0, 4000);
    const lex = courseLexicon();
    const ja = course() === "ja";
    const sl = course() === "sl";
    const seen = new Set();
    const words = [];
    // Characters next to each other that aren't in the course are most likely one word (熊+猫 → 熊猫).
    const cjk = ja ? /^[\u4e00-\u9fff\u30a1-\u30fa\u30fc]$/ : /^[\u4e00-\u9fff]$/;
    const toks = [];
    for (const tok of tokenize(text, lex)) {
      const prev = toks[toks.length - 1];
      if (!sl && cjk.test(tok[0]) && !lex.has(tok[0]) && prev?.loose && prev[0].length < 4) {
        prev[0] += tok[0];
        prev[1] = "";
      } else {
        toks.push(Object.assign([...tok], { loose: !sl && cjk.test(tok[0]) && !lex.has(tok[0]) }));
      }
    }
    if (ja) {
      // Katakana words come out letter by letter (the Kana course has every letter): join them.
      const kata = /^[\u30a1-\u30fa\u30fc]+$/;
      for (let i = toks.length - 1; i > 0; i--) {
        if (kata.test(toks[i][0]) && kata.test(toks[i - 1][0])) {
          toks[i - 1] = Object.assign([toks[i - 1][0] + toks[i][0], "", ""], { loose: true });
          toks.splice(i, 1);
        }
      }
      // Verbs and adjectives in another form (食べました → 食べる): match the stem of a course word.
      const stems = new Map();
      for (const k of lex.keys()) {
        const m = k.match(/^([\u4e00-\u9fff]+[\u3041-\u3096]*?)[うくすつぬぶむぐるい]$/);
        if (m && !stems.has(m[1])) stems.set(m[1], k);
      }
      for (let i = 0; i < toks.length; i++) {
        if (!/[\u4e00-\u9fff]/.test(toks[i][0]) || (lex.has(toks[i][0]) && toks[i][0].length > 1)) continue;
        for (let k = 3; k >= 0; k--) {
          const parts = toks.slice(i, i + k + 1);
          if (parts.length !== k + 1 || parts.slice(1).some((x) => !/^[\u3041-\u3096]$/.test(x[0]))) continue;
          const word = stems.get(parts.map((x) => x[0]).join(""));
          if (word) {
            toks.splice(i, k + 1, [word, "", ""]);
            break;
          }
        }
      }
    }
    for (const [t0, r, m] of toks) {
      const t = sl ? t0.toLowerCase().replace(/[^a-zčšžćđ-]/g, "") : t0.trim();
      if (!t || isPunct(t) || seen.has(t)) continue;
      if (sl ? t.length < 2 : ja ? !/[\u4e00-\u9fff\u30a1-\u30fa]/.test(t) && !(lex.has(t) && t.length > 1) : !/[\u4e00-\u9fff]/.test(t)) continue;
      if (ja && /^[\u30a1-\u30fa\u30fc]$/.test(t)) continue;
      seen.add(t);
      // Slovenian: a word in another form is the course word it comes from (kavo → kava).
      const base = sl && !lex.has(t) ? lemmaSl(t, (x) => lex.has(x)) : "";
      if (base && seen.has(base)) continue;
      if (base) seen.add(base);
      const w = lex.get(base || t);
      words.push(w
        ? { t: base || t, r: w.reading, m: w.meaning, kind: w.learned ? "learned" : "course", level: w.level, word_id: w.id }
        : { t, r: ja ? (/^[\u30a1-\u30fa\u30fc]+$/.test(t) ? normKana(t) : "") : sl ? "" : r || toPinyin(t), m: m || "", kind: "new" });
      if (words.length >= 80) break;
    }
    return { words };
  },

  "DELETE /api/lists/:name": ({ name }) => {
    const list = name;
    const gone = new Set(W().filter((w) => w.source === "custom" && w.section === list).map((w) => w.id));
    tombstone(db.words.filter((w) => gone.has(w.id)));
    db.words = db.words.filter((w) => !gone.has(w.id));
    db.cards = db.cards.filter((c) => !gone.has(c.word_id));
    if (settingsAll()[`section_${course()}`] === list) db.settings[`section_${course()}`] = "";
    persist();
    return { ok: true, removed: gone.size };
  },

  "POST /api/words/ai-fill": async (_, body) => {
    const d = await ai.fillWord(body.query);
    if (!d.hanzi) throw new HttpError(422, "Couldn't figure that word out");
    return course() === "zh" ? { ...d, pinyin: toPinyin(d.hanzi) } : d;
  },

  "POST /api/words/pinyin": (_, body) => ({ pinyin: course() === "zh" ? toPinyin(body.query) : "" }),

  "DELETE /api/words/:id": ({ id }) => {
    tombstone(db.words.filter((w) => w.id === Number(id) && w.source === "custom"));
    db.words = db.words.filter((w) => w.id !== Number(id));
    db.cards = db.cards.filter((c) => c.word_id !== Number(id));
    persist();
    return { ok: true };
  },

  "POST /api/words/:id/reset": ({ id }) => {
    db.cards = db.cards.filter((c) => c.word_id !== Number(id));
    persist();
    return { ok: true };
  },

  "GET /api/words/:id/extras": async ({ id }, _, query) => {
    const w = wordById(Number(id));
    if (!w) throw new HttpError(404, "word not found");
    // Older versions sometimes saved hooks written in Chinese/Japanese: regenerate those.
    const readable = (x) => x && ai.EXTRAS_ENGLISH.every((k) => !x[k] || ai.isEnglish(x[k]));
    if (!query.get("refresh")) {
      if (w.extras && readable(w.extras)) return w.extras;
      await loadReady(w.lang);
      const ready = prebuilt(w);
      if (ready) return ready;
    }
    const d: Extras = await ai.wordExtras(w);
    if (d.example_zh && course() === "zh") d.example_pinyin = toPinyin(d.example_zh);
    w.extras = d;
    persist();
    return d;
  },

  "GET /api/learn/next": async (_, __, query) => {
    await loadReady(course());
    const n = Number(query.get("n")) || settingsAll().new_per_lesson;
    const ids = learnedIds();
    const sec = sections().current;
    // A stone of the journey asks for its own words (those not learned yet).
    const only = new Set((query.get("ids") || "").split(",").map(Number).filter(Boolean));
    const words = W()
      .filter((w) => !ids.has(w.id) && (only.size ? only.has(w.id) : w.section === sec))
      .sort(byPosition)
      .slice(0, only.size ? only.size : n)
      .map((w) => ({ ...w, extras: extrasOf(w) }));
    // Distractors from the same level, so N3 words are quizzed against N3 words, kana against kana.
    const level = W().filter((w) => w.section === sec);
    return { words, pool: shuffled(level.length >= 12 ? level : W()).slice(0, 40).map(pick) };
  },

  "POST /api/learn/complete": async (_, body) => {
    const firstDue = fmt(addMs(20 * 3600000));
    const have = new Set(db.cards.map((c) => `${c.word_id}|${c.skill}`));
    const exists = new Set(db.words.map((w) => w.id));
    const ids = (body.word_ids || []).filter((wid) => exists.has(wid)); // no cards for unknown words
    for (const wid of ids) {
      for (const skill of SKILLS) {
        if (!have.has(`${wid}|${skill}`)) {
          db.cards.push({ word_id: wid, skill, ease: 2.5, interval: 0.8, due: firstDue, reps: 0, lapses: 0, last_review: null });
        }
      }
    }
    addActivity({ xp: body.xp || 0, new_words: ids.length });
    checkChallenges(); // e.g. "plant 25 trees" can be finished right here
    if (ids.length) await journey(); // a stone walked counts for today right away
    return { ok: true, streak: streak() };
  },

  "GET /api/review/session": (_, __, query) => {
    const size = settingsAll().review_size;
    const n = fmt(now());
    const only = (query.get("skills") || "").split(",").filter(Boolean);
    // Watering the forest: practise exactly these words (their overdue cards first).
    const ids = new Set((query.get("ids") || "").split(",").map(Number).filter(Boolean));
    const base = ids.size ? C().filter((c) => ids.has(c.word_id)) : SC();
    const pool = only.length ? base.filter((c) => only.includes(c.skill)) : base;
    const cards = ids.size
      ? pool.sort((a, b) => (a.due < b.due ? -1 : 1)).filter((c, i, arr) => c.due <= n || arr.findIndex((x) => x.word_id === c.word_id) === i).slice(0, size * 2)
      : query.get("extra")
      ? pool.sort((a, b) => b.lapses * 2 - b.interval - (a.lapses * 2 - a.interval) || (a.due < b.due ? -1 : 1)).slice(0, size)
      : pool.filter((c) => c.due <= n).sort((a, b) => (a.due < b.due ? -1 : 1)).slice(0, size);
    const items = shuffled(cards.map((c) => ({ skill: c.skill, word: getWord(c.word_id) })));
    for (let i = 1; i < items.length; i++) {
      if (items[i].word.id !== items[i - 1].word.id) continue;
      const j = items.findIndex((x, k) => k > i && x.word.id !== items[i - 1].word.id);
      if (j > 0) [items[i], items[j]] = [items[j], items[i]];
    }
    const known = learnedWords();
    const learned = [...new Set([...shuffled(known).slice(0, 60), ...known.filter((w) => w.source === "kana")])];
    return { items, pool: learned.length >= 8 ? learned : shuffled(W()).slice(0, 60).map(pick) };
  },

  "POST /api/review/answer": (_, body) => {
    const grade = Math.max(0, Math.min(3, Number(body.grade)));
    const card = db.cards.find((c) => c.word_id === body.word_id && c.skill === body.skill);
    if (!card) throw new HttpError(404, "card not found");
    // A wilting tree that gets practised comes back to life (counted once a week per word).
    const wk = weekStats();
    if (grade >= 1 && !wk.revived_ids.includes(card.word_id) && ["wilting", "gone"].includes(treeOf(cardsOf(card.word_id)).health)) {
      wk.revived++;
      wk.revived_ids.push(card.word_id);
    }
    if (card.skill === "speak" && grade >= 2) wk.spoken++;
    Object.assign(card, schedule(card, grade));
    const xp = grade >= 2 ? 3 : 1;
    addActivity({ xp, reviews: 1 });
    checkChallenges(); // after the activity, so today's practice counts
    return { xp, ...card };
  },

  "GET /api/forest": () => {
    const nowMs = Date.now();
    const byWord = new Map();
    for (const c of C()) {
      if (!byWord.has(c.word_id)) byWord.set(c.word_id, []);
      byWord.get(c.word_id).push(c);
    }
    const trees = W()
      .filter((w) => byWord.has(w.id))
      .sort(byPosition)
      .map((w) => ({ id: w.id, t: w.hanzi, r: w.pinyin, m: w.english, unit: w.unit, section: w.section, ...treeOf(byWord.get(w.id), nowMs) }));
    const garden = gardenBeds(byWord, nowMs);
    checkChallenges();
    const glade = forestDb().glade.filter((g) => g.lang === course());
    return { ...forestSummary(), lang: course(), trees, beds: garden, multi: sections().list.length > 1, season: season(), week: weekKey(), challenges: weekChallenges(), glade, latin: latinCourse() };
  },

  // Words written (or, in Latin-script courses, spelled) with no mistake, for the weekly challenge.
  "POST /api/forest/event": (_, body) => {
    if (body.kind !== "write_perfect") throw new HttpError(400, "unknown event");
    forestBump("write_perfect", Math.max(1, Math.min(10, Number(body.n) || 1)));
    return { ok: true };
  },

  // ---------------------------------------------------------------- 1.9: mock exams
  "GET /api/exams": () => {
    const levels = [...new Set<string>(W().map((w) => w.section))].filter((sec) => EXAMS[sec]);
    const ids = learnedIds();
    return {
      exams: levels.map((sec) => {
        const ws = W().filter((w) => w.section === sec);
        const spec = EXAMS[sec];
        return {
          level: sec, name: spec.name, total: spec.total, pass: spec.pass,
          minutes: spec.sections.reduce((a, x) => a + x.minutes, 0),
          sections: spec.sections.map((x) => x.title),
          learned: ws.filter((w) => ids.has(w.id)).length, words: ws.length,
          best: (db.exams || []).filter((e) => e.level === sec && e.lang === course()).reduce((b, e) => (!b || e.total / e.max > b.total / b.max ? e : b), null),
        };
      }),
      history: (db.exams || []).filter((e) => e.lang === course()).slice(-10).reverse(),
    };
  },

  "GET /api/exams/paper": async (_, __, query) => {
    const level = query.get("level");
    if (!EXAMS[level]) throw new HttpError(404, "no mock exam for this level");
    const lang = EXAMS[level].lang;
    const ws = db.words.filter((w) => w.lang === lang && w.section === level);
    const ready = await loadReady(lang);
    const examples = [];
    for (const w of ws) {
      const x = ready[w.hanzi];
      if (!x?.example_zh) continue;
      examples.push({ text: x.example_zh, reading: x.example_pinyin || (lang === "zh" ? toPinyin(x.example_zh) : ""), en: x.example_en, word: { hanzi: w.hanzi, pinyin: w.pinyin } });
    }
    const grammar = (await loadGrammar(level)) || [];
    return makePaper(level, { words: ws.map(pick), examples, grammar }, { short: query.get("short") === "1" });
  },

  "POST /api/exams/result": (_, body) => {
    const paper = body.paper;
    if (!paper || !EXAMS[paper.level]) throw new HttpError(400, "unknown exam");
    const r = scorePaper(paper, body.answers || []);
    db.exams ||= [];
    db.exams.push({ level: paper.level, lang: course(), short: !!paper.short, at: fmt(now()), total: r.total, max: r.max, passed: r.passed, parts: r.parts });
    if (db.exams.length > 50) db.exams = db.exams.slice(-50);
    addActivity({ xp: paper.short ? 15 : 40 });
    return r;
  },

  "GET /api/weak": () => weakSpots(),

  // Placement test: a few words from evenly spaced points of the level; you stop where you stop knowing them.
  "GET /api/placement": async (_, __, query) => {
    const sec = query.get("section") || sections().current;
    const ws = W().filter((w) => w.section === sec).sort(byPosition);
    if (!ws.length) throw new HttpError(404, "unknown level");
    const blocks = Math.min(8, Math.floor(ws.length / 6));
    const size = ws.length / blocks;
    const out = [];
    for (let b = 0; b < blocks; b++) {
      const slice = ws.slice(Math.floor(b * size), Math.floor((b + 1) * size));
      const qs = shuffled(slice).slice(0, 3).map((w) => {
        const wrong = shuffled(ws.filter((x) => x.id !== w.id && x.english !== w.english)).slice(0, 3).map((x) => x.english);
        const options = shuffled([w.english, ...wrong]);
        return { id: w.id, hanzi: w.hanzi, pinyin: w.pinyin, gender: w.gender, options, answer: options.indexOf(w.english) };
      });
      out.push({ upto: Math.floor((b + 1) * size), questions: qs });
    }
    return { section: sec, total: ws.length, blocks: out };
  },

  "POST /api/placement/apply": (_, body) => {
    const sec = body.section;
    const ws = W().filter((w) => w.section === sec).sort(byPosition);
    const known = Math.max(0, Math.min(ws.length, Number(body.known) || 0));
    const have = new Set(db.cards.map((c) => `${c.word_id}|${c.skill}`));
    // Words you already know count as learned, with first reviews spread over the next weeks
    // (earliest words latest), so a placement doesn't bury you in reviews tomorrow.
    ws.slice(0, known).forEach((w, i) => {
      const days = 3 + Math.round(25 * (1 - i / Math.max(known, 1))) + Math.random() * 2;
      for (const skill of SKILLS) {
        if (have.has(`${w.id}|${skill}`)) continue;
        db.cards.push({ word_id: w.id, skill, ease: 2.5, interval: +days.toFixed(2), due: fmt(addMs(days * DAY)), reps: 1, lapses: 0, last_review: fmt(now()) });
      }
    });
    db.placement ||= {};
    db.placement[placeKey(sec)] = { at: fmt(now()), known };
    persist();
    return { ok: true, known };
  },

  "GET /api/reminder-info": () => {
    const st = settingsAll();
    return { on: st.reminder_on, time: st.reminder_time, streak: streak(), practiced_today: practiced(dayKey()), due: SC().filter((c) => c.due <= fmt(now())).length };
  },

  "GET /api/garden": () => {
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const k = dayKey(shiftDay(new Date(), -i));
      days.push({ day: k, state: practiced(k) ? "watered" : db.garden.saved.includes(k) ? "saved" : "missed" });
    }
    return { streak: streak(), best: bestStreak(), plant: plantState(), raindrops: db.garden.raindrops, max_raindrops: MAX_RAINDROPS, days };
  },

  // Grammar: lessons of 3 points that unlock while you learn the level's words.
  "GET /api/grammar/status": () => grammarStatus(),

  "GET /api/grammar/lesson": async () => {
    const st = await grammarStatus();
    if (!st.available) throw new HttpError(404, "No grammar for this level yet");
    if (!st.unlocked) throw new HttpError(409, st.finished ? "You've learned all the grammar of this level!" : `Learn ${st.words_to_next} more words to unlock the next grammar lesson`);
    const points = GRAMMAR[st.section];
    const known = knownChars();
    const next = points.filter((p) => !db.grammar.learned[p.id]).slice(0, PER_LESSON).map((p) => grammarPoint(p, known));
    // Other points of the level (learned first) as wrong answers in the quiz.
    const others = points.filter((p) => !next.some((n) => n.id === p.id)).map((p) => ({ id: p.id, short: p.short, mark: exMark(p.examples[0]), ending: exEnding(p.examples[0]) }));
    // Points learned before (the weakest first): they come back in the lesson's mixed round, so the rules are told apart.
    const earlier = points
      .filter((p) => db.grammar.learned[p.id])
      .sort((a, b) => (db.grammar.learned[b.id].lapses || 0) - (db.grammar.learned[a.id].lapses || 0) || (db.grammar.learned[a.id].due < db.grammar.learned[b.id].due ? -1 : 1))
      .slice(0, 2)
      .map((p) => grammarPoint(p, known));
    return { lesson: st.lesson, points: next, others, earlier };
  },

  // Every grammar point of the level, with the learned ones fully shown (the "grammar book").
  "GET /api/grammar/book": async () => {
    const st = await grammarStatus();
    if (!st.available) return { ...st, points: [] };
    const known = knownChars();
    return { ...st, points: GRAMMAR[st.section].map((p) => (db.grammar.learned[p.id] ? { ...grammarPoint(p, known), learned: true, ...grammarState(db.grammar.learned[p.id]) } : { id: p.id, title: p.title, learned: false })) };
  },

  "POST /api/grammar/complete": async (_, body) => {
    const tomorrow = fmt(addMs(20 * 3600000));
    const missed = body.missed || {};
    for (const id of body.ids || []) {
      if (db.grammar.learned[id]) continue;
      // A rule missed twice or more in its own lesson comes back for practice within the hour, not tomorrow.
      const weak = Number(missed[id]) >= 2;
      db.grammar.learned[id] = { due: weak ? fmt(addMs(30 * 60000)) : tomorrow, reps: 0, lapses: weak ? 1 : 0, last_review: null };
    }
    addActivity({ xp: body.xp || 0 });
    persist();
    await journey();
    return { ok: true, streak: streak() };
  },

  // Grammar due for practice (learned points of the current level).
  "GET /api/grammar/review": async (_, __, query) => {
    const st = await grammarStatus();
    if (!st.available) return { items: [], others: [] };
    const points = GRAMMAR[st.section];
    const n = fmt(now());
    const known = knownChars();
    const learned = points.filter((p) => db.grammar.learned[p.id]);
    const due = learned.filter((p) => db.grammar.learned[p.id].due <= n).sort((a, b) => (db.grammar.learned[a.id].due < db.grammar.learned[b.id].due ? -1 : 1));
    // Weak spots: exactly these points, from any level you've studied.
    const only = (query.get("ids") || "").split(",").filter(Boolean);
    if (only.length) {
      const all = [];
      for (const sec of [...new Set(W().map((w) => w.section))]) all.push(...((await loadGrammar(sec)) || []));
      const chosen = all.filter((p) => only.includes(p.id) && db.grammar.learned[p.id]);
      return { items: chosen.map((p) => grammarPoint(p, known)), others: all.map((p) => ({ id: p.id, short: p.short, mark: exMark(p.examples[0]), ending: exEnding(p.examples[0]), learned: !!db.grammar.learned[p.id] })) };
    }
    const pool = query.get("extra") ? shuffled(learned) : due;
    const items = pool.slice(0, Number(query.get("n")) || 3).map((p) => grammarPoint(p, known));
    const others = points.map((p) => ({ id: p.id, short: p.short, mark: exMark(p.examples[0]), ending: exEnding(p.examples[0]), learned: !!db.grammar.learned[p.id] }));
    return { items, others };
  },

  "POST /api/grammar/answer": (_, body) => {
    const card = db.grammar.learned[body.id];
    if (!card) throw new HttpError(404, "grammar point not learned");
    Object.assign(card, schedule(card, Math.max(0, Math.min(3, Number(body.grade)))));
    const xp = body.grade >= 2 ? 3 : 1;
    addActivity({ xp, reviews: 1 });
    persist();
    return { xp };
  },

  // A fresh example of a grammar point, built by Gemma from the words you know.
  "POST /api/grammar/example": async (_, body) => {
    const sec = sections().current;
    const p = (await loadGrammar(sec))?.find((x) => x.id === body.id);
    if (!p) throw new HttpError(404, "grammar point not found");
    const known = shuffled(learnedWords()).slice(0, 60).map((w) => w.hanzi);
    const avoid = Array.isArray(body.avoid) ? body.avoid.slice(-12).map(String) : p.examples.map((e) => e.text);
    const x = await ai.grammarExample(p, known, avoid);
    if (course() === "zh") x.reading = toPinyin(x.text);
    return x;
  },

  // Listening: dictation and "what did you hear?" from example sentences of words you know.
  "GET /api/listen/session": async (_, __, query) => {
    await loadReady(course());
    const n = Number(query.get("n")) || 6;
    const known = knownChars();
    const sl = course() === "sl";
    const seen = new Set();
    const pool = [];
    const byId = new Map(W().map((w) => [w.id, w]));
    for (const w of shuffled(learnedWords())) {
      const full = byId.get(w.id);
      const x = extrasOf(full);
      if (!x?.example_zh || !x.example_en || seen.has(x.example_zh)) continue;
      const writable = [...x.example_zh].filter((c) => WRITABLE_CHAR.test(c));
      if (!sl && (writable.length < 2 || writable.length > 10)) continue;
      if (sl && x.example_zh.split(/\s+/).length > 8) continue;
      seen.add(x.example_zh);
      pool.push({
        text: x.example_zh,
        reading: course() === "zh" ? toPinyin(x.example_zh) : x.example_pinyin || "",
        en: x.example_en,
        chars: writable.map((c) => ({ c, known: known.has(c) || /[ぁ-ヿー]/.test(c) })),
        word: w.hanzi,
      });
      if (pool.length >= n * 3) break;
    }
    // Prefer sentences whose characters you mostly know.
    const share = (it) => (it.chars.length ? it.chars.filter((c) => c.known).length / it.chars.length : 1);
    pool.sort((a, b) => share(b) - share(a));
    const items = pool.slice(0, n);
    return { items, others: pool.map((p) => p.en) };
  },

  "POST /api/listen/answer": (_, body) => {
    const xp = body.ok ? 3 : 1;
    addActivity({ xp, reviews: 0 });
    return { xp };
  },

  // Graded stories for the current level (+ ones Gemma wrote from your words).
  "GET /api/stories": async () => {
    const sec = sections().current;
    const list = (await loadStories(sec)) || [];
    const lex = courseLexicon();
    const mine = (db.storiesAi || []).filter((s) => s.lang === course());
    return {
      section: sec,
      stories: [...mine, ...list].map((s) => ({
        id: s.id, title: s.title, title_en: s.title_en, sentences: s.sentences.length, known: knownShare(s, lex),
        done: !!db.stories[s.id]?.done, best: db.stories[s.id]?.best ?? null, ai: !!s.ai,
      })),
    };
  },

  "GET /api/stories/:id": async ({ id }) => {
    const sec = sections().current;
    const s = (db.storiesAi || []).find((x) => x.id === id) || ((await loadStories(sec)) || []).find((x) => x.id === id);
    if (!s) throw new HttpError(404, "story not found");
    const lex = courseLexicon();
    return {
      ...s,
      sentences: s.sentences.map((x) => ({ ...x, reading: course() === "zh" ? toPinyin(x.text) : x.reading || "", tokens: annotate(x.tokens, lex) })),
    };
  },

  "POST /api/stories/:id/done": async ({ id }, body) => {
    const score = Math.max(0, Math.min(100, Number(body.score) || 0));
    const st = (db.stories[id] ||= { done: false, best: 0 });
    st.done = true;
    st.best = Math.max(st.best || 0, score);
    weekStats().finished++;
    addActivity({ xp: body.xp || 5 });
    checkChallenges();
    persist();
    await journey();
    return { ok: true, streak: streak() };
  },

  // A new short story from the words you know, written by Gemma.
  "POST /api/stories/generate": async () => {
    const known = shuffled(learnedWords()).slice(0, 50).map((w) => w.hanzi);
    if (known.length < 10) throw new HttpError(409, "Learn at least 10 words first");
    const d = await ai.story(known);
    const lex = courseLexicon();
    const story = {
      id: `ai-${Date.now().toString(36)}`, ai: true, lang: course(), title: d.title, title_en: d.title_en,
      sentences: d.sentences.map((x) => ({ text: x.text, reading: x.reading || "", en: x.en, tokens: tokenize(x.text, lex) })),
      questions: d.questions,
    };
    db.storiesAi = [story, ...(db.storiesAi || [])].slice(0, 6);
    persist();
    return { id: story.id };
  },

  // Tone practice (Chinese): learned one- and two-syllable words.
  "GET /api/tones/session": (_, __, query) => {
    if (course() !== "zh") throw new HttpError(404, "Tone practice is for Chinese");
    const n = Number(query.get("n")) || 8;
    const items = shuffled(learnedWords())
      .map((w) => ({ id: w.id, hanzi: w.hanzi, pinyin: w.pinyin, english: w.english, syllables: w.pinyin.split(/\s+/).filter(Boolean) }))
      .filter((w) => w.syllables.length >= 1 && w.syllables.length <= 2 && [...w.hanzi].length === w.syllables.length)
      .slice(0, n);
    return { items };
  },

  // Look-alike characters (未/末, 己/已 …): groups with learned characters and past mistakes come first.
  "GET /api/charmap": async (_, __, query) => {
    await loadCharmap();
    const idx = charIndex();
    let ch = [...(query.get("ch") || "")].find((c) => HAN_CHAR.test(c));
    if (!ch) ch = [...idx.order.keys()].filter((c) => idx.known.has(c)).pop() || idx.order.keys().next().value;
    if (!ch) return { center: null };
    const rank = (c) => (idx.known.has(c) ? 0 : idx.order.has(c) ? 1 : 2) * 1e6 + (idx.order.get(c)?.i ?? 9e5);
    const parents = charParts(ch).map((p) => ({ ...charNode(p, idx), parents: charParts(p).slice(0, 3).map((g) => charNode(g, idx)) }));
    // Characters built from this one: only those in your course (or ones you know), known first.
    const kids = (CHILDREN[ch] || []).filter((c) => idx.order.has(c)).sort((a, b) => rank(a) - rank(b));
    const words = (idx.words.get(ch) || []).map((w) => ({ ...pick(w), learned: idx.ids.has(w.id) }));
    return {
      center: charNode(ch, idx),
      parents,
      children: kids.slice(0, 8).map((c) => charNode(c, idx)),
      more: kids.slice(8).map((c) => charNode(c, idx)),
      words: words.sort((a, b) => b.learned - a.learned).slice(0, 12),
      word_count: words.length,
    };
  },

  "GET /api/charmap/all": async () => {
    await loadCharmap();
    const idx = charIndex();
    const chars = [...idx.order.entries()].map(([ch, o]) => ({ ...charNode(ch, idx), section: o.section }));
    return { chars, known: idx.known.size, total: chars.length };
  },

  "GET /api/lookalikes/session": async (_, __, query) => {
    const groups = LOOKALIKES_BY_LANG[course()] || [];
    const ov = (await locale.overlay("lookalikes")) || {}; // meanings and hints in the interface language
    const n = Math.min(Number(query.get("n")) || 8, groups.length);
    const known = new Set(learnedWords().flatMap((w) => [...w.hanzi]));
    const scored = groups.map((g, i) => {
      const key = g.chars.map((c) => c[0]).join("");
      const st = db.lookalikes[key] || { seen: 0, wrong: 0 };
      const knownN = g.chars.filter((c) => known.has(c[0])).length;
      return { g, key, score: knownN * 2 + st.wrong * 3 - st.seen * 0.5 + Math.random() * 2, i };
    });
    const items = scored.sort((a, b) => b.score - a.score).slice(0, n).map(({ g, key, i }) => ({
      key,
      hint: ov[`${course()}|${i}|hint`] || g.hint,
      chars: g.chars.map(([c, meaning, reading], j) => ({ c, meaning: ov[`${course()}|${i}|${j}`] || meaning, reading: course() === "zh" ? toPinyin(c) : reading || "", known: known.has(c) })),
    }));
    return { items: shuffled(items) };
  },

  "POST /api/lookalikes/answer": (_, body) => {
    const st = (db.lookalikes[body.key] ||= { seen: 0, wrong: 0 });
    st.seen++;
    if (!body.ok) st.wrong++;
    const xp = body.ok ? 2 : 1;
    addActivity({ xp, reviews: 0 });
    return { xp };
  },

  "POST /api/check/pinyin": (_, body) =>
    course() === "sl"
      ? compareSpelling(String(body.answer || ""), String(body.expected || ""))
      : course() === "ja"
      ? compareReading(String(body.answer || ""), String(body.expected || ""))
      : comparePinyin(String(body.answer || ""), String(body.expected || "")),

  "GET /api/sentences/session": async (_, __, query) => {
    const s = settingsAll();
    const useAI = query.get("use_ai") !== "0";
    const known = learnedWords();
    const knownChars = new Set(known.flatMap((w) => [...w.hanzi]));
    const recent = db.sentenceLog.filter((r) => r.lang === course()).slice(-40).map((r) => r.hanzi).reverse();
    const lapsesBy: Record<number, number> = {};
    for (const c of C()) lapsesBy[c.word_id] = (lapsesBy[c.word_id] || 0) + c.lapses;
    const focus = Object.entries(lapsesBy).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id]) => pick(wordById(Number(id))));
    let note = null;
    let sentences = [];
    if (useAI && aiOn() && known.length >= 5) {
      try {
        const gen = await ai.generateSentences(known, focus, s.sentence_count, recent);
        sentences = gen.slice(0, s.sentence_count).map((x) => decorate(x, knownChars, "ai"));
      } catch (e) {
        console.warn(e);
        note = "Gemma couldn't write sentences just now — using the built-in ones.";
      }
    } else if (useAI && aiOn()) {
      note = "Learn at least 5 words for AI sentences — using built-in ones for now.";
    }
    if (!sentences.length) sentences = fallbackSentences(knownChars, s.sentence_count, new Set(recent)).map((x) => decorate(x, knownChars, "builtin"));
    return { sentences, note };
  },

  "POST /api/sentences/grade": async (_, body) => {
    // Slovenian: the speaker's gender, "jaz", "ali" and the word order may differ from the model answer.
    let near = null;
    if (course() === "sl") {
      const r = gradeSentenceSl(body.answer, body.zh, slAlts(body.zh));
      if (r?.correct) return { ...r, by: "exact" };
      near = r;
    }
    if (course() === "ja") {
      const strip = (t) => (t || "").replace(/[\s。、？！?!.,]/g, "");
      if (strip(body.answer) && strip(body.answer) === strip(body.zh)) return { correct: true, score: 100, feedback: "Perfect!", corrected: body.zh, by: "exact" };
      if (body.reading && normKana(body.answer) === normKana(body.reading)) return { correct: true, score: 100, feedback: "Correct!", corrected: body.zh, by: "reading" };
    }
    const ans = hanziOnly(body.answer);
    const ref = hanziOnly(body.zh);
    if (course() === "zh" && ans && ans === ref) return { correct: true, score: 100, feedback: "Perfect!", corrected: body.zh, by: "exact" };
    if (course() === "zh" && !ans) {
      const r = comparePinyin(body.answer, toPinyin(body.zh));
      if (r.result === "correct") return { correct: true, score: 100, feedback: "Correct pinyin!", corrected: body.zh, by: "pinyin" };
      if (r.result === "tones_wrong") return { correct: false, score: 70, feedback: "Right syllables — check your tones.", corrected: body.zh, by: "pinyin" };
    }
    if (aiOn()) {
      try {
        return { ...(await ai.gradeTranslation(body.en, body.zh, body.answer)), by: "ai" };
      } catch (e) {
        console.warn("AI grading unavailable", e);
      }
    }
    if (near) return { ...near, by: "exact" };
    return { correct: false, score: 0, feedback: "Doesn't match the expected answer.", corrected: body.zh, by: "exact" };
  },

  "POST /api/sentences/log": (_, body) => {
    db.sentenceLog.push({ lang: course(), english: body.en, hanzi: body.zh, mode: body.mode, score: body.score, source: body.source || "", created_at: fmt(now()) });
    if (db.sentenceLog.length > 300) db.sentenceLog = db.sentenceLog.slice(-300);
    const xp = body.score >= 80 ? 5 : 2;
    addActivity({ xp, sentences: 1 });
    return { xp };
  },

  "POST /api/speech/compare": (_, body) =>
    course() === "sl"
      ? compareSpokenSl(body.heard, body.expected, slAlts(body.expected))
      : course() === "ja" ? compareSpokenJa(body.heard, body.expected, body.reading) : compareSpoken(body.heard, body.expected),

  // Pronunciation check by Gemma listening to the recording (audio-capable model on the phone).
  "POST /api/speech/assess": async (_, body) => {
    const expected = String(body.expected || "");
    const reading = course() === "zh" ? toPinyin(expected) : String(body.reading || "");
    const res: any = await ai.assessSpeech(String(body.audio || ""), expected, reading);
    if (res.heard) {
      res.compare = course() === "sl"
        ? compareSpokenSl(res.heard, expected, slAlts(expected))
        : course() === "ja" ? compareSpokenJa(res.heard, expected, reading) : compareSpoken(res.heard, expected);
    }
    return res;
  },

  // Talk: short role-play conversations with Gemma, using the words you know.
  "GET /api/talk/topics": () => ({ topics: TALK_TOPICS.map(({ id, icon, title, sub }) => ({ id, icon, title, sub })), known: learnedWords().length }),

  "POST /api/talk/turn": async (_, body) => {
    const topic = TALK_TOPICS.find((t) => t.id === body.topic) || TALK_TOPICS[0];
    const words = learnedWords();
    if (words.length < 10) throw new HttpError(409, "Learn at least 10 words first");
    const known = shuffled(words).slice(0, 30).map((w) => w.hanzi);
    const history = (Array.isArray(body.history) ? body.history : []).map((m) => ({ who: m.who === "me" ? "me" : "gemma", text: String(m.text || "") }));
    const r: any = await ai.talkTurn(topic, known, history, String(body.answer || ""));
    if (course() === "zh") {
      r.reading = toPinyin(r.reply);
      r.ideas = r.ideas.map((x) => ({ ...x, reading: toPinyin(x.text) }));
      if (r.fixed) r.fixed_reading = toPinyin(r.fixed);
    }
    return r;
  },

  "POST /api/talk/end": async () => {
    await ai.talkEnd();
    return { ok: true };
  },

  "POST /api/talk/done": (_, body) => {
    const turns = Math.max(0, Math.min(20, Number(body.turns) || 0));
    const good = Math.max(0, Math.min(turns, Number(body.good) || 0));
    const xp = turns * 3 + good * 2;
    if (turns) weekStats().finished++;
    if (xp) addActivity({ xp, sentences: turns });
    checkChallenges();
    persist();
    return { xp };
  },

  "GET /api/settings": () => {
    const s = settingsAll();
    // ai_enabled: the AI can be used right now; ai_wanted: the switch in Settings.
    return { ...s, ai_wanted: !!s.ai_enabled, ai_enabled: aiOn(), hf_token: s.hf_token ? "••••" : "", llm_api_key: s.llm_api_key ? "••••" : "" };
  },

  "PUT /api/settings": async (_, body) => {
    if (body.hf_token === "••••") delete body.hf_token;
    if (body.llm_api_key === "••••") delete body.llm_api_key;
    const before = settingsAll().ui_lang;
    settingsUpdate(body);
    if (settingsAll().ui_lang !== before) await applyLocale();
    if (["ai_enabled", "llm_base_url", "llm_model", "llm_api_key", "hf_repo"].some((k) => k in body)) await checkAi();
    return routes["GET /api/settings"]();
  },

  // The settings screen only sees a masked token; the model download needs the real one.
  "GET /api/gemma/token": () => ({ token: db.settings.hf_token || "" }),

  "GET /api/ai/status": async () => {
    const st = await ai.status();
    await checkAi(st);
    return st;
  },
  "POST /api/ai/test": () => ai.test(),

  "GET /api/stats": () => {
    // Enough history for the 3-month progress chart (and the period before it, for comparison).
    const days = Object.entries(db.activity).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 200).map(([day, a]) => ({ day, ...a }));
    const cards = C();
    const skills = SKILLS.map((skill) => {
      const cs = cards.filter((c) => c.skill === skill);
      return { skill, n: cs.length, avg_interval: cs.length ? cs.reduce((a, c) => a + c.interval, 0) / cs.length : 0, lapses: cs.reduce((a, c) => a + c.lapses, 0) };
    }).filter((k) => k.n);
    // Lapses per word in one pass over the cards (not a search of every card for every word).
    const lapsesOf = new Map<number, number>();
    for (const c of cards) if (c.lapses) lapsesOf.set(c.word_id, (lapsesOf.get(c.word_id) || 0) + c.lapses);
    const hardest = W()
      .filter((w) => lapsesOf.has(w.id))
      .map((w) => ({ ...pick(w), lapses: lapsesOf.get(w.id) }))
      .sort((a, b) => b.lapses - a.lapses)
      .slice(0, 10);
    // "My journey" figures
    const all = Object.entries(db.activity).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const totalXp = all.reduce((a, [, d]) => a + (d.xp || 0), 0);
    const month = dayKey().slice(0, 7);
    const best = bestStreak();
    return {
      days,
      skills,
      hardest,
      streak: streak(),
      best_streak: best,
      total_xp: totalXp,
      level: Math.floor(Math.sqrt(totalXp / 20)) + 1,
      learned_total: learnedIds().size,
      sentences_total: all.reduce((a, [, d]) => a + (d.sentences || 0), 0),
      study_seconds_month: all.filter(([day]) => day.startsWith(month)).reduce((a, [, d]) => a + (d.seconds || 0), 0),
      first_day: all.find(([, d]) => d.xp > 0)?.[0] || null,
      saved_days: db.garden.saved,
      plant: plantState(),
    };
  },

  "POST /api/activity/time": (_, body) => {
    const seconds = Math.max(0, Math.min(Number(body.seconds) || 0, 3 * 3600));
    addActivity({ seconds });
    return { ok: true };
  },

  "GET /api/sync": () => syncInfo(),

  // Turn sync on: with a new code (first device) or the code from another device.
  "POST /api/sync/enable": async (_, body) => {
    const code = body.code ? sync.cleanCode(body.code) : sync.newCode();
    if (!code) throw new HttpError(400, "That doesn't look like a sync code (16 letters and numbers)");
    // A device joining with someone else's code starts as "older", so it doesn't overwrite their settings.
    db.sync = { code, version: 0, hash: "", last: null, changed_at: body.code ? "" : new Date().toISOString(), deleted: db.sync?.deleted || [] };
    flush();
    try {
      await runSync();
    } catch (e) {
      if (body.code) { db.sync = null; flush(); }
      throw new HttpError(503, `Sync failed: ${e.message}`);
    }
    return syncInfo();
  },

  "POST /api/sync/now": async () => {
    try {
      const r = await runSync();
      return { ...syncInfo(), changed: r.changed };
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(503, `Sync failed: ${e.message}`);
    }
  },

  // When the copy on the server can't be read (damaged, or from a newer app): replace it with this device's.
  "POST /api/sync/replace": async () => {
    if (!db.sync?.code) throw new HttpError(400, "Sync is off");
    db.sync.replace = true;
    try {
      await runSync();
    } catch (e) {
      throw new HttpError(503, `Sync failed: ${e.message}`);
    }
    return syncInfo();
  },

  "POST /api/sync/disable": () => {
    db.sync = null;
    db.account = null; // an account is sync: turning sync off signs you out here
    flush();
    return syncInfo();
  },

  // ---------------------------------------------------------------- accounts (2.0)
  // An account keeps the sync code in an encrypted vault: signing in anywhere turns on sync with
  // that code, so all your devices and both apps share the same progress.
  "GET /api/account": () => (db.account?.email ? { signed_in: true, email: db.account.email, sync_error: db.sync?.error || "", last: db.sync?.last || null } : { signed_in: false }),

  "POST /api/account/register": async (_, body) => {
    const email = account.cleanEmail(body.email);
    const password = String(body.password || "");
    if (!account.validEmail(email)) throw new HttpError(400, "That doesn't look like an email address");
    if (password.length < account.MIN_PASSWORD) throw new HttpError(400, `Use a password of at least ${account.MIN_PASSWORD} characters`);
    // Your progress goes up first (sync with this device's code, or a new one), then the account.
    const before = db.sync;
    if (!db.sync?.code) db.sync = { code: sync.newCode(), version: 0, hash: "", last: null, changed_at: new Date().toISOString(), deleted: [] };
    try {
      await runSync();
      await account.register(email, password, { sync: db.sync.code });
    } catch (e) {
      if (!before) db.sync = null;
      flush();
      throw new HttpError(/already an account/.test(e.message) ? 409 : 503, e.message);
    }
    db.account = { email, since: new Date().toISOString() };
    flush();
    return { signed_in: true, email };
  },

  "POST /api/account/login": async (_, body) => {
    const email = account.cleanEmail(body.email);
    let vault;
    try {
      vault = await account.login(email, String(body.password || ""));
    } catch (e) {
      throw new HttpError(/Wrong|Too many/.test(e.message) ? 401 : 503, e.message);
    }
    // This device joins the account's sync: what's here is merged with what's already there.
    const keep = db.sync?.code === vault.sync ? db.sync : null;
    db.sync = keep || { code: vault.sync, version: 0, hash: "", last: null, changed_at: "", deleted: db.sync?.deleted || [] };
    db.account = { email, since: new Date().toISOString() };
    flush();
    let changed = false;
    try {
      changed = (await runSync()).changed;
    } catch (e) {
      throw new HttpError(503, `Signed in, but sync failed: ${e.message}`);
    }
    return { signed_in: true, email, changed };
  },

  // Forgot password: a code is emailed; with it a new password is chosen (see account.ts).
  "POST /api/account/forgot": async (_, body) => {
    try {
      await account.forgot(account.cleanEmail(body.email));
    } catch (e) {
      throw new HttpError(/valid|look like/.test(e.message) ? 400 : 503, e.message);
    }
    return { ok: true };
  },

  "POST /api/account/reset": async (_, body) => {
    const email = account.cleanEmail(body.email);
    const password = String(body.password || "");
    if (!account.validEmail(email)) throw new HttpError(400, "That doesn't look like an email address");
    if (password.length < account.MIN_PASSWORD) throw new HttpError(400, `Use a password of at least ${account.MIN_PASSWORD} characters`);
    // The new vault holds this device's sync code (a new one if the device has none), so its progress is what the account keeps.
    const before = db.sync;
    if (!db.sync?.code) db.sync = { code: sync.newCode(), version: 0, hash: "", last: null, changed_at: new Date().toISOString(), deleted: [] };
    try {
      await runSync();
      await account.reset(email, String(body.code || ""), password, { sync: db.sync.code });
    } catch (e) {
      if (!before) db.sync = null;
      flush();
      throw new HttpError(/code/.test(e.message) ? 400 : 503, e.message);
    }
    db.account = { email, since: new Date().toISOString() };
    flush();
    return { signed_in: true, email, had_progress: !!before?.code };
  },

  // Signing out stops syncing; what you learned stays on this device.
  "POST /api/account/logout": () => {
    db.account = null;
    db.sync = null;
    flush();
    return { signed_in: false };
  },

  "POST /api/account/password": async (_, body) => {
    if (!db.account?.email) throw new HttpError(400, "Not signed in");
    try {
      await account.changePassword(db.account.email, String(body.old || ""), String(body.password || ""));
    } catch (e) {
      throw new HttpError(/Wrong|Too many|at least/.test(e.message) ? 400 : 503, e.message);
    }
    return { ok: true };
  },

  "POST /api/account/delete": async (_, body) => {
    if (!db.account?.email) throw new HttpError(400, "Not signed in");
    try {
      await account.remove(db.account.email, String(body.password || ""));
    } catch (e) {
      throw new HttpError(/Wrong|Too many/.test(e.message) ? 400 : 503, e.message);
    }
    // Also take your synced progress and garden card off bloomko.eu (this device keeps everything).
    if (db.sync?.code) await sync.wipe(db.sync.code).catch((e) => console.warn("wipe sync", e.message));
    if (db.friends?.code) await friends.removeCard(db.friends.code, db.friends.secret).catch((e) => console.warn("wipe friends", e.message));
    db.friends = null;
    db.account = null;
    db.sync = null;
    flush();
    return { signed_in: false };
  },

  // ---------------------------------------------------------------- friends (2.1)
  "GET /api/friends": async () => {
    const f = db.friends;
    if (!f?.code) return { on: false, name: settingsAll().display_name || "" };
    const today = dayKey();
    // Each friend's card, fetched fresh (a friend whose card can't be fetched is still listed).
    const list = await Promise.all(
      f.list.map(async (x) => {
        try {
          const g = await friends.fetchGarden(x.code);
          return { ...x, name: g.profile?.name || x.name, profile: g.profile, updated: g.updated, watered: f.watered[x.code] === today };
        } catch (e) {
          return { ...x, error: e.message, watered: f.watered[x.code] === today };
        }
      })
    );
    return { on: true, code: f.code, name: settingsAll().display_name || "", list, inbox: (f.inbox || []).slice(-10).reverse() };
  },

  // Used by the tester preview report (no network): the friend code, and a mark that is the same on devices
  // that sync with each other (a hash; the sync code can't be worked out from it).
  "GET /api/friends/code": async () => ({ code: db.friends?.code || "", sync: db.sync?.code ? await sync.mark(db.sync.code) : "" }),

  "POST /api/friends/enable": async () => {
    db.friends ||= { code: friends.newFriendCode(), secret: friends.newSecret(), list: [], watered: {}, inbox: [] };
    flush();
    await autoFriends(true);
    if (!db.friends.published) throw new HttpError(503, "Couldn't reach bloomko.eu — try again when you're online");
    return { on: true, code: db.friends.code };
  },

  "POST /api/friends/add": async (_, body) => {
    const f = db.friends;
    if (!f?.code) throw new HttpError(400, "Turn on friends first");
    const code = friends.cleanFriendCode(body.code);
    if (!code) throw new HttpError(400, "That doesn't look like a friend code (8 letters and numbers)");
    if (code === f.code) throw new HttpError(400, "That's your own code — share it with a friend instead");
    let g;
    try {
      g = await friends.fetchGarden(code);
    } catch (e) {
      throw new HttpError(e.status === 404 ? 404 : 503, e.message);
    }
    if (!f.list.some((x) => x.code === code)) f.list.push({ code, name: g.profile?.name || "A friend" });
    f.removed = (f.removed || []).filter((c) => c !== code);
    flush();
    return { ok: true, name: g.profile?.name || "A friend" };
  },

  "POST /api/friends/remove": (_, body) => {
    if (db.friends) {
      db.friends.list = db.friends.list.filter((x) => x.code !== body.code);
      db.friends.removed = [...new Set([...(db.friends.removed || []), body.code])].slice(-200);
    }
    flush();
    return { ok: true };
  },

  "GET /api/friends/garden": async (_, __, query) => {
    const code = friends.cleanFriendCode(query.get("code"));
    if (!code) throw new HttpError(400, "That isn't a friend code");
    try {
      const g = await friends.fetchGarden(code);
      const p = g.profile || {};
      return { ...p, code, updated: g.updated, watered: db.friends?.watered?.[code] === dayKey(), beds: (p.beds || []).map((b) => ({ name: b.n, spots: friends.decodeBed(b.s) })) };
    } catch (e) {
      throw new HttpError(e.status === 404 ? 404 : 503, e.message);
    }
  },

  // Water a friend's garden: once a day per friend, and it shows up on their home screen.
  "POST /api/friends/water": async (_, body) => {
    const f = db.friends;
    if (!f?.code) throw new HttpError(400, "Turn on friends first");
    const code = friends.cleanFriendCode(body.code);
    if (f.watered[code] === dayKey()) throw new HttpError(409, "You've already watered this garden today");
    try {
      await friends.water(code, f.code, String(settingsAll().display_name || "").trim() || "A friend", f.secret);
    } catch (e) {
      if (e.status !== 409) throw new HttpError(503, e.message);
    }
    f.watered = { ...Object.fromEntries(Object.entries(f.watered).filter(([, d]) => d === dayKey())), [code]: dayKey() };
    flush();
    return { ok: true };
  },

  "POST /api/friends/seen": () => {
    for (const w of db.friends?.inbox || []) w.seen = true;
    flush();
    return { ok: true };
  },

  "GET /api/cloud-backup": () => backupInfo(),

  // Turn on cloud backup: a new key, and the first backup right away.
  "POST /api/cloud-backup/enable": async () => {
    db.backup = { key: cloud.newKey(), last: null, auto: true };
    try {
      await runBackup();
    } catch (e) {
      db.backup = null;
      flush();
      throw new HttpError(503, `Backup failed: ${e.message}`);
    }
    return backupInfo();
  },

  "POST /api/cloud-backup/now": async () => {
    try {
      await runBackup();
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(503, `Backup failed: ${e.message}`);
    }
    return backupInfo();
  },

  "POST /api/cloud-backup/auto": (_, body) => {
    if (db.backup) db.backup.auto = !!body.auto;
    flush();
    return backupInfo();
  },

  // Delete the backups stored on bloomko.eu for this device's key.
  "POST /api/cloud-backup/wipe": async () => {
    if (!db.backup?.key) throw new HttpError(400, "Cloud backup is off");
    try {
      await cloud.wipe(db.backup.key);
    } catch (e) {
      throw new HttpError(503, e.message);
    }
    db.backup = null;
    flush();
    return backupInfo();
  },

  "POST /api/cloud-backup/disable": () => {
    db.backup = null;
    flush();
    return backupInfo();
  },

  // The backups stored under a key (this device's or one typed in on a new phone).
  "POST /api/cloud-backup/list": async (_, body) => {
    const key = cloud.cleanKey(body.key);
    if (!key) throw new HttpError(400, "That doesn't look like a backup key (24 letters and numbers)");
    try {
      return { key, backups: await cloud.list(key) };
    } catch (e) {
      throw new HttpError(503, e.message);
    }
  },

  // Replace everything on this device with a backup, and keep backing up under the same key.
  "POST /api/cloud-backup/restore": async (_, body) => {
    const key = cloud.cleanKey(body.key);
    if (!key) throw new HttpError(400, "That doesn't look like a backup key (24 letters and numbers)");
    let p;
    try {
      p = await cloud.download(key, Number(body.n));
    } catch (e) {
      throw new HttpError(503, e.message);
    }
    if (p.edition && p.edition !== EDITION) throw new HttpError(400, `This backup is from Bloomko ${p.edition === "heritage" ? "Heritage" : "East"} — restore it in that app`);
    const token = db.settings.hf_token;
    const llmKey = db.settings.llm_api_key;
    // Stay signed in and keep syncing: the next sync puts the restored copy on the server (instead of merging the old one back in).
    const keepSync = db.sync?.code ? { ...db.sync, version: 0, hash: "", replace: true } : null;
    db = { ...freshDb(), ...p.db, sync: keepSync, account: db.account || null, backup: { key, last: p.at || null, auto: true }, settings: { ...p.db.settings, hf_token: token || "", llm_api_key: llmKey || "" } };
    migrate();
    ensureShape();
    await applyLocale();
    await checkAi(); // the backup's settings may switch the AI on or off
    flush();
    return { ok: true, learned: new Set(db.cards.map((c) => c.word_id)).size };
  },

  "GET /api/backup": () => ({ app: "hanzi-home", exported_at: fmt(now()), ...db, sync: null, backup: null, account: null, settings: { ...db.settings, hf_token: "", llm_api_key: "" } }),

  "POST /api/backup/restore": async (_, body) => {
    if (!body || body.app !== "hanzi-home" || !Array.isArray(body.words) || !Array.isArray(body.cards)) throw new HttpError(400, "That isn't a Hanzi Home backup");
    const token = db.settings.hf_token;
    const { app: _a, exported_at: _e, ...rest } = body;
    const keepSync = db.sync || null;
    const llmKey = db.settings.llm_api_key;
    db = { ...freshDb(), ...rest, sync: keepSync, backup: db.backup || null, account: db.account || null, settings: { ...rest.settings, hf_token: token || "", llm_api_key: rest.settings?.llm_api_key || llmKey || "" } };
    if (keepSync) Object.assign(keepSync, { changed_at: new Date().toISOString(), version: 0, hash: "", replace: true }); // the restored copy wins on the server too
    migrate();
    ensureShape();
    await applyLocale();
    await checkAi(); // the backup's settings may switch the AI on or off
    flush();
    return { ok: true };
  },
};

const compiled = Object.entries(routes).map(([key, fn]) => {
  const [method, path] = key.split(" ");
  const names = [];
  const re = new RegExp("^" + path.replace(/:(\w+)/g, (_, n) => (names.push(n), "([^/]+)")) + "$");
  return { method, re, names, fn };
});

export async function handle(url: string, { method = "GET", body }: { method?: string; body?: any } = {}) {
  const u = new URL(url, "http://local");
  for (const r of compiled) {
    if (r.method !== method) continue;
    const m = u.pathname.match(r.re);
    if (!m) continue;
    const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
    return await r.fn(params, body || {}, u.searchParams);
  }
  throw new HttpError(404, `No route for ${method} ${u.pathname}`);
}
