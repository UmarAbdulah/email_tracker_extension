import { api, getSettings, isConfigured, statusOf, timeAgo, fmtDateTime, escapeHtml, stats, toCSV } from "./api.js";

const $ = (id) => document.getElementById(id);
let emails = [];
let filter = "all";
let open = null; // id of the expanded row
let account = "hostinger"; // "hostinger" (business) or "gmail" (personal)

async function init() {
  $("refresh").onclick = load;
  $("settings").onclick = () => chrome.runtime.openOptionsPage();
  $("export").onclick = exportCsv;
  $("q").addEventListener("input", render);
  try {
    account = localStorage.getItem("floeai-acct") === "gmail" ? "gmail" : "hostinger";
  } catch (_) {
    /* ignore */
  }
  $("acct").addEventListener("click", (e) => {
    const t = e.target.closest(".acct-tab");
    if (!t) return;
    account = t.dataset.a;
    open = null;
    try {
      localStorage.setItem("floeai-acct", account);
    } catch (_) {
      /* ignore */
    }
    render();
  });
  $("tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab");
    if (!t) return;
    filter = t.dataset.f;
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    render();
  });
  $("rows").addEventListener("click", onRowClick);

  await chrome.storage.local.set({ unseen: 0 });
  chrome.action.setBadgeText({ text: "" });

  const s = await getSettings();
  if (!isConfigured(s)) {
    banner("Finish setup first: open Settings and add your server URL and API key.", false);
    $("rows").innerHTML = "";
    return;
  }
  await load();
  // Refresh every minute, but only while this tab is on screen (keeps you far inside Cloudflare's free limits).
  let lastLoad = Date.now();
  const refresh = () => {
    if (document.visibilityState !== "visible" || Date.now() - lastLoad < 55 * 1000) return;
    lastLoad = Date.now();
    load();
  };
  setInterval(refresh, 60 * 1000);
  document.addEventListener("visibilitychange", refresh);
}

function banner(msg, isErr) {
  const b = $("banner");
  if (!msg) return b.classList.add("hidden");
  b.textContent = msg;
  b.className = "banner" + (isErr ? " err" : "");
}

async function load() {
  try {
    const res = await api("/api/emails?limit=1000");
    emails = res.emails;
    banner("");
    $("updated").textContent = "Updated " + new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    render();
  } catch (e) {
    banner(e.message, true);
  }
}

// Emails of the chosen tab: Hostinger (business) or Gmail (personal). The cards follow this too.
const acctOf = (e) => (e.source === "gmail" ? "gmail" : "hostinger");
function inAccount() {
  return emails.filter((e) => acctOf(e) === account);
}

function visible() {
  const q = $("q").value.trim().toLowerCase();
  return inAccount().filter((e) => {
    if (filter === "hot" && !e.hot) return false;
    if (filter === "opened" && !(e.opens > 0)) return false;
    if (filter === "none" && e.opens > 0) return false;
    if (filter === "replied" && !e.replyAt) return false;
    if (q && !(`${e.subject} ${e.recipients}`.toLowerCase().includes(q))) return false;
    return true;
  });
}

