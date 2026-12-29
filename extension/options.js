import { api, getSettings, setSettings } from "./api.js";

const $ = (id) => document.getElementById(id);

async function init() {
  const s = await getSettings();
  $("serverUrl").value = s.serverUrl || "";
  $("apiKey").value = s.apiKey || "";
  $("myEmails").value = (s.myEmails || []).join("\n");
  $("enabled").checked = s.enabled !== false;
  $("notify").checked = s.notify !== false;
  $("save").onclick = save;
  $("test").onclick = test;
}

function readForm() {
  let url = $("serverUrl").value.trim().replace(/\/+$/, "");
  if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
  return {
    serverUrl: url,
    apiKey: $("apiKey").value.trim(),
    myEmails: $("myEmails")
      .value.split(/[\s,;]+/)
      .map((x) => x.trim().toLowerCase())
      .filter((x) => x.includes("@")),
    enabled: $("enabled").checked,
    notify: $("notify").checked,
  };
}

function show(text, kind) {
  $("msg").className = "note " + (kind || "");
  $("msg").textContent = text;
}

async function save() {
  const next = readForm();
  const prev = await getSettings();
  if (next.serverUrl && !/^https:\/\//i.test(next.serverUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(next.serverUrl)) {
    return show("The server URL must start with https://", "err");
  }
  const patch = { ...next };
  if (prev.serverUrl !== next.serverUrl) {
    patch.cursor = null; // new server: start notifications fresh
    patch.pending = [];
  }
  await setSettings(patch);
  $("serverUrl").value = next.serverUrl;
  show("Saved. Reload any open Hostinger Mail tab.", "ok");
}

async function test() {
  const next = readForm();
  if (!next.serverUrl || !next.apiKey) return show("Add the server URL and API key first.", "err");
  show("Testing…");
  try {
    await api("/api/ping", { settings: next });
    show("Connected ✓ Your tracking server is working. Click Save if you haven't yet.", "ok");
  } catch (e) {
    show(e.message, "err");
  }
}

init();
