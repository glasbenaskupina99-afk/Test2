// Builds the locked preview of the web app: a copy of mobile/www that asks for an access code
// before it starts and tells search engines to stay away. Published by CI to .../preview/ until
// the web app is released for everyone (Actions → Run workflow → "Publish web app too").
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [src = "www", out = "preview", product = "east"] = process.argv.slice(2);
// SHA-256 of the access code (the code itself is not stored anywhere in the repository).
const CODE_HASH = "7366f3cb52ee580e0e24d705e648334fe4cf2e9f0c6af51b0dddf0e8b8ace086";
// The owner's code opens the same preview in tester mode: every stone of the path and every grammar lesson is open.
// Nobody else gets that: the shared code and the personal codes below work like the real app, lessons unlock step by step.
const TESTER_HASH = "ed5b1fad431ccb9d82a56cad5ae54e5712d0106f72d82849165a60533a86646b";
const TESTER_HASH_2 = "21e6db0f64ef6a9162cbffa00f36ecd59295c97f6710a0aa95362d3958335b88";

// Personal tester codes (one per tester, SHA-256 only), separate for East and Heritage; normal progression, lessons unlock as they learn.
// The same file is read by the sign-in pages on bloomko.eu (/test/east/ and /test/heritage/).
const PERSONAL = JSON.parse(readFileSync(new URL("../../site/test/codes.json", import.meta.url), "utf8"))[product] || [];
const ADMIN_LIST = JSON.stringify([TESTER_HASH, TESTER_HASH_2]);
const USER_LIST = JSON.stringify([CODE_HASH, ...PERSONAL]);
// The gate wears the app's own colours.
const LOOK = product === "heritage"
  ? { bg: "#f7eddc", fg: "#33241b", line: "#d9c3a0", field: "#fffaf1", btn: "#a8432b", btnFg: "#fffaf1", dim: "#75604d", name: "Bloomko Heritage" }
  : { bg: "#16271e", fg: "#f4efe2", line: "#3d5a47", field: "#1c3026", btn: "#8cc06b", btnFg: "#16271e", dim: "#a9b5a6", name: "Bloomko East" };
const PERSONAL_LIST = JSON.stringify(PERSONAL);

rmSync(out, { recursive: true, force: true });
cpSync(src, out, { recursive: true });

