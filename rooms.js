'use strict';

const ALLOWED_EMOJIS = new Set(['🍿', '❤️', '😂', '😮', '👏', '🔥']);
const ALLOWED_BUFFER_TARGETS = new Set([45, 180, 300]);
const CONTROL_DEBOUNCE_MS = 250;
const REACTION_WINDOW_MS = 1000;
const REACTION_MAX_PER_WINDOW = 4;
const SHIELD_RESUME_BUFFER_SEC = 6;
const SHIELD_STALL_DEBOUNCE_MS = 2500;
const SHIELD_SUPPRESS_AFTER_TRANSITION_MS = 3500;
const SEEK_RESTART_MARGIN_SEC = 2;

class RoomManager {
  constructor(roomId, mediaManager) {
    this.roomId = roomId;
    this.media = mediaManager;
    this.io = null;

    this.state = {
      roomId,
      phase: 'LOBBY', // 'LOBBY' | 'PLAYING' | 'PAUSED' | 'BUFFER_WAIT' | 'ENDED'
      streamGeneration: 0, // Lazy start: 0 until Guest joins or playback starts
      baseOffsetSec: 0,
      anchorMovieTime: 0,
      anchorServerTime: Date.now(),
      version: 0,
      bufferWaitBy: null, // 'guest' | 'host' | null
      bufferTargetSec: 45,
      hostOverridePause: false,
      slots: {
        host: null, // { socketId, token, connected, bufferAheadSec, isWaiting, readyState, lastMovieTime }
        guest: null,
      },
      lastControlAt: 0,
    };

    // Map socket.id -> array of reaction timestamps for rate limiting
    this.reactionLog = new Map();
    this.isSeeking = false;
    this.isEnsuringStream = false;
    this.guestStallSince = null;
    this.shieldSuppressUntil = 0;
  }

  suppressShield(ms = SHIELD_SUPPRESS_AFTER_TRANSITION_MS) {
    this.shieldSuppressUntil = Math.max(this.shieldSuppressUntil, Date.now() + ms);
    this.guestStallSince = null;
  }

  /**
   * Ensure FFmpeg is running with segments available for targetSec.
   * Restarts FFmpeg at targetSec if no stream exists yet or if the target
   * segment has already been evicted from playlist.m3u8.
   */
  async ensureStreamForTime(targetSec, { actorRole = 'server', reason = 'ensure', wasPlaying = false, eventId = null } = {}) {
    if (this.isEnsuringStream || this.isSeeking) return false;
    const clampedTarget = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0);
    const windowRange = this.media.getCurrentWindowRange(this.state.streamGeneration);
    const needsRestart =
      this.state.streamGeneration === 0 ||
      !windowRange ||
      clampedTarget < windowRange.firstAvailableSec;

    if (!needsRestart) {
      return false;
    }

