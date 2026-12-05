/* Dinkabalen Match Control (qourtsadmin). Signs in with Supabase and records results through admin-only
   database functions (supabase/dinkabalen-setup.sql in the admin package). The browser holds only the
   publishable key; every write is checked in the database against the signed-in admin.
   Fixtures, standings and playoff teams come from engine.js, the same engine the player portal runs. */
(() => {
'use strict';

const C = window.DINKABALEN_CONFIG || {};
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = v => String(v ?? '').toLowerCase();
const EVENT_ID = 'dinkabalen-2026-dec5';

function show(id) { ['loading', 'signin', 'noaccess', 'app'].forEach(x => { $('#' + x).hidden = x !== id; }); }
function gate(title, text, { retry = false, signOut = false } = {}) {
  show('loading'); $('#ldTitle').textContent = title; $('#ldText').textContent = text;
  $('#ldRetry').hidden = !retry; $('#ldSignOut').hidden = !signOut;
}

const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(C.supabaseUrl || '') && String(C.publishableKey || '').length > 20;
if (!configured || !window.supabase || !window.DK_ENGINE) {
  gate('Not set up yet', !window.DK_ENGINE ? 'engine.js is missing. Rebuild the portal with build-player-portal.mjs.'
    : 'Add the Supabase project URL and publishable key to config.js in the player portal, then reload.');
  return;
}

const client = window.supabase.createClient(C.supabaseUrl, C.publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'dinkabalen-qourtsadmin.auth.v1' }
});

/* ------------------------------------------------------------------ offline: remembered data and the outbox */
// With no connection Match Control keeps working from the last data it loaded, and each save waits on this
// device (the outbox) until the score server can be reached again. All of it lives in this browser only.
const LS = { cache: 'dk-qa-cache-v1', access: 'dk-qa-access-v1', outbox: 'dk-qa-outbox-v1', auth: 'dinkabalen-qourtsadmin.auth.v1' };
const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const lsSet = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };
const isNetErr = e => {
  const m = String((e && (e.message || e.error_description)) || e || '');
  return !/DK_/.test(m) && (!navigator.onLine || /Failed to fetch|NetworkError|Load failed|network|timeout|abort/i.test(m));
};
let OUT = lsGet(LS.outbox) || {};   // match id -> { args (dk_save_result_v1), at, savedAt, problem }
const outList = () => Object.entries(OUT).map(([id, o]) => ({ id, ...o })).sort((a, b) => a.at - b.at);
function outSave() {
  const ok = lsSet(LS.outbox, Object.keys(OUT).length ? OUT : null);
  if (!ok) toast('This phone could not store the offline scores. Keep this page open until they upload.', 'bad');
  return ok;
}

/* ------------------------------------------------------------------ state */
const S = {
  session: null, access: null,
  rows: new Map(),            // match id -> dk_results row (with this phone's waiting saves on top)
  server: new Map(),          // match id -> dk_results row exactly as the server last sent it
  teams: new Map(),           // team code -> dk_teams row
  E: null,                    // engine output for the current rows
  loadedAt: 0, loadError: null,
  view: 'courts', slot: null, slotPinned: false,
  stCat: 'A',
  ed: null,                   // scoring sheet state
  activity: null, activityAt: 0,
};
const isOwner = () => !!(S.access && S.access.role === 'owner');

/* ------------------------------------------------------------------ engine and format helpers */
let E = window.DK_ENGINE({ results: {}, roster: {} });
const TZ = E.TOURNAMENT.timeZone;
const fmt = o => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...o });
const fmtTime = d => fmt({ hour: 'numeric', minute: '2-digit' }).format(d);
const fmtStamp = d => fmt({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(d);
const byTime = (a, b) => a.start - b.start || a.court - b.court;
const STATUS_LABEL = { scheduled: 'Not started', live: 'Live', completed: 'Final', review: 'Needs review' };

function compute() {
  const results = {}, roster = {};
  for (const r of S.rows.values()) {
    const x = { status: r.status };
    if (r.score_a !== null && r.score_b !== null) x.score = [r.score_a, r.score_b];
    if (r.teams) x.teams = r.teams;
    if (r.decision) x.decision = r.decision;
    if (r.place) x.place = r.place;
    results[r.match_id] = x;
  }
  for (const t of S.teams.values()) roster[t.code] = { name: t.name || undefined, players: t.players || [] };
  E = S.E = window.DK_ENGINE({ results, roster });
  return { results, roster };
}
const label = code => { const r = E.rosterOf(code); return r.name || r.players.join(r.players.length > 2 ? ', ' : ' & ') || code; };
const sideName = (m, i) => { const c = i ? m.b : m.a; return c ? label(c) : E.placeholder(m, i); };
const mono = code => {
  if (!code) return '?';
  const n = E.rosterOf(code).name;
  if (!n) return code.replace('-', '');
  const w = n.split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w[0][0] + w[1][0] : n.slice(0, 2)).toUpperCase();
};
const where = m => (m.stage === 'preliminary' ? m.group : `${E.CAT[m.cat].name} ${E.ROUNDS[m.round]}`);
const statusOf = m => (m.conflict || m.status === 'review' ? 'review' : m.status);
const isPlayoff = m => m.stage !== 'preliminary';

// Race targets (Player Guide). Used only to ask before saving an unusual final, e.g. a forfeit.
function ruleOf(m) {
  if (m.cat === 'R') return { text: 'Rally relay to 10, 20 and 31 · a team on 30 scores only on its own serve', ok: (w, l) => w === 31 && l <= 30 };
  if (m.stage === 'bronze' || m.stage === 'championship') return { text: 'Race to 15 · win by 2', ok: (w, l) => w >= 15 && (w === 15 ? l <= 13 : l === w - 2) };
  return { text: 'Race to 11 · no deuce', ok: (w, l) => w === 11 && l <= 10 };
}

/* ------------------------------------------------------------------ data */
let loading = null;
async function load({ quiet = false } = {}) {
  if (loading) return loading;
  loading = (async () => {
    try {
      const [r, t] = await Promise.all([client.from('dk_results').select('*'), client.from('dk_teams').select('*')]);
      if (r.error) throw r.error;
      if (t.error) throw t.error;
      useData(r.data, t.data);
      S.loadedAt = Date.now(); S.loadError = null;
      lsSet(LS.cache, { at: S.loadedAt, rows: r.data, teams: t.data });
      syncEditor();
    } catch (e) {
      S.loadError = e;
      if (!S.loadedAt) { const c = lsGet(LS.cache); if (c) { useData(c.rows, c.teams); S.loadedAt = c.at; } }
      if (!quiet) toast(friendly(e), 'bad');
    } finally { loading = null; }
    renderSync(); renderView();
    if (!S.loadError && outList().some(o => !o.problem)) drain();
  })();
  return loading;
}
function useData(rows, teams) {
  S.server = new Map(rows.map(x => [x.match_id, x]));
  S.rows = new Map(S.server);
  S.teams = new Map(teams.map(x => [x.code, x]));
  // a save waiting for a decision (Review) is not shown: the screen keeps what the server accepted
  for (const o of outList()) { if (o.problem) continue; const p = pendingRow(o.args, S.server.get(o.id)); if (p) S.rows.set(o.id, p); else S.rows.delete(o.id); }
  compute();
  setSlots();
}
// How a match looks once a save waiting in the outbox reaches the server (same rules as dk_save_result_v1).
function pendingRow(args, before) {
  const place = 'p_place' in args ? args.p_place : before ? before.place : null;
  if (args.p_status === 'scheduled' && !args.p_teams && !args.p_lineup && !place) return null;
  let relay = 'p_relay' in args ? args.p_relay : before ? before.relay : null;
  if (args.p_status === 'scheduled') relay = null;
  return { match_id: args.p_match, status: args.p_status, score_a: args.p_score ? args.p_score[0] : null, score_b: args.p_score ? args.p_score[1] : null,
    teams: args.p_teams || null, decision: args.p_decision ? { note: args.p_decision } : null, lineup: args.p_lineup || null, relay: relay || null, place: place || null,
    version: args.p_version, pending: true };
}

// True when the server already holds exactly what these save arguments write: a save whose reply was lost.
function landed(args, row) {
  const want = pendingRow(args, row);
  if (!want || !row) return !want && !row;
  const key = r => JSON.stringify([r.status, r.score_a, r.score_b, r.teams || null, ((r.decision && r.decision.note) || '').trim().slice(0, 200) || null, r.lineup || null, r.relay || null]);
  return key(want) === key(row);
}
// The version the next save of a match must name: the one its waiting save is based on, else the server's.
const baseVersion = id => (OUT[id] ? OUT[id].args.p_version : (S.server.get(id) || { version: 0 }).version);

// Sends the waiting saves, oldest first. Stops at the first connection failure; a refused save is kept for review.
let draining = null;
function drain() {
  if (draining) return draining;
  draining = (async () => {
    let sent = 0, stuckNow = false; S.outErr = false;
    for (const o of outList()) {
      if (o.problem || (S.ed && S.ed.id === o.id && (S.ed.dirty || S.ed.saving))) continue; // the open sheet saves its own, newer state
      const pre = S.server.get(o.id);
      if ((pre ? pre.version : 0) !== o.args.p_version && landed(o.args, pre)) { // it got there before; only the reply was lost
        delete OUT[o.id]; outSave(); sent++;
        if (S.ed && S.ed.id === o.id) S.ed.version = pre ? pre.version : 0;
        continue;
      }
      const { data, error } = await client.rpc('dk_save_result_v1', o.args);
      if (error && isNetErr(error)) break;
      if (!OUT[o.id] || OUT[o.id].savedAt !== o.savedAt) continue; // saved again meanwhile: the newer save goes next time
      if (error && !/DK_/.test(error.message || '')) { S.outErr = true; break; } // e.g. a server hiccup: try again later
      if (error) {
        const msg = /DK_CONFLICT/.test(error.message) ? 'Another device changed this match after this phone saved it.' : friendly(error);
        OUT[o.id] = { ...OUT[o.id], problem: msg }; outSave(); stuckNow = true;
        const srv = S.server.get(o.id); if (srv) S.rows.set(o.id, srv); else S.rows.delete(o.id);
        continue;
      }
      delete OUT[o.id]; outSave(); sent++;
      if (data) { S.rows.set(o.id, data); S.server.set(o.id, data); } else { S.rows.delete(o.id); S.server.delete(o.id); }
      if (S.ed && S.ed.id === o.id) { S.ed.version = data ? data.version : 0; S.ed.status = data ? data.status : 'scheduled'; }
    }
    if (sent || stuckNow) { compute(); renderView(); }
    if (sent) { S.activityAt = 0; refreshSoon(); toast(`Uploaded ${sent} score${sent > 1 ? 's' : ''} saved on this phone.`); }
    const stuck = outList().filter(o => o.problem).length;
    if (stuck && !sent) toast(`${stuck} score${stuck > 1 ? 's' : ''} saved on this phone could not upload. Tap Review in the yellow bar.`, 'bad');
    renderSync();
  })().finally(() => { draining = null; });
  return draining;
}
addEventListener('online', () => { if (S.access) load({ quiet: true }); });
let soonTimer = null;
function refreshSoon() { clearTimeout(soonTimer); soonTimer = setTimeout(() => load({ quiet: true }), 400); }

/* Every saved result and roster change is pushed by the database to signed-in admins; polling covers gaps. */
let channel = null, rtUp = false, pollTimer = null;
function startRealtime() {
  if (channel) return;
  channel = client.channel('dk-admin')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dk_results' }, refreshSoon)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dk_teams' }, () => { refreshSoon(); S.activityAt = 0; })
    .subscribe(status => { const up = status === 'SUBSCRIBED'; if (up && !rtUp) refreshSoon(); rtUp = up; renderSync(); });
  pollTimer = setInterval(() => { if (!document.hidden) load({ quiet: true }); }, 30000);
}
async function stopRealtime() {
  clearInterval(pollTimer); pollTimer = null; rtUp = false;
  if (channel) { const c = channel; channel = null; try { await client.removeChannel(c); } catch { /* already gone */ } }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.access) load({ quiet: true }); });

