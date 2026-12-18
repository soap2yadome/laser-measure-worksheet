/* Dropbox sync: keeps every device's rooms and readings in one file, Dropbox/Apps/<your app>/house.json.
 * Sign-in is Dropbox's own OAuth page (PKCE, no secret, no password in this app). The app key is entered once
 * per device and kept in this browser only. Merging is per room and per reading, newest wins; deletes are remembered.
 */
"use strict";

const DBX_DEFAULT_KEY = "zhw9d7gh5ter2k0"; // public app key (PKCE: useless without the owner signing in)
const DBX = {
  KEY: "glmws.dbx", DEL: "glmws.deleted", PATH: "/house.json",
  st: Object.assign({ appKey: "zhw9d7gh5ter2k0", refresh: "", access: "", exp: 0, lastSync: 0, lastRev: "" }, load("glmws.dbx", {})),
  busy: false, timer: null, status: "", err: "",
};
if (DBX.st.appKey !== DBX_DEFAULT_KEY) { // an older or mistyped key: switch to the built-in one and sign in again
  Object.assign(DBX.st, { appKey: DBX_DEFAULT_KEY, refresh: "", access: "", exp: 0 }); localStorage.setItem("glmws.dbx", JSON.stringify(DBX.st));
}
const redirectURI = () => location.origin + location.pathname;
function dbxSave() { localStorage.setItem(DBX.KEY, JSON.stringify(DBX.st)); }
function dbxLinked() { return !!(DBX.st.appKey && DBX.st.refresh); }

// ---------- change tracking: stamp a room whenever its content changes; remember deletes ----------
let tombs = load(DBX.DEL, {});
let lastHash = {};
const hashSheet = (s) => { const c = Object.assign({}, s); delete c.mod; return JSON.stringify(c); };
function stampChanges() {
  const now = Date.now(), seen = {};
  for (const s of sheets) {
    const h = hashSheet(s); seen[s.id] = h;
    if (lastHash[s.id] !== undefined && lastHash[s.id] !== h) s.mod = now;
    else if (lastHash[s.id] === undefined && !s.mod) s.mod = now;
    delete tombs[s.id];
  }
  for (const id of Object.keys(lastHash)) if (!seen[id]) tombs[id] = now;
  lastHash = seen;
  localStorage.setItem(DBX.DEL, JSON.stringify(tombs));
}
const _save = save;
save = function () {
  stampChanges(); _save();
  if (dbxLinked()) { clearTimeout(DBX.timer); DBX.timer = setTimeout(() => dbxSync(false), 4000); dbxBadge("pending"); }
};
for (const s of sheets) lastHash[s.id] = hashSheet(s);

// ---------- merge ----------
const valT = (v) => (v && v.t ? Date.parse(v.t) || 0 : 0);
function mergeSheet(a, b, since) {
  // a, b: two copies of one room. Newer copy decides names, walls, doors; readings merge one by one.
  const [nw, old] = (a.mod || 0) >= (b.mod || 0) ? [a, b] : [b, a];
  const out = JSON.parse(JSON.stringify(nw));
  for (const it of out.items) {
    const o = old.items.find((i) => i.id === it.id); if (!o) continue;
    it.vals = it.vals || {};
    for (const [k, ov] of Object.entries(o.vals || {})) {
      const nv = it.vals[k];
      if (nv) { if (valT(ov) > valT(nv)) it.vals[k] = ov; }
      else if (valT(ov) > since) it.vals[k] = ov; // a reading the newer copy never saw (not one it cleared)
    }
  }
  return out;
}
function mergeHouse(local, remote, rTombs, since) {
  const allT = Object.assign({}, rTombs);
  for (const [id, t] of Object.entries(tombs)) allT[id] = Math.max(allT[id] || 0, t);
  const byId = new Map();
  const order = [];
  for (const s of remote) { byId.set(s.id, s); order.push(s.id); }
  for (const s of local) {
    if (byId.has(s.id)) byId.set(s.id, mergeSheet(s, byId.get(s.id), since));
    else { byId.set(s.id, s); const i = order.indexOf(s.id); if (i < 0) order.push(s.id); }
  }
  let out = [];
  for (const id of order) { const s = byId.get(id); if (allT[id] && allT[id] >= (s.mod || 0)) continue; out.push(s); }
  const blank = (s) => s.name === "Example room" && s.items.every((i) => !Object.keys(i.vals || {}).length);
  if (out.some((s) => !blank(s))) out = out.filter((s) => !blank(s));
  // keep tombstones for a while so every device hears about the delete
  const keep = {}; const cutoff = Date.now() - 180 * 864e5;
  for (const [id, t] of Object.entries(allT)) if (t > cutoff && !out.some((s) => s.id === id)) keep[id] = t;
  return { sheets: out, tombs: keep };
}

