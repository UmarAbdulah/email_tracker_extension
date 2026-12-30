/**
 * FloeAI Mail Tracker - tracking server
 * Runs free on Cloudflare Workers + D1 (no credit card needed).
 *
 *   GET    /p/flt-px-<id>.gif   tracking pixel (public, logs an "open")
 *   GET    /api/ping            check the setup            (needs API key)
 *   POST   /api/emails          register a sent email      (needs API key)
 *   GET    /api/emails          list emails with open info (needs API key)
 *   GET    /api/emails/<id>     one email + every open     (needs API key)
 *   DELETE /api/emails/<id>     delete an email            (needs API key)
 *          ?soft=1              hide it instead (comes back by itself if a real open arrives)
 *   GET    /api/events?after=N  new opens, for notifications (needs API key)
 *   POST   /api/replies         mark an email as replied to   (needs API key)
 *   POST   /api/selfview        'I am looking at these emails' - opens right now don't count (needs API key)
 */

// 1x1 transparent GIF
const PIXEL_GIF = Uint8Array.from(
  atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
  (c) => c.charCodeAt(0),
);

const SELF_WINDOW_MS = 45 * 1000; // opens around the time YOU view your own sent email (e.g. Gmail's image proxy) don't count
const AUTO_WINDOW_MS = 60 * 1000; // opens within 60s of sending = spam scanner / prefetch, not a person
const DEDUPE_MS = 10 * 1000; // same device loading the pixel twice in 10s counts once
const HOT_WINDOW_MS = 24 * 60 * 60 * 1000;
const HOT_OPENS = 3; // 3+ opens within 24h = "hot"
const ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const BOT_UA =
  /(bot\b|crawl|spider|scanner|safelinks|barracuda|mimecast|proofpoint|symantec|trendmicro|zscaler|forcepoint|headlesschrome|python-requests|curl\/|wget)/i;
const PROXY_CLIENTS = new Set(["Gmail", "Yahoo Mail", "Apple Mail (privacy proxy)"]);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (path.startsWith("/p/")) return pixel(request, env, ctx, path);
      if (path === "/" || path === "") return text("FloeAI Mail Tracker server is running.");
      if (path.startsWith("/api/")) {
        if (!env.API_KEY) return json({ error: "The API_KEY secret is not set on this worker." }, 500);
        if (!(await authorized(request, env))) return json({ error: "Wrong or missing API key." }, 401);
        await ensureSchema(env.DB);
        return await api(request, env, url);
      }
      return text("Not found", 404);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

/* ---------------- pixel ---------------- */

function pixel(request, env, ctx, path) {
  const m = path.match(/^\/p\/(?:flt-px-)?([A-Za-z0-9_-]{12,64})(?:\.gif)?$/);
  if (m && request.method === "GET") {
    ctx.waitUntil(recordOpen(request, env, m[1]).catch((e) => console.log("recordOpen failed", e)));
  }
  return new Response(PIXEL_GIF, {
    headers: {
      "Content-Type": "image/gif",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0, private",
      Pragma: "no-cache",
      Expires: "0",
    },
  });
}

