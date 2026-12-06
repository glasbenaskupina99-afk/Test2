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

rmSync(out, { recursive: true, force: true });
cpSync(src, out, { recursive: true });

const gate = `<meta name="robots" content="noindex, nofollow">
<script>
(function () {
  var KEY = "bloomko-preview";
  var ADMIN = ${ADMIN_LIST};
  var USERS = ${USER_LIST};
  // Tester mode (everything open) only for the owner's code; every other code clears it.
  function accept(h) {
    var admin = ADMIN.indexOf(h) >= 0;
    if (!admin && USERS.indexOf(h) < 0) return false;
    try { localStorage.setItem(KEY, h); if (admin) localStorage.setItem("bloomko-tester", "1"); else localStorage.removeItem("bloomko-tester"); } catch (e) {}
    return true;
  }
  // A link with #k=CODE (the sign-in pages on bloomko.eu use it) signs this browser in with that code, even if it was opened with another code before. The code stays in the browser.
  function tryHash() {
    var m = /[#&]k=([A-Za-z0-9]+)/.exec(location.hash);
    if (m) sha(m[1].toUpperCase()).then(function (h) {
      if (!accept(h)) return;
      history.replaceState(null, "", location.pathname + location.search);
      location.reload();
    });
  }
  tryHash();
  window.addEventListener("hashchange", tryHash);
  try {
    var k = localStorage.getItem(KEY);
    if (ADMIN.indexOf(k) >= 0) { localStorage.setItem("bloomko-tester", "1"); return; }
    if (USERS.indexOf(k) >= 0) { localStorage.removeItem("bloomko-tester"); return; }
  } catch (e) {}
  document.documentElement.classList.add("locked");
  var st = document.createElement("style");
  st.textContent = "html.locked body>*:not(#preview-gate){display:none!important}#preview-gate{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:#16271e;color:#f4efe2;font:700 17px Nunito,system-ui,sans-serif}#preview-gate form{display:flex;flex-direction:column;gap:12px;width:min(320px,86vw);text-align:center}#preview-gate input{padding:14px;border-radius:14px;border:2px solid #3d5a47;background:#1c3026;color:inherit;font:inherit;text-align:center;letter-spacing:2px;text-transform:uppercase}#preview-gate button{padding:14px;border:0;border-radius:14px;background:#8cc06b;color:#16271e;font:inherit;font-weight:900}#preview-gate small{color:#a9b5a6}";
  document.head.appendChild(st);
  function sha(t) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)).then(function (b) {
      return Array.from(new Uint8Array(b)).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
    });
  }
  document.addEventListener("DOMContentLoaded", function () {
    var g = document.createElement("div");
    g.id = "preview-gate";
    g.innerHTML = '<form><div style="font-size:44px">🔒</div><b>Bloomko preview</b><small>This version is not public yet.</small><input autocomplete="off" placeholder="Access code" aria-label="Access code"><button>Open</button><small class="err"></small></form>';
    document.body.appendChild(g);
    g.querySelector("form").addEventListener("submit", function (e) {
      e.preventDefault();
      sha(g.querySelector("input").value.trim().toUpperCase()).then(function (h) {
        if (!accept(h)) { g.querySelector(".err").textContent = "Wrong code"; return; }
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
