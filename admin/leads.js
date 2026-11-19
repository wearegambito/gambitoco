// Leads pipeline — kanban board, "needs attention" strip, table view, detail
// drawer, add-lead and CSV import. Reads/writes public.leads directly (admin
// RLS policy), so edits made elsewhere (e.g. by Claude via SQL) show up on the
// next refresh — the tab refetches whenever the window regains focus.
import { supabase } from "../src/supabase.js";

const TZ = "Pacific/Auckland";
const VIEW_KEY = "gambito-leads-view";

export const STAGES = [
  ["new", "New"],
  ["replied", "Replied"],
  ["qualified", "Qualified"],
  ["proposal_sent", "Proposal sent"],
  ["won", "Won"],
  ["lost", "Lost"],
];
const STAGE_LABEL = Object.fromEntries(STAGES);
const WAITING = [["me", "Me"], ["them", "Them"], ["none", "No one"]];
const WAITING_LABEL = { me: "Your move", them: "Waiting on them", none: "No one" };
const VENTURES = ["gambito", "logoo", "meremotely", "usersarabia"];
const SOURCE_SUGGEST = ["instagram", "newsletter", "website", "referral", "lead_magnet", "linkedin", "email"];
const CLOSED = new Set(["won", "lost"]);

// columns the CSV importer / forms know about, with how to coerce them
const NULLABLE_TEXT = ["email", "handle", "phone", "company", "source", "lead_magnet"];
const NOT_NULL_TEXT = ["name", "interest", "last_message", "notes"];
const IMPORT_COLS = [...NULLABLE_TEXT, ...NOT_NULL_TEXT, "venture", "stage", "waiting_on", "next_follow_up_at", "last_contact_at", "estimated_value"];

/* ---------- dates (always Pacific/Auckland) ---------- */
export const todayNZ = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
const dayNum = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) / 86400000;
const addDays = (ymd, n) => new Date((dayNum(ymd) + n) * 86400000).toISOString().slice(0, 10);
const fmtYMD = (ymd, opts = { weekday: "short", day: "numeric", month: "short" }) =>
  new Date(ymd + "T00:00:00Z").toLocaleDateString("en-NZ", { ...opts, timeZone: "UTC" });
const nzYMD = (iso) => (iso ? new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(iso)) : "");
const fmtStamp = (iso) => (iso ? new Date(iso).toLocaleDateString("en-NZ", { timeZone: TZ, day: "numeric", month: "short", year: "numeric" }) : "—");

// a timestamptz stored from a date picker: midnight UTC = midday in NZ, so it
// always reads back as the same calendar day in Auckland
const ymdToStamp = (ymd) => (ymd ? `${ymd}T00:00:00Z` : null);

function followUpInfo(ymd, today = todayNZ()) {
  if (!ymd) return null;
  const diff = dayNum(ymd) - dayNum(today);
  if (diff < 0) return { kind: "overdue", label: `Overdue ${-diff}d`, diff };
  if (diff === 0) return { kind: "today", label: "Today", diff };
  if (diff === 1) return { kind: "soon", label: "Tomorrow", diff };
  return { kind: diff <= 7 ? "soon" : "later", label: fmtYMD(ymd), diff };
}

// The rule for the attention strip, shared with the Home tile + nav badge.
// Closed leads (won/lost) only surface if a follow-up date is due.
export function needsAttention(l, today = todayNZ()) {
  const due = l.next_follow_up_at && l.next_follow_up_at <= today;
  if (due) return true;
  return l.waiting_on === "me" && !CLOSED.has(l.stage);
}

/* ---------- helpers ---------- */
const el = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-NZ", { maximumFractionDigits: 0 }));
const normHandle = (h) => { const v = String(h ?? "").trim().replace(/^@+/, "").toLowerCase(); return v || null; };
const normSource = (s) => { const v = String(s ?? "").trim().toLowerCase().replace(/\s+/g, "_"); return v || null; };
const sourceLabel = (s) => (s ? s.replace(/_/g, " ") : "unknown");
const SOURCE_TONE = { instagram: "coral", newsletter: "mint", website: "sand", referral: "gold", lead_magnet: "sky", linkedin: "sky" };
const sourceBadge = (s) => `<span class="lead-src" data-tone="${SOURCE_TONE[s] || "plain"}">${esc(sourceLabel(s))}</span>`;
const contactLine = (l) => (l.handle ? "@" + l.handle : l.email || l.phone || l.company || "");

