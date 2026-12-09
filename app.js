// abs // check, web version. Same data and rules as the Mac app: users/{uid}/items/{id}.
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut }
  from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, onSnapshot, setDoc, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { firebaseConfig } from "./config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

// ---------- state ----------
const S = {
  uid: null, email: null,
  items: new Map(),
  list: "today",              // inbox | today | upcoming | later | done | p:<projectId>
  sel: null,                  // open to-do
  justDone: new Set(),
  glass: localStorage.getItem("glass") === "1",
  synced: false,
  editing: false,             // a field is focused: hold re-renders until blur
  pendingRender: false,
};
let unsubscribe = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => Date.now();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + now()).toUpperCase();

// ---------- days (yyyy-MM-dd, local time, same as the Mac) ----------
const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const offset = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return dayKey(d); };
const today = () => dayKey(new Date());
const parseDay = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
function dayLabel(k, short = false) {
  if (!k) return "";
  if (k === today()) return "Today";
  if (k === offset(1)) return "Tomorrow";
  if (k === offset(-1)) return "Yesterday";
  const d = parseDay(k);
  const days = Math.round((d - parseDay(today())) / 86400000);
  if (short && days > 0 && days < 7) return d.toLocaleDateString("en-AU", { weekday: "short" });
  return d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" });
}
const longToday = () => new Date().toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" });
const weekend = () => { const w = new Date().getDay(); return offset(w === 6 ? 0 : 6 - w); };

// ---------- reading ----------
const LISTS = [
  { id: "inbox", name: "Inbox", d: "M4 13l2.5-7h11L20 13v5H4zM4 13h4.5l1 2h5l1-2H20", hint: "Everything you jot down lands here first." },
  { id: "today", name: "Today", d: "M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6L18 18M6 18l1.4-1.4M16.6 7.4L18 6M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" },
  { id: "upcoming", name: "Upcoming", d: "M5 6h14v13H5zM5 10h14M9 4v4M15 4v4", hint: "Everything with a date after today." },
  { id: "later", name: "Later", d: "M8 4h8M8 20h8M9 4c0 4 6 5 6 8s-6 4-6 8M15 4c0 4-6 5-6 8s6 4 6 8", hint: "Ideas with no date yet." },
  { id: "done", name: "Done", d: "M5 12.5l4.5 4.5L19 7.5", hint: "Everything you've ticked off." },
];
const tasks = () => [...S.items.values()].filter((i) => i.kind !== "project" && !i.deleted);
const projects = () => [...S.items.values()].filter((i) => i.kind === "project" && !i.deleted).sort((a, b) => a.order - b.order);
const project = (id) => { const p = id && S.items.get(id); return p && !p.deleted ? p : null; };

function belongs(t, list) {
  const td = today();
  if (list === "today") return t.date ? t.date <= td : t.bucket === "today";
  if (list === "upcoming") return !!t.date && t.date > td;
  if (list === "inbox") return !t.date && (t.bucket === "inbox" || (t.bucket === "anytime" && !project(t.project)));
  if (list === "later") return !t.date && t.bucket === "later";
  if (list === "done") return !!t.done;
  if (list.startsWith("p:")) return t.project === list.slice(2);
  return false;
}
function shows(t, list) {
  const lingering = S.justDone.has(t.id);
  if (list === "done") return t.done && !lingering;
  return (!t.done || lingering) && belongs(t, list);
}
function tasksIn(list) {
  const found = tasks().filter((t) => shows(t, list));
  if (list === "done") return found.sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  if (list === "upcoming") return found.sort((a, b) => (a.date + a.order).localeCompare(b.date + b.order) || a.order - b.order);
  return found.sort((a, b) => a.order - b.order);
}
function groups(list) {
  const found = tasksIn(list);
  const map = new Map();
  const put = (k, t) => { if (!map.has(k)) map.set(k, []); map.get(k).push(t); };
  if (list === "upcoming") { found.forEach((t) => put(t.date, t)); return [...map].map(([k, v]) => ({ title: dayLabel(k), items: v })); }
  if (list === "done") { found.forEach((t) => put(t.doneAt ? dayKey(new Date(t.doneAt)) : "", t)); return [...map].map(([k, v]) => ({ title: k ? dayLabel(k) : null, items: v })); }
  if (list.startsWith("p:")) return found.length ? [{ title: null, items: found }] : [];
  found.forEach((t) => put(project(t.project)?.id || "", t));
  return [...map].sort(([a], [b]) => (a ? 1 : 0) - (b ? 1 : 0) || (S.items.get(a)?.order || 0) - (S.items.get(b)?.order || 0))
    .map(([k, v]) => ({ title: k ? project(k)?.title || "New project" : null, items: v }));
}
const count = (list) => tasks().filter((t) => !t.done && belongs(t, list)).length;
const isDue = (t) => !!t.deadline && !t.done && t.deadline <= today();

