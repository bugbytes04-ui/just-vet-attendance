'use strict';

/* ================= P2P sync (PeerJS / WebRTC) =================
   Admin hosts with a unique 6-char code; staff/VMR join with it.
   Data never touches a server — devices talk directly to each other. */

window.Sync = (function () {
  const CODE_KEY = 'jv_synccode';
  const LAST_KEY = 'jv_lastsync';
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const ID_PREFIX = 'justvet-';

  const supported =
    typeof window.RTCPeerConnection !== 'undefined' &&
    typeof window.Peer !== 'undefined';

  let peer = null;
  let conns = [];
  let hosting = false;
  let code = null;
  let status = 'idle'; // idle | connecting | connected | error
  let detail = '';

  const genCode = () =>
    Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');

  const el = (id) => document.getElementById(id);

  /* ---------- UI ---------- */
  function setDot() {
    const dot = el('sync-dot');
    if (!dot) return;
    dot.className = 'dot ' + (status === 'connected' ? 'connected' : status === 'connecting' ? 'connecting' : status === 'error' ? 'error' : '');
  }

  function statusText() {
    if (!supported) return 'P2P sync is not supported in this browser';
    if (status === 'connected') return '● Connected — ' + conns.filter((c) => c.open).length + ' device(s) in sync';
    if (status === 'connecting') return '○ Connecting…';
    if (status === 'error') return '⚠ ' + (detail || 'Connection error');
    if (!current) return '○ Enter your team code to pull team data';
    if (current.role === 'admin') return '○ Hosting — waiting for your team';
    return '○ Not synced yet — enter your team code';
  }

  function refresh() {
    setDot();
    const s = el('sync-status');
    if (s) s.textContent = statusText();
    const codeBox = el('sync-code');
    if (codeBox) codeBox.textContent = code || '------';
    const disc = el('sync-disconnect');
    if (disc) disc.classList.toggle('hidden', status !== 'connected' && status !== 'connecting');
  }

  function openModal() {
    const asAdmin = !!current && current.role === 'admin' && !conns.some((c) => c.open);
    el('sync-host-box').classList.toggle('hidden', !asAdmin);
    el('sync-join-box').classList.toggle('hidden', asAdmin);
    if (!asAdmin && code && status === 'connected') el('sync-code-input').value = code;
    refresh();
    el('sync-modal').classList.remove('hidden');
  }

  function closeModal() {
    el('sync-modal').classList.add('hidden');
  }

  /* ---------- Connections ---------- */
  function teardown() {
    conns.forEach((c) => { try { c.close(); } catch { /* ignore */ } });
    conns = [];
    if (peer) { try { peer.destroy(); } catch { /* ignore */ } }
    peer = null;
    hosting = false;
    status = 'idle';
    detail = '';
    refresh();
  }

  function wire(conn) {
    conns.push(conn);
    conn.on('open', () => {
      status = 'connected';
      refresh();
      try { conn.send(syncSnapshot()); } catch { /* ignore */ }
    });
    conn.on('data', (data) => {
      if (!data || data.t !== 'state') return;
      const changed = applyRemoteState(data.state);
      if (changed) broadcast();
      refresh();
    });
    conn.on('close', () => {
      conns = conns.filter((c) => c !== conn);
      status = conns.some((c) => c.open) ? 'connected' : hosting ? 'connecting' : 'idle';
      refresh();
    });
    conn.on('error', () => {
      conns = conns.filter((c) => c !== conn);
      status = 'error';
      detail = 'Peer connection failed';
      refresh();
    });
  }

  function host(newCode) {
    if (!supported || !current || current.role !== 'admin') return;
    teardown();
    code = newCode || localStorage.getItem(CODE_KEY) || genCode();
    localStorage.setItem(CODE_KEY, code);
    hosting = true;
    status = 'connecting';
    refresh();
    try {
      peer = new Peer(ID_PREFIX + code, { debug: 0 });
    } catch {
      status = 'error';
      detail = 'Could not start sync host';
      refresh();
      return;
    }
    peer.on('open', () => { status = 'connecting'; refresh(); });
    peer.on('connection', wire);
    peer.on('error', (err) => {
      status = 'error';
      detail =
        err && err.type === 'unavailable-id'
          ? 'That code is already in use — click New code'
          : (err && err.type) || 'Host error';
      hosting = false;
      refresh();
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch { /* ignore */ } });
  }

  function join(inputCode) {
    if (!supported) return;
    const c = String(inputCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (c.length !== 6) {
      status = 'error';
      detail = 'Enter the 6-character code';
      refresh();
      return;
    }
    teardown();
    code = c;
    localStorage.setItem(LAST_KEY, c);
    status = 'connecting';
    refresh();
    try {
      peer = new Peer({ debug: 0 });
    } catch {
      status = 'error';
      detail = 'Could not start P2P client';
      refresh();
      return;
    }
    peer.on('open', () => {
      const conn = peer.connect(ID_PREFIX + c, { reliable: true });
      if (conn) wire(conn);
    });
    peer.on('error', (err) => {
      status = 'error';
      detail =
        err && err.type === 'peer-unavailable'
          ? 'No host found for that code (is the admin online?)'
          : (err && err.type) || 'Connection error';
      refresh();
    });
  }

  function broadcast() {
    if (!conns.length) return;
    const payload = { t: 'state', state: syncSnapshot() };
    conns.forEach((c) => {
      if (c.open) { try { c.send(payload); } catch { /* ignore */ } }
    });
  }

  /* ---------- Auth hook (called by app.js) ---------- */
  let autoOpenTimer = null;

  function scheduleAutoOpen() {
    clearTimeout(autoOpenTimer);
    autoOpenTimer = setTimeout(() => {
      if (current && status !== 'connected') openModal();
    }, 1500);
  }

  function onAuth() {
    clearTimeout(autoOpenTimer);
    if (!current) {
      teardown();
      closeModal();
      return;
    }
    const joinedClient = conns.some((c) => c.open);
    if (current.role === 'admin' && !joinedClient) {
      code = localStorage.getItem(CODE_KEY) || genCode();
      localStorage.setItem(CODE_KEY, code);
    }
    refresh();
    if (!supported) { status = 'idle'; refresh(); return; }
    if (current.role === 'admin') {
      /* if they joined the team before login, stay a client — no 2nd host code */
      if (joinedClient) refresh();
      else host();
    } else {
      const last = localStorage.getItem(LAST_KEY);
      if (last) join(last);
      else { status = 'idle'; refresh(); }
    }
    scheduleAutoOpen();
  }

  /* ---------- Wire UI ---------- */
  function init() {
    if (!el('btn-sync')) return;
    el('btn-sync').addEventListener('click', openModal);
    el('sync-close').addEventListener('click', closeModal);
    el('sync-modal').addEventListener('click', (e) => {
      if (e.target === el('sync-modal')) closeModal();
    });
    el('sync-newcode').addEventListener('click', () => {
      const c = genCode();
      localStorage.setItem(CODE_KEY, c);
      host(c);
      refresh();
    });
    el('sync-copy').addEventListener('click', async () => {
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        toast('Code copied: ' + code);
      } catch {
        prompt('Share this code with your team:', code);
      }
    });
    el('sync-connect').addEventListener('click', () => join(el('sync-code-input').value));
    el('sync-code-input').addEventListener('input', (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    });
    el('sync-code-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') join(el('sync-code-input').value);
    });
    el('sync-disconnect').addEventListener('click', () => {
      const keep = code;
      teardown();
      if (current && current.role !== 'admin') {
        localStorage.removeItem(LAST_KEY);
        code = keep;
      }
      refresh();
    });
    refresh();
    if (current) onAuth();
  }

  document.addEventListener('DOMContentLoaded', init);
  if (document.readyState !== 'loading') init();

  return { onAuth, broadcast, openModal, host, join, teardown, supported: () => supported };
})();