    this.isEnsuringStream = true;
    try {
      const reasonMsg = this.state.streamGeneration === 0
        ? 'lazy start'
        : `evicted segment (target=${clampedTarget.toFixed(1)}s < firstAvailable=${windowRange ? windowRange.firstAvailableSec.toFixed(1) : 'none'}s)`;
      console.log(`[room] Restarting stream for ${reason}: ${reasonMsg}`);

      const streamInfo = await this.media.startStream(clampedTarget);
      this.state.streamGeneration = streamInfo.streamGeneration;
      this.state.baseOffsetSec = streamInfo.baseOffsetSec;
      this.state.anchorMovieTime = streamInfo.baseOffsetSec;
      this.state.anchorServerTime = Date.now();
      this.state.version += 1;
      this.suppressShield();

      if (this.io) {
        this.io.emit('STREAM_RESET', {
          streamGeneration: streamInfo.streamGeneration,
          playlistPath: streamInfo.playlistPath,
          baseOffsetSec: streamInfo.baseOffsetSec,
          targetMovieTime: streamInfo.baseOffsetSec,
          durationSec: streamInfo.durationSec,
          mode: streamInfo.mode,
          wasPlaying,
          phase: this.state.phase,
          actorRole,
          eventId: eventId || `reset-${this.state.version}-${Date.now()}`,
          version: this.state.version,
          serverTime: Date.now(),
          reason,
        });
      }
      return true;
    } catch (err) {
      console.error(`[room] ensureStreamForTime(${reason}) failed:`, err.message);
      if (this.io) {
        this.io.emit('ROOM_NOTICE', {
          message: `Failed to start stream: ${err.message}`,
          isError: true,
        });
      }
      return false;
    } finally {
      this.isEnsuringStream = false;
    }
  }

  attachIO(io) {
    this.io = io;
  }

  syncStreamInfo(info) {
    this.state.streamGeneration = info.streamGeneration;
    this.state.baseOffsetSec = info.baseOffsetSec;
    this.state.anchorMovieTime = info.targetMovieTime !== undefined ? info.targetMovieTime : info.baseOffsetSec;
    this.state.anchorServerTime = Date.now();
  }

  getExpectedMovieTime() {
    const duration = this.media.mediaInfo.durationSec || 0;
    let t = this.state.anchorMovieTime;
    if (this.state.phase === 'PLAYING') {
      const elapsed = Math.max(0, (Date.now() - this.state.anchorServerTime) / 1000);
      t += elapsed;
    }
    if (duration > 0) {
      t = Math.min(t, duration);
    }
    return Math.max(0, +t.toFixed(3));
  }

  getPublicSlots() {
    const host = this.state.slots.host;
    const guest = this.state.slots.guest;
    return {
      host: host
        ? {
            connected: !!host.connected,
            bufferAheadSec: +(host.bufferAheadSec || 0).toFixed(1),
            isWaiting: !!host.isWaiting,
          }
        : null,
      guest: guest
        ? {
            connected: !!guest.connected,
            bufferAheadSec: +(guest.bufferAheadSec || 0).toFixed(1),
            isWaiting: !!guest.isWaiting,
          }
        : null,
    };
  }

  buildRoomSnapshot(role) {
    const summary = this.media.getSummary();
    return {
      roomId: this.state.roomId,
      role: role || null,
      phase: this.state.phase,
      expectedMovieTime: this.getExpectedMovieTime(),
      streamGeneration: this.state.streamGeneration,
      baseOffsetSec: this.state.baseOffsetSec,
      playlistPath:
        this.state.streamGeneration > 0
          ? this.media.getPlaylistPath(this.state.streamGeneration)
          : null,
      durationSec: summary.durationSec,
      fileName: summary.fileName,
      bitRateMbps: summary.bitRateMbps,
      video: summary.video,
      audio: summary.audio,
      mode: summary.mode,
      bufferTargetSec: this.state.bufferTargetSec,
      bufferWaitBy: this.state.bufferWaitBy,
      hostOverridePause: this.state.hostOverridePause,
      version: this.state.version,
      serverTime: Date.now(),
      slots: this.getPublicSlots(),
    };
  }

  emitRoomStateToAll() {
    if (!this.io) return;
    const hostSlot = this.state.slots.host;
    const guestSlot = this.state.slots.guest;
    if (hostSlot && hostSlot.connected && hostSlot.socketId) {
      this.io.to(hostSlot.socketId).emit('ROOM_STATE', this.buildRoomSnapshot('host'));
    }
    if (guestSlot && guestSlot.connected && guestSlot.socketId) {
      this.io.to(guestSlot.socketId).emit('ROOM_STATE', this.buildRoomSnapshot('guest'));
    }
  }

  emitSlotsUpdate() {
    if (!this.io) return;
    this.io.emit('SLOTS_UPDATE', {
      slots: this.getPublicSlots(),
      bufferTargetSec: this.state.bufferTargetSec,
      phase: this.state.phase,
      bufferWaitBy: this.state.bufferWaitBy,
      hostOverridePause: this.state.hostOverridePause,
      serverTime: Date.now(),
    });
  }

  /**
   * Check whether a Guest slot can be claimed/reclaimed by the given token.
   */
  canClaimGuestSlot(token) {
    const slot = this.state.slots.guest;
    if (!slot) return true;
    if (!slot.connected) return true;
    if (token && slot.token === token) return true;
    return false;
  }

  handleConnection(socket) {
    const { role, slotToken } = socket.data || {};
    if (role !== 'host' && role !== 'guest') {
      socket.emit('ROOM_ERROR', { message: 'Unauthorized connection.' });
      socket.disconnect(true);
      return;
    }

    if (this.state.phase === 'ENDED') {
      socket.emit('JAM_ENDED', { reason: 'This watch party has ended.' });
      socket.disconnect(true);
      return;
    }

    const existing = this.state.slots[role];
    if (existing && existing.connected && existing.socketId && existing.socketId !== socket.id) {
      if (role === 'guest' && existing.token !== slotToken) {
        socket.emit('ROOM_ERROR', { message: 'Room is full (2/2 viewers).' });
        socket.disconnect(true);
        return;
      }
      // Same user refreshing/reclaiming their slot — disconnect stale socket
      const oldSocket = this.io && this.io.sockets.sockets.get(existing.socketId);
      if (oldSocket) {
        oldSocket.data.replacedByReconnect = true;
        oldSocket.disconnect(true);
      }
    }

    this.state.slots[role] = {
      socketId: socket.id,
      token: slotToken || (existing && existing.token) || null,
      connected: true,
      bufferAheadSec: existing ? existing.bufferAheadSec || 0 : 0,
      isWaiting: false,
      lastMovieTime: this.getExpectedMovieTime(),
    };

    console.log(`[room] ${role} connected (socket=${socket.id})`);

    // Send canonical snapshot to the joining socket and notify peer
    socket.emit('ROOM_STATE', this.buildRoomSnapshot(role));
    this.emitSlotsUpdate();

    // Lazy-start FFmpeg only when the Guest connects so early segments aren't evicted while waiting in Lobby
    if (role === 'guest' && this.state.streamGeneration === 0) {
      this.ensureStreamForTime(this.state.anchorMovieTime, {
        actorRole: 'guest',
        reason: 'guest_joined',
        wasPlaying: this.state.phase === 'PLAYING',
      });
    }

    // 1. NTP-style clock sync
    socket.on('SYNC_PING', (payload, ack) => {
      if (typeof ack === 'function') {
        ack({
          t0: payload && Number.isFinite(payload.t0) ? payload.t0 : Date.now(),
          tServer: Date.now(),
        });
      }
    });

    // 2. Lobby Deep Buffer toggle
    socket.on('SET_BUFFER_TARGET', (payload) => {
      if (this.state.phase !== 'LOBBY') return;
      const target = Number(payload && payload.targetSec);
      if (!ALLOWED_BUFFER_TARGETS.has(target)) return;
      this.state.bufferTargetSec = target;
      console.log(`[room] Buffer target updated to ${target}s by ${role}`);
      this.emitSlotsUpdate();
    });

    // 3. Start Watch Party
    socket.on('START_JAM', async () => {
      if (this.state.phase !== 'LOBBY') return;

      const guest = this.state.slots.guest;
      const guestReady = guest && guest.bufferAheadSec >= this.state.bufferTargetSec - 1;
      const isHostForce = role === 'host';

      if (!guestReady && !isHostForce) {
        socket.emit('ROOM_NOTICE', {
          message: `Still buffering (${Math.floor((guest && guest.bufferAheadSec) || 0)}s / ${this.state.bufferTargetSec}s).`,
        });
        return;
      }

      this.state.phase = 'PLAYING';
      this.state.bufferWaitBy = null;
      this.state.hostOverridePause = false;
      this.state.anchorMovieTime = 0;
      this.state.anchorServerTime = Date.now();
      this.state.version += 1;
      this.suppressShield();

      console.log(`[room] JAM started by ${role} (guestReady=${!!guestReady}, force=${isHostForce && !guestReady})`);

      const restarted = await this.ensureStreamForTime(0, {
        actorRole: role,
        reason: 'start_jam',
        wasPlaying: true,
        eventId: `start-${this.state.version}-${Date.now()}`,
      });
      if (restarted) {
        this.emitSlotsUpdate();
        return;
      }

      this.io.emit('JAM_STATE_UPDATE', {
        type: 'PLAY',
        movieTime: this.state.anchorMovieTime,
        phase: this.state.phase,
        version: this.state.version,
        eventId: `start-${this.state.version}-${Date.now()}`,
        actorRole: role,
        serverTime: Date.now(),
        isStart: true,
      });
      this.emitSlotsUpdate();
    });

    // 4. Democratic JAM Control (PLAY / PAUSE / SEEK)
    socket.on('JAM_CONTROL', async (payload) => {
      if (this.state.phase === 'ENDED') return;
      if (!payload || typeof payload !== 'object') return;

      const type = String(payload.type || '').toUpperCase();
      if (!['PLAY', 'PAUSE', 'SEEK'].includes(type)) return;

      const now = Date.now();
      // Debounce rapid conflicting toggles (SEEK is always immediate)
      if (type !== 'SEEK' && now - this.state.lastControlAt < CONTROL_DEBOUNCE_MS) {
        return;
      }
      this.state.lastControlAt = now;

      const duration = this.media.mediaInfo.durationSec || 0;
      let movieTime = Number.isFinite(payload.movieTime)
        ? payload.movieTime
        : this.getExpectedMovieTime();
      movieTime = Math.max(0, duration > 0 ? Math.min(movieTime, duration) : movieTime);

      const eventId = typeof payload.eventId === 'string' && payload.eventId.length <= 64
        ? payload.eventId
        : `evt-${now}-${Math.random().toString(36).slice(2, 8)}`;

      if (type === 'PLAY') {
        if (this.state.phase === 'LOBBY') {
          // Treat PLAY during lobby as no-op unless started via START_JAM
          return;
        }
        this.state.phase = 'PLAYING';
        this.state.bufferWaitBy = null;
        this.state.anchorMovieTime = movieTime;
        this.state.anchorServerTime = now;
        this.state.version += 1;
        this.suppressShield();

        const restarted = await this.ensureStreamForTime(movieTime, {
          actorRole: role,
          reason: 'resume_play',
          wasPlaying: true,
          eventId,
        });
        if (restarted) {
          this.emitSlotsUpdate();
          return;
        }

        this.io.emit('JAM_STATE_UPDATE', {
          type: 'PLAY',
          movieTime: +movieTime.toFixed(3),
          phase: this.state.phase,
          version: this.state.version,
          eventId,
          actorRole: role,
          serverTime: now,
        });
        this.emitSlotsUpdate();
        return;
      }

      if (type === 'PAUSE') {
        if (this.state.phase === 'LOBBY') return;
        this.state.phase = 'PAUSED';
        this.state.bufferWaitBy = null;
        this.state.anchorMovieTime = movieTime;
        this.state.anchorServerTime = now;
        this.state.version += 1;

        this.io.emit('JAM_STATE_UPDATE', {
          type: 'PAUSE',
          movieTime: +movieTime.toFixed(3),
          phase: this.state.phase,
          version: this.state.version,
          eventId,
          actorRole: role,
          serverTime: now,
        });
        this.emitSlotsUpdate();
        return;
      }

      if (type === 'SEEK') {
        await this.handleSeek(movieTime, role, eventId, !!payload.forceRestart);
      }
    });

    // 5. Buffer Health & Smart Auto-Pause Shield (with 2.5s stall debounce + transition suppression)
    socket.on('BUFFER_HEALTH', (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const slot = this.state.slots[role];
      if (!slot || slot.socketId !== socket.id) return;

      const aheadSec = Number.isFinite(payload.aheadSec) ? Math.max(0, payload.aheadSec) : 0;
      const isWaiting = !!payload.isWaiting;
      const readyState = Number.isFinite(payload.readyState) ? payload.readyState : 0;
      const movieTime = Number.isFinite(payload.movieTime) ? Math.max(0, payload.movieTime) : 0;

      slot.bufferAheadSec = aheadSec;
      slot.isWaiting = isWaiting;
      slot.readyState = readyState;
      slot.lastMovieTime = movieTime;

      // Smart Auto-Pause Shield (Guest-triggered during active playback)
      if (role === 'guest') {
        const now = Date.now();
        const isSuppressed = now < this.shieldSuppressUntil;
        const genuinelyStalled = isWaiting || aheadSec < 1.5 || readyState < 3;

        if (this.state.phase === 'PLAYING') {
          if (this.state.hostOverridePause || isSuppressed) {
            this.guestStallSince = null;
            if (aheadSec >= SHIELD_RESUME_BUFFER_SEC && (!isWaiting || readyState >= 3)) {
              this.state.hostOverridePause = false;
            }
          } else if (genuinelyStalled) {
            if (!this.guestStallSince) {
              this.guestStallSince = now;
            } else if (now - this.guestStallSince >= SHIELD_STALL_DEBOUNCE_MS) {
              this.guestStallSince = null;
              this.state.phase = 'BUFFER_WAIT';
              this.state.bufferWaitBy = 'guest';
              this.state.anchorMovieTime = this.getExpectedMovieTime();
              this.state.anchorServerTime = now;
              this.state.version += 1;

              console.log(
                `[room] Smart Auto-Pause Shield ACTIVE (guest ct=${movieTime.toFixed(1)}s, readyState=${readyState}, isWaiting=${isWaiting}, ahead=${aheadSec.toFixed(1)}s)`
              );
              this.io.emit('BUFFER_SHIELD', {
                active: true,
                by: 'guest',
                reason: 'Waiting for friend to buffer…',
                movieTime: this.state.anchorMovieTime,
                version: this.state.version,
                serverTime: now,
              });
            }
          } else {
            this.guestStallSince = null;
          }
        } else if (
          this.state.phase === 'BUFFER_WAIT' &&
          this.state.bufferWaitBy === 'guest' &&
          aheadSec >= SHIELD_RESUME_BUFFER_SEC &&
          (!isWaiting || readyState >= 3)
        ) {
          this.guestStallSince = null;
          this.state.hostOverridePause = false;
          this.state.phase = 'PLAYING';
          this.state.bufferWaitBy = null;
          this.state.anchorServerTime = now;
          this.state.version += 1;

          console.log(
            `[room] Smart Auto-Pause Shield CLEARED (guest ct=${movieTime.toFixed(1)}s, readyState=${readyState}, isWaiting=${isWaiting}, ahead=${aheadSec.toFixed(1)}s)`
          );
          this.io.emit('BUFFER_SHIELD', {
            active: false,
            by: null,
            reason: '',
            movieTime: this.state.anchorMovieTime,
            version: this.state.version,
            serverTime: now,
          });
        } else {
          this.guestStallSince = null;
        }
      }

      this.emitSlotsUpdate();
    });

    // 6. Host Override Pause Shield
    socket.on('HOST_OVERRIDE_PAUSE', () => {
      if (role !== 'host') return;
      this.overridePauseShield();
    });

    // 7. Reactions (whitelisted + rate-limited)
    socket.on('REACTION', (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const emoji = String(payload.emoji || '');
      if (!ALLOWED_EMOJIS.has(emoji)) return;

      const now = Date.now();
      const history = (this.reactionLog.get(socket.id) || []).filter(
        (ts) => now - ts < REACTION_WINDOW_MS
      );
      if (history.length >= REACTION_MAX_PER_WINDOW) {
        return;
      }
      history.push(now);
      this.reactionLog.set(socket.id, history);

      const eventId = typeof payload.eventId === 'string' && payload.eventId.length <= 64
        ? payload.eventId
        : `rx-${now}-${Math.random().toString(36).slice(2, 6)}`;

      this.io.emit('REACTION', {
        emoji,
        eventId,
        actorRole: role,
        serverTime: now,
      });
    });

    // 8. Disconnect handling
    socket.on('disconnect', () => {
      this.reactionLog.delete(socket.id);
      if (socket.data.replacedByReconnect) {
        return;
      }
      const current = this.state.slots[role];
      if (current && current.socketId === socket.id) {
        current.connected = false;
        current.isWaiting = false;
        console.log(`[room] ${role} disconnected`);

        // If guest disconnects while in BUFFER_WAIT, clear shield wait so host isn't stuck
        if (role === 'guest' && this.state.phase === 'BUFFER_WAIT') {
          this.state.phase = 'PAUSED';
          this.state.bufferWaitBy = null;
          this.state.anchorServerTime = Date.now();
          this.state.version += 1;
          this.io.emit('BUFFER_SHIELD', {
            active: false,
            by: null,
            reason: 'Friend disconnected.',
            movieTime: this.state.anchorMovieTime,
            version: this.state.version,
            serverTime: Date.now(),
          });
        }

        this.emitSlotsUpdate();
      }
    });
  }

  overridePauseShield() {
    const prevPhase = this.state.phase;
    const prevWaitBy = this.state.bufferWaitBy;
    this.state.hostOverridePause = true;
    this.suppressShield();

    if (prevPhase === 'BUFFER_WAIT') {
      this.state.phase = 'PLAYING';
      this.state.bufferWaitBy = null;
      this.state.anchorServerTime = Date.now();
      this.state.version += 1;
      console.log(`[room] Host overrode BUFFER_WAIT (was waiting on ${prevWaitBy || 'unknown'}) -> PLAYING v${this.state.version}`);
    } else if (prevPhase === 'PAUSED' || prevPhase === 'PLAYING') {
      console.log(
        `[room] HOST_OVERRIDE_PAUSE mismatch: phase=${prevPhase}, bufferWaitBy=${prevWaitBy || 'none'}; forcing shield clear & PLAYING`
      );
      this.state.phase = 'PLAYING';
      this.state.bufferWaitBy = null;
      this.state.anchorServerTime = Date.now();
      this.state.version += 1;
    } else {
      console.warn(
        `[room] HOST_OVERRIDE_PAUSE ignored due to phase=${prevPhase}`
      );
      return { ok: false, phase: prevPhase, hostOverridePause: true };
    }

    if (this.io) {
      this.io.emit('BUFFER_SHIELD', {
        active: false,
        by: null,
        reason: 'Host overrode buffer pause.',
        override: true,
        movieTime: this.state.anchorMovieTime,
        version: this.state.version,
        serverTime: Date.now(),
      });
    }
    this.emitSlotsUpdate();
    return { ok: true, phase: this.state.phase, hostOverridePause: true };
  }

  async handleSeek(requestedSec, actorRole, eventId, forceRestart = false) {
    if (this.isSeeking) return;

    const wasPlaying = this.state.phase === 'PLAYING' || this.state.phase === 'BUFFER_WAIT';
    const windowRange = this.media.getCurrentWindowRange();
    const isInsideWindow =
      !forceRestart &&
      windowRange &&
      requestedSec >= windowRange.startSec + SEEK_RESTART_MARGIN_SEC &&
      requestedSec <= windowRange.endSec - (windowRange.eof ? 0 : SEEK_RESTART_MARGIN_SEC);

    if (isInsideWindow) {
      // Fast in-window seek without restarting FFmpeg
      this.state.anchorMovieTime = requestedSec;
      this.state.anchorServerTime = Date.now();
      this.state.version += 1;
      this.suppressShield();

      if (this.io) {
        this.io.emit('JAM_STATE_UPDATE', {
          type: 'SEEK',
          movieTime: +requestedSec.toFixed(3),
          phase: this.state.phase,
          version: this.state.version,
          eventId,
          actorRole,
          serverTime: Date.now(),
          inWindow: true,
        });
      }
      return;
    }

    // Outside current rolling window — restart FFmpeg at target keyframe
    this.isSeeking = true;
    try {
      const streamInfo = await this.media.startStream(requestedSec);
      this.state.streamGeneration = streamInfo.streamGeneration;
      this.state.baseOffsetSec = streamInfo.baseOffsetSec;
      this.state.anchorMovieTime = streamInfo.baseOffsetSec;
      this.state.anchorServerTime = Date.now();
      if (this.state.phase === 'BUFFER_WAIT') {
        this.state.phase = 'PLAYING';
        this.state.bufferWaitBy = null;
      }
      this.state.version += 1;
      this.suppressShield();

      if (this.io) {
        this.io.emit('STREAM_RESET', {
          streamGeneration: streamInfo.streamGeneration,
          playlistPath: streamInfo.playlistPath,
          baseOffsetSec: streamInfo.baseOffsetSec,
          targetMovieTime: streamInfo.baseOffsetSec,
          durationSec: streamInfo.durationSec,
          mode: streamInfo.mode,
          wasPlaying,
          phase: this.state.phase,
          actorRole,
          eventId,
          version: this.state.version,
          serverTime: Date.now(),
        });
      }
    } catch (err) {
      console.error('[room] Seek failed:', err.message);
      if (this.io) {
        this.io.emit('ROOM_NOTICE', {
          message: `Seek failed: ${err.message}`,
          isError: true,
        });
      }
    } finally {
      this.isSeeking = false;
    }
  }

  endJam(reason = 'Host ended the watch party.') {
    this.state.phase = 'ENDED';
    this.state.version += 1;
    if (this.io) {
      this.io.emit('JAM_ENDED', { reason });
      this.io.disconnectSockets(true);
    }
  }
}

module.exports = {
  RoomManager,
  ALLOWED_EMOJIS,
};
