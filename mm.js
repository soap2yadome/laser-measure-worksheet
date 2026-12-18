/* Measuring mode: a full-screen, plan-first view for taking readings.
 * Uses globals from app.js (cur, active, opts, ble, outline, fieldsOf, valOf, estOf, fmt, ftin, ...).
 */
"use strict";

const MM = { open: false, pending: null, typing: false, done: false };
const AMBER = "#fbbf24", LASER = "#ff3b30", GREEN = "#34d399", WALL = "#64748b", INK = "#e2e8f0";

const FIELD_HELP = {
  wall: { len: ["Wall length", "Corner to corner. Put the back of the GLM against one corner and aim at the other."] },
  door: {
    off: ["Offset to the opening", "From the marked corner along the wall to the near edge of the opening (inside of the jamb)."],
    w: ["Opening width", "Jamb to jamb, inside the frame."],
    h: ["Opening height", "Floor to the underside of the head jamb."],
    trim: ["Casing width", "Width of the door trim on the wall."],
  },
  window: {
    off: ["Offset to the window", "From the marked corner to the near edge of the window opening."],
    w: ["Window width", "Inside edge to inside edge."],
    h: ["Window height", "Inside bottom to inside top."],
    sill: ["Sill height", "Floor to the top of the sill."],
  },
};

function mmBuild() {
  const el = document.createElement("div");
  el.id = "mm"; el.className = "mm hidden";
  el.innerHTML = `
    <div class="mm-top">
      <button class="mm-x" id="mmClose" aria-label="Close">✕</button>
      <div class="mm-room"><div class="mm-name" id="mmName"></div><div class="mm-sub" id="mmSub"></div></div>
      <button class="mm-bt" id="mmBt"><span class="dot" id="mmDot"></span><span id="mmBtText"></span></button>
    </div>
    <div class="mm-prog"><div class="mm-prog-bar" id="mmBar"></div></div>
    <div class="mm-body">
      <div class="mm-stage">
        <div class="mm-task" id="mmTask"></div>
        <div class="mm-plan" id="mmPlan"></div>
        <div class="mm-inset hidden" id="mmInset"></div>
      </div>
      <div class="mm-panel" id="mmPanel"></div>
    </div>`;
  document.body.appendChild(el);
  $("#mmClose").onclick = mmClose;
  $("#mmBt").onclick = () => { if (!ble.connected) connect(); };
}

function mmOpen() {
  if (!cur) return;
  if (!active) { const nb = nextBlank(); if (nb) active = { id: nb[0], k: nb[1] }; }
  MM.open = true; MM.done = !active; MM.typing = false;
  $("#mm").classList.remove("hidden");
  document.body.classList.add("mm-on");
  keepAwake(true);
  mmRender();
}
function mmClose() {
  MM.open = false; MM.pending = null; MM.typing = false;
  $("#mm").classList.add("hidden");
  document.body.classList.remove("mm-on");
  if (!ble.connected) keepAwake(false);
  renderAll();
}

