'use strict';

/* ================= Storage ================= */
const K = { EMP: 'jv_employees', REC: 'jv_records', SESS: 'jv_session', VIS: 'jv_visits', TOMB: 'jv_tombstones' };

const DB = {
  get(k, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(k));
      return v === null || v === undefined ? fallback : v;
    } catch { return fallback; }
  },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); }
};

const employees = () => DB.get(K.EMP, []);
const records  = () => DB.get(K.REC, []);
const visits   = () => DB.get(K.VIS, []);
const tombs    = () => DB.get(K.TOMB, {});
const saveEmployees = (v) => DB.set(K.EMP, v);
const saveRecords    = (v) => DB.set(K.REC, v);
const saveVisits     = (v) => DB.set(K.VIS, v);
const saveTombs      = (v) => DB.set(K.TOMB, v);

function addTomb(coll, id, ts) {
  const t = tombs();
  t[coll] = t[coll] || {};
  t[coll][id] = Math.max(t[coll][id] || 0, ts);
  saveTombs(t);
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ================= Password hashing ================= */
async function hashPass(pass) {
  const salted = 'justvet::' + pass;
  try {
    if (crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salted));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* insecure context: fall through */ }
  let h = 2166136261;
  for (let i = 0; i < salted.length; i++) {
    h ^= salted.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 'fnv_' + (h >>> 0).toString(16);
}

/* ================= Helpers ================= */
const $  = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
const fmtDate = (ts) => { const d = new Date(ts); return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }); };
const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}

/* ================= P2P sync core ================= */
function syncSnapshot() {
  return { emps: employees(), recs: records(), vis: visits(), tombs: tombs(), at: Date.now() };
}

function mergeColl(local, incoming, coll) {
  const T = tombs()[coll] || {};
  const map = new Map(local.map((i) => [i.id, i]));
  for (const it of incoming || []) {
    if (!it || !it.id) continue;
    const dead = T[it.id];
    if (dead !== undefined && dead >= (it.updatedAt || 0)) { map.delete(it.id); continue; }
    const ex = map.get(it.id);
    if (!ex) map.set(it.id, it);
    else if ((it.updatedAt || 0) > (ex.updatedAt || 0)) map.set(it.id, it);
  }
  for (const [id, ts] of Object.entries(T)) {
    const it = map.get(id);
    if (it && ts >= (it.updatedAt || 0)) map.delete(id);
  }
  return [...map.values()];
}

function mergeTombs(local, incoming) {
  let changed = false;
  for (const coll of Object.keys(incoming || {})) {
    local[coll] = local[coll] || {};
    for (const [id, ts] of Object.entries(incoming[coll] || {})) {
      if ((local[coll][id] || 0) < ts) { local[coll][id] = ts; changed = true; }
    }
  }
  return changed;
}

function applyRemoteState(st) {
  if (!st) return false;
  const before = JSON.stringify([employees(), records(), visits(), tombs()]);
  const T = tombs();
  mergeTombs(T, st.tombs);
  saveTombs(T);
  saveEmployees(mergeColl(employees(), st.emps, 'employees'));
  saveRecords(mergeColl(records(), st.recs, 'records'));
  saveVisits(mergeColl(visits(), st.vis, 'visits'));
  const after = JSON.stringify([employees(), records(), visits(), tombs()]);
  if (before !== after) { refreshAfterSync(); return true; }
  return false;
}

let pendingRender = false;

function refreshAfterSync() {
  if (!current) {
    /* Pre-login sync on a fresh device: once team users arrive, allow sign-in */
    const onAuthScreen =
      !$('#screen-login').classList.contains('hidden') ||
      !$('#screen-setup').classList.contains('hidden');
    if (employees().length && !$('#screen-setup').classList.contains('hidden')) show('login');
    if (onAuthScreen && employees().length) toast('Team users loaded — sign in now');
    return;
  }
  const fresh = employees().find((e) => e.id === current.id);
  if (!fresh || !fresh.active) {
    toast('Your account was disabled by admin', 'err');
    logout();
    return;
  }
  current = fresh;
  $('#who-name').textContent = fresh.name;
  $('#who-role').textContent = ROLE_LABEL[fresh.role] || 'Office Staff';
  const ae = document.activeElement;
  const typing = ae && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName);
  if (typing) { pendingRender = true; return; }
  render();
}

