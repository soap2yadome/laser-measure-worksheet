/* Whole-home view: every room on a floor drawn in place. Tap a room to open it; Arrange to drag rooms into position.
 * A room's place is sheet.pos = [x, y]: the top-left corner of its outline, in inches on that floor (top = north).
 */
"use strict";

const WH = { open: false, floor: null, k: 1, cx: 0, cy: 0, arrange: false, ptrs: new Map(), gesture: null, fitted: {} };

const WH_LABELS = new Map();
// during a pan or pinch only the camera moves; the full redraw (labels sized for the zoom) follows when it settles
function whCamera() { const v = whView(); $("#whSvg").setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`); clearTimeout(WH.settle); WH.settle = setTimeout(whRender, 180); }
function whBuild() {
  const el = document.createElement("div");
  el.id = "wh"; el.className = "wh hidden";
  el.innerHTML = `
    <div class="sk-top">
      <button class="mm-x" id="whClose" aria-label="Close">✕</button>
      <div class="sk-title"><b>Whole home</b><span id="whSub"></span></div>
      <div class="sk-seg" id="whFloors"></div>
    </div>
    <div class="sk-stage" id="whStage">
      <svg id="whSvg" xmlns="http://www.w3.org/2000/svg"></svg>
      <div class="sk-tools">
        <button id="whIn" aria-label="Zoom in">+</button>
        <button id="whOut" aria-label="Zoom out">−</button>
        <button id="whFit" aria-label="Fit" title="Fit the floor">⤧</button>
      </div>
      <div class="wh-legend"><span><i class="l0"></i>Not started</span><span><i class="l1"></i>In progress</span><span><i class="l2"></i>Done</span></div>
      <button class="wh-arr" id="whArr">✥ Arrange rooms</button>
    </div>`;
  document.body.appendChild(el);
  $("#whClose").onclick = whClose;
  $("#whIn").onclick = () => whZoomAt(1 / 1.35);
  $("#whOut").onclick = () => whZoomAt(1.35);
  $("#whFit").onclick = () => { whFit(); whRender(); };
  $("#whArr").onclick = () => { WH.arrange = !WH.arrange; whRender(); if (WH.arrange) toast("Drag rooms to move them. Tap Done when finished."); };
  const svg = $("#whSvg");
  svg.addEventListener("pointerdown", whDown);
  svg.addEventListener("pointermove", whMove);
  svg.addEventListener("pointerup", whUp);
  svg.addEventListener("pointercancel", whUp);
  svg.addEventListener("wheel", (e) => { e.preventDefault(); whZoomAt(e.deltaY > 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY); }, { passive: false });
  window.addEventListener("resize", () => WH.open && whRender());
}
function whFloors() { const f = []; for (const s of sheets) { const x = s.floor || "Rooms"; if (!f.includes(x)) f.push(x); } return f; }
function whOpen(floor) {
  closeNav();
  const floors = whFloors();
  WH.floor = floor || (cur && (cur.floor || "Rooms")) || floors[0];
  if (!floors.includes(WH.floor)) WH.floor = floors[0];
  WH.open = true; WH.arrange = false;
  $("#wh").classList.remove("hidden"); document.body.classList.add("mm-on");
  whFit(); whRender();
}
function whClose() { WH.open = false; $("#wh").classList.add("hidden"); document.body.classList.remove("mm-on"); save(); }

/** Rooms on the current floor with world-space outlines. Unplaced rooms get a temporary spot to the right. */
function whRooms() {
  const list = sheets.filter((s) => (s.floor || "Rooms") === WH.floor);
  const rooms = list.map((s) => {
    const saved = cur; cur = s; const o = outline(); cur = saved;
    if (!o.segs.length) return null;
    const xs = o.pts.map((p) => p[0]), ys = o.pts.map((p) => p[1]);
    const minx = Math.min(...xs), miny = Math.min(...ys);
    return { s, o, minx, miny, w: Math.max(...xs) - minx, h: Math.max(...ys) - miny, placed: Array.isArray(s.pos) };
  }).filter(Boolean);
  const placed = rooms.filter((r) => r.placed), loose = rooms.filter((r) => !r.placed);
  for (const r of placed) { r.x = r.s.pos[0]; r.y = r.s.pos[1]; }
  if (placed.length) { // a column (or more) to the right of the floor
    const b = whBounds(placed); let X = b.x + b.w + 120, Y = b.y, colW = 0;
    for (const r of loose) { if (Y > b.y && Y + r.h > b.y + Math.max(b.h, 240)) { X += colW + 60; Y = b.y; colW = 0; } r.x = X; r.y = Y; Y += r.h + 60; colW = Math.max(colW, r.w); }
  } else { // nothing placed: lay them out in rows
    let X = 0, Y = 0, rowH = 0;
    for (const r of loose) { if (X > 0 && X + r.w > 1400) { X = 0; Y += rowH + 60; rowH = 0; } r.x = X; r.y = Y; X += r.w + 60; rowH = Math.max(rowH, r.h); }
  }
  for (const r of rooms) r.world = r.o.pts.slice(0, -1).map((p) => [p[0] - r.minx + r.x, p[1] - r.miny + r.y]);
  return rooms;
}
function whBounds(rooms) {
  if (!rooms.length) return { x: 0, y: 0, w: 240, h: 240 };
  const x0 = Math.min(...rooms.map((r) => r.x)), y0 = Math.min(...rooms.map((r) => r.y));
  const x1 = Math.max(...rooms.map((r) => r.x + r.w)), y1 = Math.max(...rooms.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function whFit() {
  const b = whBounds(whRooms()), r = $("#whStage").getBoundingClientRect();
  // keep clear of the zoom buttons (right), the legend (top) and the Arrange button (bottom)
  const W = Math.max(r.width - (r.width < 600 ? 24 : 132), 100), H = Math.max(r.height - 130, 100);
  WH.k = Math.max(b.w / W, b.h / H) * 1.04; WH.cx = b.x + b.w / 2; WH.cy = b.y + b.h / 2 - 4 * WH.k;
}
function whView() { const r = $("#whStage").getBoundingClientRect(); const w = r.width * WH.k, h = r.height * WH.k; return { x: WH.cx - w / 2, y: WH.cy - h / 2, w, h, rect: r }; }
function whWorld(cx, cy) { const v = whView(); return [v.x + (cx - v.rect.left) * WH.k, v.y + (cy - v.rect.top) * WH.k]; }
function whZoomAt(f, cx, cy) {
  const v = whView(); if (cx == null) { cx = v.rect.left + v.rect.width / 2; cy = v.rect.top + v.rect.height / 2; }
  const p = whWorld(cx, cy);
  WH.k = Math.min(Math.max(WH.k * f, 0.05), 40);
  const q = whWorld(cx, cy); WH.cx += p[0] - q[0]; WH.cy += p[1] - q[1];
  whCamera();
}
function inPoly(x, y, v) { let c = false; for (let i = 0, j = v.length - 1; i < v.length; j = i++) { const a = v[i], b = v[j]; if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
/** Where to put a room's label: the inside point with the most room around it (handles L-shaped rooms). */
function whLabelSpot(v) {
  const xs = v.map((p) => p[0]), ys = v.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  // free run left/right and up/down from a point, to the nearest wall crossing that run
  const reach = (x, y) => {
    let l = x - x0, r = x1 - x, u = y - y0, d = y1 - y;
    for (let i = 0; i < v.length; i++) {
      const a = v[i], b = v[(i + 1) % v.length];
      if (a[0] === b[0] && Math.min(a[1], b[1]) <= y && y <= Math.max(a[1], b[1])) { if (a[0] <= x) l = Math.min(l, x - a[0]); else r = Math.min(r, a[0] - x); }
      if (a[1] === b[1] && Math.min(a[0], b[0]) <= x && x <= Math.max(a[0], b[0])) { if (a[1] <= y) u = Math.min(u, y - a[1]); else d = Math.min(d, a[1] - y); }
    }
    return { hw: Math.min(l, r), hh: Math.min(u, d) };
  };
  let best = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, hw: (x1 - x0) / 2, hh: (y1 - y0) / 2, score: -1 };
  const N = 16;
  for (let i = 1; i < N; i++) for (let j = 1; j < N; j++) {
    const x = x0 + ((x1 - x0) * i) / N, y = y0 + ((y1 - y0) * j) / N;
    if (!inPoly(x, y, v)) continue;
    const q = reach(x, y), score = Math.min(q.hw / 3, q.hh) + 0.01 * (q.hw + q.hh); // labels are wide, so favour width
    if (score > best.score) best = { x, y, hw: q.hw, hh: q.hh, score };
  }
  return best;
}
function whStatus(s) { const p = progressOf(s); return p.n && p.d === p.n ? 2 : p.d ? 1 : 0; }
function shortName(n) { return n.replace(/\s*\(.*\)\s*$/, "").trim() || n; }
function whRender() {
  if (!WH.open) return;
  const floors = whFloors();
  $("#whFloors").innerHTML = floors.map((f) => `<button data-f="${esc(f)}" class="${f === WH.floor ? "on" : ""}">${esc(f)}</button>`).join("");
  $("#whFloors").querySelectorAll("button").forEach((b) => (b.onclick = () => { WH.floor = b.dataset.f; WH.arrange = false; whFit(); whRender(); }));
  const rooms = whRooms(), v = whView(), k = WH.k, px = (n) => n * k;
  const tot = rooms.reduce((a, r) => { const p = progressOf(r.s); a.n += p.n; a.d += p.d; return a; }, { n: 0, d: 0 });
  $("#whSub").textContent = `${rooms.length} rooms · ${tot.d}/${tot.n} measured · tap a room to open it`;
  const svg = $("#whSvg");
  svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`);
  const FILL = ["rgba(148,163,184,.10)", "rgba(251,191,36,.16)", "rgba(52,211,153,.18)"];
  const EDGE = ["#64748b", "#fbbf24", "#34d399"];
  let g = `<defs>
    <pattern id="whG1" width="12" height="12" patternUnits="userSpaceOnUse"><path d="M12 0H0V12" fill="none" stroke="#16223b" stroke-width="${px(1)}"/></pattern>
    <pattern id="whG5" width="60" height="60" patternUnits="userSpaceOnUse"><rect width="60" height="60" fill="url(#whG1)"/><path d="M60 0H0V60" fill="none" stroke="#1f2f52" stroke-width="${px(1)}"/></pattern>
  </defs><rect x="${v.x}" y="${v.y}" width="${v.w}" height="${v.h}" fill="#0b1220"/>`;
  if (k < 6) g += `<rect x="${Math.floor(v.x / 60) * 60}" y="${Math.floor(v.y / 60) * 60}" width="${v.w + 120}" height="${v.h + 120}" fill="url(#whG5)"/>`;
  const unplaced = rooms.filter((r) => !r.placed);
  if (unplaced.length && rooms.length > unplaced.length) {
    const b = whBounds(unplaced);
    g += `<rect x="${b.x - 30}" y="${b.y - 30}" width="${b.w + 60}" height="${b.h + 60}" rx="${px(12)}" fill="none" stroke="#334155" stroke-dasharray="${px(6)} ${px(6)}" stroke-width="${px(1.5)}"/>
          <text x="${b.x - 30}" y="${b.y - 30 - px(8)}" font-size="${px(12)}" fill="#64748b" font-weight="700">NOT PLACED YET · use Arrange to drag them in</text>`;
  }
  for (const r of rooms) {
    const st = whStatus(r.s), isCur = cur && r.s.id === cur.id;
    const pts = r.world.map((p) => p.join(",")).join(" ");
    g += `<g class="wh-room${WH.arrange ? " drag" : ""}" data-id="${r.s.id}">`;
    g += `<polygon points="${pts}" fill="${FILL[st]}" stroke="${isCur ? "#60a5fa" : EDGE[st]}" stroke-width="${px(isCur ? 3.5 : 2)}" stroke-linejoin="miter" ${r.placed ? "" : `stroke-dasharray="${px(5)} ${px(4)}"`}/>`;
    // measured walls drawn bolder in green
    r.o.segs.forEach((q) => {
      if (valOf(q.w, "len") == null) return;
      const a = [q.x0 - r.minx + r.x, q.y0 - r.miny + r.y], b = [q.x1 - r.minx + r.x, q.y1 - r.miny + r.y];
      g += `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="#34d399" stroke-width="${px(4)}" stroke-linecap="square"/>`;
    });
    // label sized to fit the room
    const nm = shortName(r.s.name), p = progressOf(r.s);
    const key = r.s.id + JSON.stringify(r.o.pts);
    let rel = WH_LABELS.get(key);
    if (!rel) { const q = whLabelSpot(r.world); rel = { dx: q.x - r.x, dy: q.y - r.y, hw: q.hw, hh: q.hh }; WH_LABELS.set(key, rel); }
    const L = { x: r.x + rel.dx, y: r.y + rel.dy, hw: rel.hw, hh: rel.hh };
    const fs = Math.min((2 * L.hw) / Math.max(nm.length * 0.58, 3), L.hh * 0.45, px(18));
    if (fs > px(6.5)) {
      const cx = L.x, cy = L.y;
      g += `<text x="${cx}" y="${cy - fs * 0.2}" text-anchor="middle" font-size="${fs}" font-weight="800" fill="#e2e8f0">${esc(nm)}</text>`;
      if (r.h > fs * 2.6) g += `<text x="${cx}" y="${cy + fs * 1.05}" text-anchor="middle" font-size="${fs * 0.72}" fill="${st === 2 ? "#34d399" : "#94a3b8"}">${st === 2 ? "✓ done" : `${p.d}/${p.n}`}</text>`;
    } else if (st === 2) {
      g += `<text x="${L.x}" y="${L.y}" text-anchor="middle" dominant-baseline="middle" font-size="${Math.min(L.hw, L.hh)}" fill="#34d399">✓</text>`;
    }
    g += `</g>`;
  }
  if (!rooms.length) g += `<text x="${WH.cx}" y="${WH.cy}" text-anchor="middle" font-size="${px(16)}" fill="#64748b">No rooms with walls on this floor yet</text>`;
  // north arrow, top-left of the view
  const ax = v.x + px(30), ay = v.y + px(80);
  g += `<g fill="#64748b"><path d="M${ax},${ay - px(14)} l${px(8)},${px(18)} l${px(-16)},0 z"/><text x="${ax}" y="${ay + px(18)}" font-size="${px(11)}" text-anchor="middle" font-weight="700">N</text></g>`;
  svg.innerHTML = g;
  $("#whArr").textContent = WH.arrange ? "✓ Done arranging" : "✥ Arrange rooms";
  $("#whArr").classList.toggle("on", WH.arrange);
}

