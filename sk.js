/* Sketch mode (draw a room outline, snap it square, then measure) and the room navigator.
 * Uses globals from app.js (sheets, cur, newSheet, item, selectSheet, save, ftin, outline, valOf, fieldsOf, ...)
 * and mmOpen() from mm.js.
 */
"use strict";

// =====================================================================
// Geometry: turn a rough closed path into a rectilinear polygon
// =====================================================================
const SNAP = 6;          // inches: corners land on a 6" grid
const MIN_WALL = 12;     // inches: shorter jogs are treated as wobble

function rdp(pts, eps) {
  if (pts.length < 3) return pts.slice();
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
  let best = -1, bi = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const d = L < 1e-6 ? Math.hypot(p[0] - a[0], p[1] - a[1]) : Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / L;
    if (d > best) { best = d; bi = i; }
  }
  if (best <= eps) return [a, b];
  return rdp(pts.slice(0, bi + 1), eps).slice(0, -1).concat(rdp(pts.slice(bi), eps));
}
function rdpClosed(pts, eps) {
  // split at the point farthest from the first one so both halves are open paths
  let far = 0, fd = -1;
  pts.forEach((p, i) => { const d = Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]); if (d > fd) { fd = d; far = i; } });
  const a = rdp(pts.slice(0, far + 1), eps), b = rdp(pts.slice(far).concat([pts[0]]), eps);
  return a.slice(0, -1).concat(b.slice(0, -1));
}
function signedArea(v) { let a = 0; for (let i = 0; i < v.length; i++) { const p = v[i], q = v[(i + 1) % v.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }

/** pts: rough closed outline (world inches). Returns clockwise rectilinear vertices or null. */
function squareUp(pts, eps) {
  if (pts.length < 3) return null;
  const p = rdpClosed(pts, eps);
  // each piece of the outline becomes a horizontal or vertical run at an averaged position
  let segs = [];
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const H = Math.abs(dx) >= Math.abs(dy);
    segs.push({ H, w: len, c: H ? (a[1] + b[1]) / 2 : (a[0] + b[0]) / 2 });
  }
  for (let guard = 0; guard < 200; guard++) {
    // merge neighbours that run the same way (circular)
    let merged = true;
    while (merged && segs.length > 1) {
      merged = false;
      for (let i = 0; i < segs.length; i++) {
        const j = (i + 1) % segs.length; if (i === j) break;
        if (segs[i].H === segs[j].H) {
          const s = segs[i], t = segs[j], w = s.w + t.w;
          const m = { H: s.H, w, c: (s.c * s.w + t.c * t.w) / w };
          segs.splice(i, 1, m); segs.splice(j > i ? j : 0, 1); merged = true; break;
        }
      }
    }
    if (segs.length < 4) return null;
    // corners: where each run meets the next
    const n = segs.length, v = [];
    for (let i = 0; i < n; i++) { const s = segs[i], t = segs[(i + 1) % n]; v.push(s.H ? [t.c, s.c] : [s.c, t.c]); }
    // run i spans corner i-1 .. corner i; drop the shortest one if it's just a wobble
    let shortest = -1, sl = Infinity;
    for (let i = 0; i < n; i++) { const a = v[(i - 1 + n) % n], b = v[i]; const L = Math.hypot(b[0] - a[0], b[1] - a[1]); segs[i].len = L; if (L < sl) { sl = L; shortest = i; } }
    if (sl < MIN_WALL) { segs.splice(shortest, 1); continue; }
    // snap positions to the grid; if that collapses a run, go round again
    const snapped = segs.map((s) => Object.assign({}, s, { c: Math.round(s.c / SNAP) * SNAP }));
    const vs = [];
    for (let i = 0; i < n; i++) { const s = snapped[i], t = snapped[(i + 1) % n]; vs.push(s.H ? [t.c, s.c] : [s.c, t.c]); }
    let zero = -1;
    for (let i = 0; i < n; i++) { const a = vs[(i - 1 + n) % n], b = vs[i]; if (Math.hypot(b[0] - a[0], b[1] - a[1]) < SNAP / 2) { zero = i; break; } }
    if (zero >= 0) { segs.splice(zero, 1); continue; }
    let out = vs;
    if (signedArea(out) < 0) out = out.slice().reverse(); // clockwise on a y-down screen
    if (Math.abs(signedArea(out)) < 144 * 4) return null; // under ~4 sq ft: not a room
    return out;
  }
  return null;
}

/** Build worksheet walls from clockwise rectilinear vertices: start at the NW corner, codes by the side each wall faces. */
function fromNW(v) {
  let s = 0;
  v.forEach((p, i) => { const q = v[s]; if (p[1] < q[1] - 0.01 || (Math.abs(p[1] - q[1]) < 0.01 && p[0] < q[0])) s = i; });
  return v.slice(s).concat(v.slice(0, s));
}
function wallsFromPolygon(v) {
  const r = fromNW(v);
  const runs = r.map((p, i) => {
    const q = r[(i + 1) % r.length], dx = q[0] - p[0], dy = q[1] - p[1];
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "E" : "W") : (dy > 0 ? "S" : "N");
    return { dir, len: Math.hypot(dx, dy) };
  });
  const FACE = { E: "N", S: "E", W: "S", N: "W" }, NAME = { N: "North", E: "East", S: "South", W: "West" };
  const count = {}, seen = {};
  runs.forEach((w) => (count[FACE[w.dir]] = (count[FACE[w.dir]] || 0) + 1));
  return runs.map((w) => {
    const f = FACE[w.dir]; seen[f] = (seen[f] || 0) + 1;
    const multi = count[f] > 1;
    return item("wall", f + (multi ? seen[f] : ""), NAME[f] + " wall" + (multi ? " " + seen[f] : ""), { dir: w.dir, est: Math.round(w.len * 10) / 10 });
  });
}