// ---------- writing ----------
const pendingWrites = new Map();
function save(item) {
  item.updatedAt = now();
  S.items.set(item.id, item);
  if (!S.uid) return;
  // Batch keystrokes: write each item at most every 400 ms.
  clearTimeout(pendingWrites.get(item.id));
  pendingWrites.set(item.id, setTimeout(() => {
    pendingWrites.delete(item.id);
    const { serverTime, ...data } = S.items.get(item.id);
    setDoc(doc(db, "users", S.uid, "items", item.id), { ...data, serverTime: serverTimestamp() }).catch(showSyncError);
  }, 400));
}
function update(id, change) { const item = structuredClone(S.items.get(id)); if (!item) return; change(item); save(item); }
function newItem(extra) {
  const t = now();
  return { id: uuid(), kind: "task", title: "", notes: "", bucket: "inbox", date: null, deadline: null, project: null,
    done: false, doneAt: null, checklist: [], order: t, deleted: false, createdAt: t, updatedAt: t, ...extra };
}
function add(title) {
  title = title.trim(); if (!title) return;
  const item = newItem({ title });
  const l = S.list;
  if (l === "today" || l === "done") item.bucket = "today";
  else if (l === "upcoming") { item.bucket = "today"; item.date = offset(1); }
  else if (l === "later") item.bucket = "later";
  else if (l.startsWith("p:")) { item.project = l.slice(2); item.bucket = "anytime"; }
  save(item); render();
}
function toggle(id) {
  const t = S.items.get(id);
  if (t.done) { update(id, (i) => { i.done = false; i.doneAt = null; }); render(); return; }
  update(id, (i) => { i.done = true; i.doneAt = now(); });
  S.justDone.add(id); S.popId = id; render(); S.popId = null;
  setTimeout(() => { S.justDone.delete(id); if (S.sel === id) S.sel = null; render(); }, 900);
}
function move(id, target) {
  const t = S.items.get(id); if (!t || t.kind === "project") return;
  if (target === "inbox") update(id, (i) => { i.bucket = "inbox"; i.date = null; });
  else if (target === "today") update(id, (i) => { i.bucket = "today"; i.date = null; });
  else if (target === "upcoming") update(id, (i) => { if (!i.date || i.date <= today()) i.date = offset(1); });
  else if (target === "later") update(id, (i) => { i.bucket = "later"; i.date = null; });
  else if (target === "done") { if (!t.done) return toggle(id); }
  else if (target.startsWith("p:")) update(id, (i) => { i.project = target.slice(2); if (i.bucket === "inbox") i.bucket = "anytime"; });
  render();
}
function remove(id) {
  const item = S.items.get(id);
  if (item.kind === "project") {
    if (!confirm(`Delete ${item.title || "this project"} and its to-dos? This removes it on your Mac too.`)) return;
    tasks().filter((t) => t.project === id).forEach((t) => update(t.id, (i) => { i.deleted = true; }));
    if (S.list === "p:" + id) S.list = "today";
  }
  update(id, (i) => { i.deleted = true; });
  if (S.sel === id) S.sel = null;
  render();
}