// clean a patch before it goes to Postgres: empty → null for nullable columns,
// empty → '' for the not-null text columns, normalise handle/source
function clean(patch) {
  const out = {};
  for (const [k, raw] of Object.entries(patch)) {
    let v = typeof raw === "string" ? raw.trim() : raw;
    if (k === "handle") v = normHandle(v);
    else if (k === "source") v = normSource(v);
    else if (NULLABLE_TEXT.includes(k)) v = v || null;
    else if (NOT_NULL_TEXT.includes(k)) v = v ?? "";
    else if (k === "venture") v = (v || "gambito").toLowerCase();
    else if (k === "estimated_value") v = v === "" || v == null ? null : Number(String(v).replace(/[^0-9.-]/g, "")) || null;
    else if (k === "next_follow_up_at") v = v || null;
    else if (k === "last_contact_at") v = v ? (/^\d{4}-\d{2}-\d{2}$/.test(v) ? ymdToStamp(v) : v) : null;
    out[k] = v;
  }
  return out;
}

/* ---------- state ---------- */
let leads = [];
let toast = () => {};
let onChange = () => {};
let wired = false;
let loading = false;
const filters = { q: "", source: "", venture: "", stage: "", waiting_on: "" };
let sort = { key: "next_follow_up_at", dir: 1 };
let view = "board";
try { view = localStorage.getItem(VIEW_KEY) === "table" ? "table" : "board"; } catch {}

export function initLeads(opts = {}) {
  toast = opts.toast || toast;
  onChange = opts.onChange || onChange;
  if (!wired) {
    wired = true;
    wire();
  }
  loadLeads();
}

export async function loadLeads({ quiet = false } = {}) {
  if (loading) return;
  loading = true;
  const { data, error } = await supabase.from("leads").select("*").order("created_at", { ascending: false });
  loading = false;
  if (error) { if (!quiet) toast("Couldn't load leads: " + error.message, "error"); return; }
  leads = data || [];
  render();
}

/* ---------- persistence ---------- */
async function patchLead(id, patch, { msg } = {}) {
  const lead = leads.find((l) => l.id === id);
  if (!lead) return false;
  const cleaned = clean(patch);
  const before = { ...lead };
  Object.assign(lead, cleaned); // optimistic
  render();
  const { data, error } = await supabase.from("leads").update(cleaned).eq("id", id).select().single();
  if (error) {
    Object.assign(lead, before);
    render();
    toast(friendlyError(error), "error");
    return false;
  }
  Object.assign(lead, data);
  render();
  if (msg) toast(msg, "success");
  return true;
}

function friendlyError(error) {
  if (error.code === "23505") return "A lead with that source + handle already exists.";
  return "Couldn't save: " + error.message;
}