async function recordOpen(request, env, id) {
  await ensureSchema(env.DB);
  const now = Date.now();
  const ua = (request.headers.get("User-Agent") || "").slice(0, 400);
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  const fp = (await sha256Hex(`${ip}|${ua}`)).slice(0, 16); // we never store the IP itself
  const dup = await env.DB.prepare("SELECT 1 FROM opens WHERE email_id = ? AND fp = ? AND opened_at > ? LIMIT 1")
    .bind(id, fp, now - DEDUPE_MS)
    .first();
  if (dup) return;
  const client = clientFromUA(ua);
  const cf = request.cf || {};
  const selfView = await env.DB.prepare("SELECT 1 FROM selfviews WHERE email_id = ? AND at > ? LIMIT 1")
    .bind(id, now - SELF_WINDOW_MS)
    .first();
  // Gmail/Yahoo/Apple load images through their own servers, so their location is not the reader's.
  const proxied = PROXY_CLIENTS.has(client);
  await env.DB.prepare(
    "INSERT INTO opens (email_id, opened_at, client, country, city, ua, fp, self) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, now, client, proxied ? null : cf.country || null, proxied ? null : cf.city || null, ua, fp, selfView ? 1 : 0)
    .run();
  // An email hidden as "probably not sent" that gets a real open was sent after all: show it again.
  if (!BOT_UA.test(ua) && !selfView) {
    await env.DB.prepare("UPDATE emails SET hidden = 0 WHERE id = ? AND hidden = 1 AND sent_at < ?")
      .bind(id, now - AUTO_WINDOW_MS)
      .run();
  }
}

/* ---------------- API ---------------- */

async function api(request, env, url) {
  const db = env.DB;
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/api/ping") return json({ ok: true, time: Date.now() });

  if (pathname === "/api/emails" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || !ID_RE.test(String(body.id || ""))) return json({ error: "Invalid email id." }, 400);
    const now = Date.now();
    let sentAt = Number(body.sentAt);
    if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > 7 * 24 * 3600 * 1000) sentAt = now;
    const recipients = String(body.recipients ?? "").slice(0, 1000);
    const subject = String(body.subject ?? "").slice(0, 300);
    const source = ["gmail", "hostinger"].includes(body.source) ? body.source : null;
    await db
      .prepare(
        `INSERT INTO emails (id, recipients, subject, sent_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET recipients = excluded.recipients, subject = excluded.subject,
           sent_at = excluded.sent_at, hidden = 0, source = COALESCE(excluded.source, emails.source)`,
      )
      .bind(body.id, recipients, subject, sentAt, now, source)
      .run();
    return json({ ok: true, id: body.id });
  }

  if (pathname === "/api/selfview" && method === "POST") {
    const body = await request.json().catch(() => null);
    const ids = (body && Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => ID_RE.test(x)).slice(0, 20);
    const now = Date.now();
    if (ids.length) {
      await db.batch(
        ids.flatMap((id) => [
          db.prepare("INSERT INTO selfviews (email_id, at) VALUES (?, ?)").bind(id, now),
          db.prepare("UPDATE opens SET self = 1 WHERE email_id = ? AND opened_at > ?").bind(id, now - SELF_WINDOW_MS),
        ]),
      );
      await db.prepare("DELETE FROM selfviews WHERE at < ?").bind(now - 24 * 3600 * 1000).run();
    }
    return json({ ok: true, count: ids.length });
  }

  if (pathname === "/api/replies" && method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || !ID_RE.test(String(body.emailId || ""))) return json({ error: "Invalid email id." }, 400);
    const now = Date.now();
    let at = Number(body.at);
    if (!Number.isFinite(at) || at > now + 60000 || at < now - 60 * 24 * 3600 * 1000) at = now;
    const auto = body.auto ? 1 : 0;
    // Set the first reply; a real reply also replaces an earlier out-of-office one.
    const r = await db
      .prepare(
        `UPDATE emails SET reply_at = ?, reply_from = ?, reply_auto = ?
         WHERE id = ? AND (reply_at IS NULL OR (reply_auto = 1 AND ? = 0))`,
      )
      .bind(at, String(body.from ?? "").slice(0, 200), auto, body.emailId, auto)
      .run();
    return json({ ok: true, new: !!(r.meta && r.meta.changes) });
  }

  if (pathname === "/api/emails" && method === "GET") {
    const limit = clamp(parseInt(url.searchParams.get("limit") || "200", 10), 1, 1000);
    const { results: emails } = await db
      .prepare("SELECT id, recipients, subject, sent_at, reply_at, reply_from, reply_auto, source FROM emails WHERE hidden = 0 ORDER BY sent_at DESC LIMIT ?")
      .bind(limit)
      .all();
    const { results: opens } = await db
      .prepare(
        `SELECT email_id, opened_at, client, country, city, ua, self FROM opens
         WHERE email_id IN (SELECT id FROM emails WHERE hidden = 0 ORDER BY sent_at DESC LIMIT ?)`,
      )
      .bind(limit)
      .all();
    const byEmail = groupBy(opens, "email_id");
    return json({ emails: emails.map((e) => summarize(e, byEmail.get(e.id) || [])) });
  }

  const one = pathname.match(/^\/api\/emails\/([A-Za-z0-9_-]{12,64})$/);
  if (one && method === "GET") {
    const e = await db
      .prepare("SELECT id, recipients, subject, sent_at, reply_at, reply_from, reply_auto, source FROM emails WHERE id = ? AND hidden = 0")
      .bind(one[1])
      .first();
    if (!e) return json({ error: "Not found" }, 404);
    const { results: opens } = await db
      .prepare("SELECT id, opened_at, client, country, city, ua, self FROM opens WHERE email_id = ? ORDER BY opened_at DESC")
      .bind(one[1])
      .all();
    return json({
      email: summarize(e, opens),
      opens: opens.map((o) => ({
        at: o.opened_at,
        client: o.client,
        place: place(o),
        auto: isAuto(o, e.sent_at),
        self: !!o.self,
        ua: o.ua,
      })),
    });
  }

  if (one && method === "DELETE") {
    if (url.searchParams.get("soft") === "1") {
      await db.prepare("UPDATE emails SET hidden = 1 WHERE id = ?").bind(one[1]).run();
      return json({ ok: true, hidden: true });
    }
    await db.batch([
      db.prepare("DELETE FROM opens WHERE email_id = ?").bind(one[1]),
      db.prepare("DELETE FROM emails WHERE id = ?").bind(one[1]),
    ]);
    return json({ ok: true });
  }

  if (pathname === "/api/events" && method === "GET") {
    const after = url.searchParams.get("after");
    if (after === null || after === "") {
      // First call: just tell the extension where "now" is, so it doesn't notify about old opens.
      const row = await db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM opens").first();
      return json({ events: [], cursor: row.m });
    }
    const afterId = parseInt(after, 10) || 0;
    const { results: rows } = await db
      .prepare(
        `SELECT o.id, o.email_id, o.opened_at, o.client, o.country, o.city, o.ua, o.self, e.subject, e.recipients, e.sent_at
         FROM opens o JOIN emails e ON e.id = o.email_id AND e.hidden = 0
         WHERE o.id > ? ORDER BY o.id ASC LIMIT 50`,
      )
      .bind(afterId)
      .all();
    const cursor = rows.length ? rows[rows.length - 1].id : afterId;
    const real = rows.filter((r) => !isAuto(r, r.sent_at));
    let recent = [];
    const ids = [...new Set(real.map((r) => r.email_id))];
    if (ids.length) {
      const marks = ids.map(() => "?").join(",");
      ({ results: recent } = await db
        .prepare(`SELECT o.email_id, o.opened_at, o.ua, o.self, e.sent_at FROM opens o JOIN emails e ON e.id = o.email_id
                  WHERE o.opened_at > ? AND o.email_id IN (${marks})`)
        .bind(Date.now() - 2 * HOT_WINDOW_MS, ...ids)
        .all());
    }
    const events = real.map((r) => {
      const opens24h = recent.filter(
        (x) =>
          x.email_id === r.email_id &&
          x.opened_at <= r.opened_at &&
          x.opened_at > r.opened_at - HOT_WINDOW_MS &&
          !isAuto(x, x.sent_at),
      ).length;
      return {
        openId: r.id,
        emailId: r.email_id,
        at: r.opened_at,
        subject: r.subject,
        recipients: r.recipients,
        client: r.client,
        place: place(r),
        opens24h,
        hot: opens24h >= HOT_OPENS,
      };
    });
    return json({ events, cursor });
  }

  return json({ error: "Not found" }, 404);
}