/** Fold rooms that an older import duplicated ("Bath 2 (imported)") back into the original, keeping every reading. */
function mergeImportedCopies(quiet) {
  let n = 0;
  for (const c of sheets.slice()) {
    const m = c.name.match(/^(.*?)(?:\s*\(imported\))+$/); if (!m) continue;
    const base = m[1].trim();
    const orig = sheets.find((s) => s !== c && s.name === base && (s.floor || "") === (c.floor || ""));
    if (!orig) { c.name = base; n++; continue; }
    for (const it of orig.items) {
      const o = c.items.find((i) => i.id === it.id) || c.items.find((i) => i.kind === it.kind && i.code === it.code);
      if (!o) continue;
      it.vals = it.vals || {};
      for (const [k, v] of Object.entries(o.vals || {})) { const cv = it.vals[k]; if (!cv || valT(v) > valT(cv)) it.vals[k] = v; }
    }
    if (!orig.pos && c.pos) orig.pos = c.pos;
    sheets = sheets.filter((s) => s !== c); n++;
    if (cur === c) cur = orig;
  }
  if (n) { save(); if (!quiet) { renderAll(); toast(`Merged ${n} duplicate room${n > 1 ? "s" : ""} back into the originals`); } }
  return n;
}

// ---------- Dropbox API ----------
async function pkce() {
  const v = Array.from(crypto.getRandomValues(new Uint8Array(48)), (b) => ("0" + b.toString(16)).slice(-2)).join("");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  const c = btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return [v, c];
}
async function dbxLink() {
  let key = DBX.st.appKey;
  if (!key) key = (prompt("Paste your Dropbox App key (from dropbox.com/developers/apps → your app → Settings)", "") || "").trim();
  if (!key) return;
  DBX.st.appKey = key; dbxSave();
  const [ver, chal] = await pkce();
  sessionStorage.setItem("glmws.pkce", ver);
  const u = new URL("https://www.dropbox.com/oauth2/authorize");
  Object.entries({ client_id: key, response_type: "code", code_challenge: chal, code_challenge_method: "S256", redirect_uri: redirectURI(), token_access_type: "offline" }).forEach(([k, v]) => u.searchParams.set(k, v));
  location.href = u.toString();
}
async function dbxFinishLink() {
  const q = new URLSearchParams(location.search);
  if (!q.has("code") && !q.has("error")) return false;
  history.replaceState(null, "", redirectURI());
  if (q.has("error")) { alert("Dropbox sign-in was cancelled: " + (q.get("error_description") || q.get("error"))); return true; }
  const ver = sessionStorage.getItem("glmws.pkce");
  const body = new URLSearchParams({ code: q.get("code"), grant_type: "authorization_code", code_verifier: ver || "", client_id: DBX.st.appKey, redirect_uri: redirectURI() });
  const r = await fetch("https://api.dropboxapi.com/oauth2/token", { method: "POST", body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) { alert("Dropbox sign-in failed: " + (j.error_description || j.error || r.status)); return true; }
  Object.assign(DBX.st, { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
  dbxSave(); toast("Dropbox connected");
  await dbxSync(true);
  return true;
}
async function dbxToken() {
  if (DBX.st.access && Date.now() < DBX.st.exp) return DBX.st.access;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: DBX.st.refresh, client_id: DBX.st.appKey });
  const r = await fetch("https://api.dropboxapi.com/oauth2/token", { method: "POST", body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 400 || r.status === 401) { DBX.st.refresh = ""; dbxSave(); } throw new Error("Dropbox sign-in expired. Tap Sync to sign in again."); }
  DBX.st.access = j.access_token; DBX.st.exp = Date.now() + (j.expires_in - 60) * 1000; dbxSave();
  return DBX.st.access;
}
const asciiJSON = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (c) => "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4));
async function dbxDownload() {
  const t = await dbxToken();
  const r = await fetch("https://content.dropboxapi.com/2/files/download", { method: "POST", headers: { Authorization: "Bearer " + t, "Dropbox-API-Arg": asciiJSON({ path: DBX.PATH }) } });
  if (r.status === 409) return { data: null, rev: null }; // not there yet
  if (!r.ok) throw new Error("Dropbox download failed (" + r.status + ")");
  let rev = null; try { rev = JSON.parse(r.headers.get("dropbox-api-result")).rev; } catch (e) {}
  const text = await r.text();
  if (!rev) { // header not readable here: ask for the revision separately
    const m = await fetch("https://api.dropboxapi.com/2/files/get_metadata", { method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" }, body: JSON.stringify({ path: DBX.PATH }) });
    if (m.ok) rev = (await m.json()).rev;
  }
  return { data: JSON.parse(text), rev };
}
async function dbxUpload(obj, rev) {
  const t = await dbxToken();
  const mode = rev ? { ".tag": "update", update: rev } : { ".tag": "add" };
  const r = await fetch("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers: { Authorization: "Bearer " + t, "Content-Type": "application/octet-stream", "Dropbox-API-Arg": asciiJSON({ path: DBX.PATH, mode, autorename: false, mute: true }) },
    body: JSON.stringify(obj, null, 1),
  });
  if (r.status === 409) return null; // someone else saved first: merge again
  if (!r.ok) throw new Error("Dropbox upload failed (" + r.status + ")");
  return (await r.json()).rev;
}

// ---------- sync ----------
async function dbxSync(manual) {
  if (!dbxLinked()) { if (manual) dbxLink(); return; }
  if (DBX.busy) return;
  if (!navigator.onLine) { dbxBadge("offline"); return; }
  DBX.busy = true; dbxBadge("busy"); clearTimeout(DBX.timer);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      stampChanges();
      const { data, rev } = await dbxDownload();
      const remote = (data && Array.isArray(data.sheets)) ? data.sheets : [];
      const m = mergeHouse(sheets, remote, (data && data.deleted) || {}, DBX.st.lastSync || 0);
      const out = { format: "glm-house/1", name: "Whole house", synced: new Date().toISOString(), deleted: m.tombs, sheets: m.sheets };
      const changedRemote = !data || JSON.stringify(data.sheets) !== JSON.stringify(m.sheets) || JSON.stringify(data.deleted || {}) !== JSON.stringify(m.tombs);
      const newRev = changedRemote ? await dbxUpload(out, rev) : rev;
      if (newRev === null) continue;
      // apply the merged copy here
      const curId = cur && cur.id, act = active;
      sheets = m.sheets; tombs = m.tombs;
      if (!sheets.length) sheets.push(rectSheet("Example room", 144, 120));
      lastHash = {}; for (const s of sheets) lastHash[s.id] = hashSheet(s);
      localStorage.setItem(DBX.DEL, JSON.stringify(tombs));
      _save();
      cur = sheets.find((s) => s.id === curId) || sheets[0];
      active = act && cur.items.some((i) => i.id === act.id) ? act : null;
      if (typeof MM !== "undefined" && MM.open) mmRender(); else renderAll();
      if (typeof NAV !== "undefined" && !$("#nav").classList.contains("hidden")) navRender();
      if (typeof WH !== "undefined" && WH.open) whRender();
      DBX.st.lastSync = Date.now(); DBX.st.lastRev = newRev || ""; dbxSave();
      if (mergeImportedCopies()) setTimeout(() => dbxSync(false), 500); // tell Dropbox the copies are gone
      DBX.err = ""; dbxBadge("ok");
      if (manual) toast(changedRemote ? "Synced with Dropbox" : "Already up to date");
      return;
    }
    throw new Error("Dropbox kept changing while syncing. Try again.");
  } catch (e) {
    DBX.err = e.message; dbxBadge("err");
    if (manual) alert(e.message);
  } finally { DBX.busy = false; }
}
function dbxUnlink() {
  if (!confirm("Stop syncing this device with Dropbox? Your rooms stay here and in Dropbox.")) return;
  Object.assign(DBX.st, { refresh: "", access: "", exp: 0 }); dbxSave(); dbxBadge();
}

