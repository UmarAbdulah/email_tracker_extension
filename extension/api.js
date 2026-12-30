// Shared helpers for the background worker, popup, dashboard and settings pages.

export const DEFAULTS = {
  enabled: true, // auto-track emails sent from Hostinger Mail
  notify: true, // desktop notification when an email is opened
  serverUrl: "", // e.g. https://floeai-mail-tracker.yourname.workers.dev
  apiKey: "",
  myEmails: ["hello@floeai.dev"], // your own addresses, never counted as recipients
};

export async function getSettings() {
  const s = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...s };
}

export function setSettings(patch) {
  return chrome.storage.local.set(patch);
}

export function baseUrl(s) {
  return String(s.serverUrl || "").trim().replace(/\/+$/, "");
}

export function isConfigured(s) {
  return !!baseUrl(s) && !!String(s.apiKey || "").trim();
}

export async function api(path, { method = "GET", body, settings } = {}) {
  const s = settings || (await getSettings());
  if (!isConfigured(s)) throw new Error("Not set up yet - add your server URL and API key in Settings.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(baseUrl(s) + path, {
      method,
      headers: {
        Authorization: "Bearer " + String(s.apiKey).trim(),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Server error (HTTP ${res.status})`);
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The server took too long to answer.");
    if (e instanceof TypeError) throw new Error("Can't reach the server - check the server URL.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function pixelUrl(s, id) {
  return `${baseUrl(s)}/p/flt-px-${id}.gif`;
}

export function pixelHtml(url) {
  const safe = String(url).replace(/"/g, "%22");
  return `<img src="${safe}" width="1" height="1" alt="" border="0" style="width:1px;height:1px;border:0;">`;
}

export function sourceTag(e) {
  return e.source === "gmail"
    ? '<span class="tag src gmail" title="Sent from Gmail (personal)">Gmail</span>'
    : '<span class="tag src biz" title="Sent from Hostinger (business)">Hostinger</span>';
}

export function statusOf(e) {
  if (e.replyAt && !e.replyAuto) return { key: "replied", label: "Replied ✓" };
  if (e.hot) return { key: "hot", label: `🔥 ${e.opens} opens` };
  if (e.opens > 0) return { key: "opened", label: e.opens === 1 ? "Opened once" : `Opened ${e.opens} times` };
  return { key: "none", label: "Not opened yet" };
}

export function timeAgo(ms) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} day${d === 1 ? "" : "s"} ago`;
  return fmtDate(ms);
}

export function fmtDate(ms) {
  return ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
}

export function fmtDateTime(ms) {
  return ms
    ? new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })
    : "";
}

export function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function stats(emails) {
  const tracked = emails.length;
  const opened = emails.filter((e) => e.opens > 0).length;
  const totalOpens = emails.reduce((n, e) => n + e.opens, 0);
  const hot = emails.filter((e) => e.hot).length;
  const rate = tracked ? Math.round((opened / tracked) * 100) : 0;
  const replied = emails.filter((e) => e.replyAt && !e.replyAuto).length;
  return { tracked, opened, totalOpens, hot, rate, replied };
}

export function toCSV(emails) {
  const head = ["Account", "Subject", "Recipients", "Sent", "Status", "Opens", "Last open", "Last open place", "Last open device", "Reply", "Reply date"];
  const rows = emails.map((e) => [
    e.source === "gmail" ? "Gmail (personal)" : "Hostinger (business)",
    e.subject,
    e.recipients,
    fmtDateTime(e.sentAt),
    statusOf(e).label.replace("🔥 ", "Hot - "),
    e.opens,
    fmtDateTime(e.lastOpenAt),
    e.lastOpenPlace || "",
    e.lastClient || "",
    e.replyAt ? (e.replyAuto ? "Auto-reply" : "Replied") + (e.replyFrom ? " - " + e.replyFrom : "") : "",
    fmtDateTime(e.replyAt),
  ]);
  return [head, ...rows].map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
}
