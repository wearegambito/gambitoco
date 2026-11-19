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
  ["requirements_gathered", "Requirements gathered"],
  ["proposal_sent", "Proposal sent"],
  ["won", "Won"],
  ["lost", "Lost"],
];
const STAGE_LABEL = Object.fromEntries(STAGES);

/* ---------- follow-up cadence ----------
   While a lead is waiting on them, each stage has a list of gaps (days): the
   wait after your reply before nudge 1, after nudge 1 before nudge 2, and so
   on. Once every nudge is used, they get QUIET_AFTER more days, then the lead
   is "gone quiet" and asks to be marked lost. Any reply from them resets it. */
export const CADENCE = {
  new: [3, 7],
  replied: [3, 7, 14],
  qualified: [3, 7, 14],
  proposal_sent: [3, 7, 14],
};
const QUIET_AFTER = 7;
const PROPOSAL_DUE = 3; // days to write the proposal once requirements are in
export const LOST_REASONS = [
  ["no_response", "No response"],
  ["price", "Price"],
  ["went_elsewhere", "Went with someone else"],
  ["not_a_fit", "Not a fit"],
  ["timing", "Bad timing"],
  ["other", "Other"],
];
const LOST_LABEL = Object.fromEntries(LOST_REASONS);
const WAITING = [["me", "Me"], ["them", "Them"], ["none", "No one"]];
const WAITING_LABEL = { me: "Your move", them: "Waiting on them", none: "No one" };
const VENTURES = ["gambito", "logoo", "meremotely", "usersarabia"];
const SOURCE_SUGGEST = ["instagram", "newsletter", "website", "referral", "lead_magnet", "linkedin", "email"];
const CLOSED = new Set(["won", "lost"]);

// columns the CSV importer / forms know about, with how to coerce them
const NULLABLE_TEXT = ["email", "handle", "phone", "company", "source", "lead_magnet", "lost_reason"];
const NOT_NULL_TEXT = ["name", "interest", "last_message", "notes"];
const IMPORT_COLS = [...NULLABLE_TEXT, ...NOT_NULL_TEXT, "venture", "stage", "waiting_on", "next_follow_up_at", "last_contact_at", "estimated_value", "nudges"];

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

// Where a lead sits in the attention strip (shared with the Home tile + badge):
//   "me"    — your move (waiting on you, or requirements in → proposal to write)
//   "due"   — waiting on them and a follow-up / nudge is due
//   "quiet" — waiting on them, every nudge used, still no reply → mark lost?
//   null    — nothing to do today
// Closed leads (won/lost) only surface if a follow-up date is due.
export function leadStatus(l, today = todayNZ()) {
  const due = !!l.next_follow_up_at && l.next_follow_up_at <= today;
  if (CLOSED.has(l.stage)) return due ? "due" : null;
  if (l.waiting_on === "me") return "me";
  if (!due) return null;
  const gaps = CADENCE[l.stage];
  return l.waiting_on === "them" && gaps && (l.nudges || 0) >= gaps.length ? "quiet" : "due";
}
export const needsAttention = (l, today) => leadStatus(l, today) !== null;

const nudgeTotal = (l) => (CADENCE[l.stage] || []).length;
// next follow-up date after you message them, given how many nudges are now sent
function nextAfterMessage(stage, nudges) {
  const gaps = CADENCE[stage];
  if (!gaps) return null;
  return addDays(todayNZ(), nudges < gaps.length ? gaps[nudges] : QUIET_AFTER);
}

// the contact-logging actions; each returns a patch + a toast message
const ACTIONS = {
  // you answered them (they were waiting on you) — the cadence starts over
  replied: (l) => ({ patch: { waiting_on: "them", nudges: 0, last_contact_at: new Date().toISOString(), next_follow_up_at: nextAfterMessage(l.stage, 0) }, msg: (d) => `${l.name}: waiting on them${d ? ` · first nudge ${fmtYMD(d)}` : ""}.` }),
  // you sent a follow-up and they still haven't answered
  nudged: (l) => { const n = (l.nudges || 0) + 1; return { patch: { waiting_on: "them", nudges: n, last_contact_at: new Date().toISOString(), next_follow_up_at: nextAfterMessage(l.stage, n) }, msg: (d) => `${l.name}: nudge ${n} logged${d ? ` · ${n >= nudgeTotal(l) ? "gone quiet if no reply by" : "next nudge"} ${fmtYMD(d)}` : ""}.` }; },
  // they wrote back — your move, nudges reset
  theyReplied: (l) => ({ patch: { waiting_on: "me", nudges: 0, last_contact_at: new Date().toISOString(), next_follow_up_at: null }, msg: () => `${l.name}: your move.` }),
  keepTrying: (l) => ({ patch: { next_follow_up_at: addDays(todayNZ(), QUIET_AFTER) }, msg: (d) => `${l.name}: checking again ${fmtYMD(d)}.` }),
};

