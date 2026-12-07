// Abhyas report Worker  +  admin-approval gate
// Needs:  KV binding KEYS (ACCESS_KEYS), KV binding SNAP (reports), assets binding ASSETS,
//         secret ADMIN_KEY   (optional secret: SHARE_KEY)
//
// Anyone who opens your link sees "waiting for admin approval".
// You approve them at  https://your-link/admin  -> their page opens by itself.

const COOKIE_V = "vk";   // visitor id cookie
const COOKIE_A = "adm";  // admin cookie
const WEEK = 60 * 60 * 24 * 7;
const MAX_PENDING = 100;

// ---- from your original worker ----
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p.startsWith("/admin")) return handleAdmin(request, env, url);
    if (p === "/__access/request" && request.method === "POST") return requestAccess(request, env);

    // The Abhyas app saves snapshots here (no browser cookie). Optional extra lock: set a SHARE_KEY secret
    // and send the same value from the app in an "X-Share-Key" header.
    if (p === "/share" && (request.method === "POST" || request.method === "OPTIONS")) {
      if (request.method === "POST" && env.SHARE_KEY && !safeEqual(request.headers.get("X-Share-Key") || "", env.SHARE_KEY))
        return J({ error: "unauthorized" }, 401);
      return appFetch(request, env, ctx);
    }

    const rec = await getRec(env, getCookie(request, COOKIE_V));
    if (p === "/__access/status") return json({ status: rec ? rec.status : "none" });

    if (isAdmin(request, env) || (rec && rec.status === "approved")) {
      const res = await appFetch(request, env, ctx);
      const h = new Headers(res.headers);
      h.set("Cache-Control", "private, no-store");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
    return html(gatePage(rec ? rec.status : "none"), 403);
  },
};

/* ------------------------------------------------------------------ */
/*  YOUR ORIGINAL WORKER LOGIC (unchanged) - runs only after the gate  */
/* ------------------------------------------------------------------ */
async function appFetch(request, env, ctx) {
  const url = new URL(request.url);
  const p = url.pathname;

  if (request.method === "OPTIONS")
    return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Share-Key" } });

  // /r/<id>  -> the report page
  if (p.startsWith("/r/")) return env.ASSETS.fetch(new Request(url.origin + "/", request));

  // POST /share -> save snapshot, return id
  if (p === "/share" && request.method === "POST") {
    let b; try { b = await request.json(); } catch { return J({ error: "bad json" }, 400); }
    const name = String(b.name || "").trim().slice(0, 60);
    if (!name) return J({ error: "name required" }, 400);
    const daily = {};
    for (const [d, v] of Object.entries(b.daily || {}))
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(+v)) daily[d] = Math.round(+v * 100) / 100;
    const n = Object.keys(daily).length;
    if (!n || n > 800) return J({ error: "bad daily data" }, 400);
    const segments = {};
    for (const [k, v] of Object.entries(b.segments || {}).slice(0, 6))
      if (Number.isFinite(+v)) segments[String(k).slice(0, 20)] = Math.round(+v * 100) / 100;
    const id = [...crypto.getRandomValues(new Uint8Array(4))].map(x => x.toString(16).padStart(2, "0")).join("");
    await env.SNAP.put("v:" + id, JSON.stringify({ name, daily, segments, simulated: true, created: Date.now() }));
    return J({ id });
  }

  // GET /api/report/<id> -> snapshot json
  if (p.startsWith("/api/report/")) {
    const d = await env.SNAP.get("v:" + p.split("/").pop());
    return d ? new Response(d, { headers: { "Content-Type": "application/json" } }) : J({ error: "not found" }, 404);
  }
  return env.ASSETS.fetch(request);
}

