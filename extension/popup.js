import { api, getSettings, setSettings, isConfigured, statusOf, timeAgo, escapeHtml, stats, newId, pixelUrl, pixelHtml, sourceTag } from "./api.js";

const $ = (id) => document.getElementById(id);

async function init() {
  await chrome.storage.local.set({ unseen: 0 });
  chrome.action.setBadgeText({ text: "" });

  const s = await getSettings();
  $("enabled").checked = s.enabled !== false;
  $("enabled").addEventListener("change", async (e) => {
    await setSettings({ enabled: e.target.checked });
    $("sub").textContent = e.target.checked ? "Auto-tracking is on" : "Auto-tracking is off";
  });
  $("sub").textContent = s.enabled !== false ? "Auto-tracking is on" : "Auto-tracking is off";

  $("dash").onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
  $("settings").onclick = () => chrome.runtime.openOptionsPage();
  $("open-settings").onclick = () => chrome.runtime.openOptionsPage();
  $("refresh").onclick = load;
  $("m-copy").onclick = manualCopy;

  if (!isConfigured(s)) {
    $("setup").classList.remove("hidden");
    return;
  }
  $("main").classList.remove("hidden");
  load();
}

async function load() {
  $("msg").textContent = "";
  try {
    const { emails } = await api("/api/emails?limit=200");
    const st = stats(emails);
    $("s-tracked").textContent = st.tracked;
    $("s-opened").textContent = st.opened;
    $("s-rate").textContent = st.rate + "%";
    const recent = emails.slice(0, 8);
    $("list").innerHTML = recent.length
      ? recent
          .map((e) => {
            const st = statusOf(e);
            const when = e.lastOpenAt ? "opened " + timeAgo(e.lastOpenAt) : "sent " + timeAgo(e.sentAt);
            return `<li>
              <div class="subj" title="${escapeHtml(e.subject)}">${escapeHtml(e.subject || "(no subject)")}${sourceTag(e)}</div>
              <div><span class="chip ${st.key}">${escapeHtml(st.label)}</span></div>
              <div class="to" title="${escapeHtml(e.recipients)}">${escapeHtml(e.recipients)}</div>
              <div class="when">${escapeHtml(when)}</div>
            </li>`;
          })
          .join("")
      : `<li><span class="empty">No tracked emails yet. Send one from Hostinger Mail.</span></li>`;
  } catch (e) {
    $("list").innerHTML = `<li><span class="empty">Couldn't load your emails.</span></li>`;
    $("msg").className = "note err";
    $("msg").textContent = e.message;
  }
}

async function manualCopy() {
  const out = $("m-msg");
  out.className = "note";
  const to = $("m-to").value.trim();
  const subject = $("m-subject").value.trim();
  if (!to) {
    out.className = "note err";
    out.textContent = "Add the recipient first.";
    return;
  }
  try {
    const s = await getSettings();
    const id = newId();
    const url = pixelUrl(s, id);
    const html = pixelHtml(url);
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([url], { type: "text/plain" }),
      }),
    ]);
    await chrome.runtime.sendMessage({ type: "register", email: { id, recipients: to, subject: subject || "(no subject)", sentAt: Date.now() } });
    out.className = "note ok";
    out.textContent = "Copied. Click at the end of your email body, press Ctrl+V (Cmd+V on Mac), then send.";
  } catch (e) {
    out.className = "note err";
    out.textContent = "Couldn't copy: " + e.message;
  }
}

init();