// ---------- actions ----------
function mmStore(inches, src) {
  if (!active) { const nb = nextBlank(); if (!nb) { MM.done = true; mmRender(); return; } active = { id: nb[0], k: nb[1] }; }
  const it = cur.items.find((i) => i.id === active.id); if (!it) return;
  const prev = it.vals[active.k] ? Object.assign({}, it.vals[active.k]) : null;
  pushUndo(it, active.k);
  it.vals[active.k] = { in: Math.round(inches * 10000) / 10000, src, t: new Date().toISOString() };
  save();
  MM.pending = { id: it.id, k: active.k, prev };
  MM.typing = false; MM.done = false;
  mmRender(true);
}
function mmReading(inches) {
  if (!MM.open) mmOpen();
  if (MM.done) return toast("Room complete. Tap a wall to re-measure it.");
  if (MM.pending) mmAdvance(true); // a new reading accepts the one on screen
  if (MM.done) return toast("Room complete. Tap a wall to re-measure it.");
  mmStore(inches, "ble");
}
function mmAccept() { mmAdvance(false); chirp(2); }
function mmAdvance(silent) {
  MM.pending = null;
  const nb = nextBlank();
  if (nb) active = { id: nb[0], k: nb[1] }; else { MM.done = true; }
  if (!silent) mmRender(); else mmRender();
}
function mmRemeasure() {
  const p = MM.pending; if (!p) return;
  const it = cur.items.find((i) => i.id === p.id);
  if (it) { if (p.prev) it.vals[p.k] = p.prev; else delete it.vals[p.k]; undoStack.pop(); save(); }
  MM.pending = null; active = { id: p.id, k: p.k };
  mmRender();
}
function mmGo(d) {
  MM.pending = null; MM.done = false; MM.typing = false;
  const all = allFields(); if (!all.length) return;
  let i = active ? all.findIndex(([it, k]) => it.id === active.id && k === active.k) : -1;
  i = (i + d + all.length) % all.length; active = { id: all[i][0].id, k: all[i][1] };
  mmRender();
}
function mmPick(id) {
  const it = cur.items.find((i) => i.id === id); if (!it) return;
  const k = (fieldsOf(it).find(([k]) => valOf(it, k) == null) || fieldsOf(it)[0])[0];
  MM.pending = null; MM.done = false; MM.typing = false; active = { id, k }; mmRender();
}
function chirp(n) {
  if (!opts.beep) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < n; i++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime + i * 0.11;
      o.frequency.value = 880 + i * 440; g.gain.setValueAtTime(0.07, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      o.connect(g); g.connect(audioCtx.destination); o.start(t); o.stop(t + 0.1);
    }
  } catch (e) {}
}

