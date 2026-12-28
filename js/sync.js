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

  /* STUN for direct paths + free TURN relay so connections work across
     strict NATs / mobile networks (the usual cause of stuck "Connecting") */
  const ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' }
  ];
  const peerOpts = { debug: 0, config: { iceServers: ICE } };

  let peer = null;
  let conns = [];
  let hosting = false;
  let code = null;
  let mode = null;          // 'host' | 'join'
  let status = 'idle';      // idle | connecting | connected | error
  let detail = '';
  const APP_VERSION = 'v12';
  let connectTimer = null;
  let watchdog = null;
  let everConnected = false;   // this join session ever reached the host
  let lastAttemptAt = 0;

  const genCode = () =>
    Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');

  const el = (id) => document.getElementById(id);

  function armConnectTimeout() {
    clearTimeout(connectTimer);
    const startedAt = Date.now();
    const LIMIT = 15000;
    const tick = () => {
      if (status !== 'connecting') { clearTimeout(connectTimer); return; }
      const secs = Math.round((Date.now() - startedAt) / 1000);
      if (Date.now() - startedAt >= LIMIT) {
        status = 'error';
        detail = 'Connection timed out after 15s — keep the admin\'s app open, then tap Retry';
        refresh();
        return;
      }
      const st = el('sync-status');
      if (st) st.textContent = `○ Connecting… ${secs}s (keep the other device's app open)`;
      connectTimer = setTimeout(tick, 1000);
    };
    connectTimer = setTimeout(tick, 1000);
  }

  function clearConnectTimeout() {
    clearTimeout(connectTimer);
    connectTimer = null;
  }

  /* ---------- UI ---------- */
  function setDot() {
    const dot = el('sync-dot');
    if (!dot) return;
    dot.className = 'dot ' + (status === 'connected' ? 'connected' : status === 'connecting' ? 'connecting' : status === 'error' ? 'error' : '');
  }

  function statusText() {
    if (!supported) return 'P2P sync is not supported in this browser';
    if (status === 'connected') return '● Connected — ' + conns.filter((c) => c.open).length + ' device(s) in sync';
    if (status === 'connecting' && mode === 'join' && everConnected)
      return '↻ Connection lost — reconnecting automatically…';
    if (status === 'connecting') return '○ Connecting… (keep the other device\'s app open)';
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
    const retry = el('sync-retry');
    if (retry) retry.classList.toggle('hidden', status !== 'error');
    const ver = el('sync-ver');
    if (ver) ver.textContent = 'App ' + APP_VERSION;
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
    stopWatchdog();
    conns.forEach((c) => { try { c.close(); } catch { /* ignore */ } });
    conns = [];
    if (peer) { try { peer.destroy(); } catch { /* ignore */ } }
    peer = null;
    hosting = false;
    status = 'idle';
    detail = '';
    mode = null;
    everConnected = false;
    lastAttemptAt = 0;
    clearConnectTimeout();
    refresh();
  }

  /* Re-establish the data link without re-entering the code:
     runs every 8s while in join mode and not connected — survives
     internet drops, admin app restarts, and backgrounding. */
  function doConnect() {
    if (mode !== 'join' || !peer || !peer.open) return;
    if (conns.some((c) => c.open)) return;
    if (Date.now() - lastAttemptAt < 4000) return;
    lastAttemptAt = Date.now();
    try {
      const conn = peer.connect(ID_PREFIX + code, { reliable: true });
      if (conn) wire(conn);
    } catch { /* next tick will retry */ }
  }

  function startWatchdog() {
    stopWatchdog();
    watchdog = setInterval(() => {
      if (mode !== 'join') { stopWatchdog(); return; }
      if (conns.some((c) => c.open)) return;
      doConnect();
    }, 8000);
  }

  function stopWatchdog() {
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
  }

  function wire(conn) {
    conns.push(conn);
    conn.on('open', () => {
      clearConnectTimeout();
      if (mode === 'join') everConnected = true;
      status = 'connected';
      detail = '';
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
      if (conns.some((c) => c.open)) status = 'connected';
      else if (hosting) status = 'connecting';
      else if (mode === 'join' && everConnected) status = 'connecting'; // watchdog will re-pair
      else if (status !== 'error') status = 'idle';
      if (status === 'connecting' && !hosting && !everConnected) armConnectTimeout();
      refresh();
    });
    conn.on('error', (err) => {
      conns = conns.filter((c) => c !== conn);
      if (mode === 'join' && everConnected) {
        /* transient blip — watchdog re-pairs automatically */
        status = 'connecting';
      } else {
        status = 'error';
        detail = 'Peer connection failed' + (err && err.message ? ': ' + err.message : '') + ' — tap Retry';
        clearConnectTimeout();
      }
      refresh();
    });
  }

  function host(newCode) {
    if (!supported || !current || current.role !== 'admin') return;
    teardown();
    code = newCode || localStorage.getItem(CODE_KEY) || genCode();
    localStorage.setItem(CODE_KEY, code);
    hosting = true;
    mode = 'host';
    status = 'connecting';
    refresh();
    try {
      peer = new Peer(ID_PREFIX + code, peerOpts);
    } catch {
      status = 'error';
      detail = 'Could not start sync host';
      clearConnectTimeout();
      refresh();
      return;
    }
    peer.on('open', () => {
      status = conns.some((c) => c.open) ? 'connected' : 'connecting';
      refresh();
    });
    peer.on('connection', wire);
    peer.on('error', (err) => {
      status = 'error';
      detail =
        err && err.type === 'unavailable-id'
          ? 'That code is already in use — tap New code'
          : 'Host error: ' + ((err && err.type) || 'unknown') + ' — tap Retry';
      hosting = false;
      clearConnectTimeout();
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
    mode = 'join';
    status = 'connecting';
    everConnected = false;
    armConnectTimeout();
    refresh();
    try {
      peer = new Peer(peerOpts);
    } catch {
      status = 'error';
      detail = 'Could not start P2P client';
      clearConnectTimeout();
      refresh();
      return;
    }
    peer.on('open', () => doConnect());
    peer.on('error', (err) => {
      if (everConnected) {
        /* broker blip after a successful pairing — keep auto-retrying */
        status = 'connecting';
        refresh();
        return;
      }
      status = 'error';
      detail =
        err && err.type === 'peer-unavailable'
          ? 'No host found for that code (is the admin\'s app open?) — tap Retry'
          : 'Connection error: ' + ((err && err.type) || 'unknown') + ' — tap Retry';
      clearConnectTimeout();
      refresh();
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch { /* ignore */ } });
    startWatchdog();
  }

  function retry() {
    if (mode === 'host') host();
    else join(code || localStorage.getItem(LAST_KEY) || '');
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
    const retryBtn = el('sync-retry');
    if (retryBtn) retryBtn.addEventListener('click', retry);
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
