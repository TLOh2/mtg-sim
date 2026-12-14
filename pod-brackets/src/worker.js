// Pod brackets: API, storage (D1) and scheduled deck sync.
// The page and commander list are bundled into the Worker (no separate asset upload).
import PAGE from "../public/index.html";
import COMMANDERS_TEXT from "../public/commanders.json.txt";

const UA = "pod-brackets-sync/1.0 (private playgroup board)";
const DECK_BUDGET = 4;      // full deck downloads per run (free plan CPU is tight)
const FETCH_BUDGET = 40;    // all outbound requests per run (free plan allows 50)
const MAX_DECKS = 60;       // per player
const MIN_CARDS = 30;       // skip empty or placeholder decks
const TAPPEDOUT_EVERY = 20 * 3600e3; // re-check a TappedOut deck at most this often
const MAX_BODY = 400_000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const bad = (msg, status = 400) => json({ error: msg }, status);
const idOk = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(s);

function role(req, env) {
  const k = req.headers.get("x-pod-key") || "";
  if (env.ADMIN_KEY && k === env.ADMIN_KEY) return "admin";
  if (env.POD_KEY && k === env.POD_KEY) return "pod";
  return "";
}

async function body(req) {
  const t = await req.text();
  if (t.length > MAX_BODY) throw new Error("Too large");
  return JSON.parse(t);
}

async function state(env) {
  const [p, s, st, g, c] = await env.DB.batch([
    env.DB.prepare("SELECT id, data FROM players"),
    env.DB.prepare("SELECT pid, key, data FROM synced"),
    env.DB.prepare("SELECT pid, synced_at, status FROM sync_status"),
    env.DB.prepare("SELECT id, data FROM games ORDER BY at DESC LIMIT 300"),
    env.DB.prepare("SELECT data FROM config WHERE id = 'lists'"),
  ]);
  const players = {}, synced = {}, games = [];
  for (const r of p.results) players[r.id] = JSON.parse(r.data);
  for (const r of s.results) ((synced[r.pid] ||= { decks: {}, syncedAt: "", status: {} }).decks[r.key] = JSON.parse(r.data));
  for (const r of st.results) Object.assign((synced[r.pid] ||= { decks: {}, syncedAt: "", status: {} }), { syncedAt: r.synced_at, status: JSON.parse(r.status || "{}") });
  for (const r of g.results) games.push({ id: r.id, ...JSON.parse(r.data) });
  return { players, synced, games, config: c.results[0] ? JSON.parse(c.results[0].data) : null };
}

function cleanPlayer(d) {
  const s = (v, n = 300) => String(v ?? "").slice(0, n);
  const url = (v) => (/^https:\/\/\S+$/i.test(v || "") ? s(v, 300) : "");
  const links = d.links || {};
  return {
    name: s(d.name, 60),
    links: { archidekt: url(links.archidekt), moxfield: url(links.moxfield), tappedout: url(links.tappedout) },
    tappedoutDecks: (Array.isArray(d.tappedoutDecks) ? d.tappedoutDecks : []).map(url).filter(Boolean).slice(0, MAX_DECKS),
    decks: (Array.isArray(d.decks) ? d.decks : []).slice(0, MAX_DECKS).map((x) => ({
      id: s(x.id, 40), name: s(x.name, 120), cmd: s(x.cmd, 200), url: url(x.url), over: s(x.over, 1),
      cards: (Array.isArray(x.cards) ? x.cards : []).slice(0, 250).map((c) => s(c, 150)), added: +x.added || 0,
    })),
    syncPrefs: Object.fromEntries(Object.entries(d.syncPrefs && typeof d.syncPrefs === "object" ? d.syncPrefs : {}).slice(0, 200)
      .map(([k, v]) => [s(k, 80), { over: s(v?.over, 1), hide: !!v?.hide }])),
  };
}

function cleanGame(d) {
  const s = (v, n = 120) => String(v ?? "").slice(0, n);
  return {
    at: +d.at || Date.now(), by: s(d.by, 64), winner: s(d.winner, 64),
    seats: (Array.isArray(d.seats) ? d.seats : []).slice(0, 8).map((t) => ({ pid: s(t.pid, 64), key: s(t.key, 100), name: s(t.name), cmd: s(t.cmd, 200), b: +t.b || 0 })),
  };
}