function render() {
  document.querySelectorAll(".acct-tab").forEach((x) => x.classList.toggle("active", x.dataset.a === account));
  $("a-hostinger").textContent = emails.filter((e) => acctOf(e) === "hostinger").length;
  $("a-gmail").textContent = emails.filter((e) => acctOf(e) === "gmail").length;
  const pool = inAccount();
  const st = stats(pool);
  $("c-tracked").textContent = st.tracked;
  $("c-opened").textContent = st.opened;
  $("c-opens").textContent = st.totalOpens;
  $("c-rate").textContent = st.rate + " %";
  $("n-all").textContent = st.tracked;
  $("n-hot").textContent = st.hot;
  $("n-opened").textContent = st.opened;
  $("n-none").textContent = st.tracked - st.opened;
  $("c-replied").textContent = st.replied;
  $("n-replied").textContent = pool.filter((e) => e.replyAt).length;

  const list = visible();
  if (!list.length) {
    $("rows").innerHTML = `<tr><td colspan="5" class="muted">${pool.length ? "Nothing matches this filter." : (account === "gmail" ? "No tracked Gmail emails yet." : "No tracked Hostinger emails yet.")}</td></tr>`;
    return;
  }
  $("rows").innerHTML = list
    .map((e) => {
      const s = statusOf(e);
      const last = e.lastOpenAt
        ? `<span title="${escapeHtml(fmtDateTime(e.lastOpenAt))}">${escapeHtml(timeAgo(e.lastOpenAt))}</span>${
            e.lastOpenPlace || e.lastClient ? `<div class="to">${escapeHtml([e.lastOpenPlace, e.lastClient].filter(Boolean).join(" · "))}</div>` : ""
          }`
        : `<span class="muted">Not opened yet</span>`;
      const row = `<tr class="item" data-id="${escapeHtml(e.id)}">
        <td><div class="subj">${escapeHtml(e.subject || "(no subject)")}${e.replyAuto ? '<span class="tag" title="' + escapeHtml("Automatic reply" + (e.replyFrom ? " from " + e.replyFrom : "") + ", " + fmtDateTime(e.replyAt)) + '">Auto-reply</span>' : ""}</div><div class="to">${escapeHtml(e.recipients)}${e.replyAt && !e.replyAuto ? " · replied " + escapeHtml(timeAgo(e.replyAt)) + (e.replyFrom ? " by " + escapeHtml(e.replyFrom) : "") : ""}</div></td>
        <td><span class="chip ${s.key}">${escapeHtml(s.label)}</span></td>
        <td>${escapeHtml(fmtDateTime(e.sentAt))}</td>
        <td>${last}</td>
        <td class="num">${e.opens}</td>
      </tr>`;
      const detail = open === e.id ? `<tr class="detail" data-for="${escapeHtml(e.id)}"><td colspan="5"><div class="muted">Loading opens…</div></td></tr>` : "";
      return row + detail;
    })
    .join("");
  if (open && list.some((e) => e.id === open)) loadDetail(open);
}

function onRowClick(e) {
  const del = e.target.closest("[data-delete]");
  if (del) return deleteEmail(del.dataset.delete);
  const tr = e.target.closest("tr.item");
  if (!tr) return;
  open = open === tr.dataset.id ? null : tr.dataset.id;
  render();
}

async function loadDetail(id) {
  const cell = document.querySelector(`tr.detail[data-for="${CSS.escape(id)}"] td`);
  if (!cell) return;
  try {
    const { opens } = await api("/api/emails/" + encodeURIComponent(id));
    const items = opens.length
      ? opens
          .map(
            (o) => `<li class="${o.auto ? "auto" : ""}"><span class="t">${escapeHtml(fmtDateTime(o.at))}</span>
              <span>${escapeHtml([o.place, o.client].filter(Boolean).join(" · ") || "Unknown device")}</span>
              ${o.auto ? '<span class="small">(' + (o.self ? "your own view" : "automatic scan") + ' – not counted)</span>' : ""}</li>`,
          )
          .join("")
      : `<li class="muted">No opens yet.</li>`;
    cell.innerHTML = `<ul class="opens">${items}</ul>
      <div style="margin-top:12px"><button class="btn danger" data-delete="${escapeHtml(id)}">Delete this email</button></div>`;
  } catch (err) {
    cell.innerHTML = `<span class="muted">${escapeHtml(err.message)}</span>`;
  }
}

async function deleteEmail(id) {
  if (!confirm("Delete this email and its open history from your tracker?")) return;
  try {
    await api("/api/emails/" + encodeURIComponent(id), { method: "DELETE" });
    emails = emails.filter((e) => e.id !== id);
    open = null;
    render();
  } catch (err) {
    banner(err.message, true);
  }
}

function exportCsv() {
  const blob = new Blob(["\ufeff" + toCSV(visible())], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `tracked-emails-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

init();