function friendly(e) {
  const m = String((e && (e.message || e.error_description)) || e || '');
  if (m.includes('DK_CONFLICT')) return 'Someone else changed this first. The latest version is loaded: check it and try again.';
  if (m.includes('DK_REASON_REQUIRED')) return 'Changing a final result needs a reason.';
  if (m.includes('DK_FORBIDDEN') || (e && e.code === '42501')) return 'This account is not allowed to do that.';
  if (m.includes('DK_BAD_FINAL')) return 'A final needs two different scores.';
  if (m.includes('DK_BAD_PLAYERS')) return 'Fill in every player, or leave every player blank.';
  if (m.includes('DK_BAD_NAME')) return 'Names can be up to 80 characters, without < or >.';
  if (m.includes('DK_CONFIRM_REQUIRED')) return 'Type RESET and give a reason.';
  if (m.includes('DK_BAD_RELAY')) return 'Pair scores cannot go down, or be higher than the score on the board. Fix the pair scores.';
  if (m.includes('DK_BAD_PLACE')) return 'Choose a court from 1 to 6 and a start time.';
  if (m.includes('p_place') || m.includes('DK_BAD_MATCH')) return 'Tie-breakers need the database update first (run supabase/dinkabalen-setup.sql again).';
  if (m.includes('p_relay')) return 'Pair scores need the database update first (run supabase/dinkabalen-setup.sql again).';
  if (/^DK_/.test(m)) return 'The server refused this change (' + m.replace(/\s.*/, '') + ').';
  if (/fetch|network|Failed|timeout|abort/i.test(m)) return 'No connection to the score server.';
  return m || 'Something went wrong. Try again.';
}

/* ------------------------------------------------------------------ sign in / access */
async function enter(session) {
  S.session = session;
  gate('Connecting…', 'Checking your admin access.');
  const { data, error } = await client.rpc('dk_my_access_v1');
  const known = lsGet(LS.access), user = session && session.user && session.user.id;
  if (error && isNetErr(error) && known && user && known.user === user) return openApp(known);
  if (error) { gate('Score server unavailable', friendly(error) + (isNetErr(error) ? ' Match Control opens without a connection only on a phone where it was opened online before.' : ''), { retry: true, signOut: true }); return; }
  if (!data) { lsSet(LS.access, null); show('noaccess'); return; }
  lsSet(LS.access, { ...data, user });
  await openApp(data);
}
async function openApp(data) {
  S.access = data;
  $('#whoName').textContent = data.email || '';
  $('#whoRole').textContent = data.role === 'owner' ? 'Owner' : 'Scorer';
  $('#actClear').hidden = !isOwner();
  if ($('#actUpload')) $('#actUpload').hidden = !isOwner();
  show('app');
  startRealtime();
  await load();
}
async function signOut() {
  const n = outList().length;
  if (n && !(await ask({ title: 'Sign out with scores not uploaded?', ok: 'Sign out', danger: true,
    text: `${n} score${n > 1 ? 's' : ''} saved on this phone ${n > 1 ? 'have' : 'has'} not reached the server yet. They stay on this phone and upload the next time an admin signs in here.` }))) return;
  await stopRealtime();
  try { await client.auth.signOut(); } catch { /* the local session is cleared either way */ }
  S.session = S.access = null; S.rows.clear(); S.server.clear(); S.teams.clear(); S.activity = null; S.loadedAt = 0;
  lsSet(LS.access, null);
  if ($('#scorer').open) $('#scorer').close();
  $('#siPassword').value = '';
  show('signin');
}
$('#signinForm').addEventListener('submit', async e => {
  e.preventDefault();
  const email = $('#siEmail').value.trim(), password = $('#siPassword').value, err = $('#siError');
  err.hidden = true;
  if (!email || !password) { err.textContent = 'Enter your email and password.'; err.hidden = false; return; }
  $('#siSubmit').disabled = true;
  try {
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) { err.textContent = /invalid/i.test(error.message) ? 'Wrong email or password.' : friendly(error); err.hidden = false; return; }
    $('#siPassword').value = '';
    await enter(data.session);
  } finally { $('#siSubmit').disabled = false; }
});
$('#signOut').addEventListener('click', signOut);
$('#naSignOut').addEventListener('click', signOut);
$('#ldSignOut').addEventListener('click', signOut);
$('#ldRetry').addEventListener('click', boot);
client.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT' && S.access) { S.access = null; stopRealtime(); show('signin'); }
  else if (session) S.session = session;
});

/* ------------------------------------------------------------------ chrome */
$('#eventLine').textContent = `${E.TOURNAMENT.dateLabel.replace(/^\w+, /, '')} · ${E.TOURNAMENT.venue}`;
$$('#tabs button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
function setView(v) {
  S.view = v;
  $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  $$('.view').forEach(s => s.classList.toggle('active', s.id === 'v-' + v));
  renderView();
}
function renderSync() {
  const el = $('#sync'), t = el.querySelector('span');
  const out = outList(), stuck = out.filter(o => o.problem).length;
  el.className = 'sync ' + (S.loadError ? 'bad' : rtUp && !out.length ? 'ok' : 'warn');
  t.textContent = (S.loadError ? 'Offline' : rtUp ? 'Live' : 'Updating every 30 s') + (out.length ? ` · ${out.length} to upload` : '');
  const bar = $('#outbar');
  if (bar) {
    bar.hidden = !out.length;
    if (out.length) {
      $('#obText').textContent = `${out.length} score${out.length > 1 ? 's' : ''} saved on this phone, not uploaded yet${stuck ? ` · ${stuck} need${stuck > 1 ? '' : 's'} a decision` : S.loadError ? ' · they upload when the connection is back' : S.outErr ? ' · the server had a problem, trying again shortly' : ''}.`;
      $('#obReview').hidden = !stuck; $('#obUpload').hidden = !!stuck && stuck === out.length;
    }
  }
  const issues = [...E.CHECKS.filter(c => !c.pass).map(c => 'Schedule check failed: ' + c.name), ...E.notes];
  const ban = $('#banner');
  ban.hidden = !(S.loadError || issues.length);
  ban.textContent = S.loadError ? `Cannot reach the score server. Showing the data loaded${S.loadedAt ? ' at ' + fmtTime(new Date(S.loadedAt)) : ''}; scores you save wait on this phone and upload when the connection is back.` : issues.join(' ');
}
let toastTimer = null;
// A manual popover sits in the top layer, so the message shows above an open scoring sheet or dialog.
function toast(text, kind = '') {
  const t = $('#toast'), pop = typeof t.showPopover === 'function';
  t.textContent = text; t.className = 'toast ' + kind; t.hidden = false;
  if (pop) { try { t.hidePopover(); } catch { /* was not open */ } t.showPopover(); } else t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (pop) { try { t.hidePopover(); } catch { /* already closed */ } } else t.hidden = true; }, kind === 'bad' ? 6000 : 3000);
}
function renderView() {
  if (!S.access) return;
  ({ courts: renderCourts, scores: renderScores, standings: renderStandings, activity: renderActivity, teams: renderTeams, help: () => {} })[S.view]();
  if (S.ed) renderSheet();
}

/* ------------------------------------------------------------------ match cards */
function chip(st) { return `<span class="chip st-${st}">${esc(STATUS_LABEL[st])}</span>`; }
function sideHtml(m, i) {
  const code = i ? m.b : m.a, sc = i ? m.sb : m.sa, other = i ? m.sa : m.sb;
  const won = m.status === 'completed' && sc > other;
  return `<div class="side${won ? ' won' : ''}${code ? '' : ' tbd'}"><span class="mono">${esc(mono(code))}</span><span class="nm">${esc(sideName(m, i))}</span><span class="gw">${sc ?? ''}</span></div>`;
}
function matchCard(m, { cont = false } = {}) {
  const st = statusOf(m);
  return `<button type="button" class="mcard st-${st}" data-open="${esc(m.id)}">
    <div class="mc-top"><span class="court">Court ${m.court}</span>${chip(st)}</div>
    <div class="mc-meta"><b>${esc(E.CAT[m.cat].name)}</b> · ${esc(m.stage === 'preliminary' ? m.group : E.ROUNDS[m.round])} · ${esc(fmtTime(m.start))}${m.sched ? ' · moved' : ''}${cont ? ' · continues' : ''}</div>
    ${sideHtml(m, 0)}${sideHtml(m, 1)}
    ${m.conflict ? `<div class="mc-foot warn">${esc(m.conflict)}</div>` : ''}</button>`;
}
document.addEventListener('click', e => { const b = e.target.closest('[data-open]'); if (b) openSheet(b.dataset.open); });

/* ------------------------------------------------------------------ courts board */
let SLOTS = [];
function setSlots() { // the grid gains a row when a tie-breaker is placed at a new time
  SLOTS = E.SCHEDULE.map(r => ({ hhmm: r[0], start: E.slotStart(r[0]) }));
  $('#slotPick').innerHTML = SLOTS.map((s, i) => `<option value="${i}">${esc(fmtTime(s.start))}</option>`).join('');
  if (S.slot !== null && S.slot >= SLOTS.length) S.slot = SLOTS.length - 1;
}
function currentSlot() {
  const live = E.MATCHES.filter(m => m.status === 'live').sort(byTime)[0];
  if (live) return live.slot;
  const now = Date.now();
  let k = -1; SLOTS.forEach((s, i) => { if (+s.start <= now) k = i; });
  if (k >= 0 && now < +E.slotStart(E.TOURNAMENT.bufferEnd)) return k;
  const open = E.MATCHES.filter(m => m.status !== 'completed').sort(byTime)[0];
  return open ? open.slot : SLOTS.length - 1;
}
setSlots();
$('#slotPick').addEventListener('change', e => { S.slot = +e.target.value; S.slotPinned = true; renderCourts(); });
$('#slotPrev').addEventListener('click', () => stepSlot(-1));
$('#slotNext').addEventListener('click', () => stepSlot(1));
$('#slotNow').addEventListener('click', () => { S.slotPinned = false; renderCourts(); });
function stepSlot(d) { S.slot = Math.min(SLOTS.length - 1, Math.max(0, (S.slot ?? currentSlot()) + d)); S.slotPinned = true; renderCourts(); }
function renderCourts() {
  if (!S.slotPinned || S.slot === null) S.slot = currentSlot();
  const s = S.slot, at = +SLOTS[s].start;
  $('#slotPick').value = String(s);
  $('#courtsTitle').textContent = `Courts at ${fmtTime(SLOTS[s].start)}`;
  $('#courts').innerHTML = Array.from({ length: E.TOURNAMENT.courts }, (_, i) => i + 1).map(c => {
    const m = E.MATCHES.find(x => x.court === c && +x.start <= at && at < +x.end);
    if (m) return matchCard(m, { cont: m.slot !== s });
    return `<div class="mcard empty"><div class="mc-top"><span class="court">Court ${c}</span></div><div class="mc-meta">No match this slot</div></div>`;
  }).join('');
}

