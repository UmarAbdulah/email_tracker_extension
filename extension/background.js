// FloeAI Mail Tracker - background service worker
// - registers sent emails with your server (with a retry queue if offline)
// - checks for new opens every minute and shows desktop notifications + a badge
import { api, getSettings, isConfigured } from "./api.js";

const POLL_ALARM = "floeai-poll";

// Defaults are merged in on every read (getSettings), so nothing is written here:
// writing them could overwrite settings saved a moment earlier.
chrome.runtime.onInstalled.addListener(async (details) => {
  await ensureAlarm();
  if (details.reason === "install" && !isConfigured(await getSettings())) chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(ensureAlarm);

async function ensureAlarm() {
  if (!(await chrome.alarms.get(POLL_ALARM))) await chrome.alarms.create(POLL_ALARM, { periodInMinutes: 1 });
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === POLL_ALARM) tick().catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // keep the channel open for the async answer
});

async function handle(msg) {
  switch (msg && msg.type) {
    case "register":
      return register(msg.email);
    case "unregister":
      return unregister(msg.id);
    case "replyTargets":
      return replyTargets();
    case "reply":
      return markReply(msg.reply);
    case "selfview":
      try {
        await api("/api/selfview", { method: "POST", body: { ids: msg.ids || [] } });
      } catch (_) {
        /* ignore */
      }
      return { ok: true };
    case "tick":
      await tick();
      return { ok: true };
    default:
      return { ok: false, error: "Unknown message" };
  }
}

async function register(email) {
  try {
    await api("/api/emails", { method: "POST", body: email });
    return { ok: true };
  } catch (e) {
    await queueAdd(email); // try again on the next minute tick
    return { ok: false, queued: true, error: String(e.message || e) };
  }
}

async function unregister(id) {
  await queueRemove(id);
  try {
    await api("/api/emails/" + encodeURIComponent(id) + "?soft=1", { method: "DELETE" });
  } catch (_) {
    /* ignore */
  }
  return { ok: true };
}

/* ---------- replies (found by the content script in your Hostinger inbox) ---------- */

let targetsCache = null;
let targetsAt = 0;
async function replyTargets() {
  if (targetsCache && Date.now() - targetsAt < 3 * 60 * 1000) return { ok: true, emails: targetsCache };
  const s = await getSettings();
  if (!isConfigured(s)) return { ok: false, emails: [] };
  const res = await api("/api/emails?limit=500", { settings: s });
  targetsCache = res.emails.map((e) => ({
    id: e.id,
    subject: e.subject,
    recipients: e.recipients,
    sentAt: e.sentAt,
    replyAt: e.replyAt,
    replyAuto: e.replyAuto,
  }));
  targetsAt = Date.now();
  return { ok: true, emails: targetsCache };
}

async function markReply(r) {
  const s = await getSettings();
  const res = await api("/api/replies", { method: "POST", body: r, settings: s });
  targetsCache = null; // refresh next time
  if (res.new && !r.auto) {
    const { unseen = 0 } = await chrome.storage.local.get("unseen");
    await chrome.storage.local.set({ unseen: unseen + 1 });
    await setBadge(unseen + 1);
    if (s.notify !== false) {
      chrome.notifications.create("reply-" + r.emailId + "-" + Date.now(), {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "↩️ " + (r.from || "Someone") + " replied",
        message: r.subject || "",
        priority: 2,
      });
    }
  }
  return { ok: true, new: !!res.new };
}

/* ---------- retry queue (emails that couldn't be registered yet) ---------- */

async function queueGet() {
  return (await chrome.storage.local.get("pending")).pending || [];
}
async function queueAdd(email) {
  const q = await queueGet();
  const i = q.findIndex((x) => x.id === email.id);
  if (i >= 0) q[i] = email;
  else q.push(email);
  await chrome.storage.local.set({ pending: q.slice(-200) });
}
async function queueRemove(id) {
  const q = await queueGet();
  await chrome.storage.local.set({ pending: q.filter((x) => x.id !== id) });
}
async function flushQueue() {
  const q = await queueGet();
  if (!q.length) return;
  const left = [];
  for (const email of q) {
    try {
      await api("/api/emails", { method: "POST", body: email });
    } catch (_) {
      left.push(email);
    }
  }
  await chrome.storage.local.set({ pending: left });
}

/* ---------- new opens -> notifications ---------- */

async function pollEvents() {
  const s = await getSettings();
  if (!isConfigured(s)) return;
  const { cursor } = await chrome.storage.local.get("cursor");
  const first = cursor === undefined || cursor === null;
  const res = await api("/api/events" + (first ? "" : "?after=" + encodeURIComponent(cursor)), { settings: s });
  await chrome.storage.local.set({ cursor: res.cursor });
  if (first || !res.events || !res.events.length) return;

  const { unseen = 0 } = await chrome.storage.local.get("unseen");
  const total = unseen + res.events.length;
  await chrome.storage.local.set({ unseen: total });
  await setBadge(total);
  if (s.notify !== false) for (const ev of res.events.slice(-5)) notify(ev);
}

function notify(ev) {
  const where = [ev.place, ev.client].filter(Boolean).join(" · ");
  const opts = {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: ev.hot ? `🔥 Opened ${ev.opens24h} times in 24h` : "📬 Your email was opened",
    message: `${ev.subject || "(no subject)"}\nTo: ${ev.recipients || "unknown"}`,
    priority: ev.hot ? 2 : 0,
  };
  if (where) opts.contextMessage = where;
  chrome.notifications.create("open-" + ev.openId, opts);
}

chrome.notifications.onClicked.addListener((id) => {
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
  chrome.notifications.clear(id);
});

async function setBadge(n) {
  await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  await chrome.action.setBadgeText({ text: n > 0 ? String(Math.min(n, 99)) : "" });
}

async function tick() {
  try {
    await flushQueue();
  } catch (_) {
    /* ignore */
  }
  try {
    await pollEvents();
  } catch (_) {
    /* ignore - will retry next minute */
  }
}

self.floeaiTick = tick; // handy for testing from the service worker console