// ---------- rendering ----------
const icon = (d, color, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const tick = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;

function render() {
  if (S.editing) { S.pendingRender = true; return; }
  S.pendingRender = false;
  document.body.classList.toggle("glass", S.glass);
  $("material-label").textContent = S.glass ? "Glass" : "Solid";

  $("lists").innerHTML = LISTS.map((l) => {
    const active = S.list === l.id;
    const c = l.id === "inbox" || l.id === "today" ? count(l.id) : 0;
    return `<button class="navrow${active ? " active" : ""}" data-go="${l.id}" data-drop="${l.id}">${icon(l.d, active ? "#1A66FF" : "var(--sub)")}<span class="name">${l.name}</span><span class="count">${c || ""}</span></button>`;
  }).join("");

  const ps = projects();
  $("projects").innerHTML = ps.length ? ps.map((p) => {
    const all = tasks().filter((t) => t.project === p.id), done = all.filter((t) => t.done).length;
    const frac = all.length ? done / all.length : 0, left = all.length - done;
    return `<button class="navrow${S.list === "p:" + p.id ? " active" : ""}" data-go="p:${p.id}" data-drop="p:${p.id}">
      <svg class="ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7" fill="none" stroke="var(--line)" stroke-width="2"/><circle cx="9" cy="9" r="7" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-dasharray="${(frac * 44).toFixed(1)} 44" transform="rotate(-90 9 9)"/></svg>
      <span class="name"${p.title ? "" : ' style="color: var(--sub)"'}>${esc(p.title || "New project")}</span><span class="count">${left || ""}</span></button>`;
  }).join("") : `<div class="empty-projects">Group to-dos into projects, like a beat pack or a release.</div>`;

  const isProject = S.list.startsWith("p:");
  const L = LISTS.find((l) => l.id === S.list);
  $("head-icon").innerHTML = `<path d="${L ? L.d : "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z"}"/>`;
  $("title").hidden = isProject;
  $("project-title").hidden = !isProject;
  if (isProject) {
    const p = project(S.list.slice(2));
    if (document.activeElement !== $("project-title")) $("project-title").value = p?.title || "";
    const all = tasks().filter((t) => t.project === p?.id), done = all.filter((t) => t.done).length;
    $("subtitle").textContent = `${all.length - done} to go · ${done} done`;
  } else {
    $("title").textContent = L.name;
    $("subtitle").textContent = S.list === "today" ? longToday() : L.hint;
  }
  $("add").hidden = S.list === "done";

  const gs = groups(S.list);
  $("groups").innerHTML = gs.length ? gs.map((g) => `<div class="group">${g.title ? `<div class="lbl group-title">${esc(g.title)}</div>` : ""}${g.items.map(row).join("")}</div>`).join("")
    : `<div class="empty">${S.list === "done" ? "Nothing ticked yet." : "Nothing here. Enjoy the quiet."}</div>`;

  const st = $("account");
  st.classList.toggle("off", !S.synced);
  $("sync-text").textContent = S.synced ? "Synced with Google" : "Connecting…";
}

function row(t) {
  const open = S.sel === t.id;
  const done = !!t.done;
  const meta = [];
  if (!open) {
    if (t.checklist?.length) meta.push(`${t.checklist.filter((c) => c.done).length} of ${t.checklist.length}`);
    if (t.deadline && !isDue(t)) meta.push("Due " + dayLabel(t.deadline, true));
    if ((S.list === "done" || S.list === "upcoming") && project(t.project)) meta.push(esc(project(t.project).title));
    if (t.date && S.list !== "upcoming" && S.list !== "today") meta.push(dayLabel(t.date, true));
  }
  const check = `<button class="check${done ? " on" : ""}${S.popId === t.id ? " pop" : ""}" data-toggle="${t.id}" aria-label="${done ? "Mark as not done" : "Mark as done"}">${tick}</button>`;
  const title = open
    ? `<input class="row-title" data-field="title" data-id="${t.id}" value="${esc(t.title)}" placeholder="New to-do">`
    : `<span class="row-title${done ? " done" : ""}${t.title ? "" : " untitled"}">${esc(t.title || "New to-do")}</span>`;
  return `<div class="row${open ? " open" : ""}${S.justDone.has(t.id) ? " leaving" : ""}" data-row="${t.id}" draggable="${open ? "false" : "true"}">
    <div class="row-line">${check}${title}${isDue(t) ? '<span class="due">DUE</span>' : ""}<span class="meta">${meta.join("<span>·</span>")}</span></div>
    ${open ? editor(t) : ""}</div>`;
}

function editor(t) {
  const when = t.date ? dayLabel(t.date, true) : ({ today: "Today", later: "Later", inbox: "Inbox" }[t.bucket] || "When");
  const projOptions = projects().map((p) => `<option value="${p.id}"${t.project === p.id ? " selected" : ""}>${esc(p.title || "New project")}</option>`).join("");
  return `<div class="editor">
    <textarea class="notes" data-field="notes" data-id="${t.id}" rows="1" placeholder="Notes">${esc(t.notes)}</textarea>
    ${t.checklist?.length ? `<div class="steps">${t.checklist.map((c) => `<div class="step">
      <button class="check small${c.done ? " on" : ""}" data-step-toggle="${c.id}" data-id="${t.id}" aria-label="Tick step">${tick.replace('width="12" height="12"', 'width="9" height="9"')}</button>
      <input class="${c.done ? "done" : ""}" data-step="${c.id}" data-id="${t.id}" value="${esc(c.title)}" placeholder="Step">
      <button class="x" data-step-remove="${c.id}" data-id="${t.id}" aria-label="Remove step">✕</button></div>`).join("")}</div>` : ""}
    <div class="chips">
      <span class="chip active chip-wrap">${icon("M5 6h14v13H5zM5 10h14", "currentColor", 11)}${esc(when)}
        <select data-when="${t.id}" aria-label="When"><option value="">When…</option><option value="today">Today</option><option value="tomorrow">Tomorrow</option><option value="weekend">This weekend</option><option value="week">Next week</option><option value="later">Later</option><option value="inbox">Inbox</option></select></span>
      <span class="chip chip-wrap">${icon("M12 3.5v2M12 18.5v2", "currentColor", 11)}Pick date<input type="date" data-date="${t.id}" value="${t.date || ""}" aria-label="Pick a date"></span>
      <span class="chip chip-wrap${t.project ? " active" : ""}">${icon("M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z", "currentColor", 11)}${esc(project(t.project)?.title || "Project")}
        <select data-project="${t.id}" aria-label="Project"><option value="">No project</option>${projOptions}</select></span>
      <span class="chip chip-wrap${t.deadline ? " active" : ""}">${icon("M5 21V4h11l-2 4 2 4H5", "currentColor", 11)}${t.deadline ? "Due " + dayLabel(t.deadline, true) : "Deadline"}
        <input type="date" data-deadline="${t.id}" value="${t.deadline || ""}" aria-label="Deadline"></span>
      <button class="chip" data-step-add="${t.id}">${icon("M4 7h3M4 12h3M4 17h3M10 7h10M10 12h10M10 17h10", "currentColor", 11)}Checklist</button>
      <button class="trash" data-delete="${t.id}" aria-label="Delete to-do">${icon("M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13", "currentColor", 14)}</button>
    </div></div>`;
}

// ---------- events ----------
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-go],[data-toggle],[data-row],[data-delete],[data-step-add],[data-step-toggle],[data-step-remove]");
  if (!$("account-menu").hidden && !e.target.closest("#account-menu,#account")) $("account-menu").hidden = true;
  if (!el) { if (S.sel && !e.target.closest(".row,.add,.chip")) { S.sel = null; render(); } return; }
  const ds = el.dataset;
  if (ds.go) { S.list = ds.go; S.sel = null; render(); return; }
  if (ds.toggle) { e.stopPropagation(); toggle(ds.toggle); return; }
  if (ds.delete) { remove(ds.delete); return; }
  if (ds.stepAdd) {
    const id = uuid();
    update(ds.stepAdd, (i) => i.checklist.push({ id, title: "", done: false })); render();
    document.querySelector(`[data-step="${id}"]`)?.focus(); return;
  }
  if (ds.stepToggle) { update(ds.id, (i) => { const c = i.checklist.find((x) => x.id === ds.stepToggle); if (c) c.done = !c.done; }); render(); return; }
  if (ds.stepRemove) { update(ds.id, (i) => { i.checklist = i.checklist.filter((x) => x.id !== ds.stepRemove); }); render(); return; }
  if (ds.row && S.sel !== ds.row && !e.target.closest("input,textarea,select")) {
    S.sel = ds.row; render();
    document.querySelector(`[data-field="title"][data-id="${ds.row}"]`)?.focus();
  }
});