async function api(req, env, ctx) {
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const r = role(req, env);
  const m = req.method;

  if (m === "GET" && parts[1] === "state") return json(await state(env));
  if (m === "POST" && parts[1] === "check") return json({ role: r });
  if (!r) return bad("Wrong or missing pod password.", 401);

  if (parts[1] === "players" && idOk(parts[2])) {
    if (m === "PUT") {
      const d = cleanPlayer(await body(req));
      if (!d.name) return bad("Add a name first.");
      await env.DB.prepare("INSERT INTO players (id, data, updated) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET data = ?2, updated = ?3")
        .bind(parts[2], JSON.stringify(d), Date.now()).run();
      return json({ ok: true });
    }
    if (m === "DELETE") {
      if (r !== "admin") return bad("Only the admin can remove players.", 403);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM players WHERE id = ?1").bind(parts[2]),
        env.DB.prepare("DELETE FROM synced WHERE pid = ?1").bind(parts[2]),
        env.DB.prepare("DELETE FROM sync_status WHERE pid = ?1").bind(parts[2]),
      ]);
      return json({ ok: true });
    }
  }
  if (parts[1] === "games" && idOk(parts[2])) {
    if (m === "PUT") {
      const g = cleanGame(await body(req));
      if (g.seats.length < 2 || !g.winner) return bad("A game needs two or more players and a winner.");
      await env.DB.prepare("INSERT OR REPLACE INTO games (id, at, data) VALUES (?1, ?2, ?3)").bind(parts[2], g.at, JSON.stringify(g)).run();
      return json({ ok: true });
    }
    if (m === "DELETE") {
      await env.DB.prepare("DELETE FROM games WHERE id = ?1").bind(parts[2]).run();
      return json({ ok: true });
    }
  }
  if (parts[1] === "config") {
    if (r !== "admin") return bad("Only the admin can change the card lists.", 403);
    if (m === "PUT") {
      const d = await body(req), o = {};
      for (const k of ["gc", "fast", "mld", "turns", "tutors", "combos"]) if (typeof d[k] === "string") o[k] = d[k].slice(0, 20000);
      await env.DB.prepare("INSERT OR REPLACE INTO config (id, data) VALUES ('lists', ?1)").bind(JSON.stringify(o)).run();
      return json({ ok: true });
    }
    if (m === "DELETE") {
      await env.DB.prepare("DELETE FROM config WHERE id = 'lists'").run();
      return json({ ok: true });
    }
  }
  if (parts[1] === "sync" && m === "POST") return json(await sync(env));
  return bad("Not found", 404);
}

/* ---------------- sync ---------------- */

