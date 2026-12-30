/*
 * FloeAI Mail Tracker - runs inside Hostinger Mail (mail.hostinger.com).
 *
 * When you click Send (or press Ctrl/Cmd+Enter in the message body) it:
 *   1. pauses the send for a moment,
 *   2. adds an invisible 1x1 tracking image to the end of the message,
 *   3. registers the email (recipients + subject) with your tracking server,
 *   4. lets the send continue.
 * If anything goes wrong, the email is still sent - just without tracking.
 * Alt + click on Send = send this one email without tracking.
 */
(() => {
  "use strict";
  if (window.top !== window) return; // same-origin iframes are handled from the top page
  if (window.__floeaiMailTracker) return;
  window.__floeaiMailTracker = true;

  const TOKEN = "flt-px-";
  const PX_RE = /flt-px-([A-Za-z0-9_-]{12,64})/;
  const IS_GMAIL = location.hostname === "mail.google.com";
  const DEFAULTS = { enabled: true, serverUrl: "", apiKey: "", myEmails: ["hello@floeai.dev"], unsentCheckMs: 0 };
  const EMAIL_RE = /[A-Z0-9._%+'-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
  const SEND_WORD = /(^|[^a-z])send([^a-z]|$)|send(btn|button|email|mail|message)/i;
  const NOT_SEND = /(schedul|later|option|more|menu|dropdown|arrow|feedback|invite|code|resend|verif|receipt|test)/i;
  const SUBJECT_SEL = [
    'input[name*="subject" i]',
    'input[placeholder*="subject" i]',
    'input[aria-label*="subject" i]',
    'input[id*="subject" i]',
    'input[data-testid*="subject" i]',
    '[data-testid*="subject" i] input',
    'textarea[placeholder*="subject" i]',
  ].join(",");
  // Editors that keep the text in their own model and ignore outside DOM changes.
  // For these the pixel goes in through a paste, never by editing the DOM directly.
  const VERSION = "1.3.0";
  const MODEL_ONLY = '[data-slate-editor], .public-DraftEditor-content, [data-contents="true"]';

  let settings = { ...DEFAULTS };
  let busy = false;
  let replaying = false;
  let lastEditor = null;
  let warnedSetup = false;
  const hooked = new WeakSet();
  const sessionIds = new Set(); // pixels added on this page (not old ones from quoted emails)
  const lastSendAt = new Map();

  /* ---------------- settings ---------------- */

  function loadSettings() {
    try {
      chrome.storage.local.get(Object.keys(DEFAULTS), (s) => {
        settings = { ...DEFAULTS, ...(s || {}) };
      });
    } catch (_) {
      /* extension was reloaded */
    }
  }
  loadSettings();
  try {
    chrome.storage.onChanged.addListener((_c, area) => {
      if (area === "local") loadSettings();
    });
  } catch (_) {
    /* ignore */
  }

  function extAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }
  function configured() {
    return !!String(settings.serverUrl || "").trim() && !!String(settings.apiKey || "").trim();
  }
  function ready() {
    return extAlive() && settings.enabled !== false && configured();
  }
  function maybeWarnSetup() {
    if (warnedSetup || !extAlive() || settings.enabled === false || configured()) return;
    warnedSetup = true;
    toast("Tracking is off until you add your server URL and API key in the extension's Settings.", "warn");
  }

  /* ---------------- hook the page + same-origin iframes ---------------- */

  function frameDoc(fr) {
    try {
      return fr.contentDocument;
    } catch (_) {
      return null;
    }
  }
  function hookDoc(doc) {
    try {
      if (!doc || hooked.has(doc) || !doc.defaultView) return;
      hooked.add(doc);
      doc.defaultView.addEventListener("click", onClick, true);
      if (IS_GMAIL) {
        // Gmail fires Send on mouse press, before the click arrives - catch it there.
        doc.defaultView.addEventListener("pointerdown", onPress, true);
        doc.defaultView.addEventListener("mousedown", onPress, true);
        doc.defaultView.addEventListener("pointerup", onRelease, true);
        doc.defaultView.addEventListener("mouseup", onRelease, true);
      }
      doc.defaultView.addEventListener("keydown", onKeyDown, true);
      doc.addEventListener("focusin", onFocusIn, true);
    } catch (_) {
      /* ignore */
    }
  }
  function scanFrames() {
    document.querySelectorAll("iframe").forEach((fr) => {
      const d = frameDoc(fr);
      if (d) hookDoc(d);
    });
  }
  hookDoc(document);
  scanFrames();
  setInterval(scanFrames, 1500);

  /* ---------------- replies: watch the Hostinger inbox list ---------------- */
  // Inbox rows show the sender's name and the subject (no address), so replies are matched by subject:
  // "Re: <tracked subject>" or "Out of Office Re: <tracked subject>".
  const REPLY_MARK = /^\s*(re|aw|sv|antw|odp|rif)\s*(\[\d+\])?\s*:/i;
  const AUTO_MARK = /^\s*(out of office|automatic reply|auto(matic)?[\s-]?reply|autoreply|abwesenheit\w*|vacation|away)\b/i;
  function baseSubject(subj) {
    let x = String(subj || "").trim();
    for (let i = 0; i < 6; i++) {
      const y = x
        .replace(AUTO_MARK, "")
        .replace(/^\s*[:\-]\s*/, "")
        .replace(/^\s*(re|aw|sv|antw|odp|rif|fw|fwd|wg)\s*(\[\d+\])?\s*:\s*/i, "")
        .trim();
      if (y === x) break;
      x = y;
    }
    return x.toLowerCase().replace(/\s+/g, " ");
  }
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  function rowTime(text) {
    const t = String(text || "").trim();
    const now = new Date();
    let m = t.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
    if (m) {
      let h = +m[1] % 12;
      if (m[3] && /pm/i.test(m[3])) h += 12;
      if (!m[3]) h = +m[1];
      const d = new Date(now);
      d.setHours(h, +m[2], 0, 0);
      return Math.min(d.getTime(), now.getTime());
    }
    if (/^yesterday$/i.test(t)) return now.getTime() - 24 * 3600 * 1000;
    m = t.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?$/i) || null;
    if (m && MONTHS[m[1].toLowerCase()] !== undefined) {
      const year = m[3] ? +m[3] : now.getFullYear();
      let d = new Date(year, MONTHS[m[1].toLowerCase()], +m[2], 12);
      if (!m[3] && d.getTime() > now.getTime() + 24 * 3600 * 1000) d = new Date(year - 1, d.getMonth(), d.getDate(), 12);
      return d.getTime();
    }
    m = t.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})$/);
    if (m) {
      const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      return new Date(y, +m[1] - 1, +m[2], 12).getTime();
    }
    return now.getTime();
  }
  const seenRows = new Set();
  // Gmail rows show the people in the thread with their real addresses (span[email]); the subject is the thread's.
  function gmailRows() {
    const mine = (settings.myEmails || []).map((x) => String(x).toLowerCase());
    const out = [];
    for (const row of document.querySelectorAll("tr.zA")) {
      const people = [...row.querySelectorAll("span[email]")].map((x) => ({
        email: String(x.getAttribute("email") || "").toLowerCase(),
        name: x.getAttribute("name") || x.textContent.trim(),
      }));
      const others = people.filter((p) => p.email && !mine.includes(p.email));
      if (!others.length || others.length === people.length) continue; // need you AND them in the thread
      const subjEl = row.querySelector(".bog, [data-thread-id] span, .y6 span");
      const subject = subjEl ? subjEl.textContent.trim() : "";
      const dateEl = row.querySelector(".xW span[title], td.xW span, span[title][aria-label]");
      const title = dateEl ? dateEl.getAttribute("title") || "" : "";
      let at = Date.parse(title.replace(/\s+at\s+/i, " "));
      if (!Number.isFinite(at)) at = rowTime(dateEl && dateEl.textContent);
      const key = "g:" + (row.id || subject) + ":" + others.map((p) => p.email).join(",") + ":" + (title || (dateEl && dateEl.textContent));
      if (!subject || seenRows.has(key)) continue;
      out.push({ href: key, subject, auto: AUTO_MARK.test(subject), from: others[others.length - 1].name, at, emails: others.map((p) => p.email) });
    }
    return out;
  }

  // When YOU open one of your own tracked emails (e.g. in Gmail's Sent folder), Gmail's image proxy loads the
  // pixel for you. Tell the server, so those loads are not counted as the recipient opening it.
  const selfSeen = new Map();
  function scanSelfViews() {
    if (!ready()) return;
    const docs = [document];
    document.querySelectorAll("iframe").forEach((fr) => {
      try {
        if (fr.contentDocument) docs.push(fr.contentDocument);
      } catch (_) {
        /* cross-origin */
      }
    });
    const ids = [];
    const now = Date.now();
    for (const doc of docs) {
      if (doc.designMode === "on") continue;
      for (const img of doc.querySelectorAll('img[src*="flt-px-"]')) {
        if (img.closest("[contenteditable]")) continue; // a pixel you're composing, not viewing
        const m = String(img.getAttribute("src") || "").match(PX_RE);
        if (!m || sessionIds.has(m[1])) continue;
        if (now - (selfSeen.get(m[1]) || 0) < 60000) continue;
        selfSeen.set(m[1], now);
        ids.push(m[1]);
      }
    }
    if (ids.length) sendMsg({ type: "selfview", ids: ids.slice(0, 20) }, 5000);
  }
  setInterval(scanSelfViews, 1000);
  let scanning = false;
  async function scanInbox() {
    if (scanning || !ready()) return;
    const rows = [...document.querySelectorAll('[data-qa="message-list-email-row"], [data-qa="message-row"]')].filter(
      (r) => !r.parentElement || !r.parentElement.closest('[data-qa="message-list-email-row"]'),
    );
    const found = IS_GMAIL ? gmailRows() : [];
    for (const row of IS_GMAIL ? [] : rows) {
      const link = row.querySelector('a[href*="/mailboxes/"]');
      const href = link ? link.getAttribute("href") || "" : "";
      if (!/\/mailboxes\/INBOX\/\d+/i.test(href) || seenRows.has(href)) continue; // only the Inbox, not Sent etc.
      const subjEl = row.querySelector('[data-qa="message-subject"]');
      const subject = subjEl ? subjEl.textContent.trim() : "";
      const auto = AUTO_MARK.test(subject);
      if (!subject || !(REPLY_MARK.test(subject) || auto)) {
        seenRows.add(href);
        continue;
      }
      const fromEl = row.querySelector('[data-qa="message-row-sender"]');
      const dateEl = row.querySelector('[data-qa="message-row-date"]');
      found.push({ href, subject, auto, from: fromEl ? fromEl.textContent.trim() : "", at: rowTime(dateEl && dateEl.textContent) });
    }
    if (!found.length) return;
    scanning = true;
    try {
      const res = await sendMsg({ type: "replyTargets" }, 8000);
      if (!res || !res.ok) return;
      for (const f of found) {
        seenRows.add(f.href);
        const base = baseSubject(f.subject);
        if (!base) continue;
        const dayEnd = f.at + 24 * 3600 * 1000;
        const match = res.emails
          .filter(
            (e) =>
              baseSubject(e.subject) === base &&
              e.sentAt <= dayEnd &&
              (!f.emails || f.emails.some((x) => String(e.recipients || "").toLowerCase().includes(x))),
          )
          .sort((a, b) => b.sentAt - a.sentAt)[0];
        if (!match) continue;
        if (match.replyAt && (!match.replyAuto || f.auto)) continue; // already known
        await sendMsg(
          { type: "reply", reply: { emailId: match.id, from: f.from, subject: f.subject, auto: f.auto, at: f.at } },
          8000,
        );
      }
    } finally {
      scanning = false;
    }
  }
  setInterval(() => {
    scanInbox().catch(() => {});
  }, 4000);

  /* ---------------- finding the editor, Send button, recipients, subject ---------------- */

  function realTarget(e) {
    try {
      const t = e.composedPath ? e.composedPath()[0] : null; // the real element, even inside a shadow root
      if (t && t.nodeType === 1) return t;
      if (t && t.nodeType === 3 && t.parentElement) return t.parentElement;
    } catch (_) {
      /* ignore */
    }
    return e.target;
  }
  function parentOf(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const r = node.parentNode;
    return r && r.nodeType === 11 && r.host ? r.host : null; // step out of a shadow root
  }
  function shadowRoots(root) {
    const out = [];
    try {
      const w = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let n;
      let i = 0;
      while ((n = w.nextNode()) && i++ < 20000) if (n.shadowRoot) out.push(n.shadowRoot, ...shadowRoots(n.shadowRoot));
    } catch (_) {
      /* ignore */
    }
    return out;
  }

  function isEditableDoc(doc) {
    try {
      return !!doc && (doc.designMode === "on" || (!!doc.body && doc.body.isContentEditable));
    } catch (_) {
      return false;
    }
  }
  function frameEditor(doc) {
    const fr = doc.defaultView && doc.defaultView.frameElement;
    return fr ? { type: "frame", el: doc.body, doc, frame: fr } : null;
  }
  function editorFromNode(node) {
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return null;
    const doc = el.ownerDocument;
    if (doc !== document && isEditableDoc(doc)) return frameEditor(doc);
    if (!el.isContentEditable) return null;
    let host = el;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    return { type: "ce", el: host, doc };
  }
  function boxOf(ed) {
    return (ed.type === "frame" ? ed.frame : ed.el).getBoundingClientRect();
  }
  function visibleEd(ed) {
    try {
      const r = boxOf(ed);
      return r.width > 30 && r.height > 15;
    } catch (_) {
      return false;
    }
  }
  function alive(ed) {
    return !!ed && !!ed.el && ed.el.isConnected && (ed.type !== "frame" || ed.frame.isConnected);
  }
  function editorsIn(root, deep) {
    const out = [];
    if (deep) for (const sr of shadowRoots(root)) out.push(...editorsIn(sr, false));
    root.querySelectorAll("[contenteditable]").forEach((el) => {
      if (!el.isContentEditable) return;
      if (el.parentElement && el.parentElement.isContentEditable) return; // only the outer editable box
      const ed = { type: "ce", el, doc: el.ownerDocument };
      if (visibleEd(ed)) out.push(ed);
    });
    root.querySelectorAll("iframe").forEach((fr) => {
      const d = frameDoc(fr);
      if (d && d.body && isEditableDoc(d)) {
        const ed = { type: "frame", el: d.body, doc: d, frame: fr };
        if (visibleEd(ed)) out.push(ed);
      }
    });
    return out;
  }
  function biggest(list) {
    let best = null;
    let area = -1;
    for (const ed of list) {
      const r = boxOf(ed);
      if (r.width * r.height > area) {
        area = r.width * r.height;
        best = ed;
      }
    }
    return best;
  }

  function asSendButton(target) {
    const el =
      target && target.closest
        ? target.closest('button, [role="button"], input[type="submit"], input[type="button"], a')
        : null;
    if (!el) return null;
    const parts = [
      el.getAttribute("aria-label"),
      el.getAttribute("title"),
      el.getAttribute("data-testid"),
      el.getAttribute("data-test"),
      el.getAttribute("data-qa"),
      el.getAttribute("name"),
      el.tagName === "INPUT" ? el.value : el.innerText || el.textContent,
    ];
    const label = parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    if (!label || label.length > 80) return null;
    if (!SEND_WORD.test(label) || NOT_SEND.test(label)) return null;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return null;
    return el;
  }
  function findSendIn(root) {
    for (const el of root.querySelectorAll('button, [role="button"], input[type="submit"]')) {
      if (asSendButton(el) === el) return el;
    }
    return null;
  }
  function rootFromEditor(ed) {
    let node = ed.type === "frame" ? ed.frame : ed.el;
    let fallback = parentOf(node) || node;
    for (let i = 0; i < 15; i++) {
      node = parentOf(node);
      if (!node) break;
      if (node.querySelector(SUBJECT_SEL) || findSendIn(node)) return node;
      if (i === 5) fallback = node;
    }
    return fallback;
  }
  // The Subject/To fields can sit in a separate header above the message area (Hostinger does this):
  // widen the area upwards until it includes the Subject field, without swallowing a second editor.
  function widenRoot(root) {
    let node = root;
    for (let i = 0; node && i < 10 && !node.querySelector(SUBJECT_SEL); i++) {
      const up = parentOf(node);
      if (!up || up === node.ownerDocument.documentElement || editorsIn(up).length > 1) break;
      node = up;
    }
    return node && node.querySelector(SUBJECT_SEL) ? node : root;
  }
  function contextFromButton(btn) {
    let node = parentOf(btn);
    for (let i = 0; node && i < 30; i++, node = parentOf(node)) {
      const eds = editorsIn(node);
      if (eds.length) return { root: widenRoot(node), editor: biggest(eds) };
    }
    const all = editorsIn(btn.ownerDocument, true);
    const ed = alive(lastEditor) && visibleEd(lastEditor) ? lastEditor : all.length === 1 ? all[0] : null;
    return ed ? { root: widenRoot(rootFromEditor(ed)), editor: ed } : null;
  }

  function isSubjectInput(el) {
    try {
      return el.matches(SUBJECT_SEL);
    } catch (_) {
      return false;
    }
  }
  function getSubject(root) {
    let el = root.querySelector(SUBJECT_SEL);
    if (!el) {
      const label = [...root.querySelectorAll("label, span, div")].find(
        (x) => x.childElementCount === 0 && /^\s*subject\s*:?\s*$/i.test(x.textContent || ""),
      );
      if (label) {
        el =
          (label.htmlFor && root.ownerDocument.getElementById(label.htmlFor)) ||
          (label.parentElement && label.parentElement.querySelector("input"));
      }
    }
    const v = el && "value" in el ? el.value : "";
    return String(v || "").trim().slice(0, 300) || "(no subject)";
  }
  function getRecipients(root, ed) {
    const found = [];
    const add = (v) => {
      const m = v && String(v).match(EMAIL_RE);
      if (m) m.forEach((x) => found.push(x));
    };
    const inEditor = (node) => ed.type === "ce" && ed.el.contains(node);
    const body = anchorIn(ed, root.ownerDocument) || (ed.type === "frame" ? ed.frame : ed.el);
    // Never read addresses from the message list next to the compose window.
    const LIST = '[data-qa^="message-list"], [data-qa^="message-row"], [role="row"], [role="listitem"]';
    const inList = (node) => {
      const el = node.nodeType === 1 ? node : node.parentElement;
      return !!(el && el.closest && el.closest(LIST));
    };
    // Recipient fields always sit above the message body; text below it (AI panels, footers) is ignored.
    const aboveBody = (node) => {
      try {
        const pos = body.compareDocumentPosition(node);
        if (pos & Node.DOCUMENT_POSITION_DISCONNECTED) return true; // e.g. inside a shadow root
        return !!(pos & Node.DOCUMENT_POSITION_PRECEDING);
      } catch (_) {
        return true;
      }
    };
    root.querySelectorAll("input, textarea").forEach((inp) => {
      if (!inEditor(inp) && !isSubjectInput(inp) && aboveBody(inp) && !inList(inp)) add(inp.value);
    });
    root.querySelectorAll("[title], [data-email], [data-address], [aria-label], [data-value], [email], [data-hovercard-id]").forEach((el) => {
      if (inEditor(el) || !aboveBody(el) || inList(el)) return;
      for (const a of ["title", "data-email", "data-address", "aria-label", "data-value", "email", "data-hovercard-id"]) {
        const v = el.getAttribute(a);
        if (v && v.includes("@")) add(v);
      }
    });
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    let i = 0;
    while ((n = walker.nextNode()) && i++ < 4000) {
      if (!n.nodeValue.includes("@")) continue;
      const p = n.parentElement;
      if (!p || inEditor(p) || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(p.tagName) || !aboveBody(n) || inList(n)) continue;
      add(n.nodeValue);
    }
    const mine = new Set((settings.myEmails || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean));
    const out = [];
    for (let x of found) {
      x = x.toLowerCase().replace(/^['.-]+|['.-]+$/g, "");
      if (!mine.has(x) && !out.includes(x)) out.push(x);
    }
    return out.slice(0, 20);
  }

  /* ---------------- the pixel ---------------- */

  function newId() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    let s = "";
    for (const x of b) s += String.fromCharCode(x);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function pixelUrl(id) {
    return `${String(settings.serverUrl).trim().replace(/\/+$/, "")}/p/${TOKEN}${id}.gif`.replace(/"/g, "%22");
  }
  function ourPixels(ed) {
    const list = [];
    try {
      ed.el.querySelectorAll("img").forEach((img) => {
        const m = (img.getAttribute("src") || "").match(PX_RE);
        if (m) list.push({ img, id: m[1] });
      });
    } catch (_) {
      /* ignore */
    }
    return list;
  }
  function hasPixel(ed, id) {
    return ourPixels(ed).some((p) => p.id === id);
  }
  function insertPixelDom(ed, url) {
    const doc = ed.doc;
    const img = doc.createElement("img");
    img.setAttribute("src", url);
    img.setAttribute("width", "1");
    img.setAttribute("height", "1");
    img.setAttribute("alt", "");
    img.setAttribute("border", "0");
    img.setAttribute("style", "width:1px;height:1px;border:0;");
    const last = ed.el.lastElementChild;
    if (last && /^(P|DIV)$/.test(last.tagName)) last.appendChild(img);
    else {
      const div = doc.createElement("div");
      div.appendChild(img);
      ed.el.appendChild(div);
    }
    try {
      ed.el.dispatchEvent(new (doc.defaultView.InputEvent || InputEvent)("input", { bubbles: true }));
    } catch (_) {
      /* ignore */
    }
  }
  function pixelTag(url) {
    return `<img src="${url}" width="1" height="1" alt="" border="0" style="width:1px;height:1px;border:0;">`;
  }
  function caretToEnd(ed) {
    const doc = ed.doc;
    const win = doc.defaultView;
    if (ed.type === "frame") win.focus();
    else ed.el.focus({ preventScroll: true });
    const sel = win.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(ed.el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  // Editors like TipTap/ProseMirror, Lexical, CKEditor, Quill and Slate accept content through paste.
  async function insertPixelPaste(ed, url) {
    try {
      caretToEnd(ed);
      await sleep(80); // let the editor pick up the new caret position
      const win = ed.doc.defaultView;
      const dt = new (win.DataTransfer || DataTransfer)();
      dt.setData("text/html", pixelTag(url)); // no plain text: a text-only editor inserts nothing
      const active = ed.doc.activeElement;
      const target = active && active !== ed.doc.body && ed.el.contains(active) ? active : ed.el;
      target.dispatchEvent(
        new (win.ClipboardEvent || ClipboardEvent)("paste", { clipboardData: dt, bubbles: true, cancelable: true, composed: true }),
      );
    } catch (_) {
      /* ignore */
    }
  }
  function insertPixelExec(ed, url) {
    try {
      caretToEnd(ed);
      ed.doc.execCommand("insertHTML", false, pixelTag(url));
    } catch (_) {
      /* ignore */
    }
  }
  function modelOnly(ed) {
    if (ed.type !== "ce") return false;
    try {
      return ed.el.matches(MODEL_ONLY) || !!ed.el.closest(MODEL_ONLY) || !!ed.el.querySelector(MODEL_ONLY);
    } catch (_) {
      return false;
    }
  }
  function imgCount(ed) {
    try {
      return ed.el.querySelectorAll("img").length;
    } catch (_) {
      return 0;
    }
  }
  async function addPixel(ed, id) {
    const url = pixelUrl(id);
    const steps = modelOnly(ed) ? [insertPixelPaste] : [insertPixelDom, insertPixelPaste, insertPixelExec];
    for (const step of steps) {
      const before = imgCount(ed);
      await step(ed, url);
      await sleep(200);
      if (hasPixel(ed, id)) return true;
      // The editor kept a picture but changed its address (e.g. re-hosted it): stop, never add duplicates.
      if (imgCount(ed) > before) return false;
    }
    return false;
  }

  /* ---------------- send flow ---------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function sendMsg(msg, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          clearTimeout(t);
          resolve(v);
        }
      };
      const t = setTimeout(() => finish(null), ms);
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          void chrome.runtime.lastError;
          finish(res);
        });
      } catch (_) {
        finish(null);
      }
    });
  }

  function watchAfterSend(ed, id) {
    const t0 = Date.now();
    lastSendAt.set(id, t0);
    setTimeout(() => {
      if (lastSendAt.get(id) !== t0) return;
      // Still open with our pixel a minute later? Then it probably wasn't sent (e.g. a wrong address).
      // The server only hides it, and shows it again by itself if a real open ever arrives.
      try {
        if (alive(ed) && visibleEd(ed) && hasPixel(ed, id)) sendMsg({ type: "unregister", id }, 3000);
      } catch (_) {
        /* ignore */
      }
    }, Number(settings.unsentCheckMs) > 0 ? Number(settings.unsentCheckMs) : 60000);
  }

  // Find the compose area from the Subject box: the smallest block that holds both the Subject box and the editor.
  // The editor can live inside a frame while Subject/To live in the main page (Hostinger does this):
  // step out through the frames until we reach the element that sits in the given document.
  function anchorIn(ed, doc) {
    let n = ed.type === "frame" ? ed.frame : ed.el;
    for (let i = 0; i < 6 && n && n.ownerDocument !== doc; i++) {
      const w = n.ownerDocument.defaultView;
      n = w && w.frameElement;
    }
    return n && n.ownerDocument === doc ? n : null;
  }
  // In a thread the subject is shown as the page heading; the thread area holds the other people's addresses.
  const NOT_SUBJECT = /^(inbox|sent|drafts?|scheduled|spam|trash|archive|starred|all mail|folders?|contacts|settings|search results?)$/i;
  function threadInfo(ed) {
    try {
      const anchor = anchorIn(ed, document);
      if (!anchor) return null;
      let best = null;
      let depthBest = 1e9;
      for (const h of document.querySelectorAll("h1, h2, h3")) {
        const text = (h.innerText || h.textContent || "").trim();
        if (!text || NOT_SUBJECT.test(text) || !h.getClientRects().length || h.closest('[data-qa^="message-list"]')) continue;
        let n = h;
        for (let i = 0; i < 30 && n; i++) {
          n = parentOf(n);
          if (n && n.contains(anchor)) {
            if (i < depthBest) {
              depthBest = i;
              best = { subject: text.slice(0, 300), root: n };
            }
            break;
          }
        }
      }
      return best;
    } catch (_) {
      return null;
    }
  }

  function composeRoot(ed, fallback) {
    try {
      const doc = document;
      const anchor = anchorIn(ed, doc);
      if (!anchor) return fallback;
      let best = null;
      let depthBest = 1e9;
      for (const sub of doc.querySelectorAll(SUBJECT_SEL)) {
        if (!sub.getClientRects().length) continue; // hidden
        let n = sub;
        for (let i = 0; i < 30 && n; i++) {
          n = parentOf(n);
          if (n && n.contains(anchor)) {
            if (i < depthBest) {
              depthBest = i;
              best = n;
            }
            break;
          }
        }
      }
      return best || fallback;
    } catch (_) {
      return fallback;
    }
  }

  async function trackAndSend(ctx, replay) {
    busy = true;
    let tracked = false;
    try {
      const ed = ctx.editor;
      ctx = { ...ctx, root: composeRoot(ed, ctx.root) };
      let subjectNow = getSubject(ctx.root);
      let recipientsNow = getRecipients(ctx.root, ed);
      if (subjectNow === "(no subject)" || !recipientsNow.length) {
        // Replying inside a thread: no Subject box, the thread title is the page heading.
        const t = threadInfo(ed);
        if (t && subjectNow === "(no subject)" && t.subject) subjectNow = /^(re|aw|sv)\s*:/i.test(t.subject) ? t.subject : "Re: " + t.subject;
        if (t && !recipientsNow.length) recipientsNow = getRecipients(t.root, ed);
      }
      console.info("[FloeAI Mail Tracker " + VERSION + "] subject:", subjectNow, "| to:", recipientsNow.join(", ") || "(none found)");
      for (const p of ourPixels(ed)) if (!sessionIds.has(p.id)) p.img.remove(); // pixels from older emails
      let id = (ourPixels(ed).find((p) => sessionIds.has(p.id)) || {}).id;
      if (!id) {
        id = newId();
        sessionIds.add(id);
        await addPixel(ed, id);
      }
      if (hasPixel(ed, id)) {
        const email = {
          id,
          recipients: recipientsNow.join(", ") || "(unknown)",
          subject: subjectNow,
          sentAt: Date.now(),
          source: IS_GMAIL ? "gmail" : "hostinger",
        };
        await sendMsg({ type: "register", email }, 2000);
        tracked = true;
        watchAfterSend(ed, id);
      }
    } catch (err) {
      console.warn("[FloeAI tracker]", err);
    } finally {
      busy = false;
      try {
        replay();
      } catch (err) {
        console.warn("[FloeAI tracker] could not continue the send", err);
      }
      toast(tracked ? "Tracking added ✓" : "Sent without tracking (couldn't add the pixel to this editor).", tracked ? "ok" : "warn");
    }
  }

  /* ---- Gmail: Send reacts to mouse press, so intercept the whole press and replay it after tracking ---- */
  let swallowBtn = null;
  let swallowUntil = 0;
  function pressButton(btn) {
    const win = btn.ownerDocument.defaultView || window;
    const r = btn.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, view: win, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    replaying = true;
    try {
      btn.dispatchEvent(new win.MouseEvent("mousedown", { ...o, buttons: 1 }));
      btn.dispatchEvent(new win.MouseEvent("mouseup", { ...o, buttons: 0 }));
      btn.dispatchEvent(new win.MouseEvent("click", { ...o, buttons: 0 }));
    } finally {
      replaying = false;
    }
  }
  function swallowing(e) {
    if (!swallowBtn || Date.now() > swallowUntil) return false;
    const b = asSendButton(realTarget(e));
    return !!b && (b === swallowBtn || b.contains(swallowBtn) || swallowBtn.contains(b));
  }
  function onPress(e) {
    if (replaying || !e.isTrusted || e.button !== 0) return;
    if (swallowing(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const btn = asSendButton(realTarget(e));
    if (!btn || e.altKey) return; // Alt + click = send without tracking
    if (!ready()) {
      maybeWarnSetup();
      return;
    }
    const ctx = busy ? null : contextFromButton(btn);
    if (!busy && !ctx) return; // not a compose window we understand: let Gmail handle it
    e.preventDefault();
    e.stopImmediatePropagation();
    swallowBtn = btn;
    swallowUntil = Date.now() + 4000;
    if (busy) return;
    trackAndSend(ctx, () => {
      swallowBtn = null;
      pressButton(btn);
    });
  }
  function onRelease(e) {
    if (replaying || !e.isTrusted) return;
    if (swallowing(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function onClick(e) {
    if (replaying || !e.isTrusted) return;
    if (IS_GMAIL) {
      onRelease(e); // handled on press
      return;
    }
    const btn = asSendButton(realTarget(e));
    if (!btn) return;
    if (!ready()) {
      maybeWarnSetup();
      return;
    }
    if (e.altKey) return; // Alt + click = send without tracking
    if (busy) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const ctx = contextFromButton(btn);
    if (!ctx) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    trackAndSend(ctx, () => {
      replaying = true;
      try {
        btn.click();
      } finally {
        replaying = false;
      }
    });
  }

  function onKeyDown(e) {
    if (replaying || !e.isTrusted) return;
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const target = realTarget(e);
    const ed = editorFromNode(target);
    if (!ed || !visibleEd(ed)) return;
    if (!ready()) {
      maybeWarnSetup();
      return;
    }
    if (busy) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const KE = (target.ownerDocument.defaultView && target.ownerDocument.defaultView.KeyboardEvent) || KeyboardEvent;
    const init = {
      key: e.key,
      code: e.code,
      keyCode: 13,
      which: 13,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    let gmailBtn = null;
    if (IS_GMAIL) {
      for (let n = parentOf(ed.el), i = 0; n && i < 20 && !gmailBtn; i++, n = parentOf(n)) gmailBtn = findSendIn(n);
      if (!gmailBtn) return; // can't find this compose window's Send button: let Gmail send as usual
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (gmailBtn) {
      trackAndSend({ root: widenRoot(rootFromEditor(ed)), editor: ed }, () => pressButton(gmailBtn));
      return;
    }
    // Re-fire the same shortcut afterwards, so Hostinger Mail behaves exactly as it normally would.
    trackAndSend({ root: widenRoot(rootFromEditor(ed)), editor: ed }, () => {
      replaying = true;
      try {
        target.dispatchEvent(new KE("keydown", init));
      } finally {
        replaying = false;
      }
    });
  }

  function onFocusIn(e) {
    const ed = editorFromNode(realTarget(e));
    if (ed) lastEditor = ed;
  }

  /* ---------------- small on-page message ---------------- */

  function toast(msg, kind) {
    try {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;z-index:2147483647;right:20px;bottom:20px;";
      const sh = host.attachShadow({ mode: "open" });
      const bg = kind === "ok" ? "#34d399" : "#fbbf24";
      sh.innerHTML = `<style>.t{position:relative;overflow:hidden;font:600 13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:linear-gradient(135deg,#15172f,#24204d);color:#f1f2ff;padding:12px 16px 13px 36px;border:1px solid rgba(255,255,255,.14);border-radius:14px;box-shadow:0 14px 36px -8px rgba(30,20,80,.55);max-width:340px;animation:in .45s cubic-bezier(.34,1.56,.64,1) both}.t::before{content:"";position:absolute;left:16px;top:50%;width:8px;height:8px;margin-top:-4px;border-radius:50%;background:${bg};box-shadow:0 0 10px ${bg}}.t::after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:linear-gradient(90deg,#6366f1,#ec4899,${bg});transform-origin:left;animation:bar ${kind === "ok" ? 2.5 : 6}s linear both}@keyframes in{from{opacity:0;transform:translateY(16px) scale(.94)}to{opacity:1;transform:none}}@keyframes bar{to{transform:scaleX(0)}}@media (prefers-reduced-motion:reduce){.t,.t::after{animation:none}}</style><div class="t" role="status"></div>`;
      sh.querySelector(".t").textContent = "FloeAI · " + msg;
      document.documentElement.appendChild(host);
      setTimeout(() => host.remove(), kind === "ok" ? 2500 : 6000);
    } catch (_) {
      /* ignore */
    }
  }
})();