document.addEventListener('focusout', () => {
  if (!pendingRender) return;
  setTimeout(() => {
    const ae = document.activeElement;
    const typing = ae && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName);
    if (!typing && pendingRender) { pendingRender = false; render(); }
  }, 150);
});

function localChanged() {
  if (window.Sync && typeof Sync.broadcast === 'function') Sync.broadcast();
}

/* ================= Session ================= */
let current = null;   // logged-in employee object
let tab = 'home';
let timerId = null;

const isAdmin = () => !!current && current.role === 'admin';
const isRep   = () => !!current && current.role === 'vmr';
const canViewVisits   = () => isAdmin() || isRep();
const canCreateVisit  = () => isRep();

const ROLE_LABEL = { admin: 'Administrator', vmr: 'VMR', employee: 'Office Staff' };

function session() { return DB.get(K.SESS, null); }
function setSession(emp) {
  if (emp) DB.set(K.SESS, { id: emp.id, at: Date.now() });
  else localStorage.removeItem(K.SESS);
}

/* ================= Status ================= */
function lastRecord(empId) {
  const list = records().filter((r) => r.empId === empId);
  return list.length ? list[list.length - 1] : null;
}
function isWorking(empId) {
  const last = lastRecord(empId);
  return !!last && last.type === 'in';
}
function recordsFor(empId) { return records().filter((r) => r.empId === empId); }

function todayStats(empId) {
  const key = dayKey(Date.now());
  const today = recordsFor(empId).filter((r) => dayKey(r.ts) === key);
  const ins  = today.filter((r) => r.type === 'in');
  const outs = today.filter((r) => r.type === 'out');
  let workedMs = 0, open = null;
  for (const r of today) {
    if (r.type === 'in') open = r;
    else if (r.type === 'out' && open) { workedMs += r.ts - open.ts; open = null; }
  }
  if (open && !isWorking(empId)) workedMs += Date.now() - open.ts;
  return {
    inTime: ins.length ? fmtTime(ins[0].ts) : '—',
    outTime: outs.length ? fmtTime(outs[outs.length - 1].ts) : '—',
    worked: msToHm(workedMs)
  };
}

