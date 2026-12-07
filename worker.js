// One Worker: serves the report page (public/index.html) and the small API behind it.
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Owner check: header X-Owner-Key must equal the OWNER_KEY secret (constant-time compare)
function isOwner(request, env) {
  const k = request.headers.get("X-Owner-Key") || "", s = env.OWNER_KEY || "";
  if (!s || k.length !== s.length) return false;
  let d = 0;
  for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ s.charCodeAt(i);
  return d === 0;
}

// Clean the owner's edits: {ovr:{date:number}, texts:{address:{t,o}}}
function cleanEdits(b) {
  b = b || {};
  const ovr = {};
  for (const [d, v] of Object.entries(b.ovr || {}))
    if (DATE.test(d) && Number.isFinite(+v)) ovr[d] = Math.round(+v * 100) / 100;
  if (Object.keys(ovr).length > 800) return null;
  const texts = {};
  let c = 0;
  for (const [k, v] of Object.entries(b.texts || {})) {
    if (!/^[-\d.]*\|\d+$/.test(k) || !v || typeof v.t !== "string" || typeof v.o !== "string") continue;
    if (++c > 300) break;
    texts[k] = { t: v.t.slice(0, 300), o: v.o.slice(0, 300) };
  }
  return { ovr, texts, updated: Date.now() };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "OPTIONS")
      return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });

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
      // edits slot (optional "edits" from the sharing app); created now so the first edit is never a cached "not found"
      await env.SNAP.put("e:" + id, JSON.stringify(cleanEdits(b.edits) || { ovr: {}, texts: {}, updated: Date.now() }));
      return J({ id });
    }

    // GET /api/auth -> 200 only if the owner key is right (used by the page's owner login)
    if (p === "/api/auth")
      return isOwner(request, env) ? J({ ok: true }) : J({ error: "unauthorized" }, 401);

    // PUT /api/edits/<id> -> owner only: save every edit (day P&L + text) so all viewers see it
    if (p.startsWith("/api/edits/") && request.method === "PUT") {
      if (!isOwner(request, env)) return J({ error: "unauthorized" }, 401);
      const id = p.split("/").pop();
      if (!(await env.SNAP.get("v:" + id))) return J({ error: "not found" }, 404);
      let b; try { b = await request.json(); } catch { return J({ error: "bad json" }, 400); }
      const e = cleanEdits(b);
      if (!e) return J({ error: "too many edits" }, 400);
      await env.SNAP.put("e:" + id, JSON.stringify(e));
      return J({ ok: true, updated: e.updated });
    }

    // GET /api/report/<id> -> snapshot json + owner's edits
    if (p.startsWith("/api/report/")) {
      const id = p.split("/").pop();
      const [d, e] = await Promise.all([env.SNAP.get("v:" + id), env.SNAP.get("e:" + id)]);
      if (!d) return J({ error: "not found" }, 404);
      const o = JSON.parse(d);
      o.edits = e ? JSON.parse(e) : { ovr: {}, texts: {} };
      return new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  },
};