document.addEventListener("input", (e) => {
  const el = e.target, ds = el.dataset;
  if (ds.field) update(ds.id, (i) => { i[ds.field] = el.value; });
  if (ds.step) update(ds.id, (i) => { const c = i.checklist.find((x) => x.id === ds.step); if (c) c.title = el.value; });
  if (el.id === "project-title") update(S.list.slice(2), (p) => { p.title = el.value; });
  if (el.classList.contains("notes")) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; }
  if (el.id === "add-input") el.form.querySelector("button").disabled = !el.value.trim();
});

document.addEventListener("change", (e) => {
  const ds = e.target.dataset, v = e.target.value;
  if (ds.when) {
    const id = ds.when;
    if (v === "today" || v === "later" || v === "inbox") move(id, v);
    else if (v === "tomorrow") update(id, (i) => { i.date = offset(1); });
    else if (v === "weekend") update(id, (i) => { i.date = weekend(); });
    else if (v === "week") update(id, (i) => { i.date = offset(7); });
    render();
  }
  if (ds.date) { update(ds.date, (i) => { i.date = v || null; if (!v && i.bucket === "today") i.bucket = "anytime"; }); S.editing = false; render(); }
  if (ds.deadline) { update(ds.deadline, (i) => { i.deadline = v || null; }); S.editing = false; render(); }
  if (ds.project !== undefined && e.target.tagName === "SELECT") {
    if (v) move(ds.project, "p:" + v); else update(ds.project, (i) => { i.project = null; if (i.bucket === "anytime") i.bucket = "inbox"; });
    render();
  }
});