function msToHm(ms) {
  if (ms <= 0) return '0h 00m';
  const m = Math.floor(ms / 60000);
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

/* ================= Screens ================= */
function show(screen) {
  ['setup', 'login', 'app'].forEach((s) => $('#screen-' + s).classList.toggle('hidden', s !== screen));
}

function boot() {
  const emps = employees();
  const legacy = emps.filter((e) => e.role === 'rep');
  if (legacy.length) {
    legacy.forEach((e) => { e.role = 'vmr'; e.updatedAt = Date.now(); });
    saveEmployees(emps);
  }
  if (!emps.length) { show('setup'); return; }
  const s = session();
  const emp = s && emps.find((e) => e.id === s.id && e.active);
  if (emp) enterApp(emp); else show('login');
}

function enterApp(emp) {
  current = emp;
  setSession(emp);
  $('#who-name').textContent = emp.name;
  $('#who-role').textContent = ROLE_LABEL[emp.role] || 'Employee';
  $('#nav-admin').classList.toggle('hidden', emp.role !== 'admin');
  $('#nav-visits').classList.toggle('hidden', !(emp.role === 'admin' || emp.role === 'vmr'));
  show('app');
  tab = 'home';
  render();
  if (window.Sync && Sync.onAuth) Sync.onAuth();
}

function logout() {
  setSession(null);
  current = null;
  if (timerId) { clearInterval(timerId); timerId = null; }
  show('login');
  $('#login-form').reset();
  $('#login-error').classList.add('hidden');
  if (window.Sync && Sync.onAuth) Sync.onAuth();
}

/* ================= Rendering ================= */
let punchMap = null;
let punchLayer = null;

function render() {
  if (timerId) { clearInterval(timerId); timerId = null; }
  if (punchMap) { try { punchMap.remove(); } catch { /* ignore */ } punchMap = null; punchLayer = null; }
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const view = $('#view');
  if (tab === 'home') view.innerHTML = viewHome();
  else if (tab === 'history') view.innerHTML = viewHistory();
  else if (tab === 'visits' && canViewVisits()) view.innerHTML = viewVisits();
  else if (tab === 'admin' && isAdmin()) view.innerHTML = viewAdmin();
  else { tab = 'home'; view.innerHTML = viewHome(); }
  bindView();
  if (tab === 'home') startElapsed();
}

/* ---------- Home ---------- */
function viewHome() {
  const working = isWorking(current.id);
  const last = lastRecord(current.id);
  const t = todayStats(current.id);
  const since = working && last ? `Since ${fmtTime(last.ts)} · ${fmtDate(last.ts)}` : 'Ready to start your shift';

  return `
    <div class="status-card ${working ? '' : 'out'}">
      <span class="status-pill">${working ? 'Punched In' : 'Not Working'}</span>
      <div class="big" id="elapsed">${working ? msToHm(Date.now() - last.ts) : '0h 00m'}</div>
      <div class="sub">${esc(since)}</div>
    </div>

    <div class="punch-card">
      <h2>${working ? 'Punch Out' : 'Punch In'}</h2>
      <label>Remark <span class="muted">(optional)</span>
        <textarea id="punch-remark" maxlength="200" placeholder="${working ? 'e.g. Finished surgery duty' : 'e.g. Starting morning shift'}"></textarea>
      </label>
      <div class="punch-actions">
        <button class="btn ${working ? 'btn-orange' : 'btn-primary'}" id="btn-punch">
          ${working ? 'Punch Out' : 'Punch In'}
        </button>
      </div>
      <p class="muted" style="margin-top:10px">Time is recorded automatically: <b id="clock">${fmtTime(Date.now())}</b></p>
    </div>

    <div class="card">
      <h2>Today</h2>
      <div class="today-grid">
        <div><b>${t.inTime}</b><small>In</small></div>
        <div><b>${t.outTime}</b><small>Out</small></div>
        <div><b>${t.worked}</b><small>Worked</small></div>
      </div>
    </div>`;
}

function startElapsed() {
  const tick = () => {
    const clock = $('#clock');
    if (clock) clock.textContent = fmtTime(Date.now());
    const el = $('#elapsed');
    if (el && isWorking(current.id)) {
      const last = lastRecord(current.id);
      if (last) el.textContent = msToHm(Date.now() - last.ts);
    }
  };
  timerId = setInterval(tick, 1000);
}

function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      navigator.geolocation.getCurrentPosition(
        (p) => finish({
          lat: +p.coords.latitude.toFixed(6),
          lon: +p.coords.longitude.toFixed(6),
          acc: Math.round(p.coords.accuracy || 0),
        }),
        () => finish(null),
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
      );
    } catch { finish(null); }
    setTimeout(() => finish(null), 9000); // hard cap — never block the punch
  });
}

async function doPunch() {
  const btn = $('#btn-punch');
  const working = isWorking(current.id);
  const remarkEl = $('#punch-remark');
  const remark = (remarkEl.value || '').trim();
  const list = records();
  const now = Date.now();

  if (working) {
    const last = lastRecord(current.id);
    if (!last || last.ts > now) { toast('Invalid punch state', 'err'); return; }
  }

  if (btn) { btn.disabled = true; btn.textContent = 'Getting location…'; }
  const loc = await getLocation();
  const locNote = loc ? '' : ' · no location (GPS/permission off)';

  if (!working) {
    list.push({ id: uid(), empId: current.id, type: 'in', ts: now, remark, loc, updatedAt: now });
    saveRecords(list);
    toast('Punched IN at ' + fmtTime(now) + (remark ? ' · remark saved' : '') + locNote);
  } else {
    list.push({ id: uid(), empId: current.id, type: 'out', ts: now, remark, loc, updatedAt: now });
    saveRecords(list);
    toast('Punched OUT at ' + fmtTime(now) + (remark ? ' · remark saved' : '') + locNote);
  }
  localChanged();
  render();
}

/* ---------- History ---------- */
function viewHistory() {
  const list = recordsFor(current.id).slice().reverse();
  if (!list.length) return `<div class="card"><h2>My History</h2><p class="empty">No attendance records yet.</p></div>`;
  return `
    <div class="card">
      <h2>My History</h2>
      ${list.map(recordRow).join('')}
    </div>`;
}