const gate = `<meta name="robots" content="noindex, nofollow">
<script>
(function () {
  var KEY = "bloomko-preview";
  var ADMIN = ${ADMIN_LIST};
  var USERS = ${USER_LIST};
  var PERSONAL = ${PERSONAL_LIST};
  // Tester mode (everything open) only for the owner's code; every other code clears it.
  function accept(h) {
    var admin = ADMIN.indexOf(h) >= 0;
    if (!admin && USERS.indexOf(h) < 0) return "Wrong code";
    try { localStorage.setItem(KEY, h); if (admin) localStorage.setItem("bloomko-tester", "1"); else localStorage.removeItem("bloomko-tester"); } catch (e) { return "This browser doesn't let the app save anything. Leave private browsing or allow site data, then try again."; }
    return "";
  }
  // A link with #k=CODE (the sign-in pages on bloomko.eu use it) signs this browser in with that code, even if it was opened with another code before. The code stays in the browser.
  function tryHash() {
    var m = /[#&]k=([A-Za-z0-9]+)/.exec(location.hash);
    if (m) sha(m[1].toUpperCase()).then(function (h) {
      if (accept(h)) return;
      history.replaceState(null, "", location.pathname + location.search);
      location.reload();
    });
  }
  tryHash();
  window.addEventListener("hashchange", tryHash);
  // Testers with a personal code share usage totals with the team (counts and minutes per day and the friend code, never answers or words).
  // Each device has its own random number, so two devices with the same code are added up instead of replacing each other.
  function device() {
    var d = localStorage.getItem("bloomko-device");
    if (!d) {
      d = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
      localStorage.setItem("bloomko-device", d);
    }
    return d;
  }
  function report() {
    var k, dev;
    try { k = localStorage.getItem(KEY); dev = device(); } catch (e) { return; }
    if (PERSONAL.indexOf(k) < 0 || !window.__localApi || document.visibilityState === "hidden" && !report.last) return;
    Promise.all([window.__localApi("/api/stats"), window.__localApi("/api/journey"), window.__localApi("/api/grammar/book").catch(function () { return {}; }), window.__localApi("/api/friends/code").catch(function () { return {}; })]).then(function (r) {
      var s = r[0] || {}, j = r[1] || {}, g = r[2] || {}, fr = r[3] || {};
      var stones = [].concat.apply([], (j.chapters || []).map(function (c) { return c.stones || []; }));
      var snap = {
        learned: s.learned_total, xp: s.total_xp, level: s.level, streak: s.streak, best: s.best_streak, sentences: s.sentences_total,
        friend: fr.code || "", sync: fr.sync || "", grammar: g.learned, stones: stones.filter(function (x) { return x.done; }).length, stonesTotal: stones.length, section: j.section || "",
        days: (s.days || []).slice(0, 90).map(function (d) { return [d.day, d.xp, d.seconds || 0, d.new_words || 0, d.reviews || 0]; })
      };
      return fetch("https://bloomko.eu/api/beta/ping", { method: "POST", keepalive: true, headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ h: k, dev: dev, snap: snap }) });
    }).then(function (res) { if (res.ok) report.last = Date.now(); }).catch(function () {});
  }
  setTimeout(report, 20000);
  setInterval(function () { if (document.visibilityState === "visible") report(); }, 180000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") report(); });
  try {
    var k = localStorage.getItem(KEY);
    if (ADMIN.indexOf(k) >= 0) { localStorage.setItem("bloomko-tester", "1"); return; }
    if (USERS.indexOf(k) >= 0) { localStorage.removeItem("bloomko-tester"); return; }
  } catch (e) {}
  document.documentElement.classList.add("locked");
  var st = document.createElement("style");
  st.textContent = "html.locked body>*:not(#preview-gate){display:none!important}#preview-gate{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:${LOOK.bg};color:${LOOK.fg};font:700 17px Nunito,system-ui,sans-serif}#preview-gate form{display:flex;flex-direction:column;gap:12px;width:min(320px,86vw);text-align:center}#preview-gate input{padding:14px;border-radius:14px;border:2px solid ${LOOK.line};background:${LOOK.field};color:inherit;font:inherit;text-align:center;letter-spacing:2px;text-transform:uppercase}#preview-gate button{padding:14px;border:0;border-radius:14px;background:${LOOK.btn};color:${LOOK.btnFg};font:inherit;font-weight:900}#preview-gate small{color:${LOOK.dim}}";
  document.head.appendChild(st);
  function sha(t) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)).then(function (b) {
      return Array.from(new Uint8Array(b)).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
    });
  }
  document.addEventListener("DOMContentLoaded", function () {
    var g = document.createElement("div");
    g.id = "preview-gate";
    g.innerHTML = '<form><div style="font-size:44px">🔒</div><b>${LOOK.name}</b><small>This version is not public yet. Testers with a personal code share usage totals (minutes, words learned, friend code, never answers) with the team.</small><input autocomplete="off" placeholder="Access code" aria-label="Access code"><button>Open</button><small class="err"></small></form>';
    document.body.appendChild(g);
    g.querySelector("form").addEventListener("submit", function (e) {
      e.preventDefault();
      sha(g.querySelector("input").value.trim().toUpperCase()).then(function (h) {
        var err = accept(h);
        if (err) { g.querySelector(".err").textContent = err; return; }
        location.reload();
      });
    });
  });
})();
</script>`;

const index = join(out, "index.html");
writeFileSync(index, readFileSync(index, "utf8").replace("<head>", () => "<head>\n" + gate));
writeFileSync(join(out, "robots.txt"), "User-agent: *\nDisallow: /\n");
writeFileSync(join(out, ".nojekyll"), "");
console.log(`Locked preview in ${out}`);
