/* Laser Measure Worksheet
 * Build a room worksheet, then fill it from a Bosch GLM 50 C over Bluetooth
 * (Web Bluetooth: Chrome/Edge on Windows, Chrome on Android) or by typing.
 * Everything stays in this browser (localStorage) and in files you export.
 */
"use strict";

// ---------- Bosch GLM BLE protocol (community reverse engineered) ----------
const GLM_SERVICE = "02a6c0d0-0451-4000-b000-fb3210111989";
const GLM_CHAR    = "02a6c0d1-0451-4000-b000-fb3210111989";
const GLM_SYNC_ON = new Uint8Array([0xC0, 0x55, 0x02, 0x01, 0x00, 0x1A]);
// Older Bosch "MT protocol" over BLE (GLM 100 C, earlier GLM 50 C): separate TX/RX characteristics,
// fragmented frames with per-fragment acks. Layout per github.com/piannucci/pymtprotocol.
const MT_SERVICE = "00005301-0000-0041-5253-534f46540000";
const MT_TX = "00004301-0000-0041-5253-534f46540000";
const MT_RX = "00004302-0000-0041-5253-534f46540000";
function crc8(bytes) {
  let v = 0xaa;
  for (const b of bytes) for (let i = 0; i < 8; i++) { const x = (v >> 7) ^ ((b >> (7 - i)) & 1); v = (v << 1) & 0xff; if (x) v ^= 0xa6; }
  return v;
}

// ---------- field definitions ----------
const KINDS = {
  wall:   { group: "Walls", fields: [["len", "Length"]] },
  door:   { group: "Doors", fields: [["off", "Offset"], ["w", "Width"], ["h", "Height"], ["trim", "Trim"]] },
  window: { group: "Windows", fields: [["off", "Offset"], ["w", "Width"], ["h", "Height"], ["sill", "Sill height"]] },
  extra:  { group: "Other measurements", fields: [["val", "Value"]] },
};
const DIRS = { E: [1, 0, "→ east"], S: [0, 1, "↓ south"], W: [-1, 0, "← west"], N: [0, -1, "↑ north"] };

// ---------- state ----------
const LS_SHEETS = "glmws.sheets.v1", LS_CUR = "glmws.current", LS_OPT = "glmws.opts";
let sheets = load(LS_SHEETS, []);
let opts = Object.assign({ denom: 16, beep: true, advance: true }, load(LS_OPT, {}));
let cur = null;           // current sheet object
let active = null;        // {id, k}
let undoStack = [];
let ble = { device: null, char: null, connected: false, lastPkt: "", lastPktT: 0, wantConnected: false };
let lastReadingIn = null;

function load(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
function save() { localStorage.setItem(LS_SHEETS, JSON.stringify(sheets)); if (cur) localStorage.setItem(LS_CUR, cur.id); localStorage.setItem(LS_OPT, JSON.stringify(opts)); }
const $ = (s) => document.querySelector(s);
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.remove("act"); t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2200); }