function recordRow(r) {
  const emp = employees().find((e) => e.id === r.empId);
  return `
    <div class="record">
      <div class="badge ${r.type}">${r.type === 'in' ? 'In' : 'Out'}</div>
      <div class="meta">
        <b>${esc(emp ? emp.name : 'Deleted user')} <span class="tag ${r.type}">${r.type === 'in' ? 'Punch In' : 'Punch Out'}</span></b>
        <time>${fmtDate(r.ts)} · ${fmtTime(r.ts)}</time>
        ${r.remark ? `<div class="remark">${esc(r.remark)}</div>` : ''}
      </div>
    </div>`;
}

/* ---------- Visits (Veterinary Medical Representative) ---------- */
const sampleRowHtml = () => `
  <tr>
    <td><input type="text" class="s-name" placeholder="Product name" /></td>
    <td><input type="text" class="s-qty" placeholder="Qty" /></td>
    <td><button type="button" class="btn btn-danger btn-small" data-del-sample title="Remove">&times;</button></td>
  </tr>`;

function visitCard(v, showRep) {
  const rep = employees().find((e) => e.id === v.empId);
  const samples = (v.samples || []).filter((s) => s.name);
  const interestCls = v.interest === 'High' ? 'in' : v.interest === 'Low' ? 'off' : 'admin';
  const marketBits = [v.brand && 'Using ' + v.brand, v.price, v.market].filter(Boolean);
  return `
    <div class="visit">
      <div class="visit-head">
        <b>${esc(v.doctor)}</b>
        ${v.interest ? `<span class="tag ${interestCls}">${esc(v.interest)} interest</span>` : ''}
        <time>${fmtDate(v.ts)} · ${fmtTime(v.ts)}</time>
      </div>
      <div class="visit-sub">${esc(v.clinic)}${v.spec ? ' · ' + esc(v.spec) : ''}${v.area ? ' · ' + esc(v.area) : ''}${showRep && rep ? ' · ' + esc(rep.name) : ''}</div>
      ${v.products ? `<div class="visit-block"><b>Products:</b> ${esc(v.products)}</div>` : ''}
      ${samples.length ? `<div class="chips">${samples.map((s) => `<span class="chip sample">${esc(s.name)} × ${esc(s.qty || '1')}</span>`).join('')}${v.receipt ? '<span class="chip">Receipt signed</span>' : ''}</div>` : ''}
      ${marketBits.length ? `<div class="visit-block"><b>Market fit:</b> ${marketBits.map(esc).join(' · ')}</div>` : ''}
      ${v.feedback ? `<div class="remark">${esc(v.feedback)}</div>` : ''}
      ${v.follow ? `<div class="visit-block"><b>Next follow-up:</b> ${esc(v.follow)}</div>` : ''}
    </div>`;
}

function visitForm() {
  return `
  <div class="card">
    <h2>New Doctor Visit</h2>
    <form id="visit-form">
      <div class="form-grid">
        <span class="section-label">Doctor Visit</span>
        <label>Doctor name *
          <input type="text" id="v-doctor" placeholder="e.g. Dr. Meera Singh" />
        </label>
        <label>Clinic / Hospital *
          <input type="text" id="v-clinic" placeholder="e.g. Pet Care Clinic" />
        </label>
        <label>Speciality
          <select id="v-spec">
            <option>Small Animal</option>
            <option>Large Animal</option>
            <option>Poultry</option>
            <option>Equine</option>
            <option>Mixed Practice</option>
            <option>Other</option>
          </select>
        </label>
        <label>Area / territory
          <input type="text" id="v-area" placeholder="e.g. North zone" />
        </label>
        <label class="span2">Products discussed
          <input type="text" id="v-products" placeholder="e.g. VaxGuard, Healin (in order detailed)" />
        </label>

        <span class="section-label">Samples Given</span>
        <div class="span2">
          <div class="table-wrap">
            <table class="sample-table">
              <thead><tr><th>Product</th><th>Qty</th><th></th></tr></thead>
              <tbody id="sample-rows">${sampleRowHtml()}</tbody>
            </table>
          </div>
          <div class="sample-tools">
            <button type="button" class="btn btn-ghost btn-small" id="add-sample">+ Add sample</button>
            <label class="inline"><input type="checkbox" id="v-receipt" /> Receipt / request signed</label>
          </div>
        </div>

        <span class="section-label">Market Fit Details</span>
        <label>Doctor interest
          <select id="v-interest">
            <option value="">— select —</option>
            <option>High</option>
            <option>Medium</option>
            <option>Low</option>
          </select>
        </label>
        <label>Currently using
          <input type="text" id="v-brand" placeholder="e.g. competitor brand / local product" />
        </label>
        <label>Price feedback
          <input type="text" id="v-price" placeholder="e.g. price ok vs competitor" />
        </label>
        <label>Market notes / demand
          <input type="text" id="v-market" placeholder="e.g. asked for larger pack" />
        </label>
        <label class="span2">Doctor feedback / remarks
          <textarea id="v-feedback" placeholder="In their own words — objections, questions, commitments"></textarea>
        </label>
        <label>Next follow-up date
          <input type="date" id="v-follow" />
        </label>
      </div>
      <button class="btn btn-primary btn-block" type="submit" style="margin-top:14px">Save Visit</button>
    </form>
  </div>`;
}