/* ------------------------------------------------------------------ scores list */
$('#fCat').insertAdjacentHTML('beforeend', E.CATEGORIES.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join(''));
['#fSearch', '#fCat', '#fStatus'].forEach(id => $(id).addEventListener('input', renderScores));
function renderScores() {
  const q = norm($('#fSearch').value.trim()), cat = $('#fCat').value, st = $('#fStatus').value;
  const text = m => norm([m.id, where(m), m.a, m.b, m.a && label(m.a), m.b && label(m.b), ...(m.a ? E.rosterOf(m.a).players : []), ...(m.b ? E.rosterOf(m.b).players : [])].join(' '));
  const list = E.MATCHES.filter(m => (!cat || m.cat === cat) && (!st || statusOf(m) === st) && (!q || text(m).includes(q))).sort(byTime);
  if (!list.length) { $('#scoreList').innerHTML = '<p class="empty-note">No matches found.</p>'; return; }
  $('#scoreList').innerHTML = SLOTS.map((sl, i) => {
    const ms = list.filter(m => m.slot === i);
    return ms.length ? `<h3 class="slot-h">${esc(fmtTime(sl.start))}</h3><div class="mgrid">${ms.map(m => matchCard(m)).join('')}</div>` : '';
  }).join('');
}

/* ------------------------------------------------------------------ standings */
$('#stCat').innerHTML = E.CATEGORIES.map(c => `<button type="button" role="tab" data-cat="${c.id}">${esc(c.name)}</button>`).join('');
$('#stCat').addEventListener('click', e => { const b = e.target.closest('[data-cat]'); if (b) { S.stCat = b.dataset.cat; renderStandings(); } });
const pct = v => (Math.round(v * 1000) / 10).toFixed(1).replace(/\.0$/, '') + '%';
const signed = n => (n > 0 ? '+' + n : String(n));
function renderStandings() {
  $$('#stCat button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.cat === S.stCat)));
  const cat = E.CAT[S.stCat];
  const groups = cat.groups.map(g => {
    const s = E.STAND[g.id];
    const state = s.state === 'confirmed' ? 'Confirmed' : s.state === 'tie' ? 'Tie for a semifinal place · committee decision needed' : s.state === 'provisional' ? 'Provisional' : `${s.done} of ${s.total} matches final`;
    return `<div class="panel"><div class="st-head"><h3>${esc(g.id)}</h3><span class="chip${s.state === 'confirmed' ? ' st-completed' : s.state === 'tie' ? ' st-review' : ''}">${esc(state)}</span></div>
      <div class="tbl-wrap"><table class="st"><thead><tr><th>#</th><th class="l">Team</th><th>P</th><th>W</th><th>L</th><th>PE</th><th>PC</th><th>PD</th><th>PQ</th></tr></thead><tbody>
      ${s.rows.map(r => `<tr class="${r.rank <= s.k ? 'in' : ''}"><td>${r.rank}</td><td class="l"><b>${esc(label(r.code))}</b>${label(r.code) !== r.code ? `<small>${esc(r.code)}</small>` : ''}</td><td>${r.p}</td><td>${r.w}</td><td>${r.l}</td><td>${r.pf}</td><td>${r.pa}</td><td>${signed(r.pf - r.pa)}</td><td>${pct(r.pf + r.pa ? r.pf / (r.pf + r.pa) : 0)}</td></tr>`).join('')}
      </tbody></table></div><p class="fine">Top ${s.k} reach the semifinals. Ranked by ${esc(E.RANKING.map(k => E.CRITERIA[k].label).join(', then '))}.</p></div>`;
  }).join('');
  const po = E.MATCHES.filter(m => m.cat === cat.id && isPlayoff(m) && m.stage !== 'tiebreak').sort(byTime);
  $('#standings').innerHTML = groups + `<h3 class="slot-h">Playoffs</h3><div class="mgrid">${po.map(m => matchCard(m)).join('')}</div>
    <h3 class="slot-h">Tie-breakers <small>only if the committee decides a tie is played off</small></h3><div class="mgrid">${['TB1', 'TB2'].map(r => tbCard(`${cat.id}-${r}`)).join('')}</div>`;
}

/* ------------------------------------------------------------------ tie-breakers (A-TB1 … R-TB2)
   Set up with two teams; the court and start time can wait until the committee decides. Once placed, a tie-breaker
   is on the courts board and the player portal and is scored like any match. It never counts in the standings. */
const hhmmMin = t => +t.slice(0, 2) * 60 + +t.slice(3);
const minHhmm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
function tbCard(id) {
  const row = S.rows.get(id), m = E.MATCH[id], p = row && row.place;
  const where = p ? `Court ${p.court} · ${fmtTime(E.slotStart(p.time))}` : 'Court and time not assigned yet';
  return `<div class="panel"><div class="st-head"><h3>${esc(E.ROUNDS[id.split('-')[1]])}</h3>${row ? chip(m ? statusOf(m) : row.status) : ''}</div>
    <p>${row && row.teams ? `<b>${esc(label(row.teams[0]))}</b> v <b>${esc(label(row.teams[1]))}</b>` : '<span class="muted">Not set up</span>'}</p>
    ${row ? `<p class="muted small">${esc(where)}${row.score_a !== null ? ` · ${row.score_a}–${row.score_b}` : ''}${row.decision && row.decision.note ? ` · ${esc(row.decision.note)}` : ''}</p>` : ''}
    <div class="ob-btns"><button type="button" class="btn small" data-tb="${esc(id)}">${row ? 'Edit…' : 'Set up…'}</button>${m ? `<button type="button" class="btn small" data-open="${esc(id)}">Score sheet</button>` : ''}</div></div>`;
}
document.addEventListener('click', e => { const b = e.target.closest('[data-tb]'); if (b) tbSetup(b.dataset.tb); });
async function tbSetup(id) {
  if (OUT[id]) { toast('This tie-breaker has a score waiting on this phone. Edit it after that is uploaded.', 'bad'); return; }
  const ver = baseVersion(id); // a change by another device while the dialog is open then conflicts instead of being overwritten
  const cat = id.split('-')[0], row = S.rows.get(id), started = !!row && row.status !== 'scheduled', fin = !!row && row.status === 'completed';
  const p = (row && row.place) || {}, cur = (row && row.teams) || ['', ''], mins = E.CAT[cat].minutes || E.TOURNAMENT.slotMinutes;
  const codes = E.TEAMS.filter(t => t.cat === cat).map(t => t.code), times = placeTimes(mins);
  const opt = (v, text, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(text)}</option>`;
  const teamSel = i => `<label class="field"><span>Team ${i + 1}</span><select class="control" id="tb${i}"${started ? ' disabled' : ''}>${opt('', 'Choose…', !cur[i])}${codes.map(c => opt(c, label(c) !== c ? `${c} · ${label(c)}` : c, cur[i] === c)).join('')}</select></label>`;
  const r = await ask({ title: `${E.CAT[cat].name} ${E.ROUNDS[id.split('-')[1]]}`, ok: 'Save',
    text: started ? 'The match has started, so the teams are fixed. The court and time can still change.' : 'Choose the two teams now. Leave the court and time as not assigned until the committee decides.',
    extra: `<div class="pick-row">${teamSel(0)}${teamSel(1)}</div>
      <div class="pick-row"><label class="field"><span>Court</span><select class="control" id="tbCourt">${opt('', 'Not assigned yet', !p.court)}${Array.from({ length: E.TOURNAMENT.courts }, (_, i) => opt(i + 1, `Court ${i + 1}`, p.court === i + 1)).join('')}</select></label>
      <label class="field"><span>Start time</span><select class="control" id="tbTime">${opt('', 'Not assigned yet', !p.time)}${times.map(t => opt(t, fmtTime(E.slotStart(t)), p.time === t)).join('')}</select></label></div>
      <label class="field"><span>Committee note (optional)</span><input class="control" id="tbNote" maxlength="200" placeholder="Why it is played, who approved it" value="${esc((row && row.decision && row.decision.note) || '')}"></label>
      ${row && !started ? '<label class="check"><input type="checkbox" id="tbRemove"> Remove this tie-breaker</label>' : ''}`,
    reason: fin ? 'required' : false,
    collect: () => ({ remove: !!($('#tbRemove') && $('#tbRemove').checked), t: [$('#tb0').value, $('#tb1').value], court: +$('#tbCourt').value || null, time: $('#tbTime').value || null, note: $('#tbNote').value.trim() }),
    validate: () => {
      if ($('#tbRemove') && $('#tbRemove').checked) return '';
      const t = [$('#tb0').value, $('#tb1').value], court = +$('#tbCourt').value, time = $('#tbTime').value;
      if (!t[0] || !t[1]) return 'Choose both teams.';
      if (t[0] === t[1]) return 'The two teams must be different.';
      if (!court !== !time) return 'Choose both the court and the start time, or leave both as not assigned.';
      if (!court) return '';
      const a = E.slotStart(time), b = new Date(+a + mins * 60000), meets = x => x.id !== id && a < x.end && x.start < b;
      const busy = E.MATCHES.find(x => meets(x) && x.court === court);
      if (busy) return `Court ${court} has ${busy.id} from ${fmtTime(busy.start)} to ${fmtTime(busy.end)}.`;
      const clash = E.MATCHES.find(x => meets(x) && t.some(c => c === x.a || c === x.b));
      return clash ? `${t.find(c => c === clash.a || c === clash.b)} plays ${clash.id} from ${fmtTime(clash.start)} to ${fmtTime(clash.end)}.` : '';
    } });
  if (!r) return;
  const d = r.data, keepLu = row && row.lineup && cur[0] === d.t[0] && cur[1] === d.t[1] ? row.lineup : null;
  const args = d.remove
    ? { p_match: id, p_status: 'scheduled', p_score: null, p_teams: null, p_decision: null, p_reason: r.reason || null, p_lineup: null, p_place: null, p_version: ver }
    : { p_match: id, p_status: row ? row.status : 'scheduled', p_score: started ? [row.score_a, row.score_b] : null, p_teams: d.t, p_decision: d.note || null,
        p_version: ver, p_reason: r.reason || null, p_lineup: keepLu, p_place: d.court ? { court: d.court, time: d.time } : null };
  const { data, error } = await client.rpc('dk_save_result_v1', args);
  if (error) {
    toast(isNetErr(error) ? 'Setting up a tie-breaker needs the connection. Try again when Live is green.' : friendly(error), 'bad');
    if (/DK_CONFLICT/.test(error.message || '')) load({ quiet: true });
    return;
  }
  if (data) { S.rows.set(id, data); S.server.set(id, data); } else { S.rows.delete(id); S.server.delete(id); }
  compute(); setSlots(); renderView(); S.activityAt = 0;
  toast(d.remove ? `${id} removed.` : `${id} saved${d.court ? `: Court ${d.court} at ${fmtTime(E.slotStart(d.time))}` : ', court and time not assigned yet'}.`);
}

/* ------------------------------------------------------------------ moving a match to another court or time
   The new place shows on Courts and the player portal at once. The dialog lists what the move does to other matches;
   a busy court, or a team that is already playing then, is refused. The official schedule (self-checks, the guide) stays. */
const placeTimes = mins => { const t = []; for (let n = hhmmMin(E.TOURNAMENT.start); n + mins <= hhmmMin(E.TOURNAMENT.bufferEnd); n += 5) t.push(minHhmm(n)); return t; };
function moveImpact(m, court, time) {
  const mins = E.CAT[m.cat].minutes || E.TOURNAMENT.slotMinutes, a = E.slotStart(time), b = new Date(+a + mins * 60000), MINUTE = 60000;
  const others = E.MATCHES.filter(x => x.id !== m.id), meets = x => a < x.end && x.start < b, span = x => `${fmtTime(x.start)}–${fmtTime(x.end)}`;
  const busy = others.find(x => meets(x) && x.court === court);
  if (busy) return { block: `Court ${court} has ${busy.id} at ${span(busy)}.`, warn: [] };
  const teams = [m.a, m.b].filter(Boolean), clash = others.find(x => meets(x) && teams.some(c => c === x.a || c === x.b));
  if (clash) return { block: `${label(teams.find(c => c === clash.a || c === clash.b))} plays ${clash.id} at ${span(clash)}.`, warn: [] };
  const warn = [];
  for (const c of teams) for (const x of others.filter(x => x.a === c || x.b === c)) {
    // the format's breaks: Active and Leisure 20 min between group matches, Team of 6 back to back; 10 min before a playoff
    const need = m.stage === 'preliminary' && x.stage === 'preliminary' ? (m.cat === 'R' ? 0 : 20) : 10;
    const gap = x.start >= b ? Math.round((x.start - b) / MINUTE) : a >= x.end ? Math.round((a - x.end) / MINUTE) : null;
    if (gap !== null && gap < need) warn.push(`${label(c)} gets only ${gap} min between this match and ${x.id} (${span(x)}); the format gives at least ${need}.`);
  }
  const ofCat = st => others.filter(x => x.cat === m.cat && st.includes(x.stage)), name = E.CAT[m.cat].name;
  const first = l => (l.length ? new Date(Math.min(...l.map(x => +x.start))) : null), last = l => (l.length ? new Date(Math.max(...l.map(x => +x.end))) : null);
  const sfStart = first(ofCat(['semifinal'])), medalStart = first(ofCat(['bronze', 'championship']));
  if (m.stage === 'preliminary' && sfStart && +b + 10 * MINUTE > +sfStart) warn.push(`It ends at ${fmtTime(b)}. The ${name} semifinals (${fmtTime(sfStart)}) need every group match final and a 10-minute break, so they may start late.`);
  if (m.stage === 'semifinal') {
    const groupsEnd = last(ofCat(['preliminary']));
    if (groupsEnd && +a < +groupsEnd + 10 * MINUTE) warn.push(`It starts at ${fmtTime(a)}, less than 10 minutes after the last ${name} group match ends (${fmtTime(groupsEnd)}): the semifinal teams may not be known yet.`);
    if (medalStart && +b + 10 * MINUTE > +medalStart) warn.push(`It ends at ${fmtTime(b)}. ${name} Bronze and Championship (${fmtTime(medalStart)}) need both semifinals final and a 10-minute break, so they may start late.`);
  }
  if (m.stage === 'bronze' || m.stage === 'championship') {
    const sfEnd = last(ofCat(['semifinal']));
    if (sfEnd && +a < +sfEnd + 10 * MINUTE) warn.push(`It starts at ${fmtTime(a)}, less than 10 minutes after the ${name} semifinals end (${fmtTime(sfEnd)}): its teams may not be known yet.`);
  }
  const award = E.slotStart(E.TOURNAMENT.finish);
  if (+b > +award) warn.push(`It ends at ${fmtTime(b)}, after the awarding at ${fmtTime(award)}.`);
  if (m.status === 'live') warn.push('The match is live: the score stays, only its court and time change.');
  return { block: '', warn };
}
async function moveMatch(id) {
  const m = E.MATCH[id]; if (!m) return;
  if (OUT[id]) { toast('This match has a score waiting on this phone. Move it after that is uploaded.', 'bad'); return; }
  if (S.ed && S.ed.id === id && (S.ed.dirty || S.ed.saving)) { toast('Wait until the score has saved, then move the match.', 'bad'); return; }
  const ver = baseVersion(id), row = S.rows.get(id), mins = E.CAT[m.cat].minutes || E.TOURNAMENT.slotMinutes;
  const nowAt = { court: m.court, time: E.SCHEDULE[m.slot][0] }, home = m.sched || nowAt, at = p => `Court ${p.court} at ${fmtTime(E.slotStart(p.time))}`;
  const opt = (v, text, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(text)}</option>`;
  const shown = ask({ title: `Move ${m.id}`, ok: 'Move', reason: m.status === 'completed' ? 'required' : 'optional',
    text: `${sideName(m, 0)} v ${sideName(m, 1)} · scheduled for ${at(home)}${m.sched ? `, now ${at(nowAt)}` : ''}.`,
    extra: `<div class="pick-row"><label class="field"><span>Court</span><select class="control" id="mvCourt">${Array.from({ length: E.TOURNAMENT.courts }, (_, i) => opt(i + 1, `Court ${i + 1}`, nowAt.court === i + 1)).join('')}</select></label>
      <label class="field"><span>Start time</span><select class="control" id="mvTime">${placeTimes(mins).map(t => opt(t, fmtTime(E.slotStart(t)) + (t === home.time ? ' (scheduled)' : ''), nowAt.time === t)).join('')}</select></label></div>
      <div id="mvImpact" aria-live="polite"></div><label class="check" id="mvOkWrap" hidden><input type="checkbox" id="mvOk"> I have checked these effects</label>`,
    collect: () => ({ court: +$('#mvCourt').value, time: $('#mvTime').value }),
    validate: () => {
      const c = +$('#mvCourt').value, t = $('#mvTime').value, imp = moveImpact(m, c, t);
      if (c === nowAt.court && t === nowAt.time) return 'Choose a different court or start time.';
      if (imp.block) return imp.block;
      return imp.warn.length && !$('#mvOk').checked ? 'Tick “I have checked these effects” to move it.' : '';
    } });
  const update = () => {
    const c = +$('#mvCourt').value, t = $('#mvTime').value, imp = moveImpact(m, c, t), same = c === nowAt.court && t === nowAt.time;
    $('#mvOkWrap').hidden = same || !!imp.block || !imp.warn.length; $('#mvOk').checked = false;
    $('#mvImpact').innerHTML = same ? '<p class="muted small">This is where it is now.</p>'
      : imp.block ? `<p class="panel warn">Not possible: ${esc(imp.block)}</p>`
      : `${imp.warn.length ? `<div class="panel warn"><b>Effects on other matches</b><ul>${imp.warn.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '<p class="muted small">No clash with other matches.</p>'}
        <p class="muted small">${esc(at(nowAt))} becomes free. Courts and the player portal change at once; the printed player guide does not, so tell both teams.${c === home.court && t === home.time ? ' This puts it back on its scheduled court and time.' : ''}</p>`;
  };
  $('#mvCourt').addEventListener('change', update); $('#mvTime').addEventListener('change', update); update();
  const r = await shown;
  if (!r) return;
  const d = r.data, back = d.court === home.court && d.time === home.time;
  const args = { p_match: id, p_status: row ? row.status : 'scheduled', p_score: row && row.status !== 'scheduled' ? [row.score_a, row.score_b] : null,
    p_teams: row ? row.teams : null, p_decision: row && row.decision ? row.decision.note : null, p_version: ver, p_reason: r.reason || null,
    p_lineup: row ? row.lineup : null, p_place: back ? null : { court: d.court, time: d.time } };
  const { data, error } = await client.rpc('dk_save_result_v1', args);
  if (error) {
    toast(isNetErr(error) ? 'Moving a match needs the connection. Try again when Live is green.' : friendly(error), 'bad');
    if (/DK_CONFLICT/.test(error.message || '')) load({ quiet: true });
    return;
  }
  if (data) { S.rows.set(id, data); S.server.set(id, data); } else { S.rows.delete(id); S.server.delete(id); }
  if (S.ed && S.ed.id === id) S.ed.version = data ? data.version : 0;
  compute(); setSlots(); renderView(); S.activityAt = 0;
  if (sheetDlg.open && S.ed && S.ed.id === id) renderSheet();
  toast(back ? `${id} is back on its scheduled place: ${at(d)}.` : `${id} moved to ${at(d)}.`);
}

/* ------------------------------------------------------------------ activity */
$('#actReload').addEventListener('click', () => renderActivity(true));
function descr(r) {
  if (!r) return 'not started';
  const sc = r.score_a !== null && r.score_a !== undefined ? ` ${r.score_a}–${r.score_b}` : '';
  return `${STATUS_LABEL[r.status] || r.status}${sc}${r.teams ? ` (${r.teams.join(' v ')})` : ''}${r.lineup ? ' · lineup set' : ''}${r.relay ? ` · pair changes at ${r.relay.filter(Boolean).map(x => x.join('–')).join(', ')}` : ''}${r.place ? ` · Court ${r.place.court} at ${r.place.time}` : ''}`;
}
function teamDescr(t) { return t ? [t.name, (t.players || []).filter(Boolean).join(', ')].filter(Boolean).join(' · ') || 'blank' : 'blank'; }
function actText(a) {
  if (a.kind === 'clear') return `Cleared every result (${Array.isArray(a.before) ? a.before.length : 0} matches)`;
  if (a.kind === 'team') return `${teamDescr(a.before)} → ${teamDescr(a.after)}`;
  return `${descr(a.before)} → ${descr(a.after)}`;
}
async function renderActivity(force = false) {
  const box = $('#activity');
  if (force || !S.activity || Date.now() - S.activityAt > 15000) {
    if (!S.activity) box.innerHTML = '<p class="empty-note">Loading…</p>';
    const { data, error } = await client.from('dk_activity').select('*').order('id', { ascending: false }).limit(300);
    if (error) { box.innerHTML = `<p class="empty-note">${esc(friendly(error))}</p>`; return; }
    S.activity = data; S.activityAt = Date.now();
  }
  if (S.view !== 'activity') return;
  box.innerHTML = S.activity.length ? `<div class="tbl-wrap"><table class="act"><thead><tr><th>Time</th><th>By</th><th>What</th><th class="l">Change</th><th class="l">Reason</th></tr></thead><tbody>
    ${S.activity.map(a => `<tr><td>${esc(fmtStamp(new Date(a.at)))}</td><td>${esc(a.actor)}</td><td>${esc(a.ref || '')}</td><td class="l">${esc(actText(a))}</td><td class="l">${esc(a.reason || '')}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="empty-note">Nothing recorded yet.</p>';
}
$('#actClear').addEventListener('click', async () => {
  const r = await ask({ title: 'Clear every result?', text: 'Removes every score from Match Control and the player portal at once. Team names and players stay. The cleared results stay in this log. Download a backup first if you may need them.',
    extra: '<label class="field"><span>Type RESET to confirm</span><input id="askConfirm" autocomplete="off"></label>', reason: 'required', ok: 'Clear every result', danger: true,
    validate: () => ($('#askConfirm').value.trim() === 'RESET' ? '' : 'Type RESET to confirm.') });
  if (!r) return;
  const { data, error } = await client.rpc('dk_clear_results_v1', { p_confirm: 'RESET', p_reason: r.reason });
  if (error) { toast(friendly(error), 'bad'); return; }
  toast(`Cleared ${data} results.`);
  await load(); renderActivity(true);
});

/* ------------------------------------------------------------------ teams */
$('#tSearch').addEventListener('input', renderTeams);
const playerCount = code => E.CAT[E.TEAM[code].cat].players;
const hasPlayed = code => E.MATCHES.some(m => (m.a === code || m.b === code) && m.status !== 'scheduled');
function renderTeams() {
  const q = norm($('#tSearch').value.trim());
  $('#teams').innerHTML = E.GROUPS.map(g => {
    const ts = E.TEAMS.filter(t => t.group === g.id && (!q || norm([t.code, label(t.code), ...E.rosterOf(t.code).players].join(' ')).includes(q)));
    if (!ts.length) return '';
    return `<h3 class="slot-h">${esc(g.id)}</h3><div class="mgrid">${ts.map(t => {
      const r = E.rosterOf(t.code);
      return `<div class="tcard"><div class="mc-top"><span class="court">${esc(t.code)}</span><button type="button" class="btn small" data-edit-team="${esc(t.code)}">Edit</button></div>
        <b class="tname">${esc(r.name || (r.players.length ? '' : 'Not registered yet'))}</b>
        <ul class="plist">${r.players.map(p => `<li>${esc(p)}</li>`).join('') || `<li class="muted">${playerCount(t.code)} players needed</li>`}</ul></div>`;
    }).join('')}</div>`;
  }).join('') || '<p class="empty-note">No teams found.</p>';
}
document.addEventListener('click', e => { const b = e.target.closest('[data-edit-team]'); if (b) editTeam(b.dataset.editTeam); });
async function editTeam(code) {
  const row = S.teams.get(code), n = playerCount(code), cur = Array.from({ length: n }, (_, i) => (row && row.players[i]) || '');
  const played = hasPlayed(code);
  const r = await ask({ title: `${code} · ${E.CAT[E.TEAM[code].cat].name}`, text: played ? 'This team has played. Correct the spelling only; do not swap players.' : `Fill in all ${n} players, or leave all blank.`,
    extra: `<label class="field"><span>Team name (optional)</span><input id="tmName" maxlength="80" autocomplete="off" value="${esc((row && row.name) || '')}"></label>
      <div class="pgrid">${cur.map((p, i) => `<label class="field"><span>Player ${i + 1}</span><input data-player maxlength="80" autocomplete="off" value="${esc(p)}"></label>`).join('')}</div>`,
    reason: played ? 'required' : 'optional', ok: 'Save team',
    validate: () => {
      const ps = $$('[data-player]').map(x => x.value.trim()), filled = ps.filter(Boolean).length;
      if (filled && filled !== n) return `Fill in all ${n} players, or leave all blank.`;
      if ([...ps, $('#tmName').value].some(x => /[<>]/.test(x))) return 'Names cannot contain < or >.';
      return '';
    },
    collect: () => ({ name: $('#tmName').value.trim(), players: $$('[data-player]').map(x => x.value.trim()) }) });
  if (!r) return;
  const { data, error } = await client.rpc('dk_save_team_v1', { p_code: code, p_name: r.data.name, p_players: r.data.players, p_version: row ? row.version : 0, p_reason: r.reason || null });
  if (error) { toast(friendly(error), 'bad'); if (/DK_CONFLICT/.test(error.message)) load({ quiet: true }); return; }
  S.teams.set(code, data); compute(); renderView(); S.activityAt = 0;
  toast(`Saved ${code}.`);
}

/* ------------------------------------------------------------------ scoring sheet */
const sheetDlg = $('#scorer');
sheetDlg.addEventListener('close', () => { S.ed = null; });
sheetDlg.addEventListener('click', e => { if (e.target === sheetDlg) closeSheet(); });
function closeSheet() { if (S.ed && S.ed.dirty) flush(); sheetDlg.close(); }

function edFromRow(id) {
  const m = E.MATCH[id], row = S.rows.get(id);
  return { id, version: baseVersion(id), status: row ? row.status : 'scheduled',
    a: row && row.score_a !== null ? row.score_a : 0, b: row && row.score_b !== null ? row.score_b : 0,
    picks: m.stage === 'semifinal' ? [m.a || '', m.b || ''] : null, lu: luFrom(row && row.lineup), rl: rlFrom(row && row.relay),
    decision: (row && row.decision && row.decision.note) || '', dirty: false, saving: false, again: false, timer: null };
}
// Team of 6 lineup: per side, six roster slots (0-5) in the order Pair 1 even, Pair 1 odd, Pair 2 even, … ('' = not chosen).
const luEmpty = () => ({ a: Array(6).fill(''), b: Array(6).fill('') });
const luFrom = v => (v && Array.isArray(v.a) && Array.isArray(v.b) ? { a: v.a.slice(0, 6), b: v.b.slice(0, 6) } : luEmpty());
const luFilled = lu => lu.a.concat(lu.b).filter(x => x !== '').length; // 0 = no lineup, 12 = complete (picks swap, so never a duplicate)
function lineupHtml(ed, t, names, locked) {
  if (locked && !luFilled(ed.lu)) return '<section><h3>Lineup</h3><p class="muted small">No lineup was saved for this match.</p></section>';
  if (locked) { // three short lines, so the score pads stay on screen while scoring
    const duo = (s, p) => { const code = t && t[s === 'a' ? 0 : 1], pl = code ? E.rosterOf(code).players : []; return [0, 1].map(o => esc(pl[ed.lu[s][2 * p + o]] || '?')).join(' &amp; '); };
    return `<section><h3>Lineup <small>Even player first · locked once the match starts</small></h3><ol class="lu-list">${[0, 1, 2].map(p => `<li><b>Pair ${p + 1}</b><span>${duo('a', p)}</span><i>vs</i><span>${duo('b', p)}</span></li>`).join('')}</ol></section>`;
  }
  const sel = (s, k) => {
    const code = t && t[s === 'a' ? 0 : 1], players = code ? E.rosterOf(code).players : [], cur = ed.lu[s][k];
    return `<select class="control" data-lu="${s}" data-slot="${k}" aria-label="${esc(names[s === 'a' ? 0 : 1])}, pair ${(k >> 1) + 1}, ${k % 2 ? 'odd (left)' : 'even (right)'} player"${code ? '' : ' disabled'}>
      <option value="">${code ? 'Choose…' : 'Team not set'}</option>${code ? Array.from({ length: 6 }, (_, i) => `<option value="${i}"${cur === i ? ' selected' : ''}>${esc(players[i] || `Player ${i + 1}`)}</option>`).join('') : ''}</select>`;
  };
  const pair = p => `<div class="lu-pair"><h4>Pair ${p + 1} <small>${['0 → 10', '10 → 20', '20 → 31'][p]}</small></h4>
    ${sel('a', 2 * p)}<i>Even</i>${sel('b', 2 * p)}${sel('a', 2 * p + 1)}<i>Odd</i>${sel('b', 2 * p + 1)}</div>`;
  return `<section><h3>Lineup <small>Each player in one pair · Even = right side, Odd = left</small></h3>
    <div class="lu-heads"><b>${esc(names[0])}</b><span>vs</span><b>${esc(names[1])}</b></div>${[0, 1, 2].map(pair).join('')}</section>`;
}
// Team of 6 pair scores: the board score when Pair 1 and when Pair 2 came off ([a, b] or null each). Pair 3 ends at the final,
// so each pair's own points are the differences. These are the basis for each player's record.
const rlFrom = v => [0, 1].map(p => (Array.isArray(v) && Array.isArray(v[p]) ? v[p].slice(0, 2) : null));
function rlCheck(rl, board) { // → [what to save (undefined = not savable yet), problem]
  if (rl.some(e => e && e.includes(''))) return [undefined, 'Fill in both scores at each pair change, or clear both.'];
  for (const i of [0, 1]) {
    const seq = [rl[0] && rl[0][i], rl[1] && rl[1][i], board[i]].filter(x => x !== null && x !== undefined);
    if (seq.some((x, k) => k && x < seq[k - 1])) return [undefined, 'Pair scores cannot go down, or be higher than the score on the board.'];
  }
  return [rl.some(Boolean) ? rl : null, ''];
}
function relayHtml(ed, names, locked) {
  const marks = [[0, 0], ed.rl[0], ed.rl[1], [ed.a, ed.b]];
  const own = p => { const s = marks[p], e = marks[p + 1]; return s && e && !s.concat(e).includes('') ? `${e[0] - s[0]}–${e[1] - s[1]}` : '–'; };
  const inputs = p => [0, 1].map(i => `<input class="control" type="number" inputmode="numeric" min="0" max="99" data-rl="${p}" data-i="${i}" value="${ed.rl[p] ? ed.rl[p][i] : ''}" aria-label="Pair ${p + 1}: ${esc(names[i])} on the board when the pair came off"${locked ? ' disabled' : ''}>`).join('<i>–</i>');
  const row = p => `<div class="rl-row"><b>Pair ${p + 1}</b><small>${['0 → 10', '10 → 20', '20 → 31'][p]}</small>
    ${p < 2 ? `<span class="rl-at">Board when they came off</span><span class="rl-in">${inputs(p)}</span>${locked ? '' : `<button type="button" class="btn small" data-rl-now="${p}">Use board score</button>`}`
      : '<span class="rl-at">Ends at the final score</span>'}
    <span class="rl-own">Pair ${p + 1} points <b>${own(p)}</b></span></div>`;
  const prob = locked ? '' : rlCheck(ed.rl, [ed.a, ed.b])[1];
  return `<section><h3>Pair scores <small>${esc(names[0])} first · the board at each change</small></h3>${[0, 1, 2].map(row).join('')}${prob ? `<p class="form-error">${esc(prob)}</p>` : ''}</section>`;
}
function openSheet(id) {
  if (!E.MATCH[id]) return;
  S.ed = edFromRow(id);
  renderSheet();
  if (!sheetDlg.open) sheetDlg.showModal();
}
// After a reload or a push from another screen: take the server's version unless this screen has unsaved taps.
function syncEditor() {
  const ed = S.ed; if (!ed || ed.dirty || ed.saving) return;
  const row = S.rows.get(ed.id), v = baseVersion(ed.id);
  if (v !== ed.version || (row ? row.status : 'scheduled') !== ed.status) {
    const { picks, lu } = ed; S.ed = edFromRow(ed.id);
    if (picks && E.MATCH[ed.id].stage === 'semifinal' && !(row && row.teams)) S.ed.picks = picks;
    if (!(row && row.lineup)) S.ed.lu = lu;
  }
}

// The two teams this match will be saved with: semifinals from the picks, medal matches from the semifinal results.
function teamsFor(m, ed) {
  if (m.stage === 'semifinal') return ed.picks;
  if (m.stage === 'tiebreak') return [m.a, m.b];
  if (m.stage === 'bronze' || m.stage === 'championship') {
    const pick = m.stage === 'bronze' ? E.loser : E.winner;
    return [pick(E.MATCH[`${m.cat}-SF1`]), pick(E.MATCH[`${m.cat}-SF2`])];
  }
  return null;
}
function teamsProblem(m, ed) {
  if (!isPlayoff(m)) return '';
  const t = teamsFor(m, ed);
  if (m.stage === 'tiebreak') return t.every(Boolean) ? '' : 'Set both teams in Standings → Tie-breakers first.';
  if (m.stage !== 'semifinal') return t.every(Boolean) ? '' : 'Both semifinals must be final before this match can start.';
  if (!t.every(Boolean)) return 'Choose both semifinal teams.';
  if (t[0] === t[1]) return 'The two semifinal teams must be different.';
  const p = E.sfEligibility(m, t); if (p) return `These teams cannot play ${m.id}: ${p}.`;
  const other = E.MATCH[`${m.cat}-${m.round === 'SF1' ? 'SF2' : 'SF1'}`];
  const dup = other && other.explicit && !other.conflict && t.find(c => c === other.a || c === other.b);
  if (dup) return `${dup} is already in ${other.id}. A team plays only one semifinal.`;
  if (E.needsDecision(m) && !ed.decision.trim()) return 'These semifinal teams involve a tie: write down the committee decision.';
  return '';
}

function renderSheet() {
  const ed = S.ed; if (!ed) return;
  const m = E.MATCH[ed.id], st = ed.status, live = st === 'live', fin = st === 'completed', rule = ruleOf(m);
  const t = isPlayoff(m) ? teamsFor(m, ed) : [m.a, m.b];
  const nm = i => (t && t[i] ? label(t[i]) : E.placeholder(m, i));
  const sub = i => { const c = t && t[i]; if (!c) return ''; const r = E.rosterOf(c); return [c !== nm(i) ? c : '', r.name ? r.players.join(', ') : ''].filter(Boolean).join(' · '); };
  const scoreOf = i => (i ? ed.b : ed.a), win = i => fin && scoreOf(i) > scoreOf(1 - i);
  const relay = m.cat === 'R', luN = luFilled(ed.lu);
  const prob = teamsProblem(m, ed) || (relay && luN && luN < 12 ? 'Finish the lineup (every player in one pair) or clear it.' : '');
  let picker = '';
  if (m.stage === 'semifinal') {
    const sel = i => {
      const [gid, n] = m.seeds[i], el = E.eligibleFor(gid, n), cur = ed.picks[i];
      const opts = [...new Set([...(el || []), ...(cur ? [cur] : [])])];
      // Teams are chosen before the start; to change them later, put the match back to not started.
      return `<label class="field"><span>${esc(gid)} #${n}${el && el.length > 1 ? ' · tie' : ''}</span><select class="control" data-pick="${i}"${st !== 'scheduled' || !el ? ' disabled' : ''}>
        <option value="">${el ? 'Choose…' : 'Group not complete'}</option>${opts.map(c => `<option value="${esc(c)}"${cur === c ? ' selected' : ''}>${esc(c)}${label(c) !== c ? ' · ' + esc(label(c)) : ''}${el && el.includes(c) ? '' : ' (not eligible now)'}</option>`).join('')}</select></label>`;
    };
    picker = `<section><h3>Semifinal teams</h3><div class="pick-row">${sel(0)}${sel(1)}</div>
      <label class="field"><span>Committee decision${E.needsDecision(m) ? ' (required: tie)' : ' (only for a tie)'}</span><input class="control" id="edDecision" maxlength="200" placeholder="Who approved these teams, and when" value="${esc(ed.decision)}"${st !== 'scheduled' ? ' disabled' : ''}></label></section>`;
  } else if (m.stage === 'tiebreak') {
    picker = `<p class="muted small">Teams, court and time are set in Standings → Tie-breakers. It does not count in the standings.</p>`;
  } else if (isPlayoff(m)) {
    picker = `<p class="muted small">Teams come from the ${esc(E.CAT[m.cat].name)} semifinal results.</p>`;
  }
  const side = i => `<div class="team${win(i) ? ' won' : ''}"><span class="mono big">${esc(mono(t && t[i]))}</span>
      <div><b>${esc(nm(i))}</b><small>${esc(sub(i))}</small></div>
      ${live ? `<button type="button" class="pad minus" data-pt="${i}" data-d="-1" aria-label="Take a point from ${esc(nm(i))}">−</button>` : ''}
      <input class="gw-in" type="number" inputmode="numeric" min="0" max="99" data-score="${i}" value="${scoreOf(i)}" aria-label="Score for ${esc(nm(i))}"${live ? '' : ' disabled'}>
      ${live ? `<button type="button" class="pad plus" data-pt="${i}" data-d="1" aria-label="Point for ${esc(nm(i))}">+</button>` : ''}</div>`;
  const saved = [m.stage === 'semifinal' && 'teams', relay && 'lineup'].filter(Boolean).join(' and ') || 'teams';
  const saveNote = ed.saving ? 'Saving…' : ed.dirty ? 'Unsaved…' : OUT[ed.id] ? 'Saved on this phone · uploads when online' : live ? 'Saved' : '';
  $('#scSheet').innerHTML = `<div class="sh-head"><div><p class="eyebrow">${esc(fmtTime(m.start))} · Court ${m.court} · ${esc(where(m))}${m.sched ? ` · moved from Court ${m.sched.court}, ${esc(fmtTime(m.sched.start))}` : ''}</p><h2 id="scTitle">${esc(m.id)}</h2></div>${chip(statusOf(m) === 'review' ? 'review' : st)}<button type="button" class="x" id="scClose" aria-label="Close">✕</button></div>
    ${m.conflict ? `<div class="panel warn">Needs review: ${esc(m.conflict)}</div>` : ''}
    ${picker}
    ${relay ? lineupHtml(ed, t, [nm(0), nm(1)], st !== 'scheduled') : ''}
    <section><h3>Score <small>${esc(rule.text)}</small></h3><div class="board">${side(0)}${side(1)}</div><p class="save-note" aria-live="polite">${esc(saveNote)}</p></section>
    ${relay && st !== 'scheduled' ? relayHtml(ed, [nm(0), nm(1)], fin) : ''}
    ${prob && !fin ? `<p class="form-error">${esc(prob)}</p>` : ''}
    <section class="sh-actions">
      ${st === 'scheduled' ? `<button type="button" class="btn primary big block" id="edStart"${prob ? ' disabled' : ''}>Start match</button>${m.stage === 'semifinal' || relay ? `<button type="button" class="btn block" id="edSaveTeams"${prob || (relay && m.stage !== 'semifinal' && luN < 12) ? ' disabled' : ''}>Save ${saved} only</button>` : ''}${S.rows.has(m.id) && m.stage !== 'tiebreak' ? `<button type="button" class="btn ghost block" id="edUnstart">Clear saved ${saved}</button>` : ''}` : ''}
      ${live ? `<button type="button" class="btn primary big block" id="edFinal">Confirm final</button><button type="button" class="btn ghost block" id="edUnstart">Back to not started</button>` : ''}
      ${!fin ? '<button type="button" class="btn ghost block" id="edMove">Move court / time…</button>' : ''}
      ${fin ? `<p class="muted small">Final results are locked. Reopen to correct the score; the reason is kept in Activity.</p><button type="button" class="btn danger block" id="edReopen">Reopen…</button>` : ''}
    </section>`;
  const on = (sel, ev, fn) => { const el = $(sel, $('#scSheet')); if (el) el.addEventListener(ev, fn); };
  on('#scClose', 'click', closeSheet);
  $$('[data-pt]', $('#scSheet')).forEach(b => b.addEventListener('click', () => tap(+b.dataset.pt, +b.dataset.d)));
  $$('[data-score]', $('#scSheet')).forEach(inp => inp.addEventListener('change', () => {
    const v = inp.value.trim(); if (!/^\d{1,2}$/.test(v)) { toast('Scores are whole numbers from 0 to 99.', 'bad'); renderSheet(); return; }
    ed[+inp.dataset.score ? 'b' : 'a'] = +v; ed.dirty = true; queueFlush();
  }));
  $$('[data-pick]', $('#scSheet')).forEach(s => s.addEventListener('change', () => { const i = +s.dataset.pick; ed.picks[i] = s.value; ed.lu[i ? 'b' : 'a'] = Array(6).fill(''); renderSheet(); }));
  $$('[data-lu]', $('#scSheet')).forEach(s => s.addEventListener('change', () => {
    const side = ed.lu[s.dataset.lu], k = +s.dataset.slot, v = s.value === '' ? '' : +s.value, j = v === '' ? -1 : side.indexOf(v);
    if (j !== -1 && j !== k) side[j] = side[k]; // a player already placed swaps with this slot
    side[k] = v; renderSheet();
  }));
  $$('[data-rl]', $('#scSheet')).forEach(inp => inp.addEventListener('change', () => {
    const p = +inp.dataset.rl, v = [0, 1].map(i => $(`[data-rl="${p}"][data-i="${i}"]`, $('#scSheet')).value.trim());
    if (v.some(x => x !== '' && !/^\d{1,2}$/.test(x))) { toast('Scores are whole numbers from 0 to 99.', 'bad'); renderSheet(); return; }
    ed.rl[p] = v.every(x => x === '') ? null : v.map(x => (x === '' ? '' : +x)); ed.dirty = true; queueFlush();
  }));
  $$('[data-rl-now]', $('#scSheet')).forEach(b => b.addEventListener('click', () => { ed.rl[+b.dataset.rlNow] = [ed.a, ed.b]; ed.dirty = true; queueFlush(); }));
  on('#edDecision', 'input', e => { ed.decision = e.target.value; });
  on('#edDecision', 'change', () => renderSheet());
  on('#edStart', 'click', startMatch);
  on('#edSaveTeams', 'click', () => save({ status: 'scheduled' }, `${m.id}: ${saved} saved.`));
  on('#edUnstart', 'click', unstart);
  on('#edFinal', 'click', confirmFinal);
  on('#edReopen', 'click', reopen);
  on('#edMove', 'click', () => (m.stage === 'tiebreak' ? tbSetup(m.id) : moveMatch(m.id)));
}

function tap(i, d) {
  const ed = S.ed; if (!ed || ed.status !== 'live') return;
  const k = i ? 'b' : 'a', v = ed[k] + d;
  if (v < 0 || v > 99) return;
  ed[k] = v; ed.dirty = true; renderSheet(); queueFlush();
}
function queueFlush() { const ed = S.ed; clearTimeout(ed.timer); ed.timer = setTimeout(flush, 600); renderSheet(); }
async function flush() {
  const ed = S.ed; if (!ed || !ed.dirty) return;
  if (ed.saving) { ed.again = true; return; }
  clearTimeout(ed.timer);
  ed.dirty = false;
  const ok = await save({ status: 'live' }, null, ed);
  if (!ok) return;
  if (ed.again) { ed.again = false; if (ed.dirty) flush(); }
}

// One call to dk_save_result_v1 with the sheet's score and teams. Returns true when saved.
async function save({ status, reason = null }, done, ed = S.ed) {
  if (!ed) return false;
  // Medal teams are recorded only once the match starts; semifinal teams can be saved before it.
  const m = E.MATCH[ed.id], teams = isPlayoff(m) && (status !== 'scheduled' || m.stage === 'semifinal' || m.stage === 'tiebreak') ? teamsFor(m, ed) : null;
  ed.saving = true; renderSheet();
  if (draining) await draining; // this phone's waiting saves go first, so the version numbers line up
  const args = {
    p_match: ed.id, p_status: status, p_score: status === 'scheduled' ? null : [ed.a, ed.b],
    p_teams: teams && teams.every(Boolean) ? teams : null, p_decision: m.stage === 'semifinal' || m.stage === 'tiebreak' ? ed.decision : null,
    p_version: ed.version, p_reason: reason, p_lineup: m.cat === 'R' && luFilled(ed.lu) === 12 ? ed.lu : null };
  // Pair scores go only when there is something to save or clear: left out, the server keeps what it has
  // (and Team of 6 scoring still works on a database that predates pair scores).
  const row = S.rows.get(ed.id), rlVal = m.cat === 'R' && status !== 'scheduled' ? rlCheck(ed.rl, [ed.a, ed.b])[0] : undefined;
  if (rlVal !== undefined && (rlVal !== null || (row && row.relay))) args.p_relay = rlVal;
  const { data, error } = await client.rpc('dk_save_result_v1', args);
  ed.saving = false;
  if (error && isNetErr(error)) return keepOnPhone(ed, args, done);
  if (error && /DK_CONFLICT/.test(error.message) && OUT[ed.id] && !ed.rebased) {
    await load({ quiet: true }); if (draining) await draining;
    const srv = S.server.get(ed.id), o = OUT[ed.id];
    if (o && !o.problem && landed(o.args, srv)) { delete OUT[ed.id]; outSave(); renderSync(); }
    if (!S.loadError && !OUT[ed.id]) { // the waiting save is on the server now: send this one on top of it
      ed.version = srv ? srv.version : 0; ed.rebased = true;
      try { return await save({ status, reason }, done, ed); } finally { ed.rebased = false; }
    }
  }
  if (error) {
    toast(friendly(error), 'bad');
    if (/DK_CONFLICT/.test(error.message)) { ed.dirty = false; S.ed = null; await load({ quiet: true }); if (sheetDlg.open) openSheet(ed.id); }
    else { ed.dirty = true; renderSheet(); }
    return false;
  }
  if (data) { S.rows.set(ed.id, data); S.server.set(ed.id, data); } else { S.rows.delete(ed.id); S.server.delete(ed.id); }
  if (OUT[ed.id]) { delete OUT[ed.id]; outSave(); renderSync(); } // this save carries the latest state
  ed.version = data ? data.version : 0; ed.status = data ? data.status : 'scheduled';
  compute(); renderView(); S.activityAt = 0;
  if (done) toast(done);
  return true;
}
// No connection: the save waits on this phone and the screen shows it as saved. The version stays the one the
// server last confirmed, so the upload is refused (and reviewed) if another device changed the match meanwhile.
function keepOnPhone(ed, args, done) {
  const first = !OUT[ed.id], now = Date.now();
  OUT[ed.id] = { args, at: first ? now : OUT[ed.id].at, savedAt: now, problem: null };
  if (!outSave()) { ed.dirty = true; renderSheet(); return false; }
  const p = pendingRow(args, S.server.get(ed.id));
  if (p) S.rows.set(ed.id, p); else S.rows.delete(ed.id);
  ed.status = args.p_status;
  if (!S.loadError) S.loadError = new Error('Failed to fetch'); // shows Offline until the next successful load
  compute(); renderView(); renderSync();
  if (done || first) toast(`${done ? done.replace(/\.$/, '') + ' · ' : ''}Saved on this phone. It uploads when the connection is back.`);
  return true;
}
async function startMatch() {
  const m = E.MATCH[S.ed.id], prob = teamsProblem(m, S.ed);
  if (prob) { toast(prob, 'bad'); return; }
  S.ed.a = 0; S.ed.b = 0; S.ed.rl = [null, null];
  await save({ status: 'live' }, `${m.id} is live.`);
}
async function unstart() {
  const ed = S.ed, m = E.MATCH[ed.id];
  const live = ed.status === 'live', what = [ed.picks && 'semifinal teams', m.cat === 'R' && luFilled(ed.lu) && 'lineup'].filter(Boolean).join(' and ') || 'saved teams';
  const r = await ask({ title: `Reset ${m.id}?`, text: live ? `Removes the live score (${ed.a}–${ed.b}) and shows the match as not started.` : `Removes the saved ${what}.`, reason: 'optional', ok: 'Reset', danger: true });
  if (!r) return;
  clearTimeout(ed.timer); ed.dirty = false;
  const keep = ed.picks, keepLu = ed.lu; ed.picks = ed.picks ? ['', ''] : null;
  if (keep || !live) ed.lu = luEmpty();
  const ok = await save({ status: 'scheduled', reason: r.reason || null }, `${m.id} is back to not started.`);
  if (!ok) { ed.lu = keepLu; if (keep) ed.picks = keep; }
  if (ok && keep && S.ed) { const fresh = E.MATCH[m.id]; S.ed.picks = [fresh.a || '', fresh.b || '']; }
  if (ok) renderSheet();
}
async function confirmFinal() {
  const ed = S.ed, m = E.MATCH[ed.id];
  if (ed.saving) { toast('Still saving the last point. Try again in a moment.'); return; }
  if (ed.a === ed.b) { toast('A final cannot be a tie.', 'bad'); return; }
  const prob = teamsProblem(m, ed) || (m.cat === 'R' ? rlCheck(ed.rl, [ed.a, ed.b])[1] : ''); if (prob) { toast(prob, 'bad'); return; }
  const rule = ruleOf(m), w = Math.max(ed.a, ed.b), l = Math.min(ed.a, ed.b), odd = !rule.ok(w, l);
  const t = isPlayoff(m) ? teamsFor(m, ed) : [m.a, m.b];
  const noPairs = m.cat === 'R' && !(ed.rl[0] && ed.rl[1]);
  const r = await ask({ title: 'Confirm final?', reason: false, ok: 'Confirm final',
    text: `${label(t[0])} ${ed.a} – ${ed.b} ${label(t[1])}. Standings and the player portal update at once.`,
    extra: (noPairs ? '<p class="panel warn">Pair scores are not complete. Add the board score at each pair change if you have it: each player\'s record is built from them.</p>' : '') +
      (odd ? `<p class="panel warn">This score does not fit “${esc(rule.text)}”. Save it only if it is correct, for example a forfeit or an injury.</p><label class="check"><input type="checkbox" id="askOdd"> The score is correct</label>` : ''),
    validate: () => (odd && !$('#askOdd').checked ? 'Tick “The score is correct” or cancel and fix the score.' : '') });
  if (!r) return;
  clearTimeout(ed.timer); ed.dirty = false;
  await save({ status: 'completed' }, `${m.id} is final: ${ed.a}–${ed.b}.`);
}
async function reopen() {
  const ed = S.ed, m = E.MATCH[ed.id];
  const r = await ask({ title: `Reopen ${m.id}?`, text: `The final ${ed.a}–${ed.b} goes back to Live so you can correct it. Standings stop counting it until you confirm it again.`, reason: 'required', ok: 'Reopen', danger: true });
  if (!r) return;
  await save({ status: 'live', reason: r.reason }, `${m.id} reopened.`);
}

/* ------------------------------------------------------------------ ask dialog */
let askState = null;
function ask({ title, text, extra = '', reason = false, ok = 'OK', danger = false, validate = null, collect = null }) {
  return new Promise(resolve => {
    $('#askTitle').textContent = title; $('#askText').textContent = text || ''; $('#askExtra').innerHTML = extra;
    $('#askReasonWrap').hidden = !reason; $('#askReason').value = '';
    $('#askReasonLabel').textContent = reason === 'required' ? 'Reason (required, kept in the activity log)' : 'Reason (optional, kept in the activity log)';
    $('#askError').hidden = true; $('#askOk').textContent = ok; $('#askOk').className = 'btn ' + (danger ? 'danger solid' : 'primary');
    askState = { resolve, reason, validate, collect };
    $('#askDlg').showModal();
    const first = $('#askExtra input, #askExtra select') || (reason ? $('#askReason') : $('#askOk')); if (first) first.focus();
  });
}
function askDone(v) { const s = askState; askState = null; if ($('#askDlg').open) $('#askDlg').close(); if (s) s.resolve(v); }
$('#askCancel').addEventListener('click', () => askDone(null));
$('#askDlg').addEventListener('cancel', e => { e.preventDefault(); askDone(null); });
$('#askForm').addEventListener('submit', e => {
  e.preventDefault(); if (!askState) return;
  const reason = $('#askReason').value.trim(), err = (askState.reason === 'required' && !reason) ? 'Give a reason.' : askState.validate ? askState.validate() : '';
  if (err) { $('#askError').textContent = err; $('#askError').hidden = false; return; }
  askDone({ reason, data: askState.collect ? askState.collect() : null });
});

/* ------------------------------------------------------------------ outbox bar: upload now, review refused saves */
$('#obUpload')?.addEventListener('click', async () => {
  await load({ quiet: true });
  if (S.loadError) toast('Still no connection to the score server. The scores stay on this phone.', 'bad');
});
$('#obReview')?.addEventListener('click', async () => {
  await load({ quiet: true });
  if (S.loadError) { toast('Reviewing needs the connection, to show what the server has now.', 'bad'); return; }
  for (const o of outList().filter(x => x.problem)) {
    const srv = S.server.get(o.id), finalNow = !!(srv && srv.status === 'completed');
    const r = await ask({ title: `${o.id} was not uploaded`, text: o.problem, ok: 'Apply',
      extra: `<p>Saved on this phone at ${esc(fmtTime(new Date(o.savedAt)))}: <b>${esc(descr(pendingRow(o.args, srv)))}</b></p>
        <p>On the server now: <b>${esc(descr(srv))}</b></p>
        <label class="check"><input type="radio" name="obPick" value="mine" checked> Upload the one saved on this phone (replaces the server's)</label>
        <label class="check"><input type="radio" name="obPick" value="drop"> Keep the server's (delete the one on this phone)</label>`,
      reason: 'optional', collect: () => $('input[name="obPick"]:checked').value,
      validate: () => ($('input[name="obPick"]:checked').value === 'mine' && finalNow && !$('#askReason').value.trim() ? 'The server has a final result here: give a reason to replace it.' : '') });
    if (!r) break; // decide later
    if (r.data === 'drop') delete OUT[o.id];
    else OUT[o.id] = { ...OUT[o.id], args: { ...o.args, p_version: srv ? srv.version : 0, p_reason: r.reason || o.args.p_reason }, problem: null };
    outSave();
  }
  await load({ quiet: true });
});

/* ------------------------------------------------------------------ upload an offline Admin backup (owners) */
// After scoring in the offline Admin: pick its backup file, see what differs from the server, upload the ticked ones.
$('#actUpload')?.addEventListener('click', () => {
  const pick = document.createElement('input');
  pick.type = 'file'; pick.accept = '.json,application/json';
  pick.addEventListener('change', () => { if (pick.files[0]) uploadBackup(pick.files[0]); });
  pick.click();
});
// One offline Admin result as dk_save_result_v1 arguments; null when the server already has it; text when unusable.
function fileArgs(m, f, srv) {
  const st = f.status || 'scheduled';
  if (!['scheduled', 'live', 'completed'].includes(st)) return `unknown status "${st}"`;
  const score = st === 'scheduled' ? null : f.score;
  if (st !== 'scheduled' && !(Array.isArray(score) && score.length === 2 && score.every(x => Number.isInteger(x) && x >= 0 && x <= 99))) return 'the score is not two whole numbers';
  if (st === 'completed' && score[0] === score[1]) return 'a final cannot be a tie';
  // A field the file does not have keeps the server's value.
  const teams = Array.isArray(f.teams) && f.teams.length === 2 ? f.teams : 'teams' in f ? null : (srv && srv.teams) || null;
  const note = f.decision && typeof f.decision.note === 'string' && f.decision.note.trim() ? f.decision.note.trim() : 'decision' in f ? null : (srv && srv.decision && srv.decision.note) || null;
  // The offline Admin keeps no Team of 6 lineup: the server's lineup stays.
  const args = { p_match: m.id, p_status: st, p_score: score, p_teams: teams, p_decision: note, p_version: srv ? srv.version : 0, p_reason: null, p_lineup: (srv && srv.lineup) || null };
  if (m.cat === 'R' && 'relay' in f) args.p_relay = Array.isArray(f.relay) && f.relay.some(Boolean) ? f.relay : null;
  const shape = (s, sc, t, d, rl) => JSON.stringify([s, sc, t, d, rl]);
  const now = srv ? shape(srv.status, srv.score_a !== null ? [srv.score_a, srv.score_b] : null, srv.teams || null, (srv.decision && srv.decision.note) || null, srv.relay || null)
    : shape('scheduled', null, null, null, null);
  const want = shape(st, score, teams, note, 'p_relay' in args ? args.p_relay : srv ? srv.relay || null : null);
  return now === want || (!srv && st === 'scheduled' && !teams) ? null : args;
}
// Why a change should not be ticked by default ('' = fine): it removes or undoes something, or the server is newer.
const RANK = { scheduled: 0, live: 1, completed: 2 };
function uploadRisk(args, srv, fileTime) {
  if (!srv) return '';
  if (fileTime && Date.parse(srv.updated_at) > Date.parse(fileTime)) return 'changed on the server after this file was saved';
  if (args.p_status === 'scheduled' && !args.p_teams && !args.p_lineup) return "removes the server's result";
  if (RANK[args.p_status] < RANK[srv.status]) return `goes back from ${STATUS_LABEL[srv.status]}`;
  if (args.p_status === 'live' && srv.status === 'live' && (args.p_score[0] < srv.score_a || args.p_score[1] < srv.score_b)) return "lower than the server's score";
  return '';
}
async function uploadBackup(file) {
  let obj;
  try { obj = JSON.parse(await file.text()); } catch { toast('That file is not a backup (it is not a JSON file).', 'bad'); return; }
  if (!obj || obj.event !== EVENT_ID || !obj.results || typeof obj.results !== 'object') { toast('This is not a Dinkabalen 2026 (December 5) backup file.', 'bad'); return; }
  await load({ quiet: true });
  if (S.loadError) { toast('Uploading needs the internet. Try again when the status shows Live.', 'bad'); return; }
  if (outList().length) { toast('Upload the scores waiting on this phone first (the yellow bar), then try again.', 'bad'); return; }
  const changes = [], skipped = Object.keys(obj.results).filter(id => !E.MATCH[id]).map(id => `${id}: not a match of this event`);
  for (const m of [...E.MATCHES].sort(byTime)) {
    const f = obj.results[m.id]; if (!f || typeof f !== 'object') continue;
    const before = S.server.get(m.id), args = fileArgs(m, f, before);
    if (typeof args === 'string') skipped.push(`${m.id}: ${args}`); else if (args) changes.push({ id: m.id, args, before, risk: uploadRisk(args, before, obj.exportedAt || obj.savedAt) });
  }
  const skipNote = skipped.length ? `<p class="panel warn">Not uploaded (fix in the offline Admin): ${esc(skipped.join(' · '))}</p>` : '';
  if (!changes.length) { toast(skipped.length ? `Nothing to upload. Not usable: ${skipped.join(' · ')}` : 'Nothing to upload: the server already has every result in this file.', skipped.length ? 'bad' : ''); return; }
  const saved = obj.exportedAt || obj.savedAt;
  const asking = ask({ title: `Upload ${changes.length} result${changes.length > 1 ? 's' : ''}?`, ok: 'Upload',
    text: `From ${file.name}${saved ? `, saved ${fmtStamp(new Date(saved))}` : ''}. Untick any result the server should keep; the ones marked ⚠ start unticked. Matches that are not in the file stay as they are.`,
    extra: `<div class="up-list">${changes.map((c, i) => {
      const was = (c.before && c.before.decision && c.before.decision.note) || '', note = c.args.p_decision || '';
      return `<label class="check"><input type="checkbox" data-up="${i}"${c.risk ? '' : ' checked'}><span><b>${esc(c.id)}</b> ${esc(descr(c.before))} → <b>${esc(descr(pendingRow(c.args, c.before)))}</b>${note !== was ? `<br><small>Committee note: ${esc(was || 'none')} → ${esc(note || 'none')}</small>` : ''}${c.risk ? `<br><small class="up-warn">⚠ ${esc(c.risk)}</small>` : ''}</span></label>`;
    }).join('')}</div>${skipNote}`,
    reason: 'required', validate: () => ($$('[data-up]:checked').length ? '' : 'Tick at least one result, or cancel.'), collect: () => $$('[data-up]:checked').map(x => +x.dataset.up) });
  $('#askReason').value = 'Scored offline in the offline Admin';
  const r = await asking;
  if (!r) return;
  let ok = 0; const failed = [];
  for (const i of r.data) {
    const c = changes[i], { error } = await client.rpc('dk_save_result_v1', { ...c.args, p_reason: r.reason });
    if (!error) { ok++; continue; }
    failed.push(`${c.id}: ${friendly(error)}`);
    if (isNetErr(error)) break;
  }
  S.activityAt = 0; await load({ quiet: true }); if (S.view === 'activity') renderActivity(true);
  toast(failed.length ? `Uploaded ${ok}. Not uploaded: ${failed.join(' · ')}` : `Uploaded ${ok} result${ok > 1 ? 's' : ''} from the offline Admin.`, failed.length ? 'bad' : '');
}

/* ------------------------------------------------------------------ backup (loads into the offline Admin: Matches → Import) */
function sortKeys(v) { return Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v; }
function hashResults(r) { const t = JSON.stringify(sortKeys(r || {})); let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); }
function manilaIso(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+08:00`;
}
$('#backupBtn').addEventListener('click', async () => {
  await load({ quiet: true });
  if (S.loadError) { toast('Cannot reach the score server, so the backup would be out of date. Try again when Live is green.', 'bad'); return; }
  const { results } = compute(), rosterOverrides = {};
  for (const id of Object.keys(results)) if (E.isTieBreak(id)) delete results[id]; // the offline Admin has no tie-breakers
  for (const t of S.teams.values()) {
    const n = playerCount(t.code), players = Array.from({ length: n }, (_, i) => t.players[i] || '');
    rosterOverrides[t.code] = t.name ? { name: t.name, players } : { players };
  }
  const now = manilaIso(), revision = Math.max(1, [...S.rows.values(), ...S.teams.values()].reduce((s, r) => s + r.version, 0));
  const file = { version: 2, event: EVENT_ID, revision, savedAt: now, publishedAt: null, publication: null, results, rosterOverrides,
    history: [], exportedAt: now, source: 'qourtsadmin', hash: hashResults(results), rosterHash: hashResults(rosterOverrides) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
  a.download = `dinkabalen-2026-dec5-backup-${now.slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.json`;
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  toast('Backup downloaded.');
});

/* ------------------------------------------------------------------ boot */
async function boot() {
  gate('Connecting…', 'Checking your sign-in with the score server.');
  const { data, error } = await client.auth.getSession();
  if (error && isNetErr(error) && lsGet(LS.auth)) { await enter(lsGet(LS.auth)); return; }
  if (error) { gate('Score server unavailable', friendly(error), { retry: true }); return; }
  if (!data.session) { show('signin'); $('#siEmail').focus(); return; }
  await enter(data.session);
}
setInterval(() => { if (S.access && S.view === 'courts' && !S.slotPinned) renderCourts(); }, 60000);
// sw.js keeps a copy of Match Control's files, so the page opens with no connection (https and localhost only).
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* not cached: the page still works online */ });
}
boot();
})();