/* ---------- rendering ---------- */
function filtered() {
  const q = filters.q.trim().toLowerCase();
  return leads.filter((l) => {
    if (filters.source && (l.source || "") !== filters.source) return false;
    if (filters.venture && l.venture !== filters.venture) return false;
    if (filters.stage && l.stage !== filters.stage) return false;
    if (filters.waiting_on && l.waiting_on !== filters.waiting_on) return false;
    if (q) {
      const hay = [l.name, l.handle, l.email, l.company, l.interest, l.notes, l.last_message].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function render() {
  const panel = el('.admin-panel[data-panel="leads"]');
  if (!panel) return;
  renderAttention();
  renderFilterOptions();
  const list = filtered();
  el("#leads-board").hidden = view !== "board";
  el("#leads-table-wrap").hidden = view !== "table";
  document.querySelectorAll("[data-leads-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.leadsView === view)));
  const empty = el("#leads-empty");
  empty.hidden = leads.length > 0;
  if (!leads.length) { el("#leads-board").hidden = true; el("#leads-table-wrap").hidden = true; }
  const fc = el("#leads-filter-count");
  const active = Object.values(filters).some(Boolean);
  fc.textContent = active ? `${list.length} of ${leads.length}` : `${leads.length} lead${leads.length === 1 ? "" : "s"}`;
  el("#leads-clear-filters").hidden = !active;
  if (view === "board") renderBoard(list); else renderTable(list);
  updateBadge();
  if (drawerId) refreshDrawerHead();
  onChange(leads);
}

function updateBadge() {
  const n = leads.filter((l) => needsAttention(l)).length;
  const b = el("#leads-nav-count");
  if (b) { b.textContent = n; b.hidden = !n; }
}

function renderAttention() {
  const today = todayNZ();
  const items = leads.filter((l) => needsAttention(l, today)).map((l) => {
    const fu = followUpInfo(l.next_follow_up_at, today);
    const rank = fu?.kind === "overdue" ? 0 : fu?.kind === "today" ? 1 : 2;
    return { l, fu, rank };
  }).sort((a, b) => a.rank - b.rank
    || (a.l.next_follow_up_at || "9").localeCompare(b.l.next_follow_up_at || "9")
    || (a.l.last_contact_at || a.l.created_at).localeCompare(b.l.last_contact_at || b.l.created_at));

  const box = el("#leads-attention");
  const overdue = items.filter((i) => i.rank === 0).length;
  el("#leads-attention-count").textContent = items.length
    ? `${items.length}${overdue ? ` · ${overdue} overdue` : ""}`
    : "";
  box.classList.toggle("has-overdue", overdue > 0);
  const list = el("#leads-attention-list");
  if (!items.length) {
    list.innerHTML = `<div class="attn-clear"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg><span>${leads.length ? "All clear — nothing is waiting on you and no follow-ups are due." : "Nothing yet. New leads land here when it's your move."}</span></div>`;
    return;
  }
  list.innerHTML = items.map(({ l, fu }) => {
    const reasons = [];
    if (fu && fu.diff <= 0) reasons.push(`<span class="attn-chip is-${fu.kind}">${fu.kind === "overdue" ? esc(fu.label) : "Follow up today"}</span>`);
    if (l.waiting_on === "me") reasons.push(`<span class="attn-chip is-me">Your move</span>`);
    return `<article class="attn-item${fu?.kind === "overdue" ? " is-overdue" : ""}" data-id="${l.id}">
      <button class="attn-open" data-open="${l.id}" aria-label="Open ${esc(l.name || "lead")}">
        <span class="attn-reasons">${reasons.join("")}</span>
        <span class="attn-name">${esc(l.name || "Unnamed")}</span>
        <span class="attn-sub">${esc(contactLine(l))}${contactLine(l) ? " · " : ""}${esc(STAGE_LABEL[l.stage] || l.stage)}</span>
        ${l.interest ? `<span class="attn-interest">${esc(l.interest)}</span>` : ""}
      </button>
      <div class="attn-actions">
        ${l.waiting_on === "me" ? `<button class="btn btn-ghost btn-small" data-quick="replied" data-id="${l.id}" title="Waiting on them, last contact today">I replied</button>` : ""}
        <button class="btn btn-ghost btn-small" data-quick="snooze3" data-id="${l.id}" title="Set next follow-up to 3 days from today">+3 days</button>
      </div>
    </article>`;
  }).join("");
}

function renderFilterOptions() {
  const sel = el("#leads-f-source");
  const sources = [...new Set(leads.map((l) => l.source).filter(Boolean))].sort();
  const want = ["", ...sources].join("|");
  if (sel.dataset.opts !== want) {
    sel.dataset.opts = want;
    sel.innerHTML = `<option value="">All sources</option>` + sources.map((s) => `<option value="${esc(s)}">${esc(sourceLabel(s))}</option>`).join("");
    sel.value = filters.source;
  }
  const vsel = el("#leads-f-venture");
  const ventures = [...new Set([...VENTURES, ...leads.map((l) => l.venture).filter(Boolean)])];
  const vwant = ventures.join("|");
  if (vsel.dataset.opts !== vwant) {
    vsel.dataset.opts = vwant;
    vsel.innerHTML = `<option value="">All ventures</option>` + ventures.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
    vsel.value = filters.venture;
  }
  const dl = el("#leads-source-list");
  if (dl) dl.innerHTML = [...new Set([...SOURCE_SUGGEST, ...sources])].map((s) => `<option value="${esc(s)}"></option>`).join("");
}

function cardHtml(l, today) {
  const fu = followUpInfo(l.next_follow_up_at, today);
  return `<article class="lead-card${needsAttention(l, today) ? " is-attn" : ""}${fu?.kind === "overdue" ? " is-overdue" : ""}" draggable="true" data-id="${l.id}" tabindex="0" aria-label="${esc(l.name || "Lead")}, ${esc(STAGE_LABEL[l.stage])}">
    <div class="lead-card-top">
      <span class="lead-card-name">${esc(l.name || "Unnamed")}</span>
      ${l.waiting_on === "me" ? `<span class="lead-dot" title="Your move"></span>` : ""}
    </div>
    ${contactLine(l) ? `<div class="lead-card-contact">${esc(contactLine(l))}</div>` : ""}
    ${l.interest ? `<div class="lead-card-interest">${esc(l.interest)}</div>` : ""}
    <div class="lead-card-foot">
      ${sourceBadge(l.source)}
      ${l.venture && l.venture !== "gambito" ? `<span class="lead-venture">${esc(l.venture)}</span>` : ""}
      ${fu ? `<span class="lead-fu is-${fu.kind}" title="Next follow-up ${esc(fmtYMD(l.next_follow_up_at, { day: "numeric", month: "long", year: "numeric" }))}"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 3v3M16 3v3"/></svg>${esc(fu.label)}</span>` : ""}
    </div>
  </article>`;
}

function renderBoard(list) {
  const today = todayNZ();
  const board = el("#leads-board");
  board.innerHTML = STAGES.map(([key, label]) => {
    const col = list.filter((l) => l.stage === key).sort((a, b) =>
      (a.next_follow_up_at || "9999").localeCompare(b.next_follow_up_at || "9999") || b.created_at.localeCompare(a.created_at));
    const total = col.reduce((s, l) => s + (Number(l.estimated_value) || 0), 0);
    return `<section class="lead-col" data-stage="${key}">
      <header class="lead-col-head">
        <span class="lead-col-title">${label}</span>
        <span class="lead-col-count">${col.length}</span>
        ${total ? `<span class="lead-col-value">${money(total)}</span>` : ""}
      </header>
      <div class="lead-col-body" data-drop="${key}">
        ${col.map((l) => cardHtml(l, today)).join("") || `<div class="lead-col-empty">Drop a lead here</div>`}
      </div>
    </section>`;
  }).join("");
}

const TABLE_COLS = [
  ["name", "Name"], ["contact", "Contact"], ["source", "Source"], ["venture", "Venture"], ["stage", "Stage"],
  ["waiting_on", "Waiting on"], ["next_follow_up_at", "Follow-up"], ["last_contact_at", "Last contact"], ["estimated_value", "Value"],
];
function sortVal(l, key) {
  if (key === "contact") return contactLine(l).toLowerCase();
  if (key === "stage") return STAGES.findIndex(([k]) => k === l.stage);
  if (key === "estimated_value") return l.estimated_value == null ? null : Number(l.estimated_value);
  const v = l[key];
  return v == null || v === "" ? null : String(v).toLowerCase();
}
function renderTable(list) {
  const rows = [...list].sort((a, b) => {
    const x = sortVal(a, sort.key), y = sortVal(b, sort.key);
    if (x == null && y == null) return 0;
    if (x == null) return 1; // blanks always last
    if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
  });
  const today = todayNZ();
  el("#leads-table").innerHTML = `
    <thead><tr>${TABLE_COLS.map(([k, label]) => {
      const on = sort.key === k;
      return `<th aria-sort="${on ? (sort.dir > 0 ? "ascending" : "descending") : "none"}"><button class="lt-sort${on ? " is-on" : ""}" data-sort="${k}">${label}<span class="lt-arrow">${on ? (sort.dir > 0 ? "↑" : "↓") : ""}</span></button></th>`;
    }).join("")}</tr></thead>
    <tbody>${rows.map((l) => {
      const fu = followUpInfo(l.next_follow_up_at, today);
      return `<tr data-open="${l.id}" tabindex="0" class="${fu?.kind === "overdue" ? "is-overdue" : ""}">
        <td class="lt-name">${esc(l.name || "Unnamed")}</td>
        <td class="lt-dim">${esc(contactLine(l))}</td>
        <td>${sourceBadge(l.source)}</td>
        <td class="lt-dim">${esc(l.venture)}</td>
        <td><span class="lead-stage" data-stage="${l.stage}">${esc(STAGE_LABEL[l.stage] || l.stage)}</span></td>
        <td class="${l.waiting_on === "me" ? "lt-me" : "lt-dim"}">${esc(WAITING_LABEL[l.waiting_on] || l.waiting_on)}</td>
        <td>${fu ? `<span class="lead-fu is-${fu.kind}">${esc(fu.label)}</span>` : `<span class="lt-dim">—</span>`}</td>
        <td class="lt-dim">${l.last_contact_at ? esc(fmtStamp(l.last_contact_at)) : "—"}</td>
        <td class="lt-num">${money(l.estimated_value) || `<span class="lt-dim">—</span>`}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="${TABLE_COLS.length}" class="lt-none">No leads match these filters.</td></tr>`}</tbody>`;
}

/* ---------- drawer (detail + add) ---------- */
let drawerId = null; // lead id, or "new"

function field(name, label, value, { type = "text", full = false, placeholder = "", list = "", opts = null, rows = 3 } = {}) {
  const id = `ld-${name}`;
  let control;
  if (opts) control = `<select id="${id}" data-f="${name}">${opts.map(([v, t]) => `<option value="${esc(v)}"${v === (value ?? "") ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
  else if (type === "textarea") control = `<textarea id="${id}" data-f="${name}" rows="${rows}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`;
  else control = `<input id="${id}" data-f="${name}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}"${list ? ` list="${list}"` : ""}${type === "number" ? ' inputmode="decimal" min="0" step="1"' : ""} />`;
  return `<div class="field${full ? " field-full" : ""}"><label for="${id}">${label}</label>${control}</div>`;
}

function drawerBody(l, isNew) {
  const ventureOpts = [...new Set([...VENTURES, l.venture || "gambito"])].map((v) => [v, v]);
  return `
    ${isNew ? "" : `
    <div class="ld-quick">
      <div class="ld-quick-group">
        <span class="ld-quick-label">Stage</span>
        <div class="seg" role="group" aria-label="Stage">${STAGES.map(([k, t]) => `<button class="seg-btn" data-set-stage="${k}" aria-pressed="${l.stage === k}">${t}</button>`).join("")}</div>
      </div>
      <div class="ld-quick-group">
        <span class="ld-quick-label">Waiting on</span>
        <div class="seg" role="group" aria-label="Waiting on">${WAITING.map(([k, t]) => `<button class="seg-btn" data-set-waiting="${k}" aria-pressed="${l.waiting_on === k}">${t}</button>`).join("")}</div>
      </div>
      <div class="ld-quick-group">
        <span class="ld-quick-label">Next follow-up <b class="ld-fu-now">${l.next_follow_up_at ? esc(fmtYMD(l.next_follow_up_at, { weekday: "short", day: "numeric", month: "short" })) : "not set"}</b></span>
        <div class="ld-chips">
          <button class="chip-btn" data-fu="0">Today</button>
          <button class="chip-btn" data-fu="3">+3 days</button>
          <button class="chip-btn" data-fu="7">+1 week</button>
          <button class="chip-btn" data-fu="14">+2 weeks</button>
          ${l.next_follow_up_at ? `<button class="chip-btn chip-btn--quiet" data-fu="clear">Clear</button>` : ""}
          <button class="chip-btn chip-btn--quiet" data-contacted title="Set last contact to now">Contacted today</button>
        </div>
      </div>
    </div>`}
    <div class="edit-card-grid ld-grid">
      ${field("name", "Name *", l.name, { placeholder: "Who is it?" })}
      ${field("handle", "Handle", l.handle ? "@" + l.handle : "", { placeholder: "@instagram" })}
      ${field("email", "Email", l.email, { type: "email" })}
      ${field("phone", "Phone", l.phone, { type: "tel" })}
      ${field("company", "Company", l.company)}
      ${field("source", "Source", l.source, { list: "leads-source-list", placeholder: "instagram, website…" })}
      ${field("venture", "Venture", l.venture || "gambito", { opts: ventureOpts })}
      ${field("lead_magnet", "Lead magnet", l.lead_magnet)}
      ${field("interest", "Interest", l.interest, { full: true, placeholder: "What do they want?" })}
      ${isNew ? field("stage", "Stage", l.stage, { opts: STAGES }) + field("waiting_on", "Waiting on", l.waiting_on, { opts: WAITING }) : ""}
      ${field("next_follow_up_at", "Next follow-up", l.next_follow_up_at || "", { type: "date" })}
      ${field("last_contact_at", "Last contact", nzYMD(l.last_contact_at), { type: "date" })}
      ${field("estimated_value", "Estimated value (NZD)", l.estimated_value ?? "", { type: "number", placeholder: "0" })}
      ${field("last_message", "Last message", l.last_message, { type: "textarea", full: true, rows: 2, placeholder: "Paste their latest message for context" })}
      ${field("notes", "Notes", l.notes, { type: "textarea", full: true, rows: 6, placeholder: "Anything worth remembering…" })}
    </div>
    ${isNew ? "" : `<div class="ld-meta">Added ${esc(fmtStamp(l.created_at))} · updated ${esc(fmtStamp(l.updated_at))}${l.meta && Object.keys(l.meta).length ? ` · <details class="ld-raw"><summary>meta</summary><pre>${esc(JSON.stringify(l.meta, null, 2))}</pre></details>` : ""}</div>`}`;
}

function openDrawer(id) {
  const isNew = id === "new";
  const l = isNew
    ? { name: "", venture: filters.venture || "gambito", stage: "new", waiting_on: "me", source: filters.source || "", next_follow_up_at: "" }
    : leads.find((x) => x.id === id);
  if (!l) return;
  drawerId = id;
  const d = el("#lead-drawer");
  el("#ld-title").textContent = isNew ? "New lead" : l.name || "Unnamed";
  el("#ld-sub").innerHTML = isNew ? "Only the name is required." : `${sourceBadge(l.source)}<span class="lead-stage" data-stage="${l.stage}">${esc(STAGE_LABEL[l.stage])}</span>`;
  el("#ld-body").innerHTML = drawerBody(l, isNew);
  el("#ld-foot").innerHTML = isNew
    ? `<button class="btn btn-ghost" data-ld-close>Cancel</button><button class="btn" id="ld-create"><span>Add lead</span></button>`
    : `<button class="btn btn-danger btn-small" id="ld-delete">Delete</button><span class="ld-saved" id="ld-saved" aria-live="polite"></span><button class="btn btn-ghost btn-small" data-ld-close>Done</button>`;
  d.hidden = false;
  document.body.classList.add("has-drawer");
  requestAnimationFrame(() => d.classList.add("is-open"));
  setTimeout(() => (isNew ? el("#ld-name") : el("#ld-body .seg-btn[aria-pressed='true']") || el("#ld-name"))?.focus(), 60);
}

function closeDrawer() {
  const d = el("#lead-drawer");
  if (d.hidden) return;
  // flush a pending edit in the focused field before closing
  const a = document.activeElement;
  if (a && a.matches?.("#ld-body [data-f]") && drawerId !== "new") a.dispatchEvent(new Event("change", { bubbles: true }));
  d.classList.remove("is-open");
  document.body.classList.remove("has-drawer");
  const id = drawerId;
  drawerId = null;
  setTimeout(() => { if (!drawerId) d.hidden = true; }, 220);
  el(`.lead-card[data-id="${id}"]`)?.focus({ preventScroll: true });
}

// keep the drawer's header + quick buttons in sync after a save, without
// re-rendering the form (which would steal focus mid-typing)
function refreshDrawerHead() {
  if (!drawerId || drawerId === "new") return;
  const l = leads.find((x) => x.id === drawerId);
  if (!l) { closeDrawer(); return; }
  el("#ld-title").textContent = l.name || "Unnamed";
  el("#ld-sub").innerHTML = `${sourceBadge(l.source)}<span class="lead-stage" data-stage="${l.stage}">${esc(STAGE_LABEL[l.stage])}</span>`;
  document.querySelectorAll("#ld-body [data-set-stage]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.setStage === l.stage)));
  document.querySelectorAll("#ld-body [data-set-waiting]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.setWaiting === l.waiting_on)));
  const now = el("#ld-body .ld-fu-now");
  if (now) now.textContent = l.next_follow_up_at ? fmtYMD(l.next_follow_up_at) : "not set";
  const fuInput = el("#ld-next_follow_up_at");
  if (fuInput && document.activeElement !== fuInput) fuInput.value = l.next_follow_up_at || "";
  const lcInput = el("#ld-last_contact_at");
  if (lcInput && document.activeElement !== lcInput) lcInput.value = nzYMD(l.last_contact_at);
  const clear = el('#ld-body [data-fu="clear"]');
  if (!l.next_follow_up_at && clear) clear.remove();
  else if (l.next_follow_up_at && !clear) el('#ld-body [data-fu="14"]')?.insertAdjacentHTML("afterend", `<button class="chip-btn chip-btn--quiet" data-fu="clear">Clear</button>`);
}

function flashSaved() {
  const s = el("#ld-saved");
  if (!s) return;
  s.textContent = "Saved";
  s.classList.add("is-on");
  clearTimeout(flashSaved.t);
  flashSaved.t = setTimeout(() => s.classList.remove("is-on"), 1400);
}

async function createLead() {
  const vals = {};
  document.querySelectorAll("#ld-body [data-f]").forEach((i) => { vals[i.dataset.f] = i.value; });
  if (!vals.name.trim()) { el("#ld-name").focus(); toast("Give the lead a name first.", "error"); return; }
  const btn = el("#ld-create");
  btn.disabled = true;
  const { data, error } = await supabase.from("leads").insert(clean(vals)).select().single();
  btn.disabled = false;
  if (error) { toast(friendlyError(error), "error"); return; }
  leads.unshift(data);
  closeDrawer();
  render();
  toast(`Added ${data.name}.`, "success");
}

/* ---------- CSV import ---------- */
function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

const HEADER_ALIASES = {
  username: "handle", instagram: "handle", ig: "handle", ig_handle: "handle", instagram_handle: "handle",
  full_name: "name", "e-mail": "email", mail: "email", mobile: "phone", follow_up: "next_follow_up_at",
  next_follow_up: "next_follow_up_at", followup: "next_follow_up_at", value: "estimated_value", last_contact: "last_contact_at",
  status: "stage", note: "notes", message: "last_message",
};

async function importCSV(file) {
  const text = await file.text();
  const rows = parseCSV(text.replace(/^﻿/, ""));
  if (rows.length < 2) { toast("That CSV has no data rows.", "error"); return; }
  const headers = rows[0].map((h) => {
    const k = h.trim().toLowerCase().replace(/[\s-]+/g, "_");
    return HEADER_ALIASES[k] || k;
  });
  const known = headers.map((h) => (IMPORT_COLS.includes(h) ? h : null));
  if (!known.includes("name") && !known.includes("handle") && !known.includes("email")) {
    toast("CSV needs at least a name, handle or email column.", "error");
    return;
  }
  const ignored = headers.filter((h, i) => h && !known[i]);
  const stageKeys = new Set(STAGES.map(([k]) => k));
  const keyed = new Map(); // source|handle → row (last one wins, so a batch never conflicts with itself)
  const plain = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const raw = {};
    known.forEach((k, i) => { if (k && r[i] != null && r[i].trim() !== "") raw[k] = r[i]; });
    if (raw.stage) raw.stage = raw.stage.trim().toLowerCase().replace(/\s+/g, "_");
    if (raw.stage && !stageKeys.has(raw.stage)) delete raw.stage;
    if (raw.waiting_on) raw.waiting_on = raw.waiting_on.trim().toLowerCase();
    if (raw.waiting_on && !["me", "them", "none"].includes(raw.waiting_on)) delete raw.waiting_on;
    if (raw.next_follow_up_at && !/^\d{4}-\d{2}-\d{2}$/.test(raw.next_follow_up_at.trim())) delete raw.next_follow_up_at;
    if (raw.last_contact_at && isNaN(Date.parse(raw.last_contact_at))) delete raw.last_contact_at;
    const row = clean(raw);
    if (!row.name) row.name = row.handle ? "@" + row.handle : row.email || "";
    if (!row.name) { skipped++; continue; }
    if (row.handle) keyed.set(`${row.source || ""}|${row.handle}`, row);
    else plain.push(row);
  }
  const upserts = [...keyed.values()];
  if (!upserts.length && !plain.length) { toast("No usable rows found.", "error"); return; }
  const msg = `Import ${upserts.length + plain.length} lead${upserts.length + plain.length === 1 ? "" : "s"}?` +
    (upserts.length ? `\n\n${upserts.length} with a handle will update an existing lead with the same source + handle, or be added.` : "") +
    (plain.length ? `\n${plain.length} without a handle will be added as new.` : "") +
    (ignored.length ? `\n\nIgnored columns: ${ignored.join(", ")}` : "") +
    (skipped ? `\nSkipped ${skipped} empty row${skipped === 1 ? "" : "s"}.` : "");
  if (!confirm(msg)) return;

  // Upsert on (source, handle) — done as "update the matching lead with only
  // the columns this CSV has, else insert", so re-importing never resets a
  // lead's stage/notes/etc. to defaults the way a blanket ON CONFLICT would.
  await loadLeads({ quiet: true });
  const byKey = new Map(leads.filter((l) => l.handle).map((l) => [`${l.source || ""}|${l.handle}`, l]));
  const errors = [];
  let updated = 0;
  const inserts = [...plain];
  for (const row of upserts) {
    const existing = row.source ? byKey.get(`${row.source}|${row.handle}`) : null;
    if (!existing) { inserts.push(row); continue; }
    const { error } = await supabase.from("leads").update(row).eq("id", existing.id);
    if (error) errors.push(error.message); else updated++;
  }
  if (inserts.length) {
    // defaultToNull:false → columns a row doesn't have get the table default
    const { error } = await supabase.from("leads").insert(inserts, { defaultToNull: false });
    if (error) errors.push(friendlyError(error));
  }
  await loadLeads();
  const added = errors.length ? 0 : inserts.length;
  if (errors.length) toast("Import finished with errors: " + errors.join("; "), "error");
  else toast(`Import done: ${added} added, ${updated} updated.`, "success");
}

/* ---------- events ---------- */
function wire() {
  const panel = el('.admin-panel[data-panel="leads"]');

  // view toggle
  panel.addEventListener("click", (e) => {
    const vb = e.target.closest("[data-leads-view]");
    if (vb) {
      view = vb.dataset.leadsView;
      try { localStorage.setItem(VIEW_KEY, view); } catch {}
      render();
      return;
    }
    const sb = e.target.closest("[data-sort]");
    if (sb) {
      const k = sb.dataset.sort;
      sort = sort.key === k ? { key: k, dir: -sort.dir } : { key: k, dir: 1 };
      render();
      return;
    }
    const quick = e.target.closest("[data-quick]");
    if (quick) {
      const id = quick.dataset.id;
      const l = leads.find((x) => x.id === id);
      if (quick.dataset.quick === "replied") patchLead(id, { waiting_on: "them", last_contact_at: new Date().toISOString() }, { msg: `${l?.name || "Lead"}: waiting on them.` });
      if (quick.dataset.quick === "snooze3") { const d = addDays(todayNZ(), 3); patchLead(id, { next_follow_up_at: d }, { msg: `Follow up with ${l?.name || "lead"} on ${fmtYMD(d)}.` }); }
      return;
    }
    const open = e.target.closest("[data-open]");
    if (open) { openDrawer(open.dataset.open); return; }
    const card = e.target.closest(".lead-card");
    if (card) openDrawer(card.dataset.id);
  });
  panel.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const t = e.target.closest(".lead-card, tr[data-open]");
    if (t && e.target === t) { e.preventDefault(); openDrawer(t.dataset.id || t.dataset.open); }
  });

  el("#leads-add").addEventListener("click", () => openDrawer("new"));
  el("#leads-empty-add")?.addEventListener("click", () => openDrawer("new"));
  el("#leads-refresh").addEventListener("click", async () => { await loadLeads(); toast("Leads refreshed.", "success"); });
  el("#leads-import").addEventListener("click", () => el("#leads-import-file").click());
  el("#leads-import-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) await importCSV(f);
  });

  // filters
  el("#leads-q").addEventListener("input", (e) => { filters.q = e.target.value; render(); });
  [["#leads-f-source", "source"], ["#leads-f-venture", "venture"], ["#leads-f-stage", "stage"], ["#leads-f-waiting", "waiting_on"]].forEach(([sel, k]) => {
    el(sel).addEventListener("change", (e) => { filters[k] = e.target.value; render(); });
  });
  el("#leads-f-stage").innerHTML = `<option value="">All stages</option>` + STAGES.map(([k, t]) => `<option value="${k}">${t}</option>`).join("");
  el("#leads-f-waiting").innerHTML = `<option value="">Waiting on anyone</option>` + WAITING.map(([k, t]) => `<option value="${k}">Waiting on ${t.toLowerCase()}</option>`).join("");
  el("#leads-clear-filters").addEventListener("click", () => {
    Object.keys(filters).forEach((k) => (filters[k] = ""));
    el("#leads-q").value = "";
    ["#leads-f-source", "#leads-f-venture", "#leads-f-stage", "#leads-f-waiting"].forEach((s) => (el(s).value = ""));
    render();
  });

  // drag & drop between columns
  const board = el("#leads-board");
  let dragId = null;
  board.addEventListener("dragstart", (e) => {
    const c = e.target.closest(".lead-card");
    if (!c) return;
    dragId = c.dataset.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
    requestAnimationFrame(() => c.classList.add("is-dragging"));
  });
  board.addEventListener("dragend", () => {
    dragId = null;
    board.querySelectorAll(".is-dragging, .is-over").forEach((n) => n.classList.remove("is-dragging", "is-over"));
  });
  board.addEventListener("dragover", (e) => {
    const zone = e.target.closest("[data-drop]");
    if (!zone || !dragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    board.querySelectorAll(".lead-col.is-over").forEach((n) => n !== zone.parentElement && n.classList.remove("is-over"));
    zone.parentElement.classList.add("is-over");
  });
  board.addEventListener("dragleave", (e) => {
    const col = e.target.closest(".lead-col");
    if (col && !col.contains(e.relatedTarget)) col.classList.remove("is-over");
  });
  board.addEventListener("drop", (e) => {
    const zone = e.target.closest("[data-drop]");
    if (!zone || !dragId) return;
    e.preventDefault();
    const stage = zone.dataset.drop;
    const l = leads.find((x) => x.id === dragId);
    if (l && l.stage !== stage) patchLead(l.id, { stage }, { msg: `${l.name || "Lead"} → ${STAGE_LABEL[stage]}` });
  });

  // drawer
  const d = el("#lead-drawer");
  d.addEventListener("click", (e) => {
    if (e.target === d || e.target.closest("[data-ld-close]")) { closeDrawer(); return; }
    if (e.target.closest("#ld-create")) { createLead(); return; }
    const id = drawerId;
    if (!id || id === "new") return;
    const l = leads.find((x) => x.id === id);
    const st = e.target.closest("[data-set-stage]");
    if (st) { if (l.stage !== st.dataset.setStage) patchLead(id, { stage: st.dataset.setStage }).then((ok) => ok && flashSaved()); return; }
    const wt = e.target.closest("[data-set-waiting]");
    if (wt) { if (l.waiting_on !== wt.dataset.setWaiting) patchLead(id, { waiting_on: wt.dataset.setWaiting }).then((ok) => ok && flashSaved()); return; }
    const fu = e.target.closest("[data-fu]");
    if (fu) {
      const v = fu.dataset.fu === "clear" ? null : addDays(todayNZ(), +fu.dataset.fu);
      patchLead(id, { next_follow_up_at: v }).then((ok) => ok && flashSaved());
      return;
    }
    if (e.target.closest("[data-contacted]")) { patchLead(id, { last_contact_at: new Date().toISOString() }).then((ok) => ok && flashSaved()); return; }
    if (e.target.closest("#ld-delete")) {
      if (!confirm(`Delete ${l?.name || "this lead"}? This can't be undone.`)) return;
      supabase.from("leads").delete().eq("id", id).then(({ error }) => {
        if (error) { toast("Couldn't delete: " + error.message, "error"); return; }
        leads = leads.filter((x) => x.id !== id);
        closeDrawer();
        render();
        toast(`Deleted ${l?.name || "lead"}.`, "success");
      });
    }
  });
  // inline edit: save each field when it changes (blur / select / date pick)
  d.addEventListener("change", (e) => {
    const f = e.target.closest("#ld-body [data-f]");
    if (!f || !drawerId || drawerId === "new") return;
    const l = leads.find((x) => x.id === drawerId);
    const key = f.dataset.f;
    let v = f.value;
    if (key === "name" && !v.trim()) { toast("A lead needs a name.", "error"); f.value = l.name; return; }
    const current = key === "last_contact_at" ? nzYMD(l.last_contact_at) : key === "handle" ? (l.handle ? "@" + l.handle : "") : (l[key] ?? "");
    if (String(current) === v) return;
    patchLead(drawerId, { [key]: v }).then((ok) => {
      if (!ok) return;
      flashSaved();
      if (key === "handle") f.value = l.handle ? "@" + l.handle : "";
      if (key === "source") f.value = l.source || "";
    });
  });
  d.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && drawerId === "new" && e.target.matches("input")) { e.preventDefault(); createLead(); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drawerId && !document.querySelector("#cmdk-overlay")) closeDrawer();
  });

  // pick up changes made elsewhere (e.g. Claude editing the table)
  const refetchIfVisible = () => {
    if (document.visibilityState !== "visible" || drawerId) return;
    loadLeads({ quiet: true });
  };
  window.addEventListener("focus", refetchIfVisible);
  document.addEventListener("visibilitychange", refetchIfVisible);
}

export const openNewLead = () => openDrawer("new");