function viewVisits() {
  if (!canViewVisits()) return viewHome();
  const mine = isAdmin() && !isRep();
  const list = (mine ? visits() : visits().filter((v) => v.empId === current.id)).slice().reverse();
  return `
    ${canCreateVisit() ? visitForm() : ''}
    <div class="card">
      <h2>${mine ? 'All Visits' : 'My Visits'}</h2>
      ${list.length ? list.map((v) => visitCard(v, mine)).join('') : '<p class="empty">No visits recorded yet.</p>'}
    </div>`;
}

function saveVisit() {
  if (!canCreateVisit()) return;
  const doctor = $('#v-doctor').value.trim();
  const clinic = $('#v-clinic').value.trim();
  if (!doctor || !clinic) return toast('Doctor name and clinic are required', 'err');
  const samples = $$('#sample-rows tr')
    .map((tr) => ({ name: $('.s-name', tr).value.trim(), qty: $('.s-qty', tr).value.trim() }))
    .filter((s) => s.name);
  const now = Date.now();
  const v = {
    id: uid(),
    empId: current.id,
    ts: now,
    updatedAt: now,
    doctor, clinic,
    spec: $('#v-spec').value,
    area: $('#v-area').value.trim(),
    products: $('#v-products').value.trim(),
    samples,
    receipt: $('#v-receipt').checked,
    interest: $('#v-interest').value,
    brand: $('#v-brand').value.trim(),
    price: $('#v-price').value.trim(),
    market: $('#v-market').value.trim(),
    feedback: $('#v-feedback').value.trim(),
    follow: $('#v-follow').value
  };
  saveVisits([...visits(), v]);
  toast('Visit saved for ' + doctor);
  localChanged();
  render();
}

/* ---------- Admin ---------- */
function viewAdmin() {
  if (!isAdmin()) return viewHome();
  const emps = employees();
  const recs = records().slice().reverse();
  return `
    <div class="card">
      <h2>Add Employee</h2>
      <form id="emp-form">
        <div class="toolbar">
          <input type="text" id="emp-name" placeholder="Full name" required />
          <input type="text" id="emp-user" placeholder="Username" required />
          <input type="text" id="emp-pass" placeholder="Password" required />
          <select id="emp-role">
            <option value="employee">Employee (Office Staff)</option>
            <option value="admin">Admin</option>
            <option value="vmr">VMR (Field)</option>
          </select>
          <button class="btn btn-primary btn-small" type="submit">Add</button>
        </div>
      </form>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${emps.map((e) => `
              <tr>
                <td>${esc(e.name)}</td>
                <td>${esc(e.username)}</td>
                <td><span class="tag ${e.role === 'admin' ? 'admin' : 'in'}">${e.role}</span></td>
                <td>${e.active ? '<span class="tag in">active</span>' : '<span class="tag off">disabled</span>'}</td>
                <td class="row-actions">
                  <button class="btn btn-ghost btn-small" data-act="reset" data-id="${e.id}">Reset PW</button>
                  <button class="btn btn-ghost btn-small" data-act="toggle" data-id="${e.id}">${e.active ? 'Disable' : 'Enable'}</button>
                  <button class="btn btn-danger btn-small" data-act="del" data-id="${e.id}">Delete</button>
                </td>
              </tr>`).join('') || '<tr><td colspan="5" class="empty">No employees yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>Punch Map</h2>
      <div class="toolbar">
        <input type="date" id="m-from" title="From date" />
        <input type="date" id="m-to" title="To date" />
        <select id="m-emp">
          <option value="">All employees</option>
          ${emps.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}
        </select>
        <button class="btn btn-ghost btn-small" id="btn-mfilter">Show on map</button>
        <span class="muted" id="map-count"></span>
      </div>
      <div id="punch-map"></div>
      <p class="muted" id="map-hint"></p>
    </div>

    <div class="card">
      <h2>Attendance Log</h2>
      <div class="toolbar">
        <input type="date" id="f-from" title="From date" />
        <input type="date" id="f-to" title="To date" />
        <select id="f-emp">
          <option value="">All employees</option>
          ${emps.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}
        </select>
        <button class="btn btn-ghost btn-small" id="btn-filter">Filter</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Employee</th><th>Type</th><th>Date</th><th>Time</th><th>Remark</th></tr></thead>
          <tbody id="rec-body">${rowsForFilter(recs)}</tbody>
        </table>
      </div>
    </div>`;
}

