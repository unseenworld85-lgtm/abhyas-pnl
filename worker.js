// One Worker: serves the report page (public/index.html) and the small API behind it.
const J = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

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
      return J({ id });
    }

    // GET /api/report/<id> -> snapshot json
    if (p.startsWith("/api/report/")) {
      const d = await env.SNAP.get("v:" + p.split("/").pop());
      return d ? new Response(d, { headers: { "Content-Type": "application/json" } }) : J({ error: "not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