// ---------- length formatting / parsing ----------
function gcd(a, b) { return b ? gcd(b, a % b) : a; }
function ftin(v, denom) {
  if (v == null || isNaN(v)) return "";
  denom = denom || opts.denom;
  const neg = v < 0; v = Math.abs(v);
  let t = Math.round(v * denom) / denom;
  let ft = Math.floor(t / 12 + 1e-9);
  let rem = t - ft * 12;
  let whole = Math.floor(rem + 1e-9);
  let num = Math.round((rem - whole) * denom);
  if (num === denom) { whole += 1; num = 0; }
  if (whole === 12) { ft += 1; whole = 0; }
  let s = (ft ? ft + "' " : "") + whole;
  if (num) { const g = gcd(num, denom); s += " " + num / g + "/" + denom / g; }
  return (neg ? "-" : "") + s + '"';
}
function inchesOnly(v) { // 61 3/4"
  if (v == null || isNaN(v)) return "";
  const d = opts.denom; let t = Math.round(v * d) / d; let w = Math.floor(t + 1e-9); let n = Math.round((t - w) * d);
  if (n === d) { w++; n = 0; }
  let s = String(w); if (n) { const g = gcd(n, d); s += " " + n / g + "/" + d / g; } return s + '"';
}
function fmt(v, kind) { return v == null ? "" : (v < 96 && kind !== "wall") ? inchesOnly(v) : ftin(v); }
function parseLen(str) {
  if (str == null) return null;
  let s = String(str).trim().toLowerCase().replace(/[’′]/g, "'").replace(/[”″]/g, '"').replace(/,/g, ".");
  if (!s) return null;
  let m;
  if ((m = s.match(/^(-?\d*\.?\d+)\s*mm$/))) return +m[1] / 25.4;
  if ((m = s.match(/^(-?\d*\.?\d+)\s*cm$/))) return +m[1] / 2.54;
  if ((m = s.match(/^(-?\d*\.?\d+)\s*m$/))) return +m[1] / 0.0254;
  let ft = 0, rest = s;
  if ((m = s.match(/^(\d*\.?\d+)\s*(?:'|ft|feet)\s*-?\s*(.*)$/))) { ft = +m[1]; rest = m[2]; }
  else if ((m = s.match(/^(\d+)\s*-\s*(\d.*)$/))) { ft = +m[1]; rest = m[2]; } // 11-2 1/2
  rest = rest.replace(/("|in|inches|inch)\s*$/, "").trim();
  let inch = 0;
  if (rest) {
    if ((m = rest.match(/^(\d*\.?\d+)?\s*(?:(\d+)\s*\/\s*(\d+))?$/)) && (m[1] || m[2])) {
      if (m[1]) inch += +m[1];
      if (m[2]) { if (+m[3] === 0) return null; inch += +m[2] / +m[3]; }
    } else return null;
  }
  const v = ft * 12 + inch;
  return isFinite(v) ? v : null;
}

// ---------- sheet model ----------
function newSheet(name) {
  return { format: "glm-worksheet/1", id: uid(), name: name || "New room", created: new Date().toISOString(),
    date: new Date().toISOString().slice(0, 10), measured_by: "", items: [] };
}
function rectSheet(name, W, D) {
  const s = newSheet(name);
  s.items.push(item("wall", "N", "North wall", { dir: "E", est: W }));
  s.items.push(item("wall", "E", "East wall", { dir: "S", est: D }));
  s.items.push(item("wall", "S", "South wall", { dir: "W", est: W }));
  s.items.push(item("wall", "W", "West wall", { dir: "N", est: D }));
  s.items.push(item("extra", "Diag", "Diagonal, NW to SE corner", { est: Math.hypot(W, D) }));
  s.items.push(item("extra", "Ceil", "Ceiling height", { est: 96 }));
  return s;
}
function item(kind, code, label, extra) { return Object.assign({ id: uid(), kind, code, label, note: "", vals: {} }, extra || {}); }
const walls = () => cur.items.filter((i) => i.kind === "wall");
const fieldsOf = (it) => KINDS[it.kind].fields;
function estOf(it, k) {
  if (it.kind === "wall" && k === "len") return it.est;
  if (it.kind === "extra" && k === "val") return it.est;
  if ((it.kind === "door" || it.kind === "window") && k === "off") return it.estOff;
  if ((it.kind === "door" || it.kind === "window") && k === "w") return it.estW;
  return null;
}
function valOf(it, k) { const v = it.vals && it.vals[k]; return v ? v.in : null; }

// ---------- geometry ----------
function outline() {
  // walk the walls; length = estimate, else measured, else 60"
  let x = 0, y = 0; const pts = [[0, 0]]; const segs = [];
  for (const w of walls()) {
    const d = DIRS[w.dir] || DIRS.E;
    const L = w.est || valOf(w, "len") || 60;
    const nx = x + d[0] * L, ny = y + d[1] * L;
    segs.push({ w, x0: x, y0: y, x1: nx, y1: ny, L });
    x = nx; y = ny; pts.push([x, y]);
  }
  let area = 0;
  for (const s of segs) area += s.x0 * s.y1 - s.x1 * s.y0;
  return { pts, segs, gap: Math.hypot(x, y), cw: area >= 0 }; // y-down screen: positive = clockwise
}

// ---------- rendering ----------
function renderAll() {
  renderSheetSelect();
  if (!cur) return;
  $("#metaDate").value = cur.date || "";
  $("#metaBy").value = cur.measured_by || "";
  renderActive(); renderPlan(); renderItems();
}
function renderSheetSelect() {
  const sel = $("#sheetSelect");
  const floors = [];
  for (const s of sheets) { const f = s.floor || "Rooms"; if (!floors.includes(f)) floors.push(f); }
  const opt = (s) => { let n = 0, d = 0; for (const it of s.items) for (const [k] of fieldsOf(it)) { n++; if (it.vals && it.vals[k]) d++; }
    return `<option value="${s.id}"${cur && s.id === cur.id ? " selected" : ""}>${esc(s.name)}${n ? ` (${d}/${n})` : ""}</option>`; };
  sel.innerHTML = floors.length > 1 || (sheets[0] && sheets[0].floor)
    ? floors.map((f) => `<optgroup label="${esc(f)}">${sheets.filter((s) => (s.floor || "Rooms") === f).map(opt).join("")}</optgroup>`).join("")
    : sheets.map(opt).join("");
}
function planSVG(forPrint, filled) {
  const o = outline();
  if (!o.segs.length) return `<svg viewBox="0 0 400 120"><text x="200" y="64" text-anchor="middle" fill="#888" font-size="16">No walls yet: use Edit room</text></svg>`;
  const xs = o.pts.map((p) => p[0]), ys = o.pts.map((p) => p[1]);
  const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys);
  const span = Math.max(maxx - minx, maxy - miny, 60);
  const pad = span * (forPrint ? 0.13 : 0.2), fs = Math.max(span * 0.034, 5);
  const vb = [minx - pad, miny - pad, maxx - minx + 2 * pad, maxy - miny + 2 * pad];
  const sgn = o.cw ? 1 : -1;
  let g = "";
  const poly = o.pts.map((p) => p.join(",")).join(" ");
  g += `<polygon points="${poly}" fill="#fafafa" stroke="none"/>`;
  for (const s of o.segs) {
    const isAct = !forPrint && active && active.id === s.w.id;
    g += `<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="${isAct ? "#1f4fbf" : "#111"}" stroke-width="${isAct ? span * 0.016 : span * 0.009}" stroke-linecap="square" data-id="${s.w.id}" class="wl"/>`;
    const L = s.L, nx = sgn * (s.y1 - s.y0) / L, ny = sgn * -(s.x1 - s.x0) / L;
    const mx = (s.x0 + s.x1) / 2, my = (s.y0 + s.y1) / 2;
    const v = valOf(s.w, "len");
    const showV = forPrint ? filled : true;
    const sub = v != null && showV ? ftin(v) : (s.w.est ? "~" + ftin(s.w.est) : "");
    const subCol = v != null && showV ? "#1f4fbf" : "#999";
    const codeCol = isAct ? "#1f4fbf" : "#111";
    let cx, cy, sx, sy, anchor = "middle";
    if (Math.abs(nx) > 0.5) { // vertical wall: code and value stacked, beside the wall
      anchor = nx < 0 ? "end" : "start";
      cx = sx = mx + nx * fs * 0.7; cy = my - fs * 0.55; sy = my + fs * 0.6;
    } else { // horizontal wall: code next to the wall, value further out
      cx = sx = mx; cy = my + ny * fs * 1.0; sy = my + ny * fs * 2.05;
    }
    const tiny = s.L < span * 0.045;
    if (tiny) { g += `<text x="${(s.x0 + s.x1) / 2 + nx * fs * 0.5}" y="${(s.y0 + s.y1) / 2 + ny * fs * 0.5}" font-size="${fs * 0.6}" font-weight="700" text-anchor="middle" dominant-baseline="middle" fill="${codeCol}" data-id="${s.w.id}" class="wl">${esc(s.w.code)}</text>`; continue; }
    g += `<text x="${cx}" y="${cy}" font-size="${fs * 1.15}" font-weight="800" text-anchor="${anchor}" dominant-baseline="middle" fill="${codeCol}" data-id="${s.w.id}" class="wl">${esc(s.w.code)}</text>`;
    if (sub) g += `<text x="${sx}" y="${sy}" font-size="${fs * 0.78}" text-anchor="${anchor}" dominant-baseline="middle" fill="${subCol}">${esc(sub)}</text>`;
  }
  // openings
  for (const it of cur.items.filter((i) => i.kind === "door" || i.kind === "window")) {
    const s = o.segs.find((q) => q.w.code === it.wall);
    if (!s) continue;
    const w = valOf(it, "w") || it.estW || 30;
    let off = valOf(it, "off"); if (off == null) off = it.estOff; if (off == null) off = (s.L - w) / 2;
    const fromEnd = it.from === "end";
    const a = fromEnd ? s.L - off - w : off, b = a + w;
    const ux = (s.x1 - s.x0) / s.L, uy = (s.y1 - s.y0) / s.L;
    const p0 = [s.x0 + ux * a, s.y0 + uy * a], p1 = [s.x0 + ux * b, s.y0 + uy * b];
    const isAct = !forPrint && active && active.id === it.id;
    const col = it.kind === "door" ? "#c0392b" : "#0e7490";
    g += `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="#fff" stroke-width="${span * 0.014}"/>`;
    g += `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="${isAct ? "#1f4fbf" : col}" stroke-width="${span * (isAct ? 0.009 : 0.004)}" stroke-dasharray="${span * 0.012} ${span * 0.008}"/>`;
    const nx = -sgn * (s.y1 - s.y0) / s.L, ny = sgn * (s.x1 - s.x0) / s.L; // inward
    const c = [(p0[0] + p1[0]) / 2 + nx * fs * 1.2, (p0[1] + p1[1]) / 2 + ny * fs * 1.2];
    g += `<text x="${c[0]}" y="${c[1]}" font-size="${fs}" font-weight="800" text-anchor="middle" dominant-baseline="middle" fill="${isAct ? "#1f4fbf" : col}" data-id="${it.id}" class="wl">${esc(it.code)}</text>`;
    // mark the corner the offset is measured from
    const corner = fromEnd ? [s.x1, s.y1] : [s.x0, s.y0];
    if (isAct || forPrint) g += `<circle cx="${corner[0] + nx * fs * 0.6}" cy="${corner[1] + ny * fs * 0.6}" r="${fs * 0.32}" fill="${col}"/>`;
  }
  // corners
  for (const p of o.pts.slice(0, -1)) g += `<circle cx="${p[0]}" cy="${p[1]}" r="${span * 0.006}" fill="#111"/>`;
  if (o.gap > 1) {
    const e = o.pts[o.pts.length - 1];
    g += `<line x1="${e[0]}" y1="${e[1]}" x2="0" y2="0" stroke="#f59e0b" stroke-width="${span * 0.004}" stroke-dasharray="4 4"/>`;
  }
  // north arrow
  const ax = vb[0] + vb[2] - pad * 0.45, ay = vb[1] + pad * 0.35;
  g += `<g fill="#666"><path d="M${ax},${ay - fs} l${fs * 0.5},${fs * 1.2} l${-fs},0 z"/><text x="${ax}" y="${ay + fs * 1.1}" font-size="${fs * 0.8}" text-anchor="middle">N</text></g>`;
  return `<svg viewBox="${vb.join(" ")}" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,Segoe UI,Arial">${g}</svg>`;
}
function renderPlan() {
  $("#plan").innerHTML = planSVG(false);
  $("#plan").querySelectorAll(".wl").forEach((el) => el.addEventListener("click", () => {
    const it = cur.items.find((i) => i.id === el.dataset.id); if (!it) return;
    const k = fieldsOf(it).find(([k]) => valOf(it, k) == null);
    setActive(it.id, (k || fieldsOf(it)[0])[0]);
  }));
  $("#plan").querySelectorAll(".wl").forEach((el) => (el.style.cursor = "pointer"));
}
function renderItems() {
  let h = "";
  for (const kind of Object.keys(KINDS)) {
    const list = cur.items.filter((i) => i.kind === kind);
    if (!list.length) continue;
    h += `<h3>${KINDS[kind].group}</h3>`;
    for (const it of list) {
      h += `<div class="item"><div class="ic">${esc(it.code)}</div><div class="il">${esc(it.label)}${it.wall ? ` <small>on ${esc(it.wall)}</small>` : ""}${it.note ? ` <small>· ${esc(it.note)}</small>` : ""}</div><div class="fields">`;
      for (const [k, lab] of fieldsOf(it)) {
        const v = valOf(it, k), isCur = active && active.id === it.id && active.k === k;
        h += `<button class="fbtn${v != null ? " filled" : ""}${isCur ? " cur" : ""}" data-id="${it.id}" data-k="${k}"><span class="fl">${lab}</span>${v != null ? esc(fmt(v, it.kind)) : "—"}</button>`;
      }
      h += `</div></div>`;
    }
  }
  if (!cur.items.length) h = `<p>This worksheet is empty. Tap <b>Edit room</b> to add walls, doors and other measurements.</p>`;
  $("#items").innerHTML = h;
  $("#items").querySelectorAll(".fbtn").forEach((b) => b.addEventListener("click", () => setActive(b.dataset.id, b.dataset.k)));
}
function renderActive(flash) {
  const box = $("#activeCard");
  const it = active && cur.items.find((i) => i.id === active.id);
  if (!it) {
    const done = allFields().every(([i, k]) => valOf(i, k) != null) && cur.items.length;
    box.innerHTML = `<div class="what"><span class="desc">${done ? "Every blank is filled. Tap any value to re-measure it." : "Tap a value below or a wall on the plan to start."}</span></div>`;
    return;
  }
  const lab = fieldsOf(it).find(([k]) => k === active.k)[1];
  const v = valOf(it, active.k), e = estOf(it, active.k);
  let diff = "";
  if (v != null && e != null) { const d = v - e; diff = `<span class="diff ${Math.abs(d) > 3 ? "big" : "small"}">${d >= 0 ? "+" : "−"}${fmt(Math.abs(d), "x")} vs estimate</span>`; }
  let hint = "";
  if ((it.kind === "door" || it.kind === "window") && active.k === "off") hint = `From the ${it.from === "end" ? "far" : "near"} corner of ${esc(it.wall)} (dot on the plan) to the edge of the opening.`;
  const src = v != null ? (it.vals[active.k].src === "ble" ? "from laser" : "typed") : "";
  box.innerHTML = `
    <div class="what"><span class="code">${esc(it.code)}</span><span class="desc">${esc(it.label)}</span><span class="field">${lab}</span>${e != null ? `<span class="est">estimate ${esc(fmt(e, it.kind))}</span>` : ""}</div>
    ${hint ? `<div class="sub">${hint}</div>` : ""}
    <div class="valrow ${flash ? "flash" : ""}">
      <span class="bigval ${v == null ? "empty" : ""}">${v != null ? esc(fmt(v, it.kind)) : "waiting…"}</span>
      <span class="sub">${v != null ? `${(v * 0.0254).toFixed(3)} m · ${v.toFixed(3)} in · ${src}` : (ble.connected ? "Press the measure button on the GLM" : "Connect the GLM or type a value")}</span>
      ${diff}
    </div>
    <div class="valrow"><input class="manual" id="manual" placeholder="Type e.g. 11' 2 1/2&quot; or 134.5 or 3.41m" inputmode="text" autocomplete="off"><button id="btnSet">Set</button></div>
    <div class="nav"><button id="btnMM" class="primary">⤢ Measuring mode</button><button id="btnPrev">◀ Prev</button><button id="btnNext">Next ▶</button><button id="btnUndo"${undoStack.length ? "" : " disabled"}>Undo</button><button id="btnClear">Clear</button></div>`;
  const inp = $("#manual");
  const setManual = () => { const x = parseLen(inp.value); if (x == null) { toast("Couldn't read that length"); return; } putValue(x, "manual"); };
  $("#btnSet").onclick = setManual;
  inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") setManual(); });
  $("#btnPrev").onclick = () => step(-1);
  $("#btnMM").onclick = () => mmOpen();
  $("#btnNext").onclick = () => step(1);
  $("#btnUndo").onclick = undo;
  $("#btnClear").onclick = () => { pushUndo(it, active.k); delete it.vals[active.k]; save(); renderAll(); };
}
function allFields() { const r = []; for (const it of orderedItems()) for (const [k] of fieldsOf(it)) r.push([it, k]); return r; }
function orderedItems() { const r = []; for (const kind of Object.keys(KINDS)) r.push(...cur.items.filter((i) => i.kind === kind)); return r; }
function setActive(id, k) { active = id ? { id, k } : null; renderActive(); renderPlan(); renderItems(); }
function step(d) {
  const all = allFields(); if (!all.length) return;
  let i = active ? all.findIndex(([it, k]) => it.id === active.id && k === active.k) : -1;
  i = (i + d + all.length) % all.length; setActive(all[i][0].id, all[i][1]);
}
function nextBlank() {
  const all = allFields(); let i = active ? all.findIndex(([it, k]) => it.id === active.id && k === active.k) : -1;
  for (let n = 1; n <= all.length; n++) { const [it, k] = all[(i + n) % all.length]; if (valOf(it, k) == null) return [it.id, k]; }
  return null;
}
function pushUndo(it, k) { undoStack.push({ sheet: cur.id, id: it.id, k, prev: it.vals[k] ? Object.assign({}, it.vals[k]) : null }); if (undoStack.length > 100) undoStack.shift(); }
function undo() {
  const u = undoStack.pop(); if (!u) return;
  const s = sheets.find((x) => x.id === u.sheet); const it = s && s.items.find((i) => i.id === u.id); if (!it) return;
  if (u.prev) it.vals[u.k] = u.prev; else delete it.vals[u.k];
  if (s !== cur) selectSheet(s.id);
  active = { id: u.id, k: u.k }; save(); renderAll(); toast("Undone");
}
function putValue(inches, src) {
  if (!cur) return;
  if (!active) { const nb = nextBlank(); if (!nb) { toast("No blank left. Tap a value to replace it."); return; } active = { id: nb[0], k: nb[1] }; }
  const it = cur.items.find((i) => i.id === active.id); if (!it) return;
  pushUndo(it, active.k);
  it.vals[active.k] = { in: Math.round(inches * 10000) / 10000, src, t: new Date().toISOString() };
  save();
  const filledId = active.id, filledK = active.k;
  if (opts.advance) { const nb = nextBlank(); if (nb) active = { id: nb[0], k: nb[1] }; }
  renderAll();
  // brief confirmation of what was filled
  toast(`${it.code} ${fieldsOf(it).find(([k]) => k === filledK)[1].toLowerCase()} = ${fmt(inches, it.kind)}`);
  if (active && (active.id !== filledId || active.k !== filledK)) { /* moved on */ } else renderActive(true);
}

// ---------- Bluetooth ----------
function log(msg) { const el = $("#log"); el.textContent = (new Date().toLocaleTimeString() + "  " + msg + "\n" + el.textContent).slice(0, 8000); }
function setConn(state, text) {
  const dot = $("#connDot"); dot.className = "dot " + (state === "on" ? "on" : state === "busy" ? "busy" : "off");
  $("#connStatus").textContent = text;
  $("#btnConnect").textContent = state === "on" ? "Disconnect" : "Connect GLM";
  if (typeof MM !== "undefined" && MM.open) mmRender();
}
function bleSupported() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
async function connect(anyDevice) {
  if (ble.connected) { ble.wantConnected = false; try { ble.device.gatt.disconnect(); } catch (e) {} return; }
  if (!bleSupported()) { showBleWarn(); return; }
  try {
    setConn("busy", "Choose your GLM…");
    const device = await navigator.bluetooth.requestDevice(anyDevice === true
      ? { acceptAllDevices: true, optionalServices: [GLM_SERVICE, MT_SERVICE] }
      : { filters: [{ services: [GLM_SERVICE] }, { services: [MT_SERVICE] }, { namePrefix: "GLM" }, { namePrefix: "Bosch" }], optionalServices: [GLM_SERVICE, MT_SERVICE] });
    log(`Picked "${device.name || "(no name)"}"`);
    if (ble.device !== device) device.addEventListener("gattserverdisconnected", onDisconnected);
    ble.device = device; ble.wantConnected = true;
    await openGatt();
    $("#bleHelp").classList.add("hidden");
  } catch (e) {
    ble.wantConnected = false;
    log("Connect failed: " + e.name + ": " + e.message);
    if (e.name === "NotFoundError" && /cancel/i.test(e.message)) { setConn("off", "GLM not connected"); showBleHelp(null); return; }
    setConn("off", "Connect failed");
    showBleHelp(e);
  }
}
async function openGatt() {
  ble.connecting = true;
  let lastErr;
  try {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        setConn("busy", `Connecting to ${ble.device.name || "GLM"}…${attempt > 1 ? ` (try ${attempt} of 4)` : ""}`);
        const server = await withTimeout(ble.device.gatt.connect(), 12000, "The GLM didn't answer in time");
        log("GATT connected (try " + attempt + ")");
        await sleep(500);
        let svc = null, kind = null;
        try { svc = await server.getPrimaryService(GLM_SERVICE); kind = "new"; } catch (e) {}
        if (!svc) { try { svc = await server.getPrimaryService(MT_SERVICE); kind = "mt"; } catch (e) {} }
        if (!svc) {
          let names = "none";
          try { names = (await server.getPrimaryServices()).map((x) => x.uuid).join(", ") || "none"; } catch (e2) {}
          log("Bosch services found: " + names);
          throw Object.assign(new Error("This GLM doesn't offer either Bosch measurement service"), { name: "NotSupportedError" });
        }
        log("Protocol: " + (kind === "new" ? "single characteristic (C0 55)" : "MT protocol (TX/RX)"));
        ble.kind = kind;
        if (kind === "new") {
          const ch = await svc.getCharacteristic(GLM_CHAR);
          const pr = ch.properties || {};
          log("Characteristic: " + ["read", "write", "writeWithoutResponse", "notify", "indicate"].filter((k) => pr[k]).join(", "));
          ch.removeEventListener("characteristicvaluechanged", onPacket);
          ch.addEventListener("characteristicvaluechanged", onPacket);
          ble.char = ch;
          await ch.startNotifications();
          log("Listening for measurements");
          try {
            if (pr.writeWithoutResponse && ch.writeValueWithoutResponse) await ch.writeValueWithoutResponse(GLM_SYNC_ON);
            else if (ch.writeValueWithResponse) await ch.writeValueWithResponse(GLM_SYNC_ON);
            else await ch.writeValue(GLM_SYNC_ON);
            log("Sync mode on");
          } catch (e) { log("Sync command failed (" + e.message + "); readings may still arrive"); }
        } else {
          const chars = await svc.getCharacteristics();
          const props = (c) => ["read", "write", "writeWithoutResponse", "notify", "indicate"].filter((k) => c.properties && c.properties[k]).join("+");
          log("Characteristics: " + chars.map((c) => c.uuid.slice(4, 8) + " (" + props(c) + ")").join(", "));
          const canNotify = (c) => c.properties && (c.properties.notify || c.properties.indicate);
          const canWrite = (c) => c.properties && (c.properties.write || c.properties.writeWithoutResponse);
          const rxs = chars.filter(canNotify);
          const tx = chars.find((c) => c.uuid === MT_TX && canWrite(c)) || chars.find(canWrite) || rxs[0];
          if (!rxs.length || !tx) throw Object.assign(new Error("No usable data channel on the GLM"), { name: "NotSupportedError" });
          ble.tx = tx; ble.mt = { buf: [], last: -1, seq: 0, q: Promise.resolve(), got: 0 };
          for (const c of rxs) {
            c.removeEventListener("characteristicvaluechanged", onMtPacket);
            c.addEventListener("characteristicvaluechanged", onMtPacket);
            await c.startNotifications();
          }
          log("Listening on " + rxs.map((c) => c.uuid.slice(4, 8)).join(", ") + "; writing to " + tx.uuid.slice(4, 8));
          try { await mtRequest(0x50, [0x40, 0x00]); log("Auto-sync request sent (MT)"); }
          catch (e) { log("Auto-sync command failed (" + e.message + ")"); }
          setTimeout(() => {
            if (ble.connected && ble.mt && !ble.mt.got) { log("No reply yet; also sending the newer sync command"); mtWrite(Array.from(GLM_SYNC_ON)); }
          }, 1500);
        }
        ble.connected = true;
        setConn("on", "Connected: " + (ble.device.name || "GLM"));
        keepAwake(true);
        renderActive();
        if (typeof mmOpen === "function") { if (MM.open) mmRender(); else mmOpen(); }
        return;
      } catch (e) {
        lastErr = e;
        log(`Try ${attempt} failed: ${e.name}: ${e.message}`);
        try { ble.device.gatt.disconnect(); } catch (e2) {}
        await sleep(700 * attempt);
      }
    }
    throw lastErr;
  } finally { ble.connecting = false; }
}
function showBleHelp(err) {
  const box = $("#bleHelp");
  const why = !err ? "No GLM was picked." :
    err.name === "NotFoundError" ? "No matching GLM showed up in the list." :
    err.name === "NotSupportedError" ? "The GLM connected, but it doesn't offer either Bosch measurement service the app knows. Copy the Bluetooth log and send it to Claude." :
    err.name === "SecurityError" ? "The browser blocked Bluetooth here. Open the app from its https link in Chrome or Edge." :
    `The GLM was found but the connection didn't hold (${esc(err.message)}).`;
  box.innerHTML = `<b>${why}</b>
    <ol>
      <li>On the GLM 50 C, switch Bluetooth on so the Bluetooth symbol shows in the display. It switches itself off after a few minutes with nothing connected.</li>
      <li>The GLM talks to one device at a time. Close the Bosch MeasureOn app and turn off Bluetooth on any phone that used it.</li>
      <li>On Windows, don't pair the GLM in Settings. If it's listed under Bluetooth &amp; devices, remove it, then try again here.</li>
      <li>Still stuck? Turn the GLM off and on, then tap Connect again.</li>
    </ol>
    <div class="helpbtns"><button id="bhRetry" class="primary">Try again</button><button id="bhAny">Show all nearby devices</button><button id="bhCopy">Copy Bluetooth log</button><button id="bhX">Hide</button></div>`;
  box.classList.remove("hidden");
  $("#bhRetry").onclick = () => connect();
  $("#bhAny").onclick = () => connect(true);
  $("#bhCopy").onclick = async () => { const t = $("#log").textContent; try { await navigator.clipboard.writeText(t); toast("Log copied"); } catch (e) { $("details.debug").open = true; toast("Open the log below and copy it"); } };
  $("#bhX").onclick = () => box.classList.add("hidden");
  if (typeof MM !== "undefined" && MM.open) mmClose();
}
async function onDisconnected() {
  if (ble.connecting) return; // openGatt handles its own retries
  ble.connected = false; keepAwake(false);
  log("Disconnected");
  if (ble.wantConnected) {
    setConn("busy", "Lost connection, reconnecting…");
    for (let i = 0; i < 5 && ble.wantConnected && !ble.connected; i++) {
      await new Promise((r) => setTimeout(r, 1500 + i * 1500));
      try { await openGatt(); return; } catch (e) { log("Reconnect " + (i + 1) + " failed: " + e.message); }
    }
    setConn("off", "Disconnected (GLM asleep?). Tap Connect again.");
  } else setConn("off", "GLM not connected");
  renderActive();
}
function mtWrite(bytes) {
  const tx = ble.tx; const data = new Uint8Array(bytes);
  const pr = tx.properties || {};
  const w = () => pr.write === false && pr.writeWithoutResponse && tx.writeValueWithoutResponse ? tx.writeValueWithoutResponse(data)
    : tx.writeValueWithResponse ? tx.writeValueWithResponse(data) : tx.writeValue(data);
  ble.mt.q = ble.mt.q.then(w).catch((e) => log("TX failed: " + e.message));
  return ble.mt.q;
}
function mtRequest(cmd, payload) {
  const frame = [0xC0, cmd, payload.length, ...payload]; frame.push(crc8(frame));
  const count = Math.ceil(frame.length / 19), seq = ble.mt.seq; ble.mt.seq = (ble.mt.seq + 1) % 15;
  let p;
  for (let i = 0; i < count; i++) p = mtWrite([(seq << 4) | (count - 1 - i), ...frame.slice(19 * i, 19 * (i + 1))]);
  log("tx " + frame.map((x) => x.toString(16).padStart(2, "0")).join(" "));
  return p;
}
function onMtPacket(ev) {
  const dv = ev.target.value; const b = Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
  log("rx " + b.map((x) => x.toString(16).padStart(2, "0")).join(" "));
  if (ble.mt) ble.mt.got++;
  if (!b.length || b[0] === 0xff) return; // ack for our own fragment
  // newer single-packet format
  if (b.length >= 11 && b[0] === 0xC0 && b[1] === 0x55 && b[2] === 0x10) { onPacket(ev); return; }
  // an unfragmented MT frame
  if ((b[0] & 0xC0) === 0xC0 && b.length > 3 && b[2] + 4 === b.length && crc8(b) === 0) { mtFrame(b); return; }
  const seq = b[0];
  mtWrite([0xff, seq, 0x00]); // ack every fragment
  const mt = ble.mt;
  if (seq !== mt.last - 1) mt.buf = [];
  mt.last = seq; mt.buf.push(...b.slice(1));
  if ((seq & 0x0f) !== 0) return;
  const f = mt.buf; mt.buf = [];
  if (crc8(f) !== 0) { log("Frame CRC error, ignored"); return; }
  mtFrame(f);
}
function mtFrame(f) {
  const type = (f[0] & 0xc0) >> 6;
  if (type !== 3) return; // responses to our own requests
  const cmd = f[1], len = f[2], p = f.slice(3, 3 + len);
  if (cmd !== 0x50 || p.length < 20) { log("Device message 0x" + cmd.toString(16)); return; }
  const v = new DataView(new Uint8Array(p).buffer);
  const mtype = p[0] & 0x1f, unit = (p[1] >> 6) & 1;
  const d0 = v.getFloat32(4, true), result = v.getFloat32(16, true);
  log(`Measurement type ${mtype}, unit ${unit ? "imperial" : "metric"}, result ${result}, d0 ${d0}`);
  const now = Date.now(), key = p.slice(0, 20).join(",");
  if (key === ble.lastPkt && now - ble.lastPktT < 1500) return;
  ble.lastPkt = key; ble.lastPktT = now;
  if (mtype !== 1) { toast("Switch the GLM to single-distance mode"); return; }
  if (!isFinite(result) || result <= 0 || result > 250) { log("ignored value " + result); return; }
  onReading(result / 0.0254);
}
function onPacket(ev) {
  const dv = ev.target.value; const b = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
  log("rx " + hex);
  if (b.length >= 11 && b[0] === 0xC0 && b[1] === 0x55 && b[2] === 0x10) {
    const now = Date.now();
    if (hex === ble.lastPkt && now - ble.lastPktT < 1500) return; // duplicate resend
    ble.lastPkt = hex; ble.lastPktT = now;
    const m = dv.getFloat32(7, true);
    if (!isFinite(m) || m <= 0 || m > 250) { log("ignored value " + m); return; }
    onReading(m / 0.0254);
  }
}
function onReading(inches) {
  lastReadingIn = inches;
  $("#lastReading").textContent = "Last reading " + ftin(inches) + "  (" + (inches * 0.0254).toFixed(3) + " m)";
  if (opts.beep) beep();
  if (navigator.vibrate) navigator.vibrate(60);
  if (typeof mmReading === "function") return mmReading(inches);
  putValue(inches, "ble");
}
let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 1320; g.gain.value = 0.08; o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.09);
  } catch (e) {}
}
let wakeLock = null;
async function keepAwake(on) {
  try { if (on && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen"); else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; } } catch (e) {}
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && ble.connected) keepAwake(true); });
function showBleWarn() {
  const w = $("#bleWarn");
  let why = "This browser can't use Bluetooth from a web page. Use Chrome or Edge on Windows, or Chrome on Android.";
  if (!window.isSecureContext) why = "Bluetooth needs the page to be opened over https (the hosted link), not as a file.";
  else if (/iPhone|iPad/.test(navigator.userAgent)) why = "iPhone and iPad browsers don't support Web Bluetooth. Use Android or a Windows laptop.";
  w.textContent = why + " You can still type measurements in.";
  w.classList.remove("hidden");
}