function filteredRecords() {
  const from = $('#f-from').value ? new Date($('#f-from').value + 'T00:00:00').getTime() : 0;
  const to   = $('#f-to').value   ? new Date($('#f-to').value + 'T23:59:59').getTime() : Infinity;
  const emp  = $('#f-emp').value;
  return records()
    .filter((r) => r.ts >= from && r.ts <= to && (!emp || r.empId === emp))
    .sort((a, b) => b.ts - a.ts);
}

function rowsForFilter(list) {
  if (!list.length) return '<tr><td colspan="5" class="empty">No records match.</td></tr>';
  return list.map((r) => {
    const e = employees().find((x) => x.id === r.empId);
    return `<tr>
      <td>${esc(e ? e.name : 'Deleted user')}</td>
      <td><span class="tag ${r.type}">${r.type === 'in' ? 'In' : 'Out'}</span></td>
      <td>${fmtDate(r.ts)}</td>
      <td>${fmtTime(r.ts)}</td>
      <td>${r.remark ? esc(r.remark) : '—'}</td>
    </tr>`;
  }).join('');
}

/* ---------- Punch map (admin only) ---------- */
function mapFilteredRecords() {
  const from = $('#m-from').value ? new Date($('#m-from').value + 'T00:00:00').getTime() : 0;
  const to   = $('#m-to').value   ? new Date($('#m-to').value + 'T23:59:59').getTime() : Infinity;
  const emp  = $('#m-emp').value;
  return records()
    .filter((r) => r.ts >= from && r.ts <= to && (!emp || r.empId === emp))
    .sort((a, b) => b.ts - a.ts);
}

function initPunchMap() {
  const div = $('#punch-map');
  if (!div) return;
  if (typeof L === 'undefined') {
    div.innerHTML = '<p class="empty">Map library not loaded yet — it appears once online (one-time download).</p>';
    return;
  }
  try {
    punchMap = L.map('punch-map', { scrollWheelZoom: false });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(punchMap);
    punchLayer = L.layerGroup().addTo(punchMap);
    punchMap.setView([20.59, 78.96], 5);
    renderMapMarkers();
  } catch {
    punchMap = null;
    punchLayer = null;
    div.innerHTML = '<p class="empty">Map could not start in this browser.</p>';
  }
}