// =====================================================================
// Sketch mode UI
// =====================================================================
const SK = { open: false, mode: "free", stroke: [], pts: [], hover: null, poly: null, raw: null, span: 360, cx: 0, cy: 0, drawing: false, floor: "" };
const SK_SPANS = [96, 144, 216, 288, 360, 480, 600, 840, 1200];

function skBuild() {
  const el = document.createElement("div");
  el.id = "sk"; el.className = "sk hidden";
  el.innerHTML = `
    <div class="sk-top">
      <button class="mm-x" id="skClose" aria-label="Close">✕</button>
      <div class="sk-title"><b>Sketch a room</b><span>Top of the screen is north</span></div>
      <div class="sk-seg" role="tablist">
        <button data-mode="free" class="on">✎ Free<span class="wide-only">hand</span></button>
        <button data-mode="lines">⟋ <span class="wide-only">Straight </span>Lines</button>
      </div>
    </div>
    <div class="sk-stage" id="skStage">
      <svg id="skSvg" xmlns="http://www.w3.org/2000/svg"></svg>
      <div class="sk-tools">
        <button id="skZoomIn" aria-label="Zoom in">+</button>
        <button id="skZoomOut" aria-label="Zoom out">−</button>
        <button id="skUndo" aria-label="Undo">↶</button>
        <button id="skClear" aria-label="Start over">⟲</button>
      </div>
      <div class="sk-scale" id="skScale"></div>
    </div>
    <div class="sk-panel" id="skPanel"></div>`;
  document.body.appendChild(el);
  $("#skClose").onclick = skClose;
  el.querySelectorAll(".sk-seg button").forEach((b) => (b.onclick = () => { SK.mode = b.dataset.mode; skReset(); }));
  $("#skZoomIn").onclick = () => skZoom(-1);
  $("#skZoomOut").onclick = () => skZoom(1);
  $("#skUndo").onclick = skUndo;
  $("#skClear").onclick = skReset;
  const svg = $("#skSvg");
  svg.addEventListener("pointerdown", skDown);
  svg.addEventListener("pointermove", skMove);
  svg.addEventListener("pointerup", skUp);
  svg.addEventListener("pointercancel", () => { SK.drawing = false; SK.stroke = []; skRender(); });
  svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && !SK.drawing) { SK.hover = null; skRender(); } });
  svg.addEventListener("wheel", (e) => { e.preventDefault(); skZoom(e.deltaY > 0 ? 1 : -1); }, { passive: false });
  window.addEventListener("resize", () => SK.open && skRender());
}
function skOpen() {
  closeNav();
  SK.open = true; SK.floor = (cur && cur.floor) || "";
  $("#sk").classList.remove("hidden"); document.body.classList.add("mm-on");
  skReset();
}
function skClose() { SK.open = false; $("#sk").classList.add("hidden"); document.body.classList.remove("mm-on"); }
function skReset() {
  SK.stroke = []; SK.pts = []; SK.poly = null; SK.raw = null; SK.hover = null; SK.drawing = false;
  document.querySelectorAll("#sk .sk-seg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === SK.mode));
  skRender(); skPanel();
}
function skZoom(d) {
  let i = SK_SPANS.findIndex((s) => s >= SK.span); if (i < 0) i = SK_SPANS.length - 1;
  SK.span = SK_SPANS[Math.max(0, Math.min(SK_SPANS.length - 1, i + d))]; skRender();
}
function skUndo() {
  if (SK.poly) { SK.poly = null; if (SK.mode === "free") SK.raw = null; skRender(); skPanel(); return; }
  if (SK.pts.length) { SK.pts.pop(); skRender(); skPanel(); }
}
function skView() {
  const r = $("#skStage").getBoundingClientRect();
  const w = Math.max(r.width, 50), h = Math.max(r.height, 50);
  const k = SK.span / Math.min(w, h); // inches per pixel
  return { x: SK.cx - (w * k) / 2, y: SK.cy - (h * k) / 2, w: w * k, h: h * k, k };
}
function skWorld(e) {
  const svg = $("#skSvg"), pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
  const p = pt.matrixTransform(svg.getScreenCTM().inverse()); return [p.x, p.y];
}
// straight-lines mode: next corner goes straight across or down from the last one, on the 6" grid,
// and lines up with the first corner when it's close so the outline closes cleanly
function skSnapNext(p) {
  const g = (x) => Math.round(x / SNAP) * SNAP;
  if (!SK.pts.length) return [g(p[0]), g(p[1])];
  const a = SK.pts[SK.pts.length - 1], dx = p[0] - a[0], dy = p[1] - a[1];
  let q = Math.abs(dx) >= Math.abs(dy) ? [g(p[0]), a[1]] : [a[0], g(p[1])];
  const s = SK.pts[0], tol = skView().k * 18;
  if (SK.pts.length >= 2) {
    if (q[1] === a[1] && Math.abs(q[0] - s[0]) < tol) q[0] = s[0];
    if (q[0] === a[0] && Math.abs(q[1] - s[1]) < tol) q[1] = s[1];
  }
  return q;
}
function skNearStart(q) { return SK.pts.length >= 3 && Math.hypot(q[0] - SK.pts[0][0], q[1] - SK.pts[0][1]) < skView().k * 26; }
function skDown(e) {
  if (SK.poly) return;
  e.preventDefault(); $("#skSvg").setPointerCapture(e.pointerId);
  SK.drawing = true;
  const p = skWorld(e);
  if (SK.mode === "free") { SK.stroke = [p]; SK.raw = null; }
  else SK.hover = skSnapNext(p);
  skRender();
}
function skMove(e) {
  if (SK.poly) return;
  const p = skWorld(e);
  if (SK.mode === "free") {
    if (!SK.drawing) return;
    const l = SK.stroke[SK.stroke.length - 1];
    if (Math.hypot(p[0] - l[0], p[1] - l[1]) > skView().k * 2) { SK.stroke.push(p); skRender(); }
  } else if (SK.drawing || e.pointerType === "mouse") { SK.hover = skSnapNext(p); skRender(); }
}
function skUp(e) {
  if (!SK.drawing) return;
  SK.drawing = false;
  if (SK.mode === "free") {
    const pts = SK.stroke; SK.stroke = [];
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    if (pts.length < 8 || size < 36) { skRender(); return toast("Draw the whole outline in one stroke"); }
    SK.raw = pts;
    const poly = squareUp(pts, Math.max(size * 0.035, 6));
    if (!poly) { skRender(); return toast("Couldn't square that up. Try again with clearer corners."); }
    SK.poly = poly; chirp(1);
  } else {
    const q = SK.hover || skSnapNext(skWorld(e));
    if (skNearStart(q)) return skCloseLines();
    const l = SK.pts[SK.pts.length - 1];
    if (!l || q[0] !== l[0] || q[1] !== l[1]) SK.pts.push(q);
    if (e.pointerType !== "mouse") SK.hover = null;
  }
  skRender(); skPanel();
}
function skCloseLines() {
  if (SK.pts.length < 3) return toast("Add at least 3 corners first");
  const poly = squareUp(SK.pts, 1);
  if (!poly) return toast("Couldn't close that shape. Undo a corner or two.");
  SK.raw = SK.pts.slice(); SK.poly = poly; SK.hover = null; chirp(1);
  skRender(); skPanel();
}
function skDims(v) {
  // dimension labels just outside each wall
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const a = v[i], b = v[(i + 1) % v.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const nx = (b[1] - a[1]) / L, ny = -(b[0] - a[0]) / L; // outward for clockwise y-down
    out.push({ x: (a[0] + b[0]) / 2 + nx, y: (a[1] + b[1]) / 2 + ny, nx, ny, L, H: Math.abs(nx) < 0.5 });
  }
  return out;
}
function skRender() {
  if (!SK.open) return;
  const V = skView(), k = V.k, svg = $("#skSvg");
  svg.setAttribute("viewBox", `${V.x} ${V.y} ${V.w} ${V.h}`);
  const px = (n) => n * k;
  let g = `<defs>
    <pattern id="skG1" width="12" height="12" patternUnits="userSpaceOnUse"><path d="M12 0H0V12" fill="none" stroke="#22345a" stroke-width="${px(1)}"/></pattern>
    <pattern id="skG5" width="60" height="60" patternUnits="userSpaceOnUse"><rect width="60" height="60" fill="url(#skG1)"/><path d="M60 0H0V60" fill="none" stroke="#34507f" stroke-width="${px(1.5)}"/></pattern>
    <filter id="skGlow" filterUnits="userSpaceOnUse" x="${V.x}" y="${V.y}" width="${V.w}" height="${V.h}"><feGaussianBlur stdDeviation="${px(4)}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  </defs>
  <rect x="${V.x}" y="${V.y}" width="${V.w}" height="${V.h}" fill="#0b1220"/>
  <rect x="${Math.floor(V.x / 60) * 60}" y="${Math.floor(V.y / 60) * 60}" width="${V.w + 120}" height="${V.h + 120}" fill="url(#skG5)"/>`;
  const line = (pts, close, attrs) => `<path d="M${pts.map((p) => p.join(",")).join("L")}${close ? "Z" : ""}" fill="none" ${attrs}/>`;
  // rough input
  if (SK.mode === "free" && SK.stroke.length > 1) g += line(SK.stroke, false, `stroke="#93c5fd" stroke-width="${px(4)}" stroke-linecap="round" stroke-linejoin="round"`);
  if (SK.raw && SK.poly) g += line(SK.raw, SK.mode === "free", `stroke="#93c5fd" stroke-opacity=".35" stroke-width="${px(3)}" stroke-dasharray="${px(6)} ${px(6)}" stroke-linecap="round"`);
  // straight-lines in progress
  if (!SK.poly && SK.mode === "lines" && SK.pts.length) {
    g += line(SK.pts, false, `stroke="#e2e8f0" stroke-width="${px(4)}" stroke-linecap="round" stroke-linejoin="round"`);
    const h = SK.hover;
    if (h) {
      const a = SK.pts[SK.pts.length - 1], L = Math.hypot(h[0] - a[0], h[1] - a[1]);
      const closing = skNearStart(h);
      g += line([a, closing ? SK.pts[0] : h], false, `stroke="#fbbf24" stroke-width="${px(3)}" stroke-dasharray="${px(8)} ${px(6)}"`);
      if (L > 0 && !closing) g += `<g transform="translate(${(a[0] + h[0]) / 2},${(a[1] + h[1]) / 2})"><rect x="${px(-34)}" y="${px(-30)}" width="${px(68)}" height="${px(22)}" rx="${px(11)}" fill="#fbbf24"/><text y="${px(-14)}" text-anchor="middle" font-size="${px(13)}" font-weight="800" fill="#0b1220">${esc(ftin(L, 2))}</text></g>`;
    }
    SK.pts.forEach((p, i) => (g += `<circle cx="${p[0]}" cy="${p[1]}" r="${px(i === 0 ? 9 : 5)}" fill="${i === 0 ? "#34d399" : "#e2e8f0"}" ${i === 0 && SK.pts.length >= 3 ? `stroke="#34d399" stroke-opacity=".35" stroke-width="${px(14)}"` : ""}/>`));
    if (h) g += `<circle cx="${h[0]}" cy="${h[1]}" r="${px(6)}" fill="#fbbf24"/>`;
  } else if (!SK.poly && SK.mode === "lines" && SK.hover) {
    g += `<circle cx="${SK.hover[0]}" cy="${SK.hover[1]}" r="${px(6)}" fill="#fbbf24"/>`;
  }
  // the squared-up room
  if (SK.poly) {
    const v = fromNW(SK.poly);
    g += `<polygon points="${v.map((p) => p.join(",")).join(" ")}" fill="rgba(52,211,153,.10)" stroke="#34d399" stroke-width="${px(5)}" stroke-linejoin="miter" filter="url(#skGlow)" class="sk-pop"/>`;
    const walls = wallsFromPolygon(v);
    skDims(v).forEach((d, i) => {
      const off = px(d.H ? 22 : 16), x = d.x + d.nx * off, y = d.y + d.ny * off;
      const anchor = d.H ? "middle" : d.nx > 0 ? "start" : "end";
      g += `<text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="middle" font-size="${px(14)}" font-weight="800" fill="#e2e8f0">${esc(walls[i].code)} <tspan fill="#94a3b8" font-weight="600">~${esc(ftin(d.L, 2))}</tspan></text>`;
    });
    v.forEach((p) => (g += `<rect x="${p[0] - px(4)}" y="${p[1] - px(4)}" width="${px(8)}" height="${px(8)}" fill="#34d399"/>`));
  }
  // empty-state hint drawn on the paper
  if (!SK.poly && !SK.stroke.length && !SK.pts.length) {
    g += `<text x="${SK.cx}" y="${SK.cy - px(10)}" text-anchor="middle" font-size="${px(18)}" font-weight="800" fill="#475569">${SK.mode === "free" ? "Draw the room outline in one stroke" : "Tap each corner, then tap the green dot"}</text>
          <text x="${SK.cx}" y="${SK.cy + px(16)}" text-anchor="middle" font-size="${px(13)}" fill="#475569">It snaps to straight walls and right angles</text>`;
  }
  svg.innerHTML = g;
  $("#skScale").innerHTML = `<i></i> 1 ft &nbsp;·&nbsp; bold line every 5 ft`;
  $("#skUndo").disabled = !SK.poly && !SK.pts.length;
}
function skPanel() {
  const p = $("#skPanel");
  if (!SK.poly) {
    const n = SK.pts.length;
    p.innerHTML = SK.mode === "free"
      ? `<div class="sk-hint"><b>Draw with your finger or mouse.</b> Go all the way around the room in one stroke. Rough is fine: it straightens the walls and squares the corners when you lift.</div>`
      : `<div class="sk-hint"><b>${n ? `${n} corner${n > 1 ? "s" : ""}.` : "Tap where the first corner goes."}</b> ${n ? "Keep tapping corners clockwise or counter-clockwise. Walls snap straight across or down. Tap the green dot to close." : "Then tap each corner in order around the room."}</div>
         ${n >= 3 ? `<div class="mm-btns"><button class="mm-b primary" id="skCloseBtn">Close the shape</button></div>` : ""}`;
    const c = $("#skCloseBtn"); if (c) c.onclick = skCloseLines;
    return;
  }
  const walls = wallsFromPolygon(SK.poly);
  const floors = [...new Set(sheets.map((s) => s.floor).filter(Boolean))];
  const defName = "Room " + (sheets.length + 1);
  p.innerHTML = `
    <div class="sk-ok"><span class="sk-badge"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span><div><b>${walls.length} walls, squared up</b><span>Sizes are rough. The laser fills in the real ones.</span></div></div>
    <div class="sk-form">
      <label>Room name<input id="skName" placeholder="${esc(defName)}" autocomplete="off"></label>
      <label>Floor<input id="skFloor" list="skFloors" value="${esc(SK.floor)}" placeholder="e.g. First floor"><datalist id="skFloors">${floors.map((f) => `<option>${esc(f)}</option>`).join("")}</datalist></label>
    </div>
    <label class="sk-chk"><input type="checkbox" id="skCeil" checked> Add ceiling height</label>
    <div class="mm-btns"><button class="mm-b" id="skRedo">Redraw</button><button class="mm-b accept" id="skGo">Measure it ▶</button></div>
    <button class="sk-link" id="skSave">Save without measuring</button>`;
  $("#skRedo").onclick = () => { SK.mode === "lines" ? (SK.poly = null, SK.pts = [], SK.raw = null) : (SK.poly = null, SK.raw = null); skRender(); skPanel(); };
  $("#skGo").onclick = () => skCreate(true);
  $("#skSave").onclick = () => skCreate(false);
}
function skCreate(measure) {
  const name = ($("#skName").value || "").trim() || $("#skName").placeholder;
  const floor = ($("#skFloor").value || "").trim();
  const s = newSheet(name);
  if (floor) s.floor = floor;
  s.items = wallsFromPolygon(SK.poly);
  if (s.items.length === 4) {
    const w = s.items.find((i) => i.dir === "E"), d = s.items.find((i) => i.dir === "S");
    s.items.push(item("extra", "Diag", "Diagonal, NW corner to SE corner", { est: Math.round(Math.hypot(w.est, d.est) * 10) / 10 }));
  }
  if ($("#skCeil").checked) s.items.push(item("extra", "Ceil", "Ceiling height", { est: null }));
  s.sketch = SK.poly.map((p) => [Math.round(p[0]), Math.round(p[1])]);
  // keep rooms of the same floor together in the list
  const last = floor ? sheets.map((x) => x.floor).lastIndexOf(floor) : -1;
  if (last >= 0) sheets.splice(last + 1, 0, s); else sheets.push(s);
  skClose(); selectSheet(s.id);
  toast(`${name} created`);
  if (measure) mmOpen();
}

// =====================================================================
// Room navigator
// =====================================================================
const NAV = { select: false, picked: new Set(), q: "" };
function progressOf(s) { let n = 0, d = 0; for (const it of s.items) for (const [k] of KINDS[it.kind].fields) { n++; if (it.vals && it.vals[k]) d++; } return { n, d }; }
function thumbSVG(s) {
  const saved = cur; cur = s; const o = outline(); cur = saved;
  if (!o.segs.length) return `<svg viewBox="0 0 100 70"><text x="50" y="40" text-anchor="middle" font-size="9" fill="#9ca3af">No walls yet</text></svg>`;
  const xs = o.pts.map((p) => p[0]), ys = o.pts.map((p) => p[1]);
  const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys);
  const span = Math.max(maxx - minx, maxy - miny, 24), pad = span * 0.09;
  let g = `<polygon points="${o.pts.map((p) => p.join(",")).join(" ")}" fill="#eef2ff" stroke="none"/>`;
  for (const q of o.segs) {
    const done = valOf(q.w, "len") != null;
    g += `<line x1="${q.x0}" y1="${q.y0}" x2="${q.x1}" y2="${q.y1}" stroke="${done ? "#16a34a" : "#334155"}" stroke-width="${span * (done ? 0.045 : 0.03)}" stroke-linecap="square"/>`;
  }
  return `<svg viewBox="${minx - pad} ${miny - pad} ${maxx - minx + 2 * pad} ${maxy - miny + 2 * pad}" preserveAspectRatio="xMidYMid meet">${g}</svg>`;
}
function navBuild() {
  const el = document.createElement("div");
  el.id = "nav"; el.className = "rnav hidden";
  el.innerHTML = `
    <div class="nav-top">
      <button class="nav-x" id="navClose" aria-label="Close">✕</button>
      <h2>Rooms</h2>
      <input id="navQ" type="search" placeholder="Find a room" autocomplete="off">
      <button id="navHome">⌂ Whole home</button>
      <button id="navSel">Select</button>
    </div>
    <div class="nav-body" id="navBody"></div>
    <div class="nav-bar hidden" id="navBar"><span id="navCount"></span><button id="navAll">All</button><button id="navNone">None</button><button class="danger" id="navDel">Delete</button></div>`;
  document.body.appendChild(el);
  $("#navClose").onclick = closeNav;
  $("#navHome").onclick = () => whOpen();
  $("#navQ").oninput = (e) => { NAV.q = e.target.value.trim().toLowerCase(); navRender(); };
  $("#navSel").onclick = () => { NAV.select = !NAV.select; NAV.picked.clear(); navRender(); };
  $("#navAll").onclick = () => { navVisible().forEach((s) => NAV.picked.add(s.id)); navRender(); };
  $("#navNone").onclick = () => { NAV.picked.clear(); navRender(); };
  $("#navDel").onclick = () => deleteRooms([...NAV.picked]);
  el.addEventListener("keydown", (e) => { if (e.key === "Escape") closeNav(); });
}
function openNav() { NAV.select = false; NAV.picked.clear(); $("#nav").classList.remove("hidden"); document.body.classList.add("mm-on"); navRender(); const c = document.querySelector("#navBody .nav-card.cur"); if (c) c.scrollIntoView({ block: "center" }); }
function closeNav() { const n = $("#nav"); if (!n || n.classList.contains("hidden")) return; n.classList.add("hidden"); document.body.classList.remove("mm-on"); }
function navVisible() { return sheets.filter((s) => !NAV.q || s.name.toLowerCase().includes(NAV.q) || (s.floor || "").toLowerCase().includes(NAV.q)); }
function navRender() {
  const list = navVisible(), floors = [];
  for (const s of list) { const f = s.floor || "Rooms"; if (!floors.includes(f)) floors.push(f); }
  let h = `<div class="nav-grid nav-new">
      <button class="nav-card nav-add" id="navSketch"><span class="nav-plus">✎</span><b>Sketch a room</b><small>Draw the outline, then measure</small></button>
      <button class="nav-card nav-add" id="navTable"><span class="nav-plus">＋</span><b>New room from walls</b><small>Type walls in the room editor</small></button>
    </div>`;
  for (const f of floors) {
    const rooms = list.filter((s) => (s.floor || "Rooms") === f);
    const tot = rooms.reduce((a, s) => { const p = progressOf(s); a.n += p.n; a.d += p.d; return a; }, { n: 0, d: 0 });
    h += `<h3>${esc(f)} <small>${rooms.length} room${rooms.length > 1 ? "s" : ""} · ${tot.d}/${tot.n} measured</small></h3><div class="nav-grid">`;
    for (const s of rooms) {
      const p = progressOf(s), pct = p.n ? Math.round((100 * p.d) / p.n) : 0, picked = NAV.picked.has(s.id);
      h += `<div class="nav-card${cur && s.id === cur.id ? " cur" : ""}${picked ? " picked" : ""}" data-id="${s.id}" tabindex="0">
        <div class="nav-th">${thumbSVG(s)}${pct === 100 ? `<span class="nav-done">✓</span>` : ""}${NAV.select ? `<span class="nav-ck">${picked ? "✓" : ""}</span>` : ""}</div>
        <div class="nav-nm">${esc(s.name)}</div>
        <div class="nav-pr"><div style="width:${pct}%"></div></div>
        <div class="nav-ft"><small>${p.d}/${p.n}</small>${NAV.select ? "" : `<button class="nav-ren" data-ren="${s.id}" title="Rename room" aria-label="Rename ${esc(s.name)}">✎</button><button class="nav-mm" data-mm="${s.id}" title="Measuring mode" aria-label="Measure ${esc(s.name)}">⤢</button><button class="nav-del" data-del="${s.id}" title="Delete room" aria-label="Delete ${esc(s.name)}">🗑</button>`}</div>
      </div>`;
    }
    h += `</div>`;
  }
  if (!list.length) h += `<p class="nav-empty">No rooms match “${esc(NAV.q)}”.</p>`;
  $("#navBody").innerHTML = h;
  $("#navSel").textContent = NAV.select ? "Cancel" : "Select";
  $("#navSel").classList.toggle("on", NAV.select);
  $("#navBar").classList.toggle("hidden", !NAV.select);
  $("#navCount").textContent = `${NAV.picked.size} selected`;
  $("#navDel").disabled = !NAV.picked.size;
  $("#navSketch").onclick = skOpen;
  $("#navTable").onclick = () => { closeNav(); $("#btnNew").click(); };
  $("#navBody").querySelectorAll(".nav-card[data-id]").forEach((c) => {
    const go = () => {
      if (NAV.select) { NAV.picked.has(c.dataset.id) ? NAV.picked.delete(c.dataset.id) : NAV.picked.add(c.dataset.id); navRender(); return; }
      closeNav(); selectSheet(c.dataset.id);
    };
    c.onclick = go; c.onkeydown = (e) => { if (e.key === "Enter") go(); };
  });
  $("#navBody").querySelectorAll("[data-mm]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); closeNav(); selectSheet(b.dataset.mm); mmOpen(); }));
  $("#navBody").querySelectorAll("[data-ren]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); renameRoom(b.dataset.ren); }));
  $("#navBody").querySelectorAll("[data-del]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); deleteRooms([b.dataset.del]); }));
}
function renameRoom(id) {
  const s = sheets.find((x) => x.id === id); if (!s) return;
  const n = (prompt("Room name", s.name) || "").trim();
  if (!n || n === s.name) return;
  s.name = n; save(); renderAll();
  if (!$("#nav").classList.contains("hidden")) navRender();
  toast("Renamed to " + n);
}
let lastDeleted = null;
function deleteRooms(ids) {
  if (!ids.length) return;
  const gone = sheets.filter((s) => ids.includes(s.id));
  const measured = gone.reduce((a, s) => a + progressOf(s).d, 0);
  const what = gone.length === 1 ? `"${gone[0].name}"` : `${gone.length} rooms`;
  if (!confirm(`Delete ${what}?${measured ? ` This removes ${measured} measurement${measured > 1 ? "s" : ""}.` : ""}`)) return;
  lastDeleted = { items: gone.map((s) => ({ s, at: sheets.indexOf(s) })), cur: cur && cur.id };
  sheets = sheets.filter((s) => !ids.includes(s.id));
  if (!sheets.length) sheets.push(rectSheet("Example room", 144, 120));
  const keep = cur && !ids.includes(cur.id) ? cur.id : sheets[0].id;
  NAV.picked.clear(); NAV.select = false;
  selectSheet(keep);
  if (!$("#nav").classList.contains("hidden")) navRender();
  undoToast(`Deleted ${what}`, restoreDeleted);
}
function restoreDeleted() {
  const d = lastDeleted; if (!d) return; lastDeleted = null;
  sheets = sheets.filter((s) => s.name !== "Example room" || s.items.some((i) => Object.keys(i.vals || {}).length));
  d.items.sort((a, b) => a.at - b.at).forEach(({ s, at }) => sheets.splice(Math.min(at, sheets.length), 0, s));
  selectSheet(d.cur && sheets.some((s) => s.id === d.cur) ? d.cur : cur.id);
  if (!$("#nav").classList.contains("hidden")) navRender();
  toast("Restored");
}
function undoToast(msg, fn) {
  const t = $("#toast");
  t.innerHTML = `${esc(msg)} <button id="toastUndo">Undo</button>`;
  t.classList.add("show", "act");
  $("#toastUndo").onclick = () => { t.classList.remove("show", "act"); fn(); };
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show", "act"), 7000);
}

// ---------- hook up ----------
skBuild(); navBuild();
$("#btnRooms").onclick = openNav;
$("#btnSketch").onclick = skOpen;