// ---------- room editor ----------
let edDraft = null;
function openEditor() {
  edDraft = JSON.parse(JSON.stringify(cur));
  $("#edName").value = edDraft.name;
  $("#edFloor").value = edDraft.floor || "";
  drawEditor();
  $("#dlgEdit").showModal();
}
function drawEditor() {
  const wl = edDraft.items.filter((i) => i.kind === "wall");
  const codes = wl.map((w) => w.code);
  const rowBtns = (id) => `<td class="act"><button type="button" data-up="${id}">↑</button><button type="button" data-dn="${id}">↓</button><button type="button" data-del="${id}">✕</button></td>`;
  $("#edWalls").innerHTML = wl.map((w) => `<tr data-id="${w.id}">
    <td class="code"><input data-f="code" value="${esc(w.code)}"></td>
    <td><input data-f="label" value="${esc(w.label)}"></td>
    <td class="num"><select data-f="dir">${Object.entries(DIRS).map(([k, d]) => `<option value="${k}"${w.dir === k ? " selected" : ""}>${d[2]}</option>`).join("")}</select></td>
    <td class="num"><input data-f="est" data-len="1" value="${w.est ? esc(ftin(w.est)) : ""}" placeholder="e.g. 11' 2&quot;"></td>${rowBtns(w.id)}</tr>`).join("");
  const op = edDraft.items.filter((i) => i.kind === "door" || i.kind === "window");
  $("#edOpen").innerHTML = op.map((d) => `<tr data-id="${d.id}">
    <td class="code"><input data-f="code" value="${esc(d.code)}"></td>
    <td><input data-f="label" value="${esc(d.label)}"></td>
    <td class="num"><select data-f="kind"><option value="door"${d.kind === "door" ? " selected" : ""}>Door</option><option value="window"${d.kind === "window" ? " selected" : ""}>Window</option></select></td>
    <td class="code"><select data-f="wall">${codes.map((c) => `<option${d.wall === c ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></td>
    <td class="num"><input data-f="estOff" data-len="1" value="${d.estOff != null ? esc(inchesOnly(d.estOff)) : ""}"></td>
    <td class="num"><input data-f="estW" data-len="1" value="${d.estW != null ? esc(inchesOnly(d.estW)) : ""}"></td>
    <td class="num"><select data-f="from"><option value="start"${d.from !== "end" ? " selected" : ""}>wall start</option><option value="end"${d.from === "end" ? " selected" : ""}>wall end</option></select></td>${rowBtns(d.id)}</tr>`).join("");
  const ex = edDraft.items.filter((i) => i.kind === "extra");
  $("#edExtra").innerHTML = ex.map((x) => `<tr data-id="${x.id}">
    <td class="code"><input data-f="code" value="${esc(x.code)}"></td>
    <td><input data-f="label" value="${esc(x.label)}"></td>
    <td class="num"><input data-f="est" data-len="1" value="${x.est ? esc(ftin(x.est)) : ""}"></td>${rowBtns(x.id)}</tr>`).join("");
  const dlg = $("#dlgEdit");
  dlg.querySelectorAll("tr[data-id] [data-f]").forEach((el) => el.addEventListener("change", () => {
    const it = edDraft.items.find((i) => i.id === el.closest("tr").dataset.id);
    const f = el.dataset.f;
    if (el.dataset.len) { const v = parseLen(el.value); if (el.value.trim() && v == null) { toast("Couldn't read that length"); return; } it[f] = v; }
    else if (f === "code" && it.kind === "wall") { const old = it.code; it.code = el.value.trim(); edDraft.items.forEach((o) => { if (o.wall === old) o.wall = it.code; }); }
    else it[f] = f === "code" ? el.value.trim() : el.value;
    drawEditor();
  }));
  const move = (id, d) => { const i = edDraft.items.findIndex((x) => x.id === id); const kind = edDraft.items[i].kind; let j = i + d;
    const same = (a, b) => (a === b) || ((a === "door" || a === "window") && (b === "door" || b === "window"));
    while (j >= 0 && j < edDraft.items.length && !same(edDraft.items[j].kind, kind)) j += d;
    if (j < 0 || j >= edDraft.items.length) return; const t = edDraft.items[i]; edDraft.items[i] = edDraft.items[j]; edDraft.items[j] = t; drawEditor(); };
  dlg.querySelectorAll("[data-up]").forEach((b) => (b.onclick = () => move(b.dataset.up, -1)));
  dlg.querySelectorAll("[data-dn]").forEach((b) => (b.onclick = () => move(b.dataset.dn, 1)));
  dlg.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => { const it = edDraft.items.find((i) => i.id === b.dataset.del);
    const n = Object.keys(it.vals || {}).length; if (n && !confirm(`${it.code} has ${n} measurement(s). Remove it?`)) return;
    edDraft.items = edDraft.items.filter((i) => i.id !== b.dataset.del); drawEditor(); }));
  // closure check
  const saved = cur; cur = edDraft; const o = outline(); cur = saved;
  $("#closure").textContent = wl.length ? (o.gap < 1 ? "Outline closes." : `Outline is open by ${ftin(o.gap)} (fine while estimating; the gap shows dashed on the plan).`) : "";
}
function nextCode(prefix, kind) { let n = 1; const have = new Set(edDraft.items.map((i) => i.code)); while (have.has(prefix + n)) n++; return prefix + n; }
function bindEditor() {
  $("#addWall").onclick = () => { const wl = edDraft.items.filter((i) => i.kind === "wall"); const last = wl[wl.length - 1];
    const order = ["E", "S", "W", "N"]; const dir = last ? order[(order.indexOf(last.dir) + 1) % 4] : "E";
    insertKind(item("wall", nextCode("Wall"), "", { dir, est: null })); };
  $("#addOpen").onclick = () => { const wl = edDraft.items.filter((i) => i.kind === "wall"); if (!wl.length) { toast("Add walls first"); return; }
    insertKind(item("door", nextCode("D"), "Door", { wall: wl[0].code, estOff: null, estW: 32, from: "start" })); };
  $("#addExtra").onclick = () => insertKind(item("extra", nextCode("X"), "", { est: null }));
  $("#btnRect").onclick = () => { const W = parseLen($("#qW").value), D = parseLen($("#qD").value);
    if (!W || !D) { toast("Enter width and depth"); return; }
    if (edDraft.items.some((i) => i.kind === "wall") && !confirm("Replace the current walls?")) return;
    const r = rectSheet("", W, D); edDraft.items = edDraft.items.filter((i) => i.kind !== "wall").concat(r.items.filter((i) => i.kind === "wall"));
    const wc = new Set(["N", "E", "S", "W"]); edDraft.items.forEach((i) => { if ((i.kind === "door" || i.kind === "window") && !wc.has(i.wall)) i.wall = "N"; });
    if (!edDraft.items.some((i) => i.kind === "extra")) edDraft.items.push(...r.items.filter((i) => i.kind === "extra"));
    drawEditor(); };
  $("#edSave").onclick = (ev) => {
    ev.preventDefault();
    const codes = edDraft.items.map((i) => i.code); const dup = codes.find((c, i) => codes.indexOf(c) !== i);
    if (dup) { toast(`Code ${dup} is used twice`); return; }
    edDraft.name = $("#edName").value.trim() || edDraft.name;
    edDraft.floor = $("#edFloor").value.trim();
    const i = sheets.findIndex((s) => s.id === cur.id); sheets[i] = edDraft; cur = edDraft;
    if (active && !cur.items.find((x) => x.id === active.id)) active = null;
    save(); $("#dlgEdit").close(); renderAll();
  };
}
function insertKind(it) {
  const grp = (k) => (k === "window" ? "door" : k);
  let idx = -1; edDraft.items.forEach((x, i) => { if (grp(x.kind) === grp(it.kind)) idx = i; });
  if (idx < 0) edDraft.items.push(it); else edDraft.items.splice(idx + 1, 0, it);
  drawEditor();
}

// ---------- import / export / print ----------
function download(name, text, type) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: type || "application/json" }));
  a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "worksheet";
function summary(s) {
  const out = { walls: {}, doors: {}, windows: {}, other: {} };
  const f16 = (v) => (v == null ? "" : fmt(v, "x"));
  for (const it of s.items) {
    if (it.kind === "wall") { const v = valOf(it, "len"); out.walls[it.code] = { text: v != null ? ftin(v) : "", in: v }; }
    else if (it.kind === "extra") { const v = valOf(it, "val"); out.other[it.code] = { label: it.label, text: v != null ? ftin(v) : "", in: v }; }
    else {
      const o = { wall: it.wall, offset_from: it.from === "end" ? "wall end" : "wall start" };
      for (const [k, lab] of fieldsOf(it)) { const v = valOf(it, k); o[k] = { text: f16(v), in: v }; }
      out[it.kind === "door" ? "doors" : "windows"][it.code] = o;
    }
  }
  return out;
}
function exportJSON() {
  const data = Object.assign({}, cur, { exported: new Date().toISOString(), summary: summary(cur) });
  download(`${slug(cur.name)}-${cur.date || "undated"}.json`, JSON.stringify(data, null, 2));
}
function exportCSV() {
  const rows = [["code", "description", "type", "wall", "field", "estimate_in", "measured_in", "measured_text", "source", "time"]];
  for (const it of orderedItems()) for (const [k, lab] of fieldsOf(it)) {
    const v = it.vals[k];
    rows.push([it.code, it.label, it.kind, it.wall || "", lab, estOf(it, k) ?? "", v ? v.in : "", v ? fmt(v.in, it.kind) : "", v ? v.src : "", v ? v.t : ""]);
  }
  download(`${slug(cur.name)}-${cur.date || "undated"}.csv`, rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n"), "text/csv");
}
function importFile(file) {
  const rd = new FileReader();
  rd.onload = () => importText(rd.result, file.name);
  rd.onerror = () => alert("Couldn't read that file: " + (rd.error && rd.error.message));
  rd.readAsText(file);
}
function importText(text, name) {
  try {
    text = String(text).replace(/^\uFEFF/, "").trim();
    if (!text.startsWith("{")) throw new Error((name ? `"${name}" ` : "That ") + "isn't a JSON file. If it came from Dropbox, open it from the Files app or download it first.");
    const d = JSON.parse(text);
    let list;
    if (d.format === "glm-layout/1" && Array.isArray(d.rooms)) { // room positions only: never touches measurements
      let n = 0;
      for (const r of d.rooms) { const s = sheets.find((x) => x.id === r.id) || sheets.find((x) => x.name === r.name && (x.floor || "") === (r.floor || "")); if (s && Array.isArray(r.pos)) { s.pos = r.pos; n++; } }
      save(); renderAll(); toast(`Placed ${n} of ${d.rooms.length} rooms`); return;
    }
    if (d.format === "glm-house/1" && Array.isArray(d.sheets)) list = d.sheets;
    else if (d.format === "glm-worksheet/1" && Array.isArray(d.items)) list = [d];
    else throw new Error("Not a worksheet or house file");
    // a room that's already here is merged, never duplicated: readings from both are kept (newest wins per reading)
    let merged = 0;
    sheets = sheets.filter((s) => !(s.name === "Example room" && s.items.every((i) => !Object.keys(i.vals || {}).length)));
    for (const x of list) {
      delete x.summary; delete x.exported;
      x.items.forEach((i) => { i.vals = i.vals || {}; i.id = i.id || uid(); });
      const at = sheets.findIndex((s) => s.id === x.id);
      if (at < 0) { sheets.push(x); continue; }
      const s = sheets[at], m = mergeSheet(s, x, 0);
      if (!m.pos && Array.isArray(x.pos)) m.pos = x.pos;
      if (!m.pos && Array.isArray(s.pos)) m.pos = s.pos;
      sheets[at] = m; merged++;
    }
    if (typeof mergeImportedCopies === "function") mergeImportedCopies(true);
    selectSheet(list[0].id);
    toast(merged ? `Imported ${list.length} room${list.length > 1 ? "s" : ""} (${merged} already here: readings merged)` : list.length === 1 ? "Imported " + list[0].name : `Imported ${list.length} rooms`);
  } catch (e) { alert("Couldn't import: " + e.message); }
}
function printSheet(filled, all) {
  const list = all ? sheets : [cur];
  const saved = cur, savedActive = active; active = null;
  $("#printArea").innerHTML = list.map((s, i) => { cur = s; return `<div class="pr-page"${i ? ' style="page-break-before:always"' : ""}>${sheetPrintHTML(s, filled)}</div>`; }).join("");
  cur = saved; active = savedActive;
  $("#dlgPrint").close();
  setTimeout(() => window.print(), 50);
}
function sheetPrintHTML(s, filled) {
  let h = `<div class="pr-head"><h1>${esc(s.name)}: measurement worksheet${s.floor ? `<span style="font-weight:400;font-size:12px"> · ${esc(s.floor)}</span>` : ""}</h1><div class="pr-meta">Date: ${filled && s.date ? `<b>${esc(s.date)}</b>` : "____________"} &nbsp; Measured by: ${filled && s.measured_by ? `<b>${esc(s.measured_by)}</b>` : "____________"}</div></div>`;
  // size the plan to fill whatever the tables leave on a Letter page (10.1 in usable at 96 px/in)
  let tableH = 0;
  for (const kind of Object.keys(KINDS)) { const n = s.items.filter((i) => i.kind === kind).length; if (n) tableH += 30 + 26 + n * 28 + 10; }
  const planH = Math.max(340, Math.min(720, 10.1 * 96 - 60 - 24 - tableH - 12));
  h += `<div class="pr-plan" style="height:${planH}px">${planSVG(true, filled)}</div>`;
  h += `<div class="pr-note">Gray numbers are estimates. Door and window offsets run from the dotted corner of their wall to the near edge of the opening.</div>`;
  for (const kind of Object.keys(KINDS)) {
    const list = s.items.filter((i) => i.kind === kind); if (!list.length) continue;
    const flds = KINDS[kind].fields;
    h += `<div class="pr-sec">${KINDS[kind].group}</div><table class="pr"><thead><tr><th>Code</th><th>Description</th>`;
    if (kind === "wall" || kind === "extra") h += `<th>Estimate</th><th>Measured</th><th>Notes</th>`;
    else h += `<th>Wall</th>` + flds.map(([, l]) => `<th>${l}</th>`).join("");
    h += `</tr></thead><tbody>`;
    for (const it of list) {
      h += `<tr><td class="c">${esc(it.code)}</td><td>${esc(it.label)}</td>`;
      if (kind === "wall" || kind === "extra") {
        const k = flds[0][0], v = valOf(it, k), e = estOf(it, k);
        h += `<td class="g">${e != null ? esc(ftin(e)) : ""}</td><td class="v" style="width:22%">${filled && v != null ? esc(ftin(v)) : ""}</td><td style="width:22%">${esc(it.note || "")}</td>`;
      } else {
        h += `<td>${esc(it.wall || "")} <span style="color:#888">(from ${it.from === "end" ? "end" : "start"})</span></td>` +
          flds.map(([k]) => { const v = valOf(it, k), e = estOf(it, k); return filled && v != null ? `<td class="v">${esc(fmt(v, "x"))}</td>` : `<td class="g">${e != null ? "~" + esc(inchesOnly(e)) : ""}</td>`; }).join("");
      }
      h += `</tr>`;
    }
    h += `</tbody></table>`;
  }
  return h;
}

// ---------- sheets ----------
function selectSheet(id) { cur = sheets.find((s) => s.id === id) || sheets[0] || null; active = null; save(); renderAll(); if (cur) { const nb = nextBlank(); if (nb) setActive(nb[0], nb[1]); } }
function bind() {
  $("#sheetSelect").onchange = (e) => selectSheet(e.target.value);
  $("#btnConnect").onclick = () => connect();
  $("#btnMeasure").onclick = () => mmOpen();
  $("#btnNew").onclick = () => { const name = prompt("Room name?", "New room"); if (!name) return; const s = newSheet(name); if (cur && cur.floor) s.floor = cur.floor; sheets.push(s); selectSheet(s.id); openEditor(); };
  $("#btnEdit").onclick = openEditor;
  $("#mImport").onclick = () => { $("#dlgMore").close(); $("#fileIn").click(); };
  $("#mExport").onclick = () => { $("#dlgMore").close(); exportJSON(); };
  $("#mPrint").onclick = () => { $("#dlgMore").close(); $("#dlgPrint").showModal(); };
  $("#btnImport").onclick = () => $("#fileIn").click();
  $("#fileIn").onchange = (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ""; };
  $("#btnExport").onclick = exportJSON;
  $("#btnPrint").onclick = () => $("#dlgPrint").showModal();
  $("#printBlank").onclick = () => printSheet(false);
  $("#printFilled").onclick = () => printSheet(true);
  $("#printAllBlank").onclick = () => printSheet(false, true);
  $("#printAllFilled").onclick = () => printSheet(true, true);
  $("#btnExportAll").onclick = () => download(`whole-house-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ format: "glm-house/1", name: "Whole house", exported: new Date().toISOString(), sheets }, null, 2));
  $("#btnMore").onclick = () => { $("#optDenom").value = String(opts.denom); $("#optBeep").checked = opts.beep; $("#optAdvance").checked = opts.advance; $("#dlgMore").showModal(); };
  $("#optDenom").onchange = (e) => { opts.denom = +e.target.value; save(); renderAll(); };
  $("#optBeep").onchange = (e) => { opts.beep = e.target.checked; save(); };
  $("#optAdvance").onchange = (e) => { opts.advance = e.target.checked; save(); };
  $("#btnDup").onclick = () => { const c = JSON.parse(JSON.stringify(cur)); c.id = uid(); c.name += " (copy)"; c.items.forEach((i) => (i.vals = {})); c.date = new Date().toISOString().slice(0, 10); sheets.push(c); $("#dlgMore").close(); selectSheet(c.id); toast("Copied with blank measurements"); };
  $("#btnRename").onclick = () => { const n = prompt("New name", cur.name); if (n) { cur.name = n; save(); renderAll(); } };
  $("#btnCsv").onclick = exportCSV;
  $("#btnPaste").onclick = () => { const t = prompt("Paste the whole file's text here"); if (t) { $("#dlgMore").close(); importText(t); } };
  $("#btnClearVals").onclick = () => { if (confirm("Clear every measurement on this worksheet?")) { cur.items.forEach((i) => (i.vals = {})); undoStack = []; save(); $("#dlgMore").close(); selectSheet(cur.id); } };
  $("#btnDelete").onclick = () => { $("#dlgMore").close(); deleteRooms([cur.id]); };
  $("#metaDate").onchange = (e) => { cur.date = e.target.value; save(); };
  $("#metaBy").onchange = (e) => { cur.measured_by = e.target.value; save(); };
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || document.querySelector("dialog[open]")) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { step(1); e.preventDefault(); }
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { step(-1); e.preventDefault(); }
    if ((e.ctrlKey || e.metaKey) && e.key === "z") { undo(); e.preventDefault(); }
  });
  bindEditor();
}

// ---------- start ----------
bind();
if (!sheets.length) sheets.push(rectSheet("Example room", 144, 120));
selectSheet(localStorage.getItem(LS_CUR));
if (!bleSupported() || !window.isSecureContext) showBleWarn();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