/* ---------------- helpers ---------------- */

function isAuto(o, sentAt) {
  if (o.self) return true;
  if (BOT_UA.test(o.ua || "")) return true;
  if (sentAt != null && o.opened_at - sentAt < AUTO_WINDOW_MS) return true;
  return false;
}

function summarize(e, opens) {
  const real = opens.filter((o) => !isAuto(o, e.sent_at)).sort((a, b) => a.opened_at - b.opened_at);
  const last = real[real.length - 1];
  let hot = false;
  for (let i = HOT_OPENS - 1; i < real.length; i++) {
    if (real[i].opened_at - real[i - HOT_OPENS + 1].opened_at <= HOT_WINDOW_MS) {
      hot = true;
      break;
    }
  }
  return {
    id: e.id,
    recipients: e.recipients,
    subject: e.subject,
    sentAt: e.sent_at,
    opens: real.length,
    autoOpens: opens.length - real.length,
    lastOpenAt: last ? last.opened_at : null,
    lastOpenPlace: last ? place(last) : null,
    lastClient: last ? last.client : null,
    hot,
    replyAt: e.reply_at || null,
    replyFrom: e.reply_from || null,
    replyAuto: !!e.reply_auto,
    source: e.source || "hostinger", // emails from before this existed were all sent from Hostinger
  };
}