// ---------- UI ----------
function dbxBadge(state) {
  const b = $("#btnSync"); if (!b) return;
  const when = DBX.st.lastSync ? new Date(DBX.st.lastSync).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const map = {
    busy: ["⟳", "Syncing…", "busy"], pending: ["⟳", "Changes not synced yet", "pending"], ok: ["✓", when ? "Synced " + when : "Synced", "ok"],
    err: ["!", DBX.err || "Sync problem", "err"], offline: ["⟳", "Offline: will sync later", "pending"],
  };
  if (!dbxLinked()) { b.innerHTML = `<span class="sy-ic">⇅</span> Set up sync`; b.title = "Sync with Dropbox"; b.className = "sync"; return; }
  const [ic, tip, cls] = map[state] || map.ok;
  const word = { busy: "Syncing", pending: "Sync waiting", ok: "Synced", err: "Sync failed", offline: "Offline" }[state] || "Synced";
  b.innerHTML = `<span class="sy-ic">${ic}</span> ${word}`; b.title = tip; b.className = "sync " + cls;
}
function dbxMenu() {
  if (!dbxLinked()) return dbxLink();
  const d = $("#dlgSync");
  $("#syInfo").innerHTML = `Rooms and readings sync to <b>Dropbox › Apps › (your app) › house.json</b>.<br>${DBX.st.lastSync ? "Last synced " + new Date(DBX.st.lastSync).toLocaleString() : "Not synced yet"}.${DBX.err ? `<br><span class="bad">${esc(DBX.err)}</span>` : ""}`;
  d.showModal();
}
function dbxInit() {
  const dlg = document.createElement("dialog"); dlg.id = "dlgSync";
  dlg.innerHTML = `<form method="dialog" class="dlg small"><h2>Dropbox sync</h2><p id="syInfo" class="hint"></p>
    <button type="button" class="big primary" id="sySync">Sync now</button>
    <button type="button" class="big danger" id="syOff">Stop syncing on this device</button>
    <div class="dlgbtns"><button value="ok">Close</button></div></form>`;
  document.body.appendChild(dlg);
  $("#sySync").onclick = () => { dlg.close(); dbxSync(true); };
  $("#syOff").onclick = () => { dlg.close(); dbxUnlink(); };
  $("#btnSync").onclick = dbxMenu;
  dbxBadge(dbxLinked() ? "ok" : undefined);
  window.addEventListener("online", () => dbxLinked() && dbxSync(false));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && dbxLinked()) dbxSync(false); });
  mergeImportedCopies();
  dbxFinishLink().then((did) => { if (!did && dbxLinked()) dbxSync(false); });
}
dbxInit();