// side effects of moving a lead to a stage (drag, drawer, quick buttons)
function stagePatch(l, stage, lostReason) {
  const p = { stage };
  if (l.stage === "lost" && stage !== "lost") p.lost_reason = null;
  if (stage === "requirements_gathered") Object.assign(p, { waiting_on: "me", nudges: 0, next_follow_up_at: addDays(todayNZ(), PROPOSAL_DUE) });
  else if (stage === "proposal_sent") Object.assign(p, { waiting_on: "them", nudges: 0, last_contact_at: new Date().toISOString(), next_follow_up_at: nextAfterMessage("proposal_sent", 0) });
  else if (stage === "won") Object.assign(p, { waiting_on: "none", next_follow_up_at: null });
  else if (stage === "lost") Object.assign(p, { waiting_on: "none", next_follow_up_at: null, lost_reason: lostReason });
  else if (l.waiting_on === "them" && CADENCE[stage] && (l.nudges || 0) >= CADENCE[stage].length) p.nudges = CADENCE[stage].length - 1;
  return p;
}
function stageMsg(l, p) {
  const s = STAGE_LABEL[p.stage];
  if (p.stage === "requirements_gathered") return `${l.name} → ${s}. Proposal due ${fmtYMD(p.next_follow_up_at)}.`;
  if (p.stage === "proposal_sent") return `${l.name} → ${s}. First nudge ${fmtYMD(p.next_follow_up_at)}.`;
  if (p.stage === "lost") return `${l.name} → Lost (${LOST_LABEL[p.lost_reason] || "no reason"}).`;
  return `${l.name} → ${s}`;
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
    else if (k === "nudges") v = Math.max(0, parseInt(v, 10) || 0);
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

const ATTN_GROUPS = [
  ["me", "Your move", "Waiting on you, or a proposal to write."],
  ["due", "Follow-ups due", "Waiting on them and a nudge is due today or earlier."],
  ["quiet", "Gone quiet", "Every nudge used and no reply. Mark them lost, or keep trying for another week."],
];

function attnChips(l, status, fu) {
  const c = [];
  if (status === "me") {
    if (l.stage === "requirements_gathered") c.push(`<span class="attn-chip is-${fu && fu.diff < 0 ? "overdue" : "me"}">${fu && fu.diff < 0 ? `Proposal ${esc(fu.label.toLowerCase())}` : `Proposal due ${fu ? esc(fu.diff === 0 ? "today" : fu.label) : ""}`}</span>`);
    else c.push(`<span class="attn-chip is-me">Your move</span>`);
  } else if (status === "due") {
    c.push(`<span class="attn-chip is-${fu.kind}">${fu.kind === "overdue" ? esc(fu.label) : "Due today"}</span>`);
    const total = nudgeTotal(l);
    if (total && !CLOSED.has(l.stage)) c.push(`<span class="attn-chip">Nudge ${Math.min((l.nudges || 0) + 1, total)} of ${total}</span>`);
  } else if (status === "quiet") {
    c.push(`<span class="attn-chip is-quiet">No reply after ${l.nudges} nudge${l.nudges === 1 ? "" : "s"}</span>`);
  }
  return c.join("");
}

function attnActions(l, status) {
  const b = (q, label, title = "") => `<button class="btn btn-ghost btn-small" data-quick="${q}" data-id="${l.id}"${title ? ` title="${esc(title)}"` : ""}>${label}</button>`;
  if (status === "me") return l.stage === "requirements_gathered"
    ? b("proposalSent", "Proposal sent", "Move to Proposal sent and start its follow-ups")
    : b("replied", "I replied", "Waiting on them; first nudge scheduled");
  if (status === "due") return CADENCE[l.stage] && !CLOSED.has(l.stage)
    ? b("nudged", "Sent nudge", "Log a follow-up you just sent") + b("theyReplied", "They replied", "Your move; nudges reset")
    : b("snooze3", "+3 days");
  if (status === "quiet") return b("markLost", "Mark lost", "Lost: no response") + b("keepTrying", "+1 week", "Keep trying for another week");
  return "";
}

function renderAttention() {
  const today = todayNZ();
  const groups = { me: [], due: [], quiet: [] };
  leads.forEach((l) => { const s = leadStatus(l, today); if (s) groups[s].push(l); });
  const byDate = (a, b) => (a.next_follow_up_at || "9").localeCompare(b.next_follow_up_at || "9")
    || (a.last_contact_at || a.created_at).localeCompare(b.last_contact_at || b.created_at);
  Object.values(groups).forEach((g) => g.sort(byDate));

  const total = groups.me.length + groups.due.length + groups.quiet.length;
  const overdue = groups.due.filter((l) => l.next_follow_up_at < today).length;
  el("#leads-attention-count").textContent = total
    ? [groups.me.length && `${groups.me.length} your move`, groups.due.length && `${groups.due.length} due`, groups.quiet.length && `${groups.quiet.length} gone quiet`].filter(Boolean).join(" · ")
    : "";
  el("#leads-attention").classList.toggle("has-overdue", overdue > 0 || groups.me.length > 0);
  const list = el("#leads-attention-list");
  if (!total) {
    list.innerHTML = `<div class="attn-clear"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg><span>${leads.length ? "All clear: nothing is waiting on you and no follow-ups are due." : "Nothing yet. New leads land here when it's your move."}</span></div>`;
    return;
  }
  const openState = list._open || (list._open = {});
  list.innerHTML = ATTN_GROUPS.filter(([k]) => groups[k].length).map(([k, label, hint]) => {
    const items = groups[k];
    const bulk = k === "due" && items.some((l) => CADENCE[l.stage] && !CLOSED.has(l.stage))
      ? `<button class="attn-bulk" data-bulk="nudged" title="Log a nudge for every lead in this group">Log all as nudged</button>`
      : k === "quiet" ? `<button class="attn-bulk is-danger" data-bulk="markLost" title="Mark every lead in this group lost (no response)">Mark all lost</button>` : "";
    // big groups start collapsed so the strip stays scannable; remember toggles
    const open = openState[k] ?? (k !== "quiet" && items.length <= 12);
    return `<details class="attn-group" data-group="${k}"${open ? " open" : ""}>
      <summary class="attn-group-head"><span class="attn-group-t">${label}</span><span class="attn-group-n">${items.length}</span><span class="attn-group-hint">${hint}</span>${bulk}</summary>
      <div class="attn-row">${items.map((l) => {
        const fu = followUpInfo(l.next_follow_up_at, today);
        return `<article class="attn-item${k === "due" && fu?.kind === "overdue" ? " is-overdue" : ""}${k === "quiet" ? " is-quiet" : ""}" data-id="${l.id}">
          <button class="attn-open" data-open="${l.id}" aria-label="Open ${esc(l.name || "lead")}">
            <span class="attn-reasons">${attnChips(l, k, fu)}</span>
            <span class="attn-name">${esc(l.name || "Unnamed")}</span>
            <span class="attn-sub">${esc(contactLine(l))}${contactLine(l) ? " · " : ""}${esc(STAGE_LABEL[l.stage] || l.stage)}</span>
            ${l.interest ? `<span class="attn-interest">${esc(l.interest)}</span>` : ""}
          </button>
          <div class="attn-actions">${attnActions(l, k)}</div>
        </article>`;
      }).join("")}</div>
    </details>`;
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

function cardStatusChip(l, today) {
  const st = leadStatus(l, today);
  if (l.stage === "lost") return l.lost_reason ? `<span class="lead-tag">${esc(LOST_LABEL[l.lost_reason] || l.lost_reason)}</span>` : "";
  if (st === "quiet") return `<span class="lead-tag is-quiet">Gone quiet</span>`;
  if (l.waiting_on === "them" && l.nudges > 0 && nudgeTotal(l)) return `<span class="lead-tag" title="Nudges sent since their last reply">Nudge ${l.nudges}/${nudgeTotal(l)}</span>`;
  return "";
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
      ${cardStatusChip(l, today)}
      ${fu && !CLOSED.has(l.stage) ? `<span class="lead-fu is-${fu.kind}" title="Next follow-up ${esc(fmtYMD(l.next_follow_up_at, { day: "numeric", month: "long", year: "numeric" }))}"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 3v3M16 3v3"/></svg>${esc(fu.label)}</span>` : ""}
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

function cadenceLine(l) {
  const total = nudgeTotal(l);
  const st = leadStatus(l);
  if (l.stage === "lost") return `Lost${l.lost_reason ? `: ${esc(LOST_LABEL[l.lost_reason] || l.lost_reason)}` : ""}.`;
  if (l.stage === "won") return "Won.";
  if (l.stage === "requirements_gathered") return `Requirements in. Write the proposal${l.next_follow_up_at ? ` by <b>${esc(fmtYMD(l.next_follow_up_at))}</b>` : ""}.`;
  if (l.waiting_on === "me") return "Your move. Log your reply when you send it to start the follow-up clock.";
  if (l.waiting_on !== "them" || !total) return "No follow-up cadence for this stage.";
  if (st === "quiet") return `No reply after ${l.nudges} nudge${l.nudges === 1 ? "" : "s"}. <b>Gone quiet</b>: mark lost, or keep trying.`;
  const next = l.next_follow_up_at ? ` · next ${(l.nudges || 0) >= total ? "check" : "nudge"} <b>${esc(fmtYMD(l.next_follow_up_at))}</b>` : "";
  return `Waiting on them · ${l.nudges || 0} of ${total} nudges sent${next}.`;
}

function quickHtml(l) {
  return `<div class="ld-quick">
      <div class="ld-quick-group">
        <span class="ld-quick-label">Stage</span>
        <div class="seg" role="group" aria-label="Stage">${STAGES.map(([k, t]) => `<button class="seg-btn" data-set-stage="${k}" aria-pressed="${l.stage === k}">${t}</button>`).join("")}</div>
      </div>
      <div class="ld-quick-group">
        <span class="ld-quick-label">Log contact</span>
        <p class="ld-cadence">${cadenceLine(l)}</p>
        <div class="ld-chips">
          <button class="chip-btn" data-act="replied" title="You answered them: waiting on them, nudges reset">I replied</button>
          <button class="chip-btn" data-act="nudged" title="You followed up and they haven't answered yet">Sent a nudge</button>
          <button class="chip-btn" data-act="theyReplied" title="They wrote back: your move">They replied</button>
        </div>
      </div>
      <div class="ld-quick-group">
        <span class="ld-quick-label">Waiting on</span>
        <div class="seg" role="group" aria-label="Waiting on">${WAITING.map(([k, t]) => `<button class="seg-btn" data-set-waiting="${k}" aria-pressed="${l.waiting_on === k}">${t}</button>`).join("")}</div>
      </div>
      <div class="ld-quick-group">
        <span class="ld-quick-label">Next follow-up <b class="ld-fu-now">${l.next_follow_up_at ? esc(fmtYMD(l.next_follow_up_at)) : "not set"}</b></span>
        <div class="ld-chips">
          <button class="chip-btn chip-btn--quiet" data-fu="0">Today</button>
          <button class="chip-btn chip-btn--quiet" data-fu="3">+3 days</button>
          <button class="chip-btn chip-btn--quiet" data-fu="7">+1 week</button>
          <button class="chip-btn chip-btn--quiet" data-fu="14">+2 weeks</button>
          ${l.next_follow_up_at ? `<button class="chip-btn chip-btn--quiet" data-fu="clear">Clear</button>` : ""}
        </div>
      </div>
      ${l.stage === "lost" ? `<div class="ld-quick-group">
        <span class="ld-quick-label">Lost reason</span>
        <div class="seg" role="group" aria-label="Lost reason">${LOST_REASONS.map(([k, t]) => `<button class="seg-btn" data-set-reason="${k}" aria-pressed="${l.lost_reason === k}">${t}</button>`).join("")}</div>
      </div>` : ""}
    </div>`;
}

function drawerBody(l, isNew) {
  const ventureOpts = [...new Set([...VENTURES, l.venture || "gambito"])].map((v) => [v, v]);
  return `
    ${isNew ? "" : quickHtml(l)}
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
  const quick = el("#ld-body .ld-quick");
  if (quick) {
    // rebuild the button block (no text inputs in it), keeping keyboard focus
    const f = document.activeElement?.closest?.(".ld-quick [data-set-stage],.ld-quick [data-set-waiting],.ld-quick [data-act],.ld-quick [data-fu],.ld-quick [data-set-reason]");
    const sel = f ? ["setStage", "setWaiting", "act", "fu", "setReason"].map((k) => f.dataset[k] != null && `[data-${k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())}="${f.dataset[k]}"]`).find(Boolean) : null;
    quick.outerHTML = quickHtml(l);
    if (sel) el("#ld-body .ld-quick " + sel)?.focus();
  }
  const fuInput = el("#ld-next_follow_up_at");
  if (fuInput && document.activeElement !== fuInput) fuInput.value = l.next_follow_up_at || "";
  const lcInput = el("#ld-last_contact_at");
  if (lcInput && document.activeElement !== lcInput) lcInput.value = nzYMD(l.last_contact_at);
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

/* ---------- actions ---------- */
function runAction(l, key, { quiet = false } = {}) {
  const { patch, msg } = ACTIONS[key](l);
  return patchLead(l.id, patch, { msg: quiet ? null : msg(patch.next_follow_up_at) });
}

async function changeStage(l, stage) {
  if (!l || l.stage === stage) return false;
  let reason = null;
  if (stage === "lost") { reason = await askLostReason(l); if (!reason) return false; }
  const p = stagePatch(l, stage, reason);
  return patchLead(l.id, p, { msg: stageMsg(l, p) });
}

// apply one action/stage change to many leads at once (strip bulk buttons)
async function bulk(kind, ids) {
  const list = ids.map((id) => leads.find((l) => l.id === id)).filter(Boolean);
  if (!list.length) return;
  const what = kind === "nudged" ? `Log a nudge for ${list.length} lead${list.length === 1 ? "" : "s"}?\n\nOnly do this once you've actually sent them.`
    : `Mark ${list.length} lead${list.length === 1 ? "" : "s"} as lost (no response)?`;
  if (!confirm(what)) return;
  const patches = list.map((l) => [l, clean(kind === "markLost" ? stagePatch(l, "lost", "no_response") : ACTIONS[kind](l).patch)]);
  const before = patches.map(([l]) => ({ ...l }));
  patches.forEach(([l, p]) => Object.assign(l, p));
  render();
  const results = await Promise.all(patches.map(([l, p]) => supabase.from("leads").update(p).eq("id", l.id)));
  const failed = results.filter((r) => r.error).length;
  if (failed) {
    // roll back only the ones that failed
    results.forEach((r, i) => { if (r.error) Object.assign(patches[i][0], before[i]); });
    render();
    toast(`${failed} of ${list.length} couldn't be saved: ${results.find((r) => r.error).error.message}`, "error");
  } else toast(kind === "nudged" ? `Logged a nudge for ${list.length} lead${list.length === 1 ? "" : "s"}.` : `Marked ${list.length} lost.`, "success");
}

// small modal: pick why a lead was lost. Resolves to a reason key, or null.
function askLostReason(l) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "lr-overlay";
    wrap.innerHTML = `<div class="lr-card" role="dialog" aria-modal="true" aria-labelledby="lr-t">
      <h3 id="lr-t">Why was ${esc(l.name || "this lead")} lost?</h3>
      <div class="lr-opts">${LOST_REASONS.map(([k, t]) => `<button class="chip-btn" data-r="${k}">${t}</button>`).join("")}</div>
      <button class="lr-cancel" data-r="">Cancel</button>
    </div>`;
    const done = (r) => { document.removeEventListener("keydown", onKey, true); wrap.remove(); resolve(r || null); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); done(null); } };
    wrap.addEventListener("click", (e) => { const b = e.target.closest("[data-r]"); if (b) done(b.dataset.r); else if (e.target === wrap) done(null); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(wrap);
    wrap.querySelector("[data-r]")?.focus();
  });
}

function rulesHtml() {
  const row = (stage) => {
    const g = CADENCE[stage];
    let at = 0;
    const steps = g.map((d, i) => { at += d; return `nudge ${i + 1} on day ${at}`; });
    return `<tr><td>${STAGE_LABEL[stage]}</td><td>${steps.join(", ")}</td><td>day ${at + QUIET_AFTER}</td></tr>`;
  };
  return `<p>The clock starts when you log <b>I replied</b> (or move a lead to Proposal sent). Each <b>Sent a nudge</b> schedules the next one. If they reply, log <b>They replied</b>: it's your move and the count resets.</p>
    <table class="rules-t"><thead><tr><th>Stage</th><th>Nudges (days after your reply)</th><th>Gone quiet</th></tr></thead>
    <tbody>${Object.keys(CADENCE).map(row).join("")}
    <tr><td>Requirements gathered</td><td colspan="2">Your move: proposal due within ${PROPOSAL_DUE} days</td></tr></tbody></table>
    <p><b>Gone quiet</b> leads are never marked lost automatically. They wait in their own group for you to mark them lost, or keep trying for another week. A lead is also lost straight away when they say no; you pick the reason. All dates are NZ time.</p>`;
}

/* ---------- events ---------- */
function wire() {
  el("#leads-rules-body").innerHTML = rulesHtml();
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
    const bulkBtn = e.target.closest("[data-bulk]");
    if (bulkBtn) {
      e.preventDefault(); // it sits inside <summary>: don't toggle the group
      const g = bulkBtn.closest(".attn-group");
      const ids = [...g.querySelectorAll(".attn-item")].map((n) => n.dataset.id)
        .filter((id) => { const l = leads.find((x) => x.id === id); return bulkBtn.dataset.bulk !== "nudged" || (CADENCE[l.stage] && !CLOSED.has(l.stage)); });
      bulk(bulkBtn.dataset.bulk, ids);
      return;
    }
    const quick = e.target.closest("[data-quick]");
    if (quick) {
      const id = quick.dataset.id;
      const l = leads.find((x) => x.id === id);
      const q = quick.dataset.quick;
      if (ACTIONS[q]) runAction(l, q);
      if (q === "proposalSent") changeStage(l, "proposal_sent");
      if (q === "markLost") { const p = stagePatch(l, "lost", "no_response"); patchLead(id, p, { msg: stageMsg(l, p) }); }
      if (q === "snooze3") { const d = addDays(todayNZ(), 3); patchLead(id, { next_follow_up_at: d }, { msg: `Follow up with ${l?.name || "lead"} on ${fmtYMD(d)}.` }); }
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
    changeStage(l, stage);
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
    if (st) { changeStage(l, st.dataset.setStage).then((ok) => ok && flashSaved()); return; }
    const act = e.target.closest("[data-act]");
    if (act) { runAction(l, act.dataset.act).then((ok) => ok && flashSaved()); return; }
    const rs = e.target.closest("[data-set-reason]");
    if (rs) { if (l.lost_reason !== rs.dataset.setReason) patchLead(id, { lost_reason: rs.dataset.setReason }).then((ok) => ok && flashSaved()); return; }
    const wt = e.target.closest("[data-set-waiting]");
    if (wt) { if (l.waiting_on !== wt.dataset.setWaiting) patchLead(id, { waiting_on: wt.dataset.setWaiting }).then((ok) => ok && flashSaved()); return; }
    const fu = e.target.closest("[data-fu]");
    if (fu) {
      const v = fu.dataset.fu === "clear" ? null : addDays(todayNZ(), +fu.dataset.fu);
      patchLead(id, { next_follow_up_at: v }).then((ok) => ok && flashSaved());
      return;
    }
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
    if (e.key === "Escape" && drawerId && !document.querySelector("#cmdk-overlay, .lr-overlay")) closeDrawer();
  });

  // remember which attention groups are open across re-renders
  el("#leads-attention-list").addEventListener("toggle", (e) => {
    const g = e.target.closest?.(".attn-group");
    if (g) (el("#leads-attention-list")._open ||= {})[g.dataset.group] = g.open;
  }, true);

  // pick up changes made elsewhere (e.g. Claude editing the table)
  const refetchIfVisible = () => {
    if (document.visibilityState !== "visible" || drawerId) return;
    loadLeads({ quiet: true });
  };
  window.addEventListener("focus", refetchIfVisible);
  document.addEventListener("visibilitychange", refetchIfVisible);
}

export const openNewLead = () => openDrawer("new");