// ---------- rendering ----------
function mmProgress() {
  let n = 0, d = 0; for (const [it, k] of allFields()) { n++; if (valOf(it, k) != null) d++; }
  return [d, n];
}
function mmRender(fresh) {
  if (!MM.open) return;
  const [d, n] = mmProgress();
  $("#mmName").textContent = cur.name;
  $("#mmSub").textContent = `${cur.floor ? cur.floor + " · " : ""}${d} of ${n} measured`;
  $("#mmBar").style.width = (n ? (100 * d) / n : 0) + "%";
  $("#mmDot").className = "dot " + (ble.connected ? "on" : "off");
  $("#mmBtText").textContent = ble.connected ? (ble.device && ble.device.name) || "GLM" : "Connect GLM";
  const it = !MM.done && active && cur.items.find((i) => i.id === active.id);
  // task banner
  if (it) {
    const [title, help] = mmHelp(it, active.k);
    const e = estOf(it, active.k);
    $("#mmTask").innerHTML = `<div class="mm-code k-${it.kind}">${esc(it.code)}</div>
      <div class="mm-tt"><div class="mm-title">${esc(title)}</div><div class="mm-what">${esc(it.label)}${it.wall ? ` · on ${esc(it.wall)}` : ""}${e != null ? ` · plan says <b>${esc(fmt(e, it.kind))}</b>` : ""}</div></div>`;
    $("#mmTask").classList.remove("hidden");
  } else $("#mmTask").classList.add("hidden");
  // plan + inset
  $("#mmPlan").innerHTML = mmPlanSVG(it, it && active.k);
  $("#mmPlan").querySelectorAll("[data-id]").forEach((g) => g.addEventListener("click", () => mmPick(g.dataset.id)));
  const inset = it ? mmInsetSVG(it, active.k) : "";
  $("#mmInset").innerHTML = inset; $("#mmInset").classList.toggle("hidden", !inset);
  mmPanel(it, fresh);
}
function mmHelp(it, k) {
  const h = FIELD_HELP[it.kind] && FIELD_HELP[it.kind][k];
  if (h) return h;
  if (/ceil|height/i.test(it.label + it.code)) return [it.label, "Floor straight up to the ceiling. Stand the GLM on the floor and aim up."];
  if (/diag/i.test(it.label + it.code)) return [it.label, "Corner to opposite corner, along the dashed line."];
  return [it.label || it.code, "Take this measurement and it fills in automatically."];
}
function mmPanel(it, fresh) {
  const P = $("#mmPanel");
  if (MM.done || !it) {
    const rows = cur.items.filter((i) => i.kind === "wall").map((w) => {
      const v = valOf(w, "len"), e = w.est; const dd = v != null && e != null ? v - e : null;
      return `<tr><td class="c">${esc(w.code)}</td><td>${v != null ? esc(ftin(v)) : "—"}</td><td class="${dd != null && Math.abs(dd) > 3 ? "bad" : "ok"}">${dd != null ? (dd >= 0 ? "+" : "−") + esc(fmt(Math.abs(dd), "x")) : ""}</td></tr>`; }).join("");
    const nextRoom = sheets.find((s) => s.id !== cur.id && s.items.some((i) => fieldsOf(i).some(([k]) => !(i.vals && i.vals[k]))));
    P.innerHTML = `<div class="mm-done"><div class="mm-check">✓</div><div class="mm-dt">Room complete</div>
      <div class="mm-ds">Every blank on ${esc(cur.name)} is filled. Tap any wall on the plan to re-measure it.</div>
      <div style="max-height:28vh;overflow:auto"><table class="mm-sum"><tr><th>Wall</th><th>Measured</th><th>vs plan</th></tr>${rows}</table></div></div>
      <div class="mm-btns">${nextRoom ? `<button class="mm-b primary" id="mmNextRoom">Next room: ${esc(nextRoom.name)} ▶</button>` : ""}<button class="mm-b" id="mmFinish">Close</button></div>`;
    if (nextRoom) $("#mmNextRoom").onclick = () => { selectSheet(nextRoom.id); mmOpen(); };
    $("#mmFinish").onclick = mmClose;
    return;
  }
  const v = valOf(it, active.k), e = estOf(it, active.k);
  if (MM.typing) {
    P.innerHTML = `<div class="mm-type"><input id="mmIn" placeholder="11' 2 1/2&quot;  or  134.5  or  3.41m" autocomplete="off"><button class="mm-b primary" id="mmSet">Set</button></div>
      <div class="mm-btns"><button class="mm-b" id="mmCancel">Cancel</button></div>`;
    const inp = $("#mmIn"); inp.focus();
    const set = () => { const x = parseLen(inp.value); if (x == null) return toast("Couldn't read that length"); mmStore(x, "manual"); };
    $("#mmSet").onclick = set; inp.onkeydown = (ev) => { if (ev.key === "Enter") set(); };
    $("#mmCancel").onclick = () => { MM.typing = false; mmRender(); };
    return;
  }
  if (MM.pending) {
    const dd = e != null ? v - e : null;
    const big = dd != null && Math.abs(dd) > Math.max(3, Math.abs(e) * 0.08);
    P.innerHTML = `<div class="mm-review ${fresh ? "pop" : ""}">
        <div class="mm-val">${esc(fmt(v, it.kind))}</div>
        <div class="mm-meta">${(v * 0.0254).toFixed(3)} m · ${v.toFixed(2)} in${dd != null ? ` · <span class="${big ? "bad" : "ok"}">${dd >= 0 ? "+" : "−"}${esc(fmt(Math.abs(dd), "x"))} vs plan</span>` : ""}</div>
        ${big ? `<div class="mm-warn">That's well off the plan. Worth a second shot?</div>` : ""}
      </div>
      <div class="mm-btns two"><button class="mm-b" id="mmRe">↻ Re-measure</button><button class="mm-b accept" id="mmOk">✓ Accept</button></div>
      <div class="mm-hint">Or just take the next measurement: this one is accepted and the next reading goes to the next blank.</div>`;
    $("#mmRe").onclick = mmRemeasure; $("#mmOk").onclick = mmAccept;
    return;
  }
  const helpTxt = mmHelp(it, active.k)[1];
  P.innerHTML = `<div class="mm-wait">
      <div class="mm-pulse"><span></span><svg viewBox="0 0 40 40"><rect x="6" y="10" width="20" height="20" rx="4" fill="#e2e8f0"/><rect x="9" y="14" width="14" height="6" rx="1" fill="#1e293b"/><line x1="26" y1="20" x2="38" y2="20" stroke="${LASER}" stroke-width="2.5" stroke-dasharray="3 2"/></svg></div>
      <div class="mm-wt"><b>${ble.connected ? "Press measure on the GLM" : "Connect the GLM, or type it in"}</b><span>${esc(helpTxt)}</span>${v != null ? `<span class="mm-had">Current value ${esc(fmt(v, it.kind))}. A new reading replaces it.</span>` : ""}</div>
    </div>
    ${ble.connected ? "" : `<button class="mm-b primary wide" id="mmConn">Connect GLM</button>`}
    <div class="mm-btns three"><button class="mm-b" id="mmBack">◀ Back</button><button class="mm-b" id="mmType">⌨ Type</button><button class="mm-b" id="mmSkip">Skip ▶</button></div>`;
  $("#mmBack").onclick = () => mmGo(-1);
  $("#mmSkip").onclick = () => mmGo(1);
  $("#mmType").onclick = () => { MM.typing = true; mmRender(); };
  if (!ble.connected) $("#mmConn").onclick = connect;
}

// ---------- drawings ----------
function mmPlanSVG(target, k) {
  const o = outline();
  if (!o.segs.length) return "";
  const xs = o.pts.map((p) => p[0]), ys = o.pts.map((p) => p[1]);
  const minx = Math.min(...xs), maxx = Math.max(...xs), miny = Math.min(...ys), maxy = Math.max(...ys);
  const span = Math.max(maxx - minx, maxy - miny, 48);
  const pad = span * 0.14, fs = span * 0.036, sw = span * 0.011;
  const vb = [minx - pad, miny - pad, maxx - minx + 2 * pad, maxy - miny + 2 * pad];
  const sgn = o.cw ? 1 : -1;
  const inward = (s) => [-sgn * (s.y1 - s.y0) / s.L, sgn * (s.x1 - s.x0) / s.L];
  let g = `<defs>
    <filter id="glow" filterUnits="userSpaceOnUse" x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}"><feGaussianBlur stdDeviation="${span * 0.008}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    <pattern id="grid" width="12" height="12" patternUnits="userSpaceOnUse"><path d="M12 0H0V12" fill="none" stroke="#1e2a44" stroke-width="${span * 0.0015}"/></pattern></defs>`;
  g += `<rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="url(#grid)"/>`;
  g += `<polygon points="${o.pts.map((p) => p.join(",")).join(" ")}" fill="#13203a"/>`;
  const focusWall = target && target.kind === "wall" ? target.id : target && (target.kind === "door" || target.kind === "window") ? (o.segs.find((s) => s.w.code === target.wall) || {}).w?.id : null;
  // walls
  for (const s of o.segs) {
    const v = valOf(s.w, "len"), isT = focusWall === s.w.id;
    const col = isT ? AMBER : v != null ? GREEN : WALL;
    if (isT) g += `<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="${AMBER}" stroke-width="${sw * 3.2}" stroke-linecap="round" opacity=".35" filter="url(#glow)"><animate attributeName="opacity" values=".15;.6;.15" dur="1.4s" repeatCount="indefinite"/></line>`;
    g += `<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="${col}" stroke-width="${isT ? sw * 1.6 : sw}" stroke-linecap="square"/>`;
    // hit area
    g += `<line x1="${s.x0}" y1="${s.y0}" x2="${s.x1}" y2="${s.y1}" stroke="transparent" stroke-width="${sw * 5}" data-id="${s.w.id}" style="cursor:pointer"/>`;
    const [ix, iy] = inward(s); const mx = (s.x0 + s.x1) / 2, my = (s.y0 + s.y1) / 2;
    if (s.L > span * 0.045 || isT) {
      const vert = Math.abs(ix) > 0.5;
      const outA = vert ? (ix > 0 ? "end" : "start") : "middle", inA = vert ? (ix > 0 ? "start" : "end") : "middle";
      const ox = mx - ix * fs * (vert ? 0.7 : 1.25), oy = my - iy * fs * 1.25;
      g += `<text x="${ox}" y="${oy}" font-size="${fs * (isT ? 1.25 : 0.9)}" font-weight="800" text-anchor="${outA}" dominant-baseline="middle" fill="${isT ? AMBER : v != null ? GREEN : "#94a3b8"}" data-id="${s.w.id}" style="cursor:pointer">${esc(s.w.code)}</text>`;
      if (v != null && !isT) g += `<text x="${mx + ix * fs * (vert ? 0.6 : 1.1)}" y="${my + iy * fs * 1.1}" font-size="${fs * 0.72}" text-anchor="${inA}" dominant-baseline="middle" fill="${GREEN}" opacity=".9">${esc(ftin(v))}</text>`;
    }
  }
  // openings
  let focusGap = null;
  for (const it of cur.items.filter((i) => i.kind === "door" || i.kind === "window")) {
    const s = o.segs.find((q) => q.w.code === it.wall); if (!s) continue;
    const w = valOf(it, "w") || it.estW || 30;
    let off = valOf(it, "off"); if (off == null) off = it.estOff; if (off == null) off = (s.L - w) / 2;
    const a = it.from === "end" ? s.L - off - w : off, b = a + w;
    const ux = (s.x1 - s.x0) / s.L, uy = (s.y1 - s.y0) / s.L;
    const p0 = [s.x0 + ux * a, s.y0 + uy * a], p1 = [s.x0 + ux * b, s.y0 + uy * b];
    const isT = target && target.id === it.id;
    g += `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="#13203a" stroke-width="${sw * (isT ? 2.4 : 1.8)}"/>`;
    g += `<line x1="${p0[0]}" y1="${p0[1]}" x2="${p1[0]}" y2="${p1[1]}" stroke="${isT ? AMBER : "#f87171"}" stroke-width="${sw * 0.45}" stroke-dasharray="${sw} ${sw * 0.7}"/>`;
    const [ix, iy] = inward(s);
    g += `<text x="${(p0[0] + p1[0]) / 2 + ix * fs * 1.1}" y="${(p0[1] + p1[1]) / 2 + iy * fs * 1.1}" font-size="${fs * 0.8}" font-weight="800" text-anchor="middle" dominant-baseline="middle" fill="${isT ? AMBER : "#f87171"}" data-id="${it.id}" style="cursor:pointer">${esc(it.code)}</text>`;
    if (isT) focusGap = { s, p0, p1, a, b, it, ix, iy, ux, uy };
  }
  // the laser beam for the current target
  if (target) {
    let A = null, B = null, off = fs * 2.1;
    if (target.kind === "wall") {
      const s = o.segs.find((q) => q.w.id === target.id);
      if (s) { const [ix, iy] = inward(s); A = [s.x0 + ix * off, s.y0 + iy * off]; B = [s.x1 + ix * off, s.y1 + iy * off]; }
    } else if (focusGap && (k === "off" || k === "w")) {
      const { s, p0, p1, it, ix, iy } = focusGap;
      if (k === "w") { A = [p0[0] + ix * off, p0[1] + iy * off]; B = [p1[0] + ix * off, p1[1] + iy * off]; }
      else {
        const corner = it.from === "end" ? [s.x1, s.y1] : [s.x0, s.y0];
        const edge = it.from === "end" ? p1 : p0;
        A = [corner[0] + ix * off, corner[1] + iy * off]; B = [edge[0] + ix * off, edge[1] + iy * off];
      }
    } else if (target.kind === "extra" && /diag/i.test(target.code + target.label)) {
      const pts = o.pts.slice(0, -1);
      const nw = pts.reduce((m, p) => (p[0] + p[1] < m[0] + m[1] ? p : m)), se = pts.reduce((m, p) => (p[0] + p[1] > m[0] + m[1] ? p : m));
      const L = Math.hypot(se[0] - nw[0], se[1] - nw[1]) || 1, ux = (se[0] - nw[0]) / L, uy = (se[1] - nw[1]) / L;
      A = [nw[0] + ux * fs * 0.6, nw[1] + uy * fs * 0.6]; B = [se[0] - ux * fs * 0.6, se[1] - uy * fs * 0.6];
    }
    if (A && B) g += beam(A, B, span, fs, sw, valOf(target, k), target.kind);
  }
  // north arrow
  const ax = vb[0] + vb[2] - pad * 0.5, ay = vb[1] + pad * 0.45;
  g += `<g fill="#475569"><path d="M${ax},${ay - fs} l${fs * 0.5},${fs * 1.2} l${-fs},0 z"/><text x="${ax}" y="${ay + fs * 1.05}" font-size="${fs * 0.75}" text-anchor="middle">N</text></g>`;
  return `<svg viewBox="${vb.join(" ")}" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,Segoe UI,Arial">${g}</svg>`;
}
function beam(A, B, span, fs, sw, val, kind) {
  const L = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, ux = (B[0] - A[0]) / L, uy = (B[1] - A[1]) / L;
  const ang = (Math.atan2(uy, ux) * 180) / Math.PI;
  const d = sw * 1.4;
  const m = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
  const nx = -uy, ny = ux;
  const gw = fs * 1.5, gh = fs * 0.95; // GLM body
  let g = `<g class="beam">`;
  // beam
  g += `<line x1="${A[0]}" y1="${A[1]}" x2="${B[0]}" y2="${B[1]}" stroke="${LASER}" stroke-width="${sw * 0.75}" stroke-linecap="round" stroke-dasharray="${d} ${d * 0.8}" filter="url(#glow)"><animate attributeName="stroke-dashoffset" from="0" to="${-d * 1.8}" dur="0.6s" repeatCount="indefinite"/></line>`;
  // end ticks
  for (const P of [A, B]) g += `<line x1="${P[0] - nx * fs * 0.6}" y1="${P[1] - ny * fs * 0.6}" x2="${P[0] + nx * fs * 0.6}" y2="${P[1] + ny * fs * 0.6}" stroke="${AMBER}" stroke-width="${sw * 0.4}"/>`;
  // target dot with pulse
  g += `<circle cx="${B[0]}" cy="${B[1]}" r="${fs * 0.32}" fill="${LASER}"/><circle cx="${B[0]}" cy="${B[1]}" r="${fs * 0.3}" fill="none" stroke="${LASER}" stroke-width="${sw * 0.35}"><animate attributeName="r" values="${fs * 0.3};${fs * 1.1}" dur="1.2s" repeatCount="indefinite"/><animate attributeName="opacity" values="1;0" dur="1.2s" repeatCount="indefinite"/></circle>`;
  // GLM at the start, back edge on the start point
  g += `<g transform="translate(${A[0]},${A[1]}) rotate(${ang})"><rect x="${-gw}" y="${-gh / 2}" width="${gw}" height="${gh}" rx="${gh * 0.22}" fill="#e2e8f0" stroke="#0b1220" stroke-width="${sw * 0.25}"/><rect x="${-gw * 0.82}" y="${-gh * 0.28}" width="${gw * 0.5}" height="${gh * 0.32}" rx="${gh * 0.05}" fill="#1f4fbf"/><circle cx="${-gw * 0.25}" cy="${gh * 0.18}" r="${gh * 0.14}" fill="${LASER}"/></g>`;
  // label
  const label = val != null ? fmt(val, kind) : "?";
  const tw = fs * (0.62 * label.length + 1.1), th = fs * 1.5;
  g += `<g transform="translate(${m[0]},${m[1]})"><rect x="${-tw / 2}" y="${-th / 2}" width="${tw}" height="${th}" rx="${th / 2}" fill="${val != null ? GREEN : AMBER}"/><text x="0" y="${fs * 0.05}" font-size="${fs * 0.95}" font-weight="800" text-anchor="middle" dominant-baseline="middle" fill="#0b1220">${esc(label)}</text></g>`;
  return g + `</g>`;
}
function mmInsetSVG(it, k) {
  const arrow = (x1, y1, x2, y2, on, lab) => {
    const col = on ? AMBER : "#475569", w = on ? 2.6 : 1.4;
    const ang = Math.atan2(y2 - y1, x2 - x1), h = 6;
    const head = (x, y, a) => `<path d="M${x},${y} l${-h * Math.cos(a - 0.45)},${-h * Math.sin(a - 0.45)} M${x},${y} l${-h * Math.cos(a + 0.45)},${-h * Math.sin(a + 0.45)}" stroke="${col}" stroke-width="${w}" fill="none"/>`;
    let s = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${w}" ${on ? 'stroke-dasharray="5 3"' : ""}>${on ? '<animate attributeName="stroke-dashoffset" from="0" to="-8" dur=".5s" repeatCount="indefinite"/>' : ""}</line>` + head(x2, y2, ang) + head(x1, y1, ang + Math.PI);
    if (lab) s += `<text x="${(x1 + x2) / 2 + (y1 === y2 ? 0 : 8)}" y="${(y1 + y2) / 2 + (y1 === y2 ? -6 : 3)}" font-size="10" font-weight="700" fill="${col}" text-anchor="${y1 === y2 ? "middle" : "start"}">${lab}</text>`;
    return s;
  };
  const wrap = (body, title) => `<div class="mm-inset-t">${title}</div><svg viewBox="0 0 220 150" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,Segoe UI,Arial">${body}</svg>`;
  if (it.kind === "door" || it.kind === "window") {
    const isDoor = it.kind === "door";
    const ox = 70, ow = 70, top = isDoor ? 28 : 40, bot = isDoor ? 128 : 95;
    let b = `<rect x="10" y="14" width="200" height="114" fill="#13203a"/><line x1="4" y1="128" x2="216" y2="128" stroke="#94a3b8" stroke-width="2"/>`;
    b += `<line x1="12" y1="14" x2="12" y2="128" stroke="#94a3b8" stroke-width="2"/><circle cx="12" cy="122" r="3.5" fill="#f87171"/>`;
    if (isDoor) b += `<rect x="${ox - 7}" y="${top - 7}" width="${ow + 14}" height="${bot - top + 7}" fill="none" stroke="${k === "trim" ? AMBER : "#64748b"}" stroke-width="${k === "trim" ? 3 : 2}"/>`;
    b += `<rect x="${ox}" y="${top}" width="${ow}" height="${bot - top}" fill="#0b1220" stroke="#94a3b8" stroke-width="1.5"/>`;
    if (!isDoor) b += `<line x1="${ox - 4}" y1="${bot}" x2="${ox + ow + 4}" y2="${bot}" stroke="#94a3b8" stroke-width="3"/>`;
    b += arrow(14, 140, ox, 140, k === "off", "offset");
    b += arrow(ox, top - 14, ox + ow, top - 14, k === "w", "width");
    if (isDoor) b += arrow(ox + ow + 22, top, ox + ow + 22, 128, k === "h", "height");
    else { b += arrow(ox + ow + 18, top, ox + ow + 18, bot, k === "h", "height"); b += arrow(ox + ow + 48, bot, ox + ow + 48, 128, k === "sill", "sill"); }
    if (isDoor && k === "trim") b += arrow(ox - 7, top + 40, ox, top + 40, true, "");
    return wrap(b, `${isDoor ? "Door" : "Window"} ${esc(it.code)}, seen from inside the room`);
  }
  if (it.kind === "extra" && /ceil|height|beam|spring|arch/i.test(it.code + it.label) && !/width|diag|flange|center|drain center/i.test(it.label)) {
    let b = `<rect x="20" y="20" width="180" height="108" fill="#13203a"/><line x1="10" y1="20" x2="210" y2="20" stroke="#94a3b8" stroke-width="3"/><line x1="10" y1="128" x2="210" y2="128" stroke="#94a3b8" stroke-width="3"/>`;
    b += `<rect x="100" y="114" width="20" height="14" rx="3" fill="#e2e8f0"/><circle cx="110" cy="118" r="2.5" fill="${LASER}"/>`;
    b += arrow(110, 112, 110, 22, true, "");
    b += `<text x="122" y="70" font-size="11" font-weight="700" fill="${AMBER}">floor to ${/beam/i.test(it.label) ? "beam" : "ceiling"}</text>`;
    return wrap(b, "Side view");
  }
  return "";
}
mmBuild();
