/* =====================================================================
 * WhatsApp Channel Text exporter — content script
 * ---------------------------------------------------------------------
 * Author : Vaibhav Soni  (GitHub: @Vaibhavsoni02)
 *          https://github.com/Vaibhavsoni02
 * License: MIT (see the LICENSE file)
 *
 * What it does
 *   Adds an "Export" button to WhatsApp Web. When a channel is open you
 *   pick a From date (To is always today) and it saves the channel's text
 *   posts as a CSV (UTF-8 with BOM, so Excel opens it correctly).
 *   Date headers in the chat are read as DD/MM/YYYY.
 *
 * File layout (top to bottom)
 *   1. Settings (CFG) and storage keys
 *   2. Helpers: dates, channel detection, text extraction
 *   3. UI: floating panel / side bar inside a shadow DOM
 *   4. Export: scroll back, collect messages, build and download the CSV
 * ===================================================================== */
(() => {
  "use strict";

  // ---------- 1. settings (edit here) ----------
  const CFG = {
    includeCaptions: false,          // true = also keep text captions on images/videos
    delayMs: 400,                    // pause between scroll steps while collecting
    topWaitMs: 900,                  // pause while older messages load
    maxTopLoops: 600,                // safety cap for very long channels
    defaultDaysBack: 30,
    earliestDate: "2023-01-01",      // used by the "All" preset
    // The channel check looks for this word in the chat header. Add your
    // WhatsApp language's word for "followers" if the button stays grey.
    followersRe: /\bfollowers?\b/i,

    // "Request a feature" links. The Google Form is the default target.
    // Replace the GitHub URL with your real repository's issue page.
    featureFormUrl: "https://docs.google.com/forms/d/e/1FAIpQLSd66i8Dg5Vd8vMbYDhvibK8toWJSWbI7fJmAqiFLPJcpFMj-Q/viewform",
    githubIssuesUrl: "https://github.com/Vaibhavsoni02/wa-channel-text-exporter/issues/new",
    authorName: "Vaibhav Soni",
    authorGithub: "Vaibhavsoni02"
  };
  const KEY_FROM = "waChannelExporter.from";
  const KEY_OPEN = "waChannelExporter.open";
  const KEY_MODE = "waChannelExporter.mode";         // UI mode: "float" | "side"
  const KEY_FEEDBACK = "waChannelExporter.feedback"; // feature-request target: "form" | "github"

  // WhatsApp's own "Channels" icon, drawn at any size in the current text colour.
  const LOGO = (size) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 2a10 10 0 0 0-8.82 14.7A48.91 48.91 0 0 0 2 21a1 1 0 0 0 1 1c.31 0 2.46-.63 4.3-1.18A10 10 0 1 0 12 2Zm4.7 6.13a1 1 0 0 1 1.36.37 6.97 6.97 0 0 1 0 7 1 1 0 1 1-1.73-1 4.97 4.97 0 0 0 0-5 1 1 0 0 1 .37-1.37Zm-9.4 0a1 1 0 0 1 .37 1.37 4.97 4.97 0 0 0 0 5 1 1 0 1 1-1.73 1 6.97 6.97 0 0 1 0-7 1 1 0 0 1 1.36-.37ZM12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/></svg>`;

  if (window.__waChannelExporter) window.__waChannelExporter.destroy();

  // ---------- 2. helpers ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pad = n => String(n).padStart(2, "0");
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dmy = s => (s ? s.split("-").reverse().join("/") : "");
  const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };
  const timeRe = /\d{1,2}:\d{2}\s?(?:[ap]m)?/gi;

  function parseHeader(t) {                         // fixed order: DD/MM/YYYY
    t = (t || "").trim();
    const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
    if (/^today$/i.test(t)) return daysAgo(0);
    if (/^yesterday$/i.test(t)) return daysAgo(1);
    const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const idx = days.indexOf(t.toLowerCase());
    if (idx >= 0) for (let i = 1; i <= 7; i++) {
      const d = new Date(); d.setDate(d.getDate() - i);
      if (d.getDay() === idx) return iso(d);
    }
    return null;
  }

  const getMain = () =>
    document.querySelector("#main") || document.querySelector("[role='main']") || document.querySelector("main");

  function detectChannel() {                        // channel header shows "N followers"
    const main = getMain();
    const header = main && main.querySelector("header");
    if (!header) return null;
    const subEl = header.querySelector('[data-testid="chat-subtitle"]');
    const sub = ((subEl && subEl.textContent) || "").trim();
    const txt = header.innerText || "";
    if (!CFG.followersRe.test(sub) && !CFG.followersRe.test(txt)) return null;
    const nameEl = header.querySelector('[data-testid="conversation-info-header-chat-title"]');
    const name = ((nameEl && nameEl.textContent) || txt.split("\n")[0]).trim();
    const followers = CFG.followersRe.test(sub) ? sub
      : (txt.split("\n").map(l => l.trim()).find(l => CFG.followersRe.test(l)) || "");
    return { name, followers };
  }

  const findBox = main => [...main.querySelectorAll("div")]
    .filter(e => e.scrollHeight > e.clientHeight + 50 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))
    .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];

  const leafHeaders = box => [...box.querySelectorAll("span,div")]
    .filter(e => e.children.length === 0)
    .map(e => ({ e, d: parseHeader(e.textContent) }))
    .filter(x => x.d);

  function textOf(node) {                           // keeps emoji, skips buttons (reaction/forward counts)
    let out = "";
    (function walk(n) {
      if (n.nodeType === 3) { out += n.data; return; }
      if (n.nodeType !== 1) return;
      if (n.nodeName === "IMG") { out += n.alt || ""; return; }
      if (n.nodeName === "BR") { out += "\n"; return; }
      if (n.nodeName === "BUTTON" || n.getAttribute("role") === "button") return;
      n.childNodes.forEach(walk);
      if (n.nodeName !== "SPAN" && getComputedStyle(n).display !== "inline") out += "\n";
    })(node);
    return out;
  }

  // Tidies extracted text: removes invisible direction marks, extra blank lines and,
  // when `strip` is set, the channel-name prefix plus trailing time / "Edited" labels.
  function clean(raw, time, name, strip) {
    let t = raw.replace(/[‎‏]/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!strip) return t;
    if (name) t = t.replace(new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:\\s*", "i"), "");
    for (;;) {                                      // drop trailing "Edited" / time labels
      t = t.trim();
      const low = t.toLowerCase();
      if (time && low.endsWith(time.toLowerCase())) t = t.slice(0, -time.length);
      else if (low.endsWith("edited")) t = t.slice(0, -6);
      else break;
    }
    return t.trim();
  }

  // Reads the messages currently rendered in the list and adds them to `bag`
  // (a Map keyed by date|time|text so repeats while scrolling are ignored).
  // Media posts are skipped unless CFG.includeCaptions is true.
  function collect(box, info, bag) {
    const leafs = leafHeaders(box).map(x => x.e);
    const rows = [...box.querySelectorAll('[role="row"]')];
    const items = [...leafs.map(e => ({ e, h: true })), ...rows.map(e => ({ e, h: false }))]
      .sort((a, b) => (a.e.compareDocumentPosition(b.e) & 4 ? -1 : 1));
    let cur = null;
    for (const { e, h } of items) {
      if (h) { cur = parseHeader(e.textContent); continue; }
      if (!cur) continue;
      const media = e.querySelector(
        'img[src^="blob:"], video, audio, [aria-label="Open picture"], [data-icon*="video"], [data-icon*="audio"], [data-icon*="doc"]');
      if (media && !CFG.includeCaptions) continue;                  // text-only
      const full = textOf(e);
      const times = full.match(timeRe);
      const time = times ? times[times.length - 1].trim() : "";
      if (!time) continue;                                          // system notices have no time
      const sel = e.querySelector("span.selectable-text, [data-testid='selectable-text']");
      const text = clean(sel ? textOf(sel) : full, time, info.name, !sel);
      if (!text) continue;
      const key = `${cur}|${time}|${text.slice(0, 80)}`;
      if (!bag.has(key)) bag.set(key, { date: cur, time, edited: /\bEdited\b/.test(full), text });
    }
  }

  // ---------- 3. UI (shadow DOM so WhatsApp's styles can't clash) ----------
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
  <style>
    *{box-sizing:border-box}
    .wrap{display:flex;flex-direction:column;align-items:flex-end;gap:8px;font:13px system-ui,-apple-system,sans-serif;color:#111}
    .card{width:290px;background:#fff;border-radius:14px;box-shadow:0 8px 28px rgba(0,0,0,.28);overflow:hidden}
    .hd{background:#00a884;color:#fff;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;font-weight:600}
    .hd button{background:none;border:0;color:#fff;font-size:20px;line-height:1;cursor:pointer}
    .bd{padding:14px;display:flex;flex-direction:column;gap:12px}
    .st{display:flex;gap:8px;align-items:center;font-weight:600}
    .col{min-width:0;display:flex;flex-direction:column}
    .st span.t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .sub{font-weight:400;font-size:12px;color:#5f6368}
    .dot{width:10px;height:10px;border-radius:50%;background:#9aa0a6;flex:none}
    .dot.on{background:#1fa855}
    label{display:block;font-size:12px;color:#5f6368;margin-bottom:4px}
    input[type=date]{width:100%;padding:7px 9px;border:1px solid #ccd0d5;border-radius:8px;font:inherit}
    .chips{display:flex;gap:6px;margin-top:6px}
    .chips button{flex:1;padding:4px 0;border:1px solid #ccd0d5;border-radius:999px;background:#fff;font:inherit;font-size:12px;cursor:pointer}
    .chips button:hover{background:#f1f3f4}
    .to{padding:7px 9px;background:#f1f3f4;border-radius:8px}
    .row{display:flex;gap:8px}
    .pri{flex:1;padding:9px;border:0;border-radius:8px;background:#00a884;color:#fff;font:inherit;font-weight:600;cursor:pointer}
    .pri:disabled{background:#b7c9c4;cursor:not-allowed}
    .sec{padding:9px 12px;border:1px solid #ccd0d5;border-radius:8px;background:#fff;font:inherit;cursor:pointer}
    .msg{font-size:12px;color:#444;min-height:16px;word-break:break-word}
    .msg.err{color:#c5221f}.msg.ok{color:#137333}
    .pill{display:flex;align-items:center;gap:8px;padding:9px 15px;border:0;border-radius:999px;background:#00a884;color:#fff;font:600 13px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);cursor:pointer}
    .pill.off{background:#6b7780}
    .pill .dot{background:#fff;opacity:.9}
    .ttl{display:flex;align-items:center;gap:8px}
    .hb{display:flex;gap:4px}
    .hd .hb button{font-size:18px;padding:0 4px}
    .pill svg{flex:none}
    .set{display:flex;flex-direction:column;gap:10px}
    .set h4{margin:0;font-size:13px}
    .opt{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border:1px solid #ccd0d5;border-radius:8px;cursor:pointer;font-size:13px;color:#111;margin:0}
    .opt small{display:block;color:#5f6368;font-size:11px}
    .bar{width:56px;height:100vh;background:#f0f2f5;border-left:1px solid #d1d7db;display:flex;flex-direction:column;align-items:center;padding-top:12px}
    .bi{width:40px;height:40px;border:0;border-radius:50%;background:#6b7780;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer}
    .bi.on{background:#00a884}
    .wrap.side{align-items:flex-end}
    .side .card{position:fixed;right:68px;top:12px}
    .ft{padding:8px 14px;border-top:1px solid #e8eaed;font-size:11px;color:#5f6368;text-align:center}
    .ft a{color:#00806a;text-decoration:none}
    .ft a:hover{text-decoration:underline}
    .link{background:none;border:0;padding:0;color:#00806a;font:inherit;font-size:12px;cursor:pointer;text-align:left}
    .link:hover{text-decoration:underline}
    .hide{display:none!important}
  </style>
  <div class="wrap">
    <div class="card hide" id="card">
      <div class="hd"><span class="ttl">${LOGO(20)}<span>WhatsApp Channel Text exporter</span></span><span class="hb"><button id="gear" title="Settings">⚙</button><button id="close" title="Close">×</button></span></div>
      <div class="bd set hide" id="set">
        <h4>Settings · UI mode</h4>
        <label class="opt"><input type="radio" name="mode" value="float"><span>Floating<small>Button and panel float at the bottom-right.</small></span></label>
        <label class="opt"><input type="radio" name="mode" value="side"><span>Side navigation bar<small>A Channels icon docked in a bar on the right edge.</small></span></label>
        <h4>Settings · Feature requests open</h4>
        <label class="opt"><input type="radio" name="fb" value="form"><span>Google Form<small>Quick form, no GitHub account needed.</small></span></label>
        <label class="opt"><input type="radio" name="fb" value="github"><span>GitHub issue<small>Opens a new issue on the project's GitHub repo.</small></span></label>
        <button class="link" id="req2">💡 Request a feature</button>
        <button class="sec" id="back">Back</button>
      </div>
      <div class="bd" id="mainbd">
        <div class="st"><span class="dot" id="dot"></span><div class="col"><span class="t" id="stx">Open a channel to enable export</span><span class="sub" id="sub"></span></div></div>
        <div>
          <label for="from">From</label>
          <input type="date" id="from">
          <div class="chips">
            <button data-d="7">7 days</button><button data-d="30">30 days</button><button data-d="0">All</button>
          </div>
        </div>
        <div><label>To</label><div class="to" id="to"></div></div>
        <div class="row"><button class="pri" id="go" disabled>Export CSV</button><button class="sec hide" id="stop">Cancel</button></div>
        <div class="msg" id="msg"></div>
        <button class="link" id="req">💡 Request a feature</button>
      </div>
      <div class="ft">Made by <a href="https://github.com/${CFG.authorGithub}" target="_blank" rel="noopener">${CFG.authorName}</a> (@${CFG.authorGithub}) · MIT license</div>
    </div>
    <button class="pill off" id="pill">${LOGO(18)}<span id="pillt">Export</span></button>
    <div class="bar hide" id="bar"><button class="bi" id="bi" title="WhatsApp Channel Text exporter">${LOGO(24)}</button></div>
  </div>`;
  document.body.appendChild(host);

  const $ = id => root.getElementById(id);
  const bar = $("bar"), bi = $("bi"), setEl = $("set"), mainbd = $("mainbd");
  const card = $("card"), pill = $("pill"), pillt = $("pillt"), dot = $("dot"), stx = $("stx"), sub = $("sub");
  const inFrom = $("from"), toBox = $("to"), bGo = $("go"), bStop = $("stop"), msgEl = $("msg");
  let busy = false, cancel = false;

  const msg = (t, k = "") => { msgEl.textContent = t; msgEl.className = "msg " + k; };
  const setOpen = v => { card.classList.toggle("hide", !v); localStorage.setItem(KEY_OPEN, v ? "1" : "0"); };

  inFrom.min = CFG.earliestDate;
  inFrom.max = daysAgo(0);
  inFrom.value = localStorage.getItem(KEY_FROM) || daysAgo(CFG.defaultDaysBack);
  setOpen(localStorage.getItem(KEY_OPEN) === "1");
  const toggle = () => setOpen(card.classList.contains("hide"));
  pill.onclick = toggle; bi.onclick = toggle;
  function applyMode(m) {
    const side = m === "side";
    localStorage.setItem(KEY_MODE, side ? "side" : "float");
    host.style.cssText = side
      ? "position:fixed;right:0;top:0;height:100vh;z-index:2147483647;"
      : "position:fixed;right:16px;bottom:16px;z-index:2147483647;";
    host.classList.toggle("side", side);
    root.querySelector(".wrap").classList.toggle("side", side);
    bar.classList.toggle("hide", !side);
    pill.classList.toggle("hide", side);
    root.querySelectorAll('input[name=mode]').forEach(i => { i.checked = i.value === (side ? "side" : "float"); });
  }
  root.querySelectorAll('input[name=mode]').forEach(i => { i.onchange = () => applyMode(i.value); });
  $("gear").onclick = () => { const o = setEl.classList.toggle("hide"); mainbd.classList.toggle("hide", !o); };
  $("back").onclick = () => { setEl.classList.add("hide"); mainbd.classList.remove("hide"); };
  applyMode(localStorage.getItem(KEY_MODE));

  // Feature requests: open the chosen target (Google Form or GitHub issue) in a new tab.
  function applyFeedback(v) {
    const t = v === "github" ? "github" : "form";
    localStorage.setItem(KEY_FEEDBACK, t);
    root.querySelectorAll('input[name=fb]').forEach(i => { i.checked = i.value === t; });
  }
  const openRequest = () => {
    const t = localStorage.getItem(KEY_FEEDBACK) === "github" ? "github" : "form";
    window.open(t === "github" ? CFG.githubIssuesUrl : CFG.featureFormUrl, "_blank", "noopener");
  };
  root.querySelectorAll('input[name=fb]').forEach(i => { i.onchange = () => applyFeedback(i.value); });
  $("req").onclick = openRequest; $("req2").onclick = openRequest;
  applyFeedback(localStorage.getItem(KEY_FEEDBACK));
  $("close").onclick = () => setOpen(false);
  root.querySelectorAll(".chips button").forEach(b => {
    b.onclick = () => { const n = +b.dataset.d; inFrom.value = n ? daysAgo(n) : CFG.earliestDate; };
  });

  // Runs every second: shows the channel name + followers and enables/disables Export.
  function refresh() {
    toBox.textContent = `${dmy(daysAgo(0))} (today)`;
    if (busy) return;
    const info = detectChannel();
    dot.classList.toggle("on", !!info);
    pill.classList.toggle("off", !info);
    bi.classList.toggle("on", !!info);
    pillt.textContent = info ? "Export" : "Open a channel";
    stx.textContent = info ? info.name : "Open a channel to enable export";
    sub.textContent = info ? info.followers : "";
    bGo.disabled = !info;
  }
  const timer = setInterval(refresh, 1000);
  refresh();

  // ---------- 4. export ----------
  async function run(info, from, to) {
    const main = getMain(), box = main && findBox(main);
    if (!box) throw new Error("Message list not found.");
    const same = () => { const c = detectChannel(); if (!c || c.name !== info.name) throw new Error("Channel changed during export."); };

    let last = -1, stable = 0, loops = 0;           // phase 1: scroll up until From date is loaded
    while (!cancel && loops++ < CFG.maxTopLoops) {
      same();
      const ds = leafHeaders(box).map(x => x.d).sort();
      msg(`Loading older messages… earliest: ${dmy(ds[0]) || "?"}`);
      if (ds[0] && ds[0] <= from) break;
      if (stable >= 4) break;                       // reached the start of the channel
      box.scrollTop = 0;
      await sleep(CFG.topWaitMs);
      if (box.scrollHeight === last) stable++; else { stable = 0; last = box.scrollHeight; }
    }

    const bag = new Map(); let stuck = 0;           // phase 2: walk down and collect
    box.scrollTop = 0; await sleep(CFG.delayMs);
    while (!cancel) {
      same();
      collect(box, info, bag);
      msg(`Collecting… ${bag.size} messages seen`);
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) { await sleep(CFG.delayMs); collect(box, info, bag); break; }
      const before = box.scrollTop;
      box.scrollTop += Math.floor(box.clientHeight * 0.6);
      await sleep(CFG.delayMs);
      if (box.scrollTop === before) { if (++stuck >= 3) break; } else stuck = 0;
    }
    if (cancel) { msg("Cancelled."); return; }

    const data = [...bag.values()].filter(m => m.date >= from && m.date <= to);
    box.scrollTop = box.scrollHeight;               // jump back to the latest message
    if (!data.length) { msg("No text messages in that range.", "err"); return; }

    const q = s => `"${String(s).replace(/"/g, '""')}"`;
    const csv = "﻿date,time,edited,text\n" +
      data.map(m => [m.date, m.time, m.edited, q(m.text)].join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `${info.name.replace(/[\\/:*?"<>|\s]+/g, "_")}_${data[0].date}_to_${to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    msg(`Done: ${data.length} text messages saved (${dmy(data[0].date)} to ${dmy(to)}).`, "ok");
  }

  bGo.onclick = async () => {
    const from = inFrom.value, to = daysAgo(0);
    if (!from) return msg("Pick a From date.", "err");
    if (from > to) return msg("From date can't be in the future.", "err");
    const info = detectChannel();
    if (!info) return msg("Open a channel first.", "err");
    localStorage.setItem(KEY_FROM, from);
    busy = true; cancel = false;
    bGo.disabled = true; bStop.classList.remove("hide"); pillt.textContent = "Exporting…";
    try { await run(info, from, to); }
    catch (e) { console.error("[Channel Exporter]", e); msg("Error: " + e.message, "err"); }
    finally { busy = false; bStop.classList.add("hide"); refresh(); }
  };
  bStop.onclick = () => { cancel = true; };

  window.__waChannelExporter = {
    destroy() { clearInterval(timer); host.remove(); delete window.__waChannelExporter; }
  };
})();