document.addEventListener("keydown", (e) => {
  const ds = e.target.dataset;
  if (e.key === "Enter" && ds.field === "title") { S.sel = null; e.target.blur(); render(); }
  if (e.key === "Enter" && ds.step) { e.preventDefault(); const id = uuid(); update(ds.id, (i) => i.checklist.push({ id, title: "", done: false })); e.target.blur(); render(); document.querySelector(`[data-step="${id}"]`)?.focus(); }
  if (e.key === "Escape" && S.sel) { S.sel = null; document.activeElement?.blur(); render(); }
});

// Hold re-renders while typing so the cursor stays put; catch up on blur.
document.addEventListener("focusin", (e) => { if (e.target.matches("input:not([type=date]),textarea")) S.editing = true; });
document.addEventListener("focusout", () => { setTimeout(() => {
  if (!document.activeElement?.matches("input:not([type=date]),textarea")) { S.editing = false; if (S.pendingRender) render(); }
}, 0); });

$("add").addEventListener("submit", (e) => { e.preventDefault(); const input = $("add-input"); add(input.value); input.value = ""; input.form.querySelector("button").disabled = true; S.editing = false; render(); input.focus(); });
$("material").addEventListener("click", () => { S.glass = !S.glass; localStorage.setItem("glass", S.glass ? "1" : "0"); render(); });
$("new-project").addEventListener("click", () => {
  const p = newItem({ kind: "project", bucket: "anytime" }); save(p); S.list = "p:" + p.id; render(); $("project-title").focus();
});
$("account").addEventListener("click", () => {
  $("account-email").textContent = S.email || "";
  $("account-status").textContent = S.synced ? "Your Mac and this page share one list." : "Connecting…";
  $("account-menu").hidden = !$("account-menu").hidden;
});
$("signout").addEventListener("click", () => signOut(auth));

