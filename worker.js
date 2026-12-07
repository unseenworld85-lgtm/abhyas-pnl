// Abhyas report Worker
//  - Anyone with a report link can VIEW it (and forward it to anyone).
//  - Only YOU (owner) can edit a report's daily P&L: log in once at  /owner  with your ADMIN_KEY secret.
// Needs: KV binding SNAP, assets binding ASSETS, secret ADMIN_KEY   (optional secret: SHARE_KEY)

const J = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
  });

/* ----------------------------- owner login ----------------------------- */
const OWNER_COOKIE = "own";
const enc = (s) => new TextEncoder().encode(s);

async function ownerToken(env) {          // cookie holds a hash of the key, never the key itself
  if (!env.ADMIN_KEY) return "";
  const k = await crypto.subtle.importKey("raw", enc(env.ADMIN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc("abhyas-owner-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function getCookie(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
  return m ? m[1] : "";
}
async function isOwner(request, env) {
  const t = await ownerToken(env), c = getCookie(request, OWNER_COOKIE);
  return !!t && !!c && safeEqual(c, t);
}
const ownerCookie = (value, maxAge) =>
  `${OWNER_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

const PAGE = (body, status = 200) =>
  new Response(
    "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><title>Owner</title>" +
      "<style>body{font-family:system-ui,sans-serif;background:#fafafa;color:#333;margin:0}.w{max-width:480px;margin:0 auto;padding:40px 16px}" +
      ".c{background:#fff;border:1px solid #e6e6e6;border-radius:12px;padding:24px}input,button{font:inherit;padding:11px 14px;border:1px solid #ccc;border-radius:8px;box-sizing:border-box;width:100%;margin-top:12px}" +
      "button{background:#2f6fdb;border-color:#2f6fdb;color:#fff;cursor:pointer}a{color:#2f6fdb}</style><div class=w><div class=c>" + body + "</div></div>",
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );

async function handleOwner(request, env, url) {
  if (url.pathname === "/owner/logout")
    return new Response(null, { status: 302, headers: { Location: "/owner", "Set-Cookie": ownerCookie("", 0) } });

  if (request.method === "POST") {
    const f = await request.formData();
    const key = String(f.get("key") || "");
    let next = String(f.get("next") || "/owner");
    if (!next.startsWith("/") || next.startsWith("//")) next = "/owner";
    if (env.ADMIN_KEY && safeEqual(key, env.ADMIN_KEY))
      return new Response(null, { status: 302, headers: { Location: next, "Set-Cookie": ownerCookie(await ownerToken(env), 60 * 60 * 24 * 30) } });
    return PAGE("<h2>Owner login</h2><p style='color:#e5484d'>Galat key</p>" + loginForm(next), 401);
  }

  if (await isOwner(request, env))
    return PAGE("<h2>\u2705 Owner mode ON</h2><p>Ab apna report link kholo. Box par long-press karke P&amp;L badal sakte ho.</p><p><a href=/owner/logout>Logout</a></p>");
  const next = url.searchParams.get("next") || "/owner";
  return PAGE("<h2>Owner login</h2>" + loginForm(next));
}
function loginForm(next) {
  const safe = String(next).replace(/[^A-Za-z0-9/_\-.?=&%]/g, "");
  return `<form method=post action=/owner><input type=hidden name=next value="${safe}"><input type=password name=key placeholder="Owner key" autocomplete=current-password autofocus><button>Login</button></form>`;
}

/* ------------------------------- the app ------------------------------- */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "OPTIONS")
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Share-Key",
        },
      });

    if (p === "/owner" || p === "/owner/logout") return handleOwner(request, env, url);

    // is this browser the owner?
    if (p === "/api/me") return J({ owner: await isOwner(request, env) });

    // /r/<id>  -> the report page
    if (p.startsWith("/r/")) return env.ASSETS.fetch(new Request(url.origin + "/", request));

    // POST /share -> save snapshot, return id   (optional lock: set secret SHARE_KEY, send header X-Share-Key from the app)
    if (p === "/share" && request.method === "POST") {
      if (env.SHARE_KEY && !safeEqual(request.headers.get("X-Share-Key") || "", env.SHARE_KEY)) return J({ error: "unauthorized" }, 401);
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
      const id = [...crypto.getRandomValues(new Uint8Array(4))].map((x) => x.toString(16).padStart(2, "0")).join("");
      await env.SNAP.put("v:" + id, JSON.stringify({ name, daily, segments, simulated: true, created: Date.now() }));
      return J({ id });
    }

    // POST /api/report/<id>/day  -> OWNER ONLY: set (or delete) one day's P&L
    const m = p.match(/^\/api\/report\/([a-f0-9]{8})\/day$/);
    if (m && request.method === "POST") {
      if (!(await isOwner(request, env))) return J({ error: "owner only" }, 401);
      let b; try { b = await request.json(); } catch { return J({ error: "bad json" }, 400); }
      const raw = await env.SNAP.get("v:" + m[1]);
      if (!raw) return J({ error: "not found" }, 404);
      const snap = JSON.parse(raw);
      const d = String(b.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return J({ error: "bad date" }, 400);
      const old = snap.daily[d];
      if (b.value === null) {
        if (old === undefined) return J(snap);
        if (Object.keys(snap.daily).length <= 1) return J({ error: "at least one day needed" }, 400);
        delete snap.daily[d];
      } else {
        const v = Number(b.value);
        if (!Number.isFinite(v) || Math.abs(v) > 1e12) return J({ error: "bad value" }, 400);
        if (old === undefined && Object.keys(snap.daily).length >= 800) return J({ error: "too many days" }, 400);
        snap.daily[d] = Math.round(v * 100) / 100;
      }
      const delta = (snap.daily[d] ?? 0) - (old ?? 0);     // keep the F&O total in step with the edit
      const first = Object.keys(snap.segments || {})[0];
      if (first !== undefined) snap.segments[first] = Math.round((snap.segments[first] + delta) * 100) / 100;
      snap.updated = Date.now();
      await env.SNAP.put("v:" + m[1], JSON.stringify(snap));
      return J(snap);
    }

    // GET /api/report/<id> -> snapshot json (public)
    if (p.startsWith("/api/report/")) {
      const d = await env.SNAP.get("v:" + p.split("/").pop());
      return d
        ? new Response(d, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } })
        : J({ error: "not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