// ---------- gestures: drag to pan, pinch or wheel to zoom, tap a room to open it, drag a room in Arrange ----------
function whDown(e) {
  $("#whSvg").setPointerCapture(e.pointerId);
  WH.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (WH.ptrs.size === 2) {
    const [a, b] = [...WH.ptrs.values()];
    WH.gesture = { type: "pinch", d: Math.hypot(a.x - b.x, a.y - b.y), k: WH.k, mid: [(a.x + b.x) / 2, (a.y + b.y) / 2], world: whWorld((a.x + b.x) / 2, (a.y + b.y) / 2) };
    return;
  }
  const g = e.target.closest && e.target.closest(".wh-room");
  const id = g && g.dataset.id;
  WH.gesture = { type: "tap", id, x0: e.clientX, y0: e.clientY, cx: WH.cx, cy: WH.cy, moved: false };
  if (WH.arrange && id) {
    const r = whRooms().find((q) => q.s.id === id);
    WH.gesture.room = { id, x: r.x, y: r.y, w0: whWorld(e.clientX, e.clientY) };
  }
}
function whMove(e) {
  if (!WH.ptrs.has(e.pointerId)) return;
  WH.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const G = WH.gesture; if (!G) return;
  if (G.type === "pinch" && WH.ptrs.size === 2) {
    const [a, b] = [...WH.ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    WH.k = Math.min(Math.max(G.k * (G.d / d), 0.05), 40);
    const mid = [(a.x + b.x) / 2, (a.y + b.y) / 2], q = whWorld(mid[0], mid[1]);
    WH.cx += G.world[0] - q[0]; WH.cy += G.world[1] - q[1];
    whCamera(); return;
  }
  const dx = e.clientX - G.x0, dy = e.clientY - G.y0;
  if (!G.moved && Math.hypot(dx, dy) < 7) return;
  G.moved = true;
  if (G.room) {
    const w = whWorld(e.clientX, e.clientY), s = sheets.find((x) => x.id === G.room.id);
    s.pos = [Math.round((G.room.x + w[0] - G.room.w0[0]) / 6) * 6, Math.round((G.room.y + w[1] - G.room.w0[1]) / 6) * 6];
    whRender();
  } else { WH.cx = G.cx - dx * WH.k; WH.cy = G.cy - dy * WH.k; whCamera(); }
}
function whUp(e) {
  WH.ptrs.delete(e.pointerId);
  const G = WH.gesture;
  if (!G) return;
  if (G.type === "pinch") {
    if (WH.ptrs.size === 1) { const [a] = [...WH.ptrs.values()]; WH.gesture = { type: "tap", x0: a.x, y0: a.y, cx: WH.cx, cy: WH.cy, moved: true }; }
    else if (WH.ptrs.size === 0) { WH.gesture = null; whRender(); }
    return;
  }
  WH.gesture = null;
  if (G.room && G.moved) { save(); return; }
  if (G.moved) { whRender(); return; }
  if (!G.moved && G.id && !WH.arrange) { whClose(); selectSheet(G.id); toast("Opened " + sheets.find((s) => s.id === G.id).name); }
}

whBuild();
$("#btnHome").onclick = () => whOpen();