// Drag a to-do onto a list or project in the sidebar.
document.addEventListener("dragstart", (e) => { const r = e.target.closest?.("[data-row]"); if (r) e.dataTransfer.setData("text/plain", r.dataset.row); });
document.addEventListener("dragover", (e) => { const t = e.target.closest?.("[data-drop]"); if (t) { e.preventDefault(); t.classList.add("drop"); } });
document.addEventListener("dragleave", (e) => { e.target.closest?.("[data-drop]")?.classList.remove("drop"); });
document.addEventListener("drop", (e) => { const t = e.target.closest?.("[data-drop]"); if (!t) return; e.preventDefault(); t.classList.remove("drop"); move(e.dataTransfer.getData("text/plain"), t.dataset.drop); });

// Keyboard: n = new to-do (when not typing), 1–5 = lists.
document.addEventListener("keydown", (e) => {
  if (e.target.matches("input,textarea,select") || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "n") { e.preventDefault(); $("add-input").focus(); }
  const n = Number(e.key); if (n >= 1 && n <= 5) { S.list = LISTS[n - 1].id; S.sel = null; render(); }
});

// Roll Today over at midnight.
let lastDay = today();
setInterval(() => { if (today() !== lastDay) { lastDay = today(); render(); } }, 30000);

// ---------- auth + live sync ----------
function showSyncError(err) {
  console.error(err);
  S.synced = false; render();
}

$("google").addEventListener("click", async () => {
  $("signin-error").hidden = true;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try { await signInWithPopup(auth, provider); }
  catch (err) {
    if (err.code === "auth/popup-blocked") return signInWithRedirect(auth, provider);
    if (err.code === "auth/popup-closed-by-user" || err.code === "auth/cancelled-popup-request") return;
    $("signin-error").textContent = err.code === "auth/unauthorized-domain"
      ? "This site isn't on Firebase's list yet. Add it under Authentication › Settings › Authorized domains."
      : err.message;
    $("signin-error").hidden = false;
  }
});

onAuthStateChanged(auth, (user) => {
  if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  S.items.clear(); S.sel = null;
  if (!user) {
    S.uid = null; S.email = null;
    $("app").hidden = true; $("signin").hidden = false; $("account-menu").hidden = true;
    return;
  }
  S.uid = user.uid; S.email = user.email;
  $("signin").hidden = true; $("app").hidden = false;
  render();
  unsubscribe = onSnapshot(collection(db, "users", user.uid, "items"), { includeMetadataChanges: true }, (snap) => {
    snap.docChanges().forEach((c) => {
      const data = { id: c.doc.id, ...c.doc.data() };
      delete data.serverTime;
      const local = S.items.get(data.id);
      if (c.type === "removed") { S.items.delete(data.id); return; }
      if (pendingWrites.has(data.id) && local && local.updatedAt > (data.updatedAt || 0)) return;   // our newer edit is on its way
      if (!local || (data.updatedAt || 0) >= (local.updatedAt || 0)) S.items.set(data.id, data);
    });
    S.synced = !snap.metadata.fromCache || S.synced;
    render();
  }, showSyncError);
});