function place(o) {
  return [o.city, o.country].filter(Boolean).join(", ") || null;
}

function clientFromUA(ua) {
  if (!ua) return "Unknown";
  if (/GoogleImageProxy/i.test(ua)) return "Gmail";
  if (/YahooMailProxy/i.test(ua)) return "Yahoo Mail";
  if (ua.trim() === "Mozilla/5.0") return "Apple Mail (privacy proxy)";
  if (/Outlook|Microsoft Office|MSOffice|ms-office/i.test(ua)) return "Outlook";
  if (/Thunderbird/i.test(ua)) return "Thunderbird";
  if (/iPhone|iPad/i.test(ua)) return "iPhone / iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Linux/i.test(ua)) return "Linux";
  return "Other";
}

let schemaReady = null;
function ensureSchema(db) {
  if (!db) throw new Error("D1 database binding 'DB' is missing - check wrangler.toml.");
  if (!schemaReady) {
    schemaReady = db
      .batch([
        db.prepare(
          `CREATE TABLE IF NOT EXISTS emails (
             id TEXT PRIMARY KEY,
             recipients TEXT NOT NULL DEFAULT '',
             subject TEXT NOT NULL DEFAULT '',
             sent_at INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             hidden INTEGER NOT NULL DEFAULT 0,
             reply_at INTEGER, reply_from TEXT, reply_auto INTEGER NOT NULL DEFAULT 0, source TEXT)`,
        ),
        db.prepare(
          `CREATE TABLE IF NOT EXISTS opens (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             email_id TEXT NOT NULL,
             opened_at INTEGER NOT NULL,
             client TEXT, country TEXT, city TEXT, ua TEXT, fp TEXT, self INTEGER NOT NULL DEFAULT 0)`,
        ),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_opens_email ON opens (email_id, opened_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_emails_sent ON emails (sent_at)"),
        db.prepare("CREATE TABLE IF NOT EXISTS selfviews (email_id TEXT NOT NULL, at INTEGER NOT NULL)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_selfviews ON selfviews (email_id, at)"),
      ])
      .then(async () => {
        // Databases made by an older version: add the reply columns (errors mean they exist already).
        for (const col of ["reply_at INTEGER", "reply_from TEXT", "reply_auto INTEGER NOT NULL DEFAULT 0", "source TEXT"]) {
          await db.prepare(`ALTER TABLE emails ADD COLUMN ${col}`).run().catch(() => {});
        }
        await db.prepare("ALTER TABLE opens ADD COLUMN self INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
      })
      .catch((e) => {
        schemaReady = null;
        throw e;
      });
  }
  return schemaReady;
}

async function authorized(request, env) {
  const h = request.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const a = new TextEncoder().encode(token);
  const b = new TextEncoder().encode(String(env.API_KEY));
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

function clamp(n, lo, hi) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });
}

function text(s, status = 200) {
  return new Response(s, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
}