/* ------------------------------ helpers ------------------------------ */
function getCookie(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  if (!m) return "";
  try { return decodeURIComponent(m[1]); } catch (e) { return ""; }
}
function cookie(name, value, maxAge, sameSite) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=${sameSite}`;
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function isAdmin(request, env) {
  const c = getCookie(request, COOKIE_A);
  return !!c && !!env.ADMIN_KEY && safeEqual(c, env.ADMIN_KEY);
}
const ID_RE = /^[a-f0-9]{48}$/;
function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function getRec(env, id) {
  if (!ID_RE.test(id || "")) return null;
  const v = await env.KEYS.get("r:" + id);
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}
function saveRec(env, id, rec) {
  const opts = { metadata: rec };
  if (rec.status !== "approved") opts.expirationTtl = WEEK;   // pending / rejected clean themselves up
  return env.KEYS.put("r:" + id, JSON.stringify(rec), opts);
}
function deviceOf(ua) {
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Unknown";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return br + " \u00B7 " + os;
}
const html = (body, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const STYLE =
  "<meta name=viewport content='width=device-width,initial-scale=1'><style>body{font-family:system-ui,sans-serif;background:#fafafa;color:#333;margin:0}.w{max-width:560px;margin:0 auto;padding:40px 16px}.card{background:#fff;border:1px solid #e6e6e6;border-radius:12px;padding:24px;text-align:center}input,button{font:inherit;padding:11px 14px;border:1px solid #ccc;border-radius:8px;box-sizing:border-box}input{width:100%;margin:12px 0}button{background:#2f6fdb;color:#fff;border-color:#2f6fdb;cursor:pointer}button.g{background:#1faa59;border-color:#1faa59}button.r{background:#e5484d;border-color:#e5484d}button.s{background:#f4f4f4;color:#333;border-color:#ccc}.m{color:#888;font-size:12px}.row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 0;border-bottom:1px solid #eee;text-align:left}.row div:first-child{min-width:0}.btns{display:flex;gap:6px;flex-shrink:0}h3{margin:22px 0 4px}</style>";

/* ----------------------------- visitor side ----------------------------- */
async function requestAccess(request, env) {
  let rid = getCookie(request, COOKIE_V);
  const existing = await getRec(env, rid);
  if (existing) return json({ status: existing.status });

  const b = await request.json().catch(() => ({}));
  const name = String(b.name || "").trim().slice(0, 60);
  if (!name) return json({ error: "name" }, 400);

  const l = await env.KEYS.list({ prefix: "r:" });
  if (l.keys.filter((k) => k.metadata && k.metadata.status === "pending").length >= MAX_PENDING)
    return json({ error: "busy" }, 429);

  rid = randomHex(24);
  const cf = request.cf || {};
  await saveRec(env, rid, {
    name,
    status: "pending",
    created: new Date().toISOString(),
    device: deviceOf(request.headers.get("User-Agent") || ""),
    place: [cf.city, cf.country].filter(Boolean).join(", "),
  });
  return new Response(JSON.stringify({ status: "pending" }), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Set-Cookie": cookie(COOKIE_V, rid, 60 * 60 * 24 * 90, "Lax"),
    },
  });
}

function gatePage(status) {
  const body =
    status === "pending"
      ? "<h2>\u23F3 Admin approval ka intezaar hai</h2><p>Aapka request admin ko bhej diya gaya hai. Approve hote hi ye page apne aap khul jayega. Is page ko khula rakho.</p>"
      : status === "rejected"
      ? "<h2>Access nahi mila</h2><p>Admin ne is report ka access approve nahi kiya.</p>"
      : "<h2>Access approval chahiye</h2><p>Ye report private hai. Apna naam likho aur admin ko request bhejo.</p><input id=n maxlength=60 placeholder='Aapka naam' autocomplete=name><button id=b>Request access</button><p id=e class=m style='color:#e5484d'></p>";
  return (
    "<!doctype html><title>Access required</title>" + STYLE +
    "<div class=w><div class=card>" + body + "</div></div>" +
    "<script>var S=" + JSON.stringify(status) + ";" +
    "if(S==='pending'){setInterval(function(){fetch('/__access/status',{cache:'no-store'}).then(function(r){return r.json()}).then(function(d){if(d.status!=='pending')location.reload()}).catch(function(){})},4000)}" +
    "if(S==='none'){document.getElementById('b').onclick=function(){var n=document.getElementById('n').value.trim();var e=document.getElementById('e');if(!n){e.textContent='Naam likhna zaroori hai';return}" +
    "fetch('/__access/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:n})}).then(function(r){return r.json().then(function(d){return[r.status,d]})}).then(function(x){if(x[0]===200)location.reload();else e.textContent=x[1].error==='busy'?'Abhi bahut requests hain, thodi der baad try karo':'Kuch gadbad hui, dobara try karo'})}}" +
    "</script>"
  );
}

/* ------------------------------- admin ------------------------------- */
function loginPage(msg) {
  return (
    "<!doctype html><title>Admin</title>" + STYLE +
    "<div class=w><div class=card><h2>Admin login</h2><form method=post action=/admin/login><input type=password name=key placeholder='Admin key' autocomplete=current-password autofocus><button>Login</button></form>" +
    (msg ? "<p style='color:#e5484d'>" + msg + "</p>" : "") + "</div></div>"
  );
}

async function handleAdmin(request, env, url) {
  const p = url.pathname;

  if (p === "/admin/login" && request.method === "POST") {
    const f = await request.formData();
    const k = String(f.get("key") || "");
    if (env.ADMIN_KEY && safeEqual(k, env.ADMIN_KEY)) {
      return new Response(null, {
        status: 302,
        headers: { Location: "/admin", "Set-Cookie": cookie(COOKIE_A, k, 60 * 60 * 8, "Strict") },
      });
    }
    return html(loginPage("Galat admin key"), 401);
  }

  if (!isAdmin(request, env)) return html(loginPage(""), 401);

  if (p === "/admin/api/list" && request.method === "GET") {
    const l = await env.KEYS.list({ prefix: "r:" });
    const items = l.keys.map((k) => ({ id: k.name.slice(2), ...(k.metadata || {}) }));
    items.sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
    return json(items);
  }

  if (p === "/admin/api/set" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!ID_RE.test(String(b.id || "")) || !["approved", "rejected"].includes(b.status)) return json({ error: "bad request" }, 400);
    const rec = await getRec(env, b.id);
    if (!rec) return json({ error: "not found" }, 404);
    rec.status = b.status;
    await saveRec(env, b.id, rec);
    return json({ ok: true });
  }

  if (p === "/admin/api/delete" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (!ID_RE.test(String(b.id || ""))) return json({ error: "bad request" }, 400);
    await env.KEYS.delete("r:" + b.id);
    return json({ ok: true });
  }

  if (p === "/admin" || p === "/admin/") return html(adminPage());
  return new Response("Not found", { status: 404 });
}

function adminPage() {
  return `<!doctype html><title>Admin \u00B7 access requests</title>${STYLE}
