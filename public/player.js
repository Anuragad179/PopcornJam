'use strict';

(() => {
  const MAX_CONCURRENT_REACTIONS = 15;
  const IDLE_HIDE_MS = 2500;
  const DRIFT_CHECK_MS = 4000;
  const BUFFER_REPORT_MS = 1500;
  const NTP_INTERVAL_MS = 30000;

  // DOM References
  const pinView = document.getElementById('pin-view');
  const pinForm = document.getElementById('pin-form');
  const pinInput = document.getElementById('pin-input');
  const pinError = document.getElementById('pin-error');

  const messageView = document.getElementById('message-view');
  const messageTitle = document.getElementById('message-title');
  const messageBody = document.getElementById('message-body');

  const playerShell = document.getElementById('player-shell');
  const video = document.getElementById('video');
  const reactionLayer = document.getElementById('reaction-layer');
  const toastEl = document.getElementById('toast');

  const shieldOverlay = document.getElementById('shield-overlay');
  const shieldText = document.getElementById('shield-text');
  const shieldSub = document.getElementById('shield-sub');
  const shieldOverrideBtn = document.getElementById('shield-override-btn');
  const shieldResumeBtn = document.getElementById('shield-resume-btn');
  const shieldSpinner = shieldOverlay.querySelector('.spinner');

  const lobbyOverlay = document.getElementById('lobby-overlay');
  const lobbyModeBadge = document.getElementById('lobby-mode-badge');
  const lobbyMovieTitle = document.getElementById('lobby-movie-title');
  const lobbyHostStatus = document.getElementById('lobby-host-status');
  const lobbyGuestStatus = document.getElementById('lobby-guest-status');
  const lobbyBufferLabel = document.getElementById('lobby-buffer-label');
  const lobbyBufferPct = document.getElementById('lobby-buffer-pct');
  const lobbyBufferBar = document.getElementById('lobby-buffer-bar');
  const startJamBtn = document.getElementById('start-jam-btn');
  const lobbyHostTools = document.getElementById('lobby-host-tools');
  const lobbyCopyLinkBtn = document.getElementById('lobby-copy-link-btn');
  const lobbyKillBtn = document.getElementById('lobby-kill-btn');
  const cushionButtons = Array.from(document.querySelectorAll('.seg-btn'));

  const topMovieName = document.getElementById('top-movie-name');
  const roleBadge = document.getElementById('role-badge');
  const bufferPill = document.getElementById('buffer-pill');
  const topCopyBtn = document.getElementById('top-copy-btn');
  const topOverrideBtn = document.getElementById('top-override-btn');
  const topKillBtn = document.getElementById('top-kill-btn');

  const seekContainer = document.getElementById('seek-container');
  const seekBuffered = document.getElementById('seek-buffered');
  const seekProgress = document.getElementById('seek-progress');
  const seekThumb = document.getElementById('seek-thumb');
  const seekTooltip = document.getElementById('seek-tooltip');

  const playPauseBtn = document.getElementById('play-pause-btn');
  const playPauseIcon = document.getElementById('play-pause-icon');
  const rewBtn = document.getElementById('rew-btn');
  const fwdBtn = document.getElementById('fwd-btn');
  const muteBtn = document.getElementById('mute-btn');
  const muteIcon = document.getElementById('mute-icon');
  const volumeSlider = document.getElementById('volume-slider');
  const timeCurrent = document.getElementById('time-current');
  const timeDuration = document.getElementById('time-duration');
  const fsBtn = document.getElementById('fs-btn');
  const reactionButtons = Array.from(document.querySelectorAll('.react-btn'));

  // State
  const isHostView = window.location.pathname.startsWith('/host');
  const roomIdFromPath = (() => {
    const m = window.location.pathname.match(/^\/j\/([^/?#]+)/);
    return m ? m[1] : null;
  })();

  let socket = null;
  let hls = null;
  let role = isHostView ? 'host' : 'guest';
  let guestUrl = '';
  let roomId = roomIdFromPath || '';

  let streamGeneration = 0;
  let baseOffsetSec = 0;
  let durationSec = 0;
  let phase = 'LOBBY';
  let bufferTargetSec = 45;
  let anchorMovieTime = 0;
  let anchorServerTime = Date.now();
  let clockOffsetMs = 0;
  let roomVersion = 0;
  let hostOverridePause = false;
  let lastSlots = { host: null, guest: null };

  // Echo-loop prevention
  let programmaticDepth = 0;
  let ignoreNativeUntil = 0;
  const processedEventIds = new Set();

  // Timers & helpers
  let toastTimer = null;
  let idleTimer = null;
  let wakeLock = null;
  let isDraggingSeek = false;
  let isVideoWaiting = false;
  let currentLoadedPlaylist = '';
  let needsUserGesture = false;
  let pendingPlayRetry = false;
  let intervalsStarted = false;
  let lastEvictionRecoveryAt = 0;

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  function actualMovieTime() {
    return Math.max(0, baseOffsetSec + (video.currentTime || 0));
  }

  function serverNowMs() {
    return Date.now() + clockOffsetMs;
  }

  function expectedServerMovieTime() {
    let t = anchorMovieTime;
    if (phase === 'PLAYING') {
      t += Math.max(0, (serverNowMs() - anchorServerTime) / 1000);
    }
    if (durationSec > 0) t = Math.min(t, durationSec);
    return Math.max(0, t);
  }

  /**
   * Find a valid buffered range starting near currentTime (tolerating initial
   * MPEG-TS PTS offset or small gaps <= 1.5s). Returns { rangeIdx, aheadSec, snapTo }.
   */
  function inspectBufferAt(ct) {
    const buf = video.buffered;
    if (!buf || buf.length === 0) {
      return { rangeIdx: -1, aheadSec: 0, snapTo: null };
    }

    const MAX_GAP_SEC = 1.5;

    // 1. Inside an existing buffered range (allow small tolerance)
    for (let i = 0; i < buf.length; i++) {
      const start = buf.start(i);
      const end = buf.end(i);
      if (ct >= start - 0.5 && ct <= end + 0.5) {
        let totalEnd = end;
        // Bridge subsequent contiguous ranges separated by <= MAX_GAP_SEC
        for (let j = i + 1; j < buf.length; j++) {
          if (buf.start(j) - totalEnd <= MAX_GAP_SEC) {
            totalEnd = buf.end(j);
          } else {
            break;
          }
        }
        return {
          rangeIdx: i,
          aheadSec: Math.max(0, totalEnd - ct),
          snapTo: ct < start ? start : null,
        };
      }
    }

    // 2. Before the first buffered range (common initial MPEG-TS PTS offset > 0)
    const firstStart = buf.start(0);
    if (ct < firstStart) {
      let totalEnd = buf.end(0);
      for (let j = 1; j < buf.length; j++) {
        if (buf.start(j) - totalEnd <= MAX_GAP_SEC) {
          totalEnd = buf.end(j);
        } else {
          break;
        }
      }
      return {
        rangeIdx: 0,
        aheadSec: Math.max(0, totalEnd - firstStart),
        snapTo: firstStart,
      };
    }

    // 3. Sitting inside a gap between ranges: snap forward to nearest range start
    for (let i = 0; i < buf.length; i++) {
      const start = buf.start(i);
      if (start > ct) {
        let totalEnd = buf.end(i);
        for (let j = i + 1; j < buf.length; j++) {
          if (buf.start(j) - totalEnd <= MAX_GAP_SEC) {
            totalEnd = buf.end(j);
          } else {
            break;
          }
        }
        return {
          rangeIdx: i,
          aheadSec: Math.max(0, totalEnd - start),
          snapTo: start - ct <= 10 ? start : null,
        };
      }
    }

    return { rangeIdx: -1, aheadSec: 0, snapTo: null };
  }

  function snapToValidBuffer(forceNearest = false) {
    const buf = video.buffered;
    if (!buf || buf.length === 0) return false;
    const ct = video.currentTime || 0;
    const info = inspectBufferAt(ct);
    if (info.snapTo !== null) {
      try {
        video.currentTime = info.snapTo;
        return true;
      } catch {
        return false;
      }
    }
    if (forceNearest && info.rangeIdx === -1) {
      // Fall back to the nearest buffered range start (last if ahead of all)
      let bestStart = buf.start(0);
      let bestDist = Math.abs(ct - bestStart);
      for (let i = 1; i < buf.length; i++) {
        const s = buf.start(i);
        const d = Math.abs(ct - s);
        if (d < bestDist) {
          bestDist = d;
          bestStart = s;
        }
      }
      try {
        video.currentTime = bestStart;
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function getBufferAheadSec() {
    const ct = video.currentTime || 0;
    return inspectBufferAt(ct).aheadSec;
  }

  function getBufferedEndMovieTime() {
    const buf = video.buffered;
    if (!buf || buf.length === 0) return baseOffsetSec;
    return baseOffsetSec + buf.end(buf.length - 1);
  }

  function showTapToResume() {
    needsUserGesture = true;
    shieldOverlay.classList.remove('hidden');
    if (shieldSpinner) shieldSpinner.classList.add('hidden');
    shieldText.textContent = 'Browser paused autoplay';
    shieldSub.textContent = 'Click below to resume synchronized playback.';
    shieldOverrideBtn.classList.add('hidden');
    shieldResumeBtn.classList.remove('hidden');
    topOverrideBtn.classList.add('hidden');
  }

  function clearTapToResume() {
    needsUserGesture = false;
    shieldResumeBtn.classList.add('hidden');
    if (shieldSpinner) shieldSpinner.classList.remove('hidden');
  }

  async function safePlay(reason = 'sync', { forceSnap = false } = {}) {
    if (phase !== 'PLAYING') return false;
    snapToValidBuffer(forceSnap);
    try {
      await video.play();
      clearTapToResume();
      pendingPlayRetry = false;
      updateTimelineUI();
      updateBufferPill();
      return true;
    } catch (err) {
      const name = err && err.name ? err.name : 'Error';
      console.warn(`[player] video.play() failed during ${reason}: ${name} — ${err && err.message}`);
      if (name === 'NotAllowedError') {
        showTapToResume();
      } else if (name === 'AbortError' || name === 'NotSupportedError' || video.readyState < 2) {
        pendingPlayRetry = true;
      }
      updateTimelineUI();
      return false;
    }
  }

  function showView(name) {
    pinView.classList.toggle('hidden', name !== 'pin');
    messageView.classList.toggle('hidden', name !== 'message');
    playerShell.classList.toggle('hidden', name !== 'player');
  }

  function showMessage(title, body) {
    messageTitle.textContent = title;
    messageBody.textContent = body;
    showView('message');
  }

  function showToast(text, ms = 2800) {
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, ms);
  }

  function markProcessed(eventId) {
    if (!eventId) return false;
    if (processedEventIds.has(eventId)) return true;
    processedEventIds.add(eventId);
    if (processedEventIds.size > 120) {
      const first = processedEventIds.values().next().value;
      processedEventIds.delete(first);
    }
    return false;
  }

  async function runProgrammatic(fn) {
    programmaticDepth += 1;
    ignoreNativeUntil = Date.now() + 450;
    try {
      return await fn();
    } finally {
      programmaticDepth = Math.max(0, programmaticDepth - 1);
      ignoreNativeUntil = Date.now() + 250;
    }
  }

  function isProgrammaticEvent() {
    return programmaticDepth > 0 || Date.now() < ignoreNativeUntil;
  }

  function makeEventId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return `ev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  // Wake Lock API (silent graceful fallback)
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (document.visibilityState !== 'visible') return;
    if (phase !== 'LOBBY' && phase !== 'PLAYING' && phase !== 'BUFFER_WAIT') return;
    try {
      if (!wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {
      // Ignore silently if blocked
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
    }
  });

  // Auto-hide controls after 2.5s mouse inactivity
  function bumpActivity() {
    playerShell.classList.remove('idle');
    if (idleTimer) clearTimeout(idleTimer);
    if (phase === 'LOBBY') return;
    idleTimer = setTimeout(() => {
      if (phase === 'PLAYING' && !isDraggingSeek) {
        playerShell.classList.add('idle');
      }
    }, IDLE_HIDE_MS);
  }

  playerShell.addEventListener('mousemove', bumpActivity);
  playerShell.addEventListener('mousedown', bumpActivity);
  playerShell.addEventListener('keydown', bumpActivity);

  // -------------------------------------------------------------------------
  // HLS Player Setup
  // -------------------------------------------------------------------------
  function getDynamicMaxBufferLength() {
    return bufferTargetSec >= 300 ? 300 : 240;
  }

  function loadHlsStream(playlistPath, targetOffsetSec = 0, shouldPlay = false) {
    if (!playlistPath) return;

    currentLoadedPlaylist = playlistPath;

    if (hls) {
      try { hls.destroy(); } catch {}
      hls = null;
    }

    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startPosition: 0,
        backBufferLength: 45,
        maxBufferLength: getDynamicMaxBufferLength(),
        maxMaxBufferLength: 360,
        maxBufferSize: 400 * 1000 * 1000,
        maxBufferHole: 0.5,
        fragLoadingMaxRetry: 6,
        manifestLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 1000,
      });

      hls.loadSource(playlistPath);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        const localSeek = Math.max(0, targetOffsetSec - baseOffsetSec);
        runProgrammatic(async () => {
          if (localSeek > 0.2) {
            try { video.currentTime = localSeek; } catch {}
          } else {
            snapToValidBuffer(false);
          }
          updateTimelineUI();
          updateBufferPill();
          if (shouldPlay && phase === 'PLAYING') {
            await safePlay('manifest_parsed', { forceSnap: true });
          }
        });
      });

      // Detect evicted early segments via #EXT-X-MEDIA-SEQUENCE (startSN)
      hls.on(Hls.Events.LEVEL_LOADED, (event, data) => {
        if (!data || !data.details) return;
        const startSN = data.details.startSN || 0;
        const segDur = data.details.targetduration || 4;
        const firstAvailableSec = baseOffsetSec + startSN * segDur;
        const desiredSec = phase === 'LOBBY' ? baseOffsetSec : anchorMovieTime;
        if (
          startSN > 0 &&
          firstAvailableSec > desiredSec + segDur &&
          Date.now() - lastEvictionRecoveryAt > 5000 &&
          socket &&
          phase !== 'ENDED'
        ) {
          lastEvictionRecoveryAt = Date.now();
          console.warn(
            `[player] Playlist startSN=${startSN} (${firstAvailableSec.toFixed(1)}s) is past target ${desiredSec.toFixed(1)}s; requesting fresh stream.`
          );
          socket.emit('JAM_CONTROL', {
            type: 'SEEK',
            movieTime: desiredSec,
            forceRestart: true,
            eventId: makeEventId(),
          });
        }
      });

      hls.on(Hls.Events.ERROR, (event, data) => {
        if (!data) return;
        if (data.details === 'bufferStalledError') {
          return;
        }
        if (data.response && data.response.code === 404 && phase !== 'ENDED') {
          // Segment may have expired from rolling window; request clean recovery
          console.warn('[player] Segment 404 detected, requesting stream reset recovery.');
          if (socket && role === 'host') {
            socket.emit('JAM_CONTROL', {
              type: 'SEEK',
              movieTime: actualMovieTime(),
              forceRestart: true,
              eventId: makeEventId(),
            });
          }
          return;
        }
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              hls.recoverMediaError();
              break;
            default:
              showToast('Stream hiccup — recovering…', 3000);
              loadHlsStream(playlistPath, actualMovieTime(), phase === 'PLAYING');
              break;
          }
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlistPath;
      runProgrammatic(async () => {
        const localSeek = Math.max(0, targetOffsetSec - baseOffsetSec);
        if (localSeek > 0.2) video.currentTime = localSeek;
        if (shouldPlay && phase === 'PLAYING') {
          try { await video.play(); } catch {}
        }
      });
    } else {
      showMessage('Unsupported Browser', 'Please open PopcornJam in desktop Google Chrome.');
    }
  }

  // -------------------------------------------------------------------------
  // UI Rendering
  // -------------------------------------------------------------------------
  function applyRoleChrome() {
    roleBadge.textContent = role === 'host' ? 'Host' : 'Guest';
    const isHost = role === 'host';
    lobbyHostTools.classList.toggle('hidden', !isHost);
    topCopyBtn.classList.toggle('hidden', !isHost);
    topKillBtn.classList.toggle('hidden', !isHost);
    shieldOverrideBtn.classList.toggle('hidden', !isHost);
    topOverrideBtn.classList.toggle('hidden', !(isHost && phase === 'BUFFER_WAIT'));
  }

  function updateLobbyUI() {
    lobbyOverlay.classList.toggle('hidden', phase !== 'LOBBY');

    const hostSlot = lastSlots.host;
    const guestSlot = lastSlots.guest;

    lobbyHostStatus.textContent = hostSlot && hostSlot.connected
      ? 'Ready — Local Direct'
      : 'Connecting…';

    const guestAhead = guestSlot ? Math.floor(guestSlot.bufferAheadSec || 0) : 0;
    const guestConnected = !!(guestSlot && guestSlot.connected);

      if (!guestConnected) {
        lobbyGuestStatus.textContent = 'Waiting for friend to join…';
      } else if (streamGeneration === 0) {
        lobbyGuestStatus.textContent = 'Starting stream…';
      } else if (guestAhead >= bufferTargetSec - 1) {
        lobbyGuestStatus.textContent = `Ready (${guestAhead}s buffered)`;
      } else {
        lobbyGuestStatus.textContent = `Buffering… ${guestAhead}s / ${bufferTargetSec}s`;
      }

    const displayAhead = role === 'guest' ? Math.floor(getBufferAheadSec()) : guestAhead;
    const pct = Math.min(100, Math.round((displayAhead / Math.max(1, bufferTargetSec)) * 100));
    lobbyBufferLabel.textContent = guestConnected || role === 'guest'
      ? `Buffering… ${displayAhead}s / ${bufferTargetSec}s ready`
      : `Waiting for Guest to join… (target ${bufferTargetSec}s)`;
    lobbyBufferPct.textContent = `${pct}%`;
    lobbyBufferBar.style.width = `${pct}%`;

    cushionButtons.forEach((btn) => {
      const target = Number(btn.dataset.target);
      btn.classList.toggle('active', target === bufferTargetSec);
    });

    const guestReady = guestConnected && guestAhead >= bufferTargetSec - 1;
    if (guestReady) {
      startJamBtn.disabled = false;
      startJamBtn.textContent = 'Start Watch Party';
    } else if (role === 'host') {
      startJamBtn.disabled = false;
      startJamBtn.textContent = guestConnected
        ? `Force Start (${guestAhead}s / ${bufferTargetSec}s)`
        : 'Start Alone (Wait for Guest)';
    } else {
      startJamBtn.disabled = true;
      startJamBtn.textContent = `Waiting for buffer (${displayAhead}s / ${bufferTargetSec}s)…`;
    }

    if (hls && hls.config) {
      hls.config.maxBufferLength = getDynamicMaxBufferLength();
    }
  }

  function updateBufferPill() {
    const ahead = Math.floor(getBufferAheadSec());
    let status = 'Safe';
    let cls = 'pill pill-good';
    if (ahead < 8) {
      status = 'Low';
      cls = 'pill pill-bad';
    } else if (ahead < 20) {
      status = 'Fair';
      cls = 'pill pill-warn';
    }
    bufferPill.className = cls;
    bufferPill.textContent = `Buffer: ${ahead}s · ${status}`;
  }

  function updateTimelineUI() {
    const current = actualMovieTime();
    const total = durationSec > 0 ? durationSec : Math.max(current, 1);
    const pct = Math.max(0, Math.min(100, (current / total) * 100));
    const bufPct = Math.max(0, Math.min(100, (getBufferedEndMovieTime() / total) * 100));

    if (!isDraggingSeek) {
      seekProgress.style.width = `${pct}%`;
      seekThumb.style.left = `${pct}%`;
      seekContainer.setAttribute('aria-valuenow', String(Math.round(pct)));
    }
    seekBuffered.style.width = `${bufPct}%`;
    timeCurrent.textContent = formatTime(current);
    timeDuration.textContent = formatTime(durationSec);
    playPauseIcon.textContent = phase === 'PLAYING' && !video.paused ? '❚❚' : '▶';
  }

  function updateShieldUI(active, reason) {
    if (active) {
      needsUserGesture = false;
      shieldOverlay.classList.remove('hidden');
      if (shieldSpinner) shieldSpinner.classList.remove('hidden');
      shieldResumeBtn.classList.add('hidden');
      shieldOverrideBtn.classList.toggle('hidden', role !== 'host');
      shieldText.textContent = reason || 'Waiting for friend to buffer…';
      shieldSub.textContent = 'Playback resumes automatically once buffer recovers.';
    } else if (!needsUserGesture) {
      shieldOverlay.classList.add('hidden');
      shieldResumeBtn.classList.add('hidden');
    }
    topOverrideBtn.classList.toggle('hidden', !(role === 'host' && active));
  }

  function spawnReaction(emoji) {
    if (!emoji) return;
    while (reactionLayer.children.length >= MAX_CONCURRENT_REACTIONS) {
      reactionLayer.firstElementChild.remove();
    }
    const el = document.createElement('span');
    el.className = 'floating-emoji';
    el.textContent = emoji;
    const leftPct = 15 + Math.random() * 70;
    el.style.left = `${leftPct.toFixed(1)}%`;
    el.addEventListener('animationend', () => el.remove(), { once: true });
    reactionLayer.appendChild(el);
  }

  // -------------------------------------------------------------------------
  // Controls & Actions
  // -------------------------------------------------------------------------
  function sendControl(type, movieTime = actualMovieTime()) {
    if (!socket || phase === 'ENDED') return;
    const clamped = Math.max(0, durationSec > 0 ? Math.min(movieTime, durationSec) : movieTime);
    const eventId = makeEventId();
    socket.emit('JAM_CONTROL', {
      type,
      movieTime: +clamped.toFixed(3),
      clientVersion: roomVersion,
      eventId,
    });
  }

  function togglePlayPause() {
    if (phase === 'LOBBY') return;
    if (phase === 'PLAYING') {
      sendControl('PAUSE', actualMovieTime());
    } else {
      sendControl('PLAY', actualMovieTime());
    }
  }

  function seekRelative(deltaSec) {
    if (phase === 'LOBBY') return;
    const target = actualMovieTime() + deltaSec;
    sendControl('SEEK', target);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (playerShell.requestFullscreen) {
      playerShell.requestFullscreen().catch(() => {});
    }
  }

  function toggleMute() {
    video.muted = !video.muted;
    muteIcon.textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
  }

  async function copyGuestLink() {
    if (!guestUrl) return;
    try {
      await navigator.clipboard.writeText(guestUrl);
      showToast('Guest link copied to clipboard');
    } catch {
      window.prompt('Copy this Guest link:', guestUrl);
    }
  }

  async function killJam() {
    if (role !== 'host') return;
    if (!window.confirm('End this watch party and delete temporary chunks?')) return;
    try {
      await fetch('/api/host/kill', { method: 'POST' });
    } catch {
      // Server may shut down before response completes
    }
    showMessage('Watch party ended', 'Temporary files have been deleted and FFmpeg stopped.');
  }

  function overridePause() {
    if (role !== 'host' || !socket) return;
    clearTapToResume();
    updateShieldUI(false, '');
    socket.emit('HOST_OVERRIDE_PAUSE');
    showToast('Override enabled — resuming playback');
  }

  shieldResumeBtn.addEventListener('click', () => {
    clearTapToResume();
    runProgrammatic(async () => {
      await safePlay('tap_to_resume', { forceSnap: true });
    });
  });

  // Event listeners
  playPauseBtn.addEventListener('click', togglePlayPause);
  video.addEventListener('click', () => {
    if (phase !== 'LOBBY') togglePlayPause();
  });
  rewBtn.addEventListener('click', () => seekRelative(-10));
  fwdBtn.addEventListener('click', () => seekRelative(10));
  muteBtn.addEventListener('click', toggleMute);
  volumeSlider.addEventListener('input', () => {
    video.volume = parseFloat(volumeSlider.value);
    video.muted = video.volume === 0;
    muteIcon.textContent = video.muted ? '🔇' : '🔊';
  });
  fsBtn.addEventListener('click', toggleFullscreen);

  startJamBtn.addEventListener('click', () => {
    if (socket) socket.emit('START_JAM');
  });
  lobbyCopyLinkBtn.addEventListener('click', copyGuestLink);
  topCopyBtn.addEventListener('click', copyGuestLink);
  lobbyKillBtn.addEventListener('click', killJam);
  topKillBtn.addEventListener('click', killJam);
  topOverrideBtn.addEventListener('click', overridePause);
  shieldOverrideBtn.addEventListener('click', overridePause);

  cushionButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!socket || phase !== 'LOBBY') return;
      const targetSec = Number(btn.dataset.target);
      socket.emit('SET_BUFFER_TARGET', { targetSec });
    });
  });

  reactionButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!socket) return;
      const emoji = btn.dataset.emoji;
      socket.emit('REACTION', { emoji, eventId: makeEventId() });
    });
  });

  // Seekbar interaction
  function seekPctFromPointer(e) {
    const rect = seekContainer.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  }

  seekContainer.addEventListener('mousemove', (e) => {
    const pct = seekPctFromPointer(e);
    seekTooltip.classList.remove('hidden');
    seekTooltip.style.left = `${(pct * 100).toFixed(2)}%`;
    seekTooltip.textContent = formatTime(pct * durationSec);
    if (isDraggingSeek) {
      seekProgress.style.width = `${(pct * 100).toFixed(2)}%`;
      seekThumb.style.left = `${(pct * 100).toFixed(2)}%`;
    }
  });

  seekContainer.addEventListener('mouseleave', () => {
    seekTooltip.classList.add('hidden');
  });

  seekContainer.addEventListener('mousedown', (e) => {
    if (phase === 'LOBBY') return;
    isDraggingSeek = true;
    const pct = seekPctFromPointer(e);
    seekProgress.style.width = `${(pct * 100).toFixed(2)}%`;
    seekThumb.style.left = `${(pct * 100).toFixed(2)}%`;
  });

  window.addEventListener('mouseup', (e) => {
    if (!isDraggingSeek) return;
    isDraggingSeek = false;
    const pct = seekPctFromPointer(e);
    sendControl('SEEK', pct * durationSec);
  });

  // Keyboard shortcuts (ignore when typing inside inputs)
  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      seekRelative(-10);
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      seekRelative(10);
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      toggleMute();
    }
  });

  // Native video events (echo-guarded)
  video.addEventListener('timeupdate', () => {
    updateTimelineUI();
    updateBufferPill();
  });
  video.addEventListener('progress', () => {
    if (phase === 'LOBBY' && video.currentTime === 0) {
      snapToValidBuffer(false);
    }
    updateTimelineUI();
    updateBufferPill();
    if (phase === 'LOBBY') updateLobbyUI();
  });
  video.addEventListener('loadedmetadata', () => {
    snapToValidBuffer(false);
    updateTimelineUI();
    updateBufferPill();
  });
  video.addEventListener('waiting', () => {
    isVideoWaiting = true;
    reportBufferHealth();
  });
  video.addEventListener('playing', () => {
    isVideoWaiting = false;
    pendingPlayRetry = false;
    clearTapToResume();
    updateTimelineUI();
    reportBufferHealth();
  });
  video.addEventListener('canplay', () => {
    isVideoWaiting = false;
    if (pendingPlayRetry && phase === 'PLAYING') {
      runProgrammatic(async () => {
        await safePlay('canplay_retry', { forceSnap: true });
      });
    }
  });
  video.addEventListener('play', () => {
    if (isProgrammaticEvent() || phase === 'LOBBY' || phase === 'PLAYING' || phase === 'BUFFER_WAIT') return;
    sendControl('PLAY', actualMovieTime());
  });
  video.addEventListener('pause', () => {
    if (isProgrammaticEvent() || isVideoWaiting || video.ended || phase !== 'PLAYING') return;
    sendControl('PAUSE', actualMovieTime());
  });

  // -------------------------------------------------------------------------
  // NTP Clock Sync, Buffer Reporting, and Drift Engine
  // -------------------------------------------------------------------------
  function pingOnce() {
    return new Promise((resolve) => {
      const t0 = Date.now();
      socket.emit('SYNC_PING', { t0 }, (res) => {
        if (!res || !Number.isFinite(res.tServer)) return resolve(null);
        const now = Date.now();
        const rtt = Math.max(0, now - t0);
        resolve(res.tServer - (t0 + rtt / 2));
      });
    });
  }

  async function syncClock(samples = 1) {
    if (!socket || !socket.connected) return;
    const offsets = [];
    for (let i = 0; i < samples; i++) {
      const val = await pingOnce();
      if (val !== null) offsets.push(val);
    }
    if (offsets.length > 0) {
      offsets.sort((a, b) => a - b);
      clockOffsetMs = offsets[Math.floor(offsets.length / 2)];
    }
  }

  function reportBufferHealth() {
    updateBufferPill();
    if (phase === 'LOBBY') updateLobbyUI();
    if (!socket || !socket.connected) return;
    const aheadSec = getBufferAheadSec();
    socket.emit('BUFFER_HEALTH', {
      aheadSec: +aheadSec.toFixed(2),
      movieTime: +actualMovieTime().toFixed(3),
      readyState: video.readyState || 0,
      isWaiting: isVideoWaiting && phase === 'PLAYING',
    });
  }

  function runDriftCheck() {
    if (phase !== 'PLAYING' || video.paused || video.readyState < 2) {
      if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
      return;
    }

    const drift = expectedServerMovieTime() - actualMovieTime();
    const abs = Math.abs(drift);

    if (abs < 0.15) {
      if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
      return;
    }
    if (abs < 0.3) {
      video.playbackRate = 1.0;
      return;
    }
    if (abs <= 1.5) {
      video.preservesPitch = true;
      video.playbackRate = drift > 0 ? 1.05 : 0.95;
      return;
    }

    // Hard seek when drift > 1.5s
    const localTarget = expectedServerMovieTime() - baseOffsetSec;
    if (localTarget >= 0) {
      runProgrammatic(() => {
        try { video.currentTime = localTarget; } catch {}
        video.playbackRate = 1.0;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Socket.IO Connection
  // -------------------------------------------------------------------------
  function connectSocket() {
    socket = io({
      auth: { role: isHostView ? 'host' : 'guest' },
      reconnection: true,
      reconnectionDelay: 1000,
    });

    socket.on('connect', () => {
      syncClock(3);
      requestWakeLock();
    });

    socket.on('connect_error', (err) => {
      const msg = (err && err.message) || 'Connection rejected.';
      if (msg.toLowerCase().includes('full')) {
        showMessage('Room is full (2/2 viewers)', 'Only one Host and one Guest can join a PopcornJam session.');
      } else if (msg.toLowerCase().includes('unauthorized')) {
        showMessage('Access denied', 'Please reopen your invite link or enter the room PIN.');
      }
    });

    socket.on('ROOM_STATE', (snap) => {
      role = snap.role || role;
      roomId = snap.roomId || roomId;
      phase = snap.phase || 'LOBBY';
      durationSec = snap.durationSec || 0;
      streamGeneration = snap.streamGeneration || 1;
      baseOffsetSec = snap.baseOffsetSec || 0;
      anchorMovieTime = snap.expectedMovieTime || 0;
      anchorServerTime = snap.serverTime || Date.now();
      bufferTargetSec = snap.bufferTargetSec || 45;
      hostOverridePause = !!snap.hostOverridePause;
      roomVersion = snap.version || 0;
      lastSlots = snap.slots || lastSlots;

      lobbyMovieTitle.textContent = snap.fileName || 'PopcornJam Movie';
      topMovieName.textContent = snap.fileName || 'PopcornJam';
      lobbyModeBadge.textContent = snap.mode || 'DIRECT_COPY';
      applyRoleChrome();
      updateLobbyUI();
      updateTimelineUI();
      updateShieldUI(phase === 'BUFFER_WAIT', snap.bufferWaitBy ? 'Waiting for friend to buffer…' : '');
      showView('player');

      if (snap.playlistPath && snap.playlistPath !== currentLoadedPlaylist) {
        loadHlsStream(snap.playlistPath, anchorMovieTime, phase === 'PLAYING');
      } else if (phase === 'PLAYING') {
        runProgrammatic(async () => {
          const targetLocal = Math.max(0, anchorMovieTime - baseOffsetSec);
          if (Math.abs(actualMovieTime() - anchorMovieTime) > 1.2) {
            try { video.currentTime = targetLocal; } catch {}
          }
          await safePlay('room_state', { forceSnap: true });
        });
      }
      requestWakeLock();
    });

    socket.on('SLOTS_UPDATE', (data) => {
      if (data.slots) lastSlots = data.slots;
      if (data.bufferTargetSec) bufferTargetSec = data.bufferTargetSec;
      const prevPhase = phase;
      if (data.phase) phase = data.phase;
      hostOverridePause = !!data.hostOverridePause;
      if (prevPhase === 'BUFFER_WAIT' && phase !== 'BUFFER_WAIT') {
        updateShieldUI(false, '');
      }
      updateLobbyUI();
      applyRoleChrome();
      updateTimelineUI();
    });

    socket.on('JAM_STATE_UPDATE', (evt) => {
      if (!evt || markProcessed(evt.eventId)) return;
      phase = evt.phase || phase;
      anchorMovieTime = Number.isFinite(evt.movieTime) ? evt.movieTime : anchorMovieTime;
      anchorServerTime = evt.serverTime || Date.now();
      roomVersion = evt.version || roomVersion;

      const actorLabel = evt.actorRole === role ? 'You' : 'Friend';
      const timeLabel = formatTime(anchorMovieTime);

      updateLobbyUI();
      updateShieldUI(false, '');

      runProgrammatic(async () => {
        const localTarget = Math.max(0, anchorMovieTime - baseOffsetSec);
        if (evt.type === 'PLAY') {
          if (Math.abs(actualMovieTime() - anchorMovieTime) > 1.0) {
            try { video.currentTime = localTarget; } catch {}
          }
          await safePlay('jam_play', { forceSnap: true });
          if (evt.isStart) {
            showToast(`${actorLabel} started the watch party!`);
            bumpActivity();
          } else {
            showToast(`${actorLabel} resumed at ${timeLabel}`);
          }
        } else if (evt.type === 'PAUSE') {
          video.pause();
          if (Math.abs(actualMovieTime() - anchorMovieTime) > 0.5) {
            try { video.currentTime = localTarget; } catch {}
          }
          showToast(`${actorLabel} paused at ${timeLabel}`);
        } else if (evt.type === 'SEEK') {
          try { video.currentTime = localTarget; } catch {}
          if (phase === 'PLAYING') {
            await safePlay('jam_seek', { forceSnap: false });
          }
          showToast(`${actorLabel} jumped to ${timeLabel}`);
        }
      });

      updateTimelineUI();
      requestWakeLock();
    });

    socket.on('STREAM_RESET', (evt) => {
      if (!evt) return;
      streamGeneration = evt.streamGeneration || streamGeneration;
      baseOffsetSec = evt.baseOffsetSec || 0;
      durationSec = evt.durationSec || durationSec;
      anchorMovieTime = evt.targetMovieTime !== undefined ? evt.targetMovieTime : baseOffsetSec;
      anchorServerTime = evt.serverTime || Date.now();
      phase = evt.phase || (evt.wasPlaying ? 'PLAYING' : 'PAUSED');
      roomVersion = evt.version || roomVersion;

      const actorLabel = evt.actorRole === role ? 'You' : 'Friend';
      showToast(`${actorLabel} jumped to ${formatTime(anchorMovieTime)} — loading…`);
      loadHlsStream(evt.playlistPath, anchorMovieTime, phase === 'PLAYING');
      updateTimelineUI();
    });

    socket.on('BUFFER_SHIELD', (evt) => {
      if (!evt) return;
      if (evt.active) {
        phase = 'BUFFER_WAIT';
        anchorMovieTime = Number.isFinite(evt.movieTime) ? evt.movieTime : anchorMovieTime;
        anchorServerTime = evt.serverTime || Date.now();
        runProgrammatic(() => video.pause());
        updateShieldUI(true, evt.reason || 'Waiting for friend to buffer…');
      } else {
        phase = evt.override || evt.reason !== 'Friend disconnected.' ? 'PLAYING' : 'PAUSED';
        anchorMovieTime = Number.isFinite(evt.movieTime) ? evt.movieTime : anchorMovieTime;
        anchorServerTime = evt.serverTime || Date.now();
        updateShieldUI(false, '');
        if (phase === 'PLAYING') {
          runProgrammatic(async () => {
            snapToValidBuffer(true);
            await safePlay(evt.override ? 'override_resume' : 'shield_clear', { forceSnap: true });
          });
          showToast(evt.override ? 'Host resumed playback' : 'Friend recovered — resuming!');
        } else if (evt.reason) {
          showToast(evt.reason);
        }
      }
      updateTimelineUI();
      updateBufferPill();
    });

    socket.on('REACTION', (evt) => {
      if (!evt || markProcessed(evt.eventId)) return;
      spawnReaction(evt.emoji);
    });

    socket.on('ROOM_NOTICE', (evt) => {
      if (evt && evt.message) showToast(evt.message, 3200);
    });

    socket.on('ROOM_ERROR', (evt) => {
      showMessage('Unable to join', (evt && evt.message) || 'Room access error.');
    });

    socket.on('JAM_ENDED', (evt) => {
      phase = 'ENDED';
      if (hls) {
        try { hls.destroy(); } catch {}
        hls = null;
      }
      video.pause();
      showMessage('Watch party ended', (evt && evt.reason) || 'Host ended the session.');
    });

    if (!intervalsStarted) {
      intervalsStarted = true;
      setInterval(() => {
        if (phase === 'PLAYING' || phase === 'BUFFER_WAIT' || phase === 'LOBBY') {
          updateTimelineUI();
          updateBufferPill();
        }
      }, 500);
      setInterval(reportBufferHealth, BUFFER_REPORT_MS);
      setInterval(runDriftCheck, DRIFT_CHECK_MS);
      setInterval(() => syncClock(1), NTP_INTERVAL_MS);
    }
  }

  // -------------------------------------------------------------------------
  // Bootstrap Session
  // -------------------------------------------------------------------------
  async function init() {
    try {
      const res = await fetch(`/api/session?view=${isHostView ? 'host' : 'guest'}`);
      const data = await res.json();

      if (res.status === 403 && data.roomFull) {
        showMessage('Room is full (2/2 viewers)', data.error || 'This watch party already has a Host and Guest.');
        return;
      }

      if (data.pinRequired) {
        roomId = data.roomId || roomId;
        showView('pin');
        pinInput.focus();
        return;
      }

      if (!data.authenticated) {
        showMessage('Access denied', data.error || 'Open the Host or Guest URL printed in the terminal.');
        return;
      }

      role = data.role || role;
      roomId = data.roomId || roomId;
      guestUrl = data.guestUrl || '';
      connectSocket();
    } catch (err) {
      showMessage('Connection error', 'Could not reach PopcornJam server. Check that it is still running.');
    }
  }

  pinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    pinError.classList.add('hidden');
    const pin = pinInput.value.trim();
    if (!/^\d{4}$/.test(pin)) {
      pinError.textContent = 'Please enter a 4-digit PIN.';
      pinError.classList.remove('hidden');
      return;
    }

    try {
      const res = await fetch('/api/auth/pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, pin }),
      });
      const data = await res.json();
      if (!res.ok) {
        pinError.textContent = data.error || 'Incorrect PIN.';
        pinError.classList.remove('hidden');
        pinInput.select();
        return;
      }
      connectSocket();
    } catch {
      pinError.textContent = 'Network error. Please try again.';
      pinError.classList.remove('hidden');
    }
  });

  init();
})();