function archidektUser(link) {
  const m = String(link || "").match(/archidekt\.com\/(?:u|user|users|profile)\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]) : "";
}
function tappedoutSlug(link) {
  const m = String(link || "").match(/tappedout\.net\/mtg-decks\/([^/?#]+)/i);
  return m ? m[1] : "";
}
const unhtml = (s) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();

async function sync(env) {
  const budget = { fetch: FETCH_BUDGET, deck: DECK_BUDGET };
  const get = async (u) => {
    if (budget.fetch-- <= 0) throw new Error("budget");
    const res = await fetch(u, { headers: { "user-agent": UA, accept: "application/json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  };
  let commanders = null;
  const isCmd = async (name) => {
    if (!commanders) {
      try { commanders = new Set(JSON.parse(COMMANDERS_TEXT).map((r) => r[0].toLowerCase())); }
      catch { commanders = new Set(); }
    }
    const n = name.toLowerCase();
    return commanders.size === 0 || commanders.has(n) || commanders.has(n.split(" // ")[0]) || [...commanders].some((c) => c.split(" // ")[0] === n);
  };

  const players = (await env.DB.prepare("SELECT p.id, p.data, s.synced_at FROM players p LEFT JOIN sync_status s ON s.pid = p.id ORDER BY COALESCE(s.synced_at, '') ASC").all()).results;
  const report = [];
  for (const row of players) {
    if (budget.fetch < 3) break;
    const pid = row.id, data = JSON.parse(row.data), status = {}, now = new Date().toISOString();
    const stored = {};
    for (const r of (await env.DB.prepare("SELECT key, data FROM synced WHERE pid = ?1").bind(pid).all()).results) stored[r.key] = JSON.parse(r.data);
    const writes = [], seen = new Set();
    let complete = true;

    const user = archidektUser(data.links?.archidekt);
    if (user) {
      try {
        let url = "https://archidekt.com/api/decks/v3/?" + new URLSearchParams({ ownerUsername: user, pageSize: "50", orderBy: "-updatedAt" });
        const listed = [];
        while (url && listed.length < MAX_DECKS) {
          const page = await get(url);
          for (const d of page.results || []) {
            if ((d.owner?.username || "").toLowerCase() !== user.toLowerCase()) continue;
            if (d.deckFormat !== 3 || d.private || (d.size || 0) < MIN_CARDS) continue;
            listed.push(d);
          }
          url = page.next;
        }
        let pending = 0;
        for (const d of listed.slice(0, MAX_DECKS)) {
          const key = "a" + d.id;
          seen.add(key);
          if (stored[key]?.updated === d.updatedAt) continue;
          if (budget.deck <= 0 || budget.fetch <= 1) { pending++; continue; }
          budget.deck--;
          const full = await get(`https://archidekt.com/api/decks/${d.id}/`);
          const included = Object.fromEntries((full.categories || []).map((c) => [c.name, c.includedInDeck !== false]));
          const cards = new Set(), cmds = [];
          for (const c of full.cards || []) {
            const cs = c.categories || [];
            if (cs.length && included[cs[0]] === false) continue; // maybeboard, sideboard
            const name = c.card?.oracleCard?.name;
            if (!name) continue;
            cards.add(name);
            if (cs.includes("Commander")) cmds.push(name);
          }
          writes.push([key, {
            src: "archidekt", name: full.name || d.name || "Untitled deck", cmd: cmds.slice(0, 2).join(" & "),
            url: `https://archidekt.com/decks/${d.id}`, cards: [...cards].sort(), updated: d.updatedAt, siteBracket: String(full.edhBracket || ""),
          }]);
        }
        status.archidekt = pending ? `syncing: ${listed.length} decks found, ${pending} still to download` : `ok: ${listed.length} decks`;
        if (pending) complete = false;
      } catch (e) {
        complete = false;
        status.archidekt = e.message === "budget" ? "syncing: continues next run" : "failed: " + e.message;
        for (const k in stored) if (k.startsWith("a")) seen.add(k); // keep what we had
      }
    }

    for (const link of (data.tappedoutDecks || []).slice(0, MAX_DECKS)) {
      const slug = tappedoutSlug(link);
      if (!slug) continue;
      const key = "t" + slug.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 60);
      seen.add(key);
      const old = stored[key];
      if (old && Date.now() - Date.parse(old.fetched || 0) < TAPPEDOUT_EVERY) { status.tappedout ||= "ok"; continue; }
      if (budget.fetch <= 1) { complete = false; continue; }
      try {
        const d = await get("https://tappedout.net/api/deck/widget/?" + new URLSearchParams({ deck: slug }));
        const board = d.board || "", cards = new Set(), cmds = [];
        let section = "";
        for (const m of board.matchAll(/<h3>([\s\S]*?)<\/h3>|<li class="tappedout-member"[\s\S]*?<\/li>/g)) {
          if (m[1] !== undefined) { section = unhtml(m[1]).toLowerCase(); continue; }
          if (/side|maybe|acquire|token/.test(section)) continue;
          const a = m[0].match(/class="card-link[^"]*"[^>]*>([\s\S]*?)<\/a>/);
          if (!a) continue;
          const name = unhtml(a[1]);
          cards.add(name);
          if (section.startsWith("commander") && (await isCmd(name))) cmds.push(name);
        }
        if (cards.size < MIN_CARDS) { seen.delete(key); continue; }
        const deck = { src: "tappedout", name: unhtml(d.title || slug), cmd: cmds.slice(0, 2).join(" & "), url: `https://tappedout.net/mtg-decks/${slug}/`,
          cards: [...cards].sort(), updated: old?.updated || now, siteBracket: "", fetched: now };
        if (!old || JSON.stringify(old.cards) !== JSON.stringify(deck.cards) || old.name !== deck.name) deck.updated = now;
        writes.push([key, deck]);
        status.tappedout ||= "ok";
      } catch (e) {
        status.tappedout = e.message === "budget" ? "syncing: continues next run" : `failed on ${slug}: ${e.message}`;
        complete = false;
      }
    }

    if (data.links?.moxfield) status.moxfield = "not synced: Moxfield needs an API key for automated access";

    const stmts = writes.map(([k, d]) =>
      env.DB.prepare("INSERT INTO synced (pid, key, data) VALUES (?1, ?2, ?3) ON CONFLICT(pid, key) DO UPDATE SET data = ?3").bind(pid, k, JSON.stringify(d)));
    if (complete || user === "") for (const k in stored) if (!seen.has(k)) stmts.push(env.DB.prepare("DELETE FROM synced WHERE pid = ?1 AND key = ?2").bind(pid, k));
    stmts.push(env.DB.prepare("INSERT INTO sync_status (pid, synced_at, status) VALUES (?1, ?2, ?3) ON CONFLICT(pid) DO UPDATE SET synced_at = ?2, status = ?3")
      .bind(pid, now, JSON.stringify(status)));
    await env.DB.batch(stmts);
    report.push({ player: data.name, changed: writes.length, status });
  }
  return { ok: true, report };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, ctx); }
      catch (e) { return bad(e.message === "Too large" ? "That's too much data." : "Something went wrong: " + e.message, 500); }
    }
    if (url.pathname === "/commanders.json")
      return new Response(COMMANDERS_TEXT, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=86400" } });
    if (url.pathname === "/" || url.pathname === "/index.html")
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    return new Response("Not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env));
  },
};