<div class=w>
<h2>Access requests</h2>
<div id=L class=m>Loading...</div>
</div>
<script>
async function api(path, body){
  const r = await fetch("/admin/api/" + path, {method: body ? "POST" : "GET", headers: {"Content-Type":"application/json"}, body: body ? JSON.stringify(body) : undefined});
  return r.json();
}
function mk(tag, cls, text){ const e = document.createElement(tag); if(cls) e.className = cls; if(text !== undefined) e.textContent = text; return e; }
function btn(label, cls, fn){ const b = mk("button", cls, label); b.onclick = async function(){ b.disabled = true; await fn(); load(); }; return b; }
function ago(iso){ const s = (Date.now() - new Date(iso)) / 1000; if(s < 60) return "abhi"; if(s < 3600) return Math.floor(s/60) + " min pehle"; if(s < 86400) return Math.floor(s/3600) + " ghante pehle"; return Math.floor(s/86400) + " din pehle"; }
function section(root, title, items, actions){
  root.appendChild(mk("h3", "", title + " (" + items.length + ")"));
  if(!items.length){ root.appendChild(mk("div", "m", "Koi nahi")); return; }
  items.forEach(function(i){
    const row = mk("div", "row"), info = mk("div");
    info.appendChild(mk("b", "", i.name || "Unnamed"));
    info.appendChild(mk("div", "m", [i.device, i.place, ago(i.created)].filter(Boolean).join("  \\u00B7  ")));
    const bs = mk("div", "btns");
    actions(i).forEach(function(a){ bs.appendChild(a); });
    row.appendChild(info); row.appendChild(bs); root.appendChild(row);
  });
}
async function load(){
  const items = await api("list"), root = document.getElementById("L");
  const pick = function(s){ return items.filter(function(i){ return i.status === s; }); };
  root.textContent = ""; root.className = "";
  document.title = (pick("pending").length ? "(" + pick("pending").length + ") " : "") + "Access requests";
  section(root, "Pending", pick("pending"), function(i){ return [
    btn("Approve", "g", function(){ return api("set", {id: i.id, status: "approved"}); }),
    btn("Reject", "r", function(){ return api("set", {id: i.id, status: "rejected"}); })]; });
  section(root, "Approved", pick("approved"), function(i){ return [
    btn("Remove access", "s", function(){ return api("set", {id: i.id, status: "rejected"}); })]; });
  section(root, "Rejected", pick("rejected"), function(i){ return [
    btn("Approve", "g", function(){ return api("set", {id: i.id, status: "approved"}); }),
    btn("Delete", "s", function(){ return api("delete", {id: i.id}); })]; });
}
load(); setInterval(load, 8000);
</script>`;
}