function renderMapMarkers() {
  const countEl = $('#map-count');
  const hintEl = $('#map-hint');
  if (!punchMap || !punchLayer) return;
  punchLayer.clearLayers();
  const all = mapFilteredRecords();
  const withLoc = all.filter((r) => r.loc && typeof r.loc.lat === 'number');
  if (countEl) countEl.textContent = withLoc.length + ' of ' + all.length + ' punches have location';
  if (hintEl) {
    hintEl.textContent = !all.length
      ? 'No punches in this range.'
      : !withLoc.length
        ? 'No location data in this range — location is captured on the device at punch time (needs GPS + permission).'
        : '';
  }
  const pts = [];
  withLoc.forEach((r) => {
    const e = employees().find((x) => x.id === r.empId);
    const icon = L.divIcon({
      className: 'map-pin-wrap',
      html: `<span class="map-pin ${r.type}"></span>`,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
    L.marker([r.loc.lat, r.loc.lon], { icon })
      .bindPopup(
        `<b>${esc(e ? e.name : 'Deleted user')}</b> · ${r.type === 'in' ? 'Punch In' : 'Punch Out'}` +
        `<br>${fmtDate(r.ts)} · ${fmtTime(r.ts)}` +
        (r.loc.acc ? `<br>Accuracy &plusmn;${r.loc.acc}m` : '') +
        (r.remark ? `<br>Remark: ${esc(r.remark)}` : '')
      )
      .addTo(punchLayer);
    pts.push([r.loc.lat, r.loc.lon]);
  });
  try {
    if (pts.length) punchMap.fitBounds(pts, { padding: [30, 30], maxZoom: 16 });
    else punchMap.setView([20.59, 78.96], 5);
  } catch { /* ignore */ }
}

/* ---------- Admin employee actions ---------- */
async function addEmployee(form) {
  if (!isAdmin()) return;
  const name = $('#emp-name').value.trim();
  const username = $('#emp-user').value.trim().toLowerCase();
  const pass = $('#emp-pass').value;
  const role = $('#emp-role').value;
  if (!name || !username || !pass) return toast('All fields required', 'err');
  const emps = employees();
  if (emps.some((e) => e.username === username)) return toast('Username already taken', 'err');
  emps.push({ id: uid(), name, username, pass: await hashPass(pass), role, active: true, created: Date.now(), updatedAt: Date.now() });
  saveEmployees(emps);
  form.reset();
  toast('Employee added: ' + name);
  localChanged();
  render();
}

async function adminAction(act, id) {
  if (!isAdmin()) return;
  const emps = employees();
  const e = emps.find((x) => x.id === id);
  if (!e) return;
  if (act === 'toggle') {
    if (e.id === current.id) return toast("You can't disable yourself", 'err');
    e.active = !e.active;
    e.updatedAt = Date.now();
    saveEmployees(emps);
    toast(e.active ? 'Enabled ' + e.name : 'Disabled ' + e.name);
  } else if (act === 'reset') {
    const np = prompt('New password for ' + e.name + ':');
    if (!np || np.length < 4) return toast('Password must be 4+ characters', 'err');
    e.pass = await hashPass(np);
    e.updatedAt = Date.now();
    saveEmployees(emps);
    toast('Password reset for ' + e.name);
  } else if (act === 'del') {
    if (e.id === current.id) return toast("You can't delete yourself", 'err');
    if (!confirm('Delete ' + e.name + ' and all their records?')) return;
    const now = Date.now();
    addTomb('employees', id, now);
    records().filter((r) => r.empId === id).forEach((r) => addTomb('records', r.id, now));
    visits().filter((v) => v.empId === id).forEach((v) => addTomb('visits', v.id, now));
    saveEmployees(emps.filter((x) => x.id !== id));
    saveRecords(records().filter((r) => r.empId !== id));
    saveVisits(visits().filter((v) => v.empId !== id));
    toast('Deleted ' + e.name);
  }
  localChanged();
  render();
}

/* ================= Event binding ================= */
function bindSampleDel(tr) {
  const btn = tr.querySelector('[data-del-sample]');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const rows = $$('#sample-rows tr');
    if (rows.length === 1) {
      $('.s-name', tr).value = '';
      $('.s-qty', tr).value = '';
      return;
    }
    tr.remove();
  });
}

