// One Worker: serves the report page (public/index.html), the admin page (public/admin.html) and the small API behind them.
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const r2 = v => Math.round(+v * 100) / 100;

// Owner check: header X-Owner-Key must equal the OWNER_KEY secret (constant-time compare)
function isOwner(request, env) {
  const k = request.headers.get("X-Owner-Key") || "", s = env.OWNER_KEY || "";
  if (!s || k.length !== s.length) return false;
  let d = 0;
  for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ s.charCodeAt(i);
  return d === 0;
}

// Clean a report snapshot {name, daily, segments}; returns null if invalid
function cleanSnapshot(b) {
  b = b || {};
  const name = String(b.name || "").trim().slice(0, 60);
  if (!name) return null;
  const daily = {};
  for (const [d, v] of Object.entries(b.daily || {}))
    if (DATE.test(d) && Number.isFinite(+v)) daily[d] = r2(v);
  const n = Object.keys(daily).length;
  if (!n || n > 800) return null;
  const segments = {};
  for (const [k, v] of Object.entries(b.segments || {}).slice(0, 6))
    if (String(k).trim() && Number.isFinite(+v)) segments[String(k).trim().slice(0, 20)] = r2(v);
  return { name, daily, segments };
}

// Clean the owner's page edits: {ovr:{date:number}, texts:{address:{t,o}}}
function cleanEdits(b) {
  b = b || {};
  const ovr = {};
  for (const [d, v] of Object.entries(b.ovr || {}))
    if (DATE.test(d) && Number.isFinite(+v)) ovr[d] = r2(v);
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

const readJSON = async (request) => { try { return await request.json(); } catch { return null; } };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    const id = p.split("/").pop();

    if (request.method === "OPTIONS")
      return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });

    // /r/<id>  -> the report page
    if (p.startsWith("/r/")) return env.ASSETS.fetch(new Request(url.origin + "/", request));

    // POST /share -> save snapshot, return id (optional "edits" from the sharing app)
    if (p === "/share" && request.method === "POST") {
      const b = await readJSON(request);
      if (!b) return J({ error: "bad json" }, 400);
      const snap = cleanSnapshot(b);
      if (!snap) return J({ error: "bad data (name + daily required)" }, 400);
      const nid = [...crypto.getRandomValues(new Uint8Array(4))].map(x => x.toString(16).padStart(2, "0")).join("");
      await env.SNAP.put("v:" + nid, JSON.stringify({ ...snap, simulated: true, created: Date.now() }));
      await env.SNAP.put("e:" + nid, JSON.stringify(cleanEdits(b.edits) || { ovr: {}, texts: {}, updated: Date.now() }));
      return J({ id: nid });
    }

    // GET /api/auth -> 200 only if the owner key is right
    if (p === "/api/auth")
      return isOwner(request, env) ? J({ ok: true }) : J({ error: "unauthorized" }, 401);

    // ---------------- ADMIN API (owner only) ----------------
    if (p.startsWith("/api/admin/")) {
      if (!isOwner(request, env)) return J({ error: "unauthorized" }, 401);

      // GET /api/admin/list -> all reports
      if (p === "/api/admin/list" && request.method === "GET") {
        const l = await env.SNAP.list({ prefix: "v:", limit: 200 });
        const rows = await Promise.all(l.keys.map(async k => {
          const d = await env.SNAP.get(k.name);
          if (!d) return null;
          const o = JSON.parse(d), days = Object.keys(o.daily || {}).sort();
          return { id: k.name.slice(2), name: o.name, created: o.created || 0, days: days.length, from: days[0], to: days[days.length - 1] };
        }));
        return J({ reports: rows.filter(Boolean).sort((a, b) => b.created - a.created) });
      }

      // GET /api/admin/report/<id> -> editable data (page edits already merged into daily)
      if (p.startsWith("/api/admin/report/") && request.method === "GET") {
        const [d, e] = await Promise.all([env.SNAP.get("v:" + id), env.SNAP.get("e:" + id)]);
        if (!d) return J({ error: "not found" }, 404);
        const o = JSON.parse(d), ed = e ? JSON.parse(e) : { ovr: {}, texts: {} };
        const daily = { ...o.daily };
        for (const [k, v] of Object.entries(ed.ovr || {})) if (k in daily) daily[k] = v;
        return J({ id, name: o.name, daily, segments: o.segments || {}, created: o.created || 0, textEdits: Object.keys(ed.texts || {}).length });
      }

      // PUT /api/admin/report/<id> -> save everything (name, every day, segments)
      if (p.startsWith("/api/admin/report/") && request.method === "PUT") {
        const old = await env.SNAP.get("v:" + id);
        if (!old) return J({ error: "not found" }, 404);
        const b = await readJSON(request);
        const snap = cleanSnapshot(b);
        if (!snap) return J({ error: "bad data (name + at least 1 valid day required)" }, 400);
        const o = JSON.parse(old), e = JSON.parse((await env.SNAP.get("e:" + id)) || "{}");
        await env.SNAP.put("v:" + id, JSON.stringify({ ...snap, simulated: o.simulated !== false, created: o.created || Date.now() }));
        // values are now saved in the report itself, so day overrides are cleared; text edits are kept
        await env.SNAP.put("e:" + id, JSON.stringify({ ovr: {}, texts: e.texts || {}, updated: Date.now() }));
        return J({ ok: true });
      }

      // DELETE /api/admin/report/<id>
      if (p.startsWith("/api/admin/report/") && request.method === "DELETE") {
        await env.SNAP.delete("v:" + id);
        await env.SNAP.delete("e:" + id);
        return J({ ok: true });
      }
      return J({ error: "not found" }, 404);
    }

    // PUT /api/edits/<id> -> owner only: save page edits (long-press edits on the report page)
    if (p.startsWith("/api/edits/") && request.method === "PUT") {
      if (!isOwner(request, env)) return J({ error: "unauthorized" }, 401);
      if (!(await env.SNAP.get("v:" + id))) return J({ error: "not found" }, 404);
      const e = cleanEdits(await readJSON(request));
      if (!e) return J({ error: "bad or too many edits" }, 400);
      await env.SNAP.put("e:" + id, JSON.stringify(e));
      return J({ ok: true, updated: e.updated });
    }

    // GET /api/report/<id> -> snapshot json + owner's edits (what every viewer sees)
    if (p.startsWith("/api/report/")) {
      const [d, e] = await Promise.all([env.SNAP.get("v:" + id), env.SNAP.get("e:" + id)]);
      if (!d) return J({ error: "not found" }, 404);
      const o = JSON.parse(d);
      o.edits = e ? JSON.parse(e) : { ovr: {}, texts: {} };
      return new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  },
};