function bindView() {
  const punchBtn = $('#btn-punch');
  if (punchBtn) punchBtn.addEventListener('click', doPunch);

  const vForm = $('#visit-form');
  if (vForm) vForm.addEventListener('submit', (ev) => { ev.preventDefault(); saveVisit(); });

  const addSample = $('#add-sample');
  if (addSample) addSample.addEventListener('click', () => {
    const tmp = document.createElement('tbody');
    tmp.innerHTML = sampleRowHtml();
    const tr = tmp.firstElementChild;
    $('#sample-rows').appendChild(tr);
    bindSampleDel(tr);
    $('.s-name', tr).focus();
  });
  $$('#sample-rows tr').forEach(bindSampleDel);

  const empForm = $('#emp-form');
  if (empForm) empForm.addEventListener('submit', (ev) => { ev.preventDefault(); addEmployee(empForm); });

  $$('[data-act]').forEach((b) =>
    b.addEventListener('click', () => adminAction(b.dataset.act, b.dataset.id)));

  const fBtn = $('#btn-filter');
  if (fBtn) fBtn.addEventListener('click', () => { $('#rec-body').innerHTML = rowsForFilter(filteredRecords()); });

  const mBtn = $('#btn-mfilter');
  if (mBtn) {
    mBtn.addEventListener('click', renderMapMarkers);
    ['m-from', 'm-to', 'm-emp'].forEach((id) => {
      const el = $('#' + id);
      if (el) el.addEventListener('change', renderMapMarkers);
    });
    initPunchMap();
  }
}

/* ================= Global events ================= */
$('#setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = $('#setup-name').value.trim();
  const username = $('#setup-user').value.trim().toLowerCase();
  const pass = $('#setup-pass').value;
  if (!name || !username || pass.length < 4) return toast('Fill all fields (min 4 char password)', 'err');
  const now = Date.now();
  const emp = { id: uid(), name, username, pass: await hashPass(pass), role: 'admin', active: true, created: now, updatedAt: now };
  saveEmployees([...employees(), emp]);
  enterApp(emp);
  localChanged();
  toast('Administrator account created');
});

$('#login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const username = $('#login-user').value.trim().toLowerCase();
  const pass = $('#login-pass').value;
  const emp = employees().find((e) => e.username === username);
  const err = $('#login-error');
  if (!emp) {
    err.textContent = employees().length
      ? 'No user "' + username + '" on this device. Tap "Have a team code? Sync now" below to pull users from your admin, then sign in.'
      : 'No users on this device yet — tap "Have a team code? Sync now" below, enter your admin\'s code, then sign in.';
    err.classList.remove('hidden');
    return;
  }
  if (emp.pass !== (await hashPass(pass))) {
    err.textContent = 'Incorrect password.';
    err.classList.remove('hidden');
    return;
  }
  if (!emp.active) {
    err.textContent = 'This account has been disabled. Contact your administrator.';
    err.classList.remove('hidden');
    return;
  }
  err.classList.add('hidden');
  enterApp(emp);
});

/* Self sign-up (office staff / VMR — admin can never self-register) */
$('#signup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = $('#su-name').value.trim();
  const username = $('#su-user').value.trim().toLowerCase();
  const pass = $('#su-pass').value;
  const role = $('#su-role').value;
  if (!name || !username || pass.length < 4) return toast('Fill all fields (min 4 char password)', 'err');
  const emps = employees();
  if (emps.some((e) => e.username === username)) return toast('Username already taken', 'err');
  const now = Date.now();
  const emp = { id: uid(), name, username, pass: await hashPass(pass), role, active: true, created: now, updatedAt: now };
  saveEmployees([...emps, emp]);
  $('#signup-form').reset();
  localChanged();
  enterApp(emp);
  toast('Account created — welcome ' + name);
});

/* Sign In / Create Account tabs */
$$('.auth-tab').forEach((b) =>
  b.addEventListener('click', () => {
    const mode = b.dataset.auth;
    $$('.auth-tab').forEach((x) => x.classList.toggle('active', x === b));
    $('#login-form').classList.toggle('hidden', mode !== 'signin');
    $('#signup-form').classList.toggle('hidden', mode !== 'signup');
    $('#login-error').classList.add('hidden');
  }));

/* Enter team code before signing in (fresh device has no users yet) */
$('#btn-pre-sync').addEventListener('click', () => {
  if (window.Sync) Sync.openModal();
});

/* Fresh device with no users: pull the team instead of creating a new admin */
$('#btn-setup-sync').addEventListener('click', () => {
  if (window.Sync) Sync.openModal();
});

$('#btn-logout').addEventListener('click', logout);

$$('.nav-btn').forEach((b) =>
  b.addEventListener('click', () => { tab = b.dataset.tab; render(); }));

/* ================= PWA ================= */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

boot();
