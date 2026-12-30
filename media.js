'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const TEMP_ROOT = path.join(__dirname, 'temp');
const SEGMENT_DURATION_SEC = 4;

/**
 * Run a CLI binary quietly and return stdout+stderr, or null on failure.
 */
function probeBinary(cmd, args, timeoutMs = 8000) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, output: out || '' };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`;
    return { ok: false, output: combined, error: err };
  }
}

/**
 * Check system ffmpeg/ffprobe binaries and capabilities once at startup.
 */
function checkCapabilities() {
  const ffmpegCheck = probeBinary('ffmpeg', ['-version']);
  if (!ffmpegCheck.ok) {
    throw new Error('ffmpeg not found in PATH. Install FFmpeg and ensure "ffmpeg" is accessible.');
  }

  const ffprobeCheck = probeBinary('ffprobe', ['-version']);
  if (!ffprobeCheck.ok) {
    throw new Error('ffprobe not found in PATH. Install FFmpeg and ensure "ffprobe" is accessible.');
  }

  const versionLine = (ffmpegCheck.output.split(/\r?\n/)[0] || '').trim();

  const encCheck = probeBinary('ffmpeg', ['-hide_banner', '-encoders']);
  const hasNvencEncoder = encCheck.ok && /\bh264_nvenc\b/.test(encCheck.output);

  const helpCheck = probeBinary('ffmpeg', ['-hide_banner', '-h', 'full'], 10000);
  const hasReadrate = helpCheck.output.includes('-readrate ') || helpCheck.output.includes('-readrate\t');
  const hasReadrateBurst = helpCheck.output.includes('-readrate_initial_burst');

  const hwCheck = probeBinary('ffmpeg', ['-hide_banner', '-hwaccels']);
  const hasCudaHwaccel = hwCheck.ok && /\bcuda\b/i.test(hwCheck.output);

  return {
    versionLine,
    hasNvencEncoder,
    hasCudaHwaccel,
    hasReadrate,
    hasReadrateBurst,
  };
}

/**
 * Gracefully test whether h264_nvenc (and optionally -hwaccel cuda) actually works
 * on the host GPU/driver right now.
 */
function testNvencRuntime(hasCudaHwaccel) {
  const baseTestArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'lavfi',
    '-i', 'color=c=black:s=256x144:d=0.2:r=24',
    '-c:v', 'h264_nvenc',
    '-preset', 'p4',
    '-pix_fmt', 'yuv420p',
    '-f', 'null',
    '-',
  ];

  const nvencTest = probeBinary('ffmpeg', baseTestArgs, 10000);
  if (!nvencTest.ok) {
    return {
      nvencWorks: false,
      cudaDecodeWorks: false,
      reason: (nvencTest.output || '').trim().split(/\r?\n/).slice(-2).join(' '),
    };
  }

  let cudaDecodeWorks = false;
  if (hasCudaHwaccel) {
    // Check that CUDA hwaccel initialization does not immediately fail.
    // On synthetic lavfi input there are no hardware-decoded frames, so we only
    // confirm CUDA hwaccel is accepted by the driver/runtime.
    const cudaTest = probeBinary(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-hwaccel', 'cuda',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x144:d=0.2:r=24',
        '-c:v', 'h264_nvenc',
        '-pix_fmt', 'yuv420p',
        '-f', 'null',
        '-',
      ],
      10000
    );
    cudaDecodeWorks = cudaTest.ok;
  }

  return { nvencWorks: true, cudaDecodeWorks, reason: '' };
}

/**
 * Inspect movie file metadata using ffprobe.
 */
function inspectMedia(moviePath) {
  if (!fs.existsSync(moviePath)) {
    throw new Error(`Movie file not found: ${moviePath}`);
  }

  const stat = fs.statSync(moviePath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${moviePath}`);
  }

  const res = probeBinary(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', moviePath],
    20000
  );

  if (!res.ok) {
    throw new Error(`ffprobe failed to inspect file: ${res.output.trim()}`);
  }

  let data;
  try {
    data = JSON.parse(res.output);
  } catch (err) {
    throw new Error(`Failed to parse ffprobe JSON output: ${err.message}`);
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  const format = data.format || {};

  const video =
    streams.find((s) => s.codec_type === 'video' && (!s.disposition || !s.disposition.attached_pic)) ||
    streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio') || null;

  if (!video) {
    throw new Error('No video stream found in the provided file.');
  }

  const durationSec = parseFloat(format.duration || video.duration || '0') || 0;
  const rawBitrate = parseInt(format.bit_rate || video.bit_rate || '0', 10) || 0;
  const bitRateMbps = rawBitrate > 0 ? +(rawBitrate / 1_000_000).toFixed(2) : 0;

  return {
    filePath: moviePath,
    fileName: path.basename(moviePath),
    sizeBytes: stat.size,
    durationSec,
    bitRateMbps,
    video: {
      codec: (video.codec_name || '').toLowerCase(),
      pixFmt: (video.pix_fmt || '').toLowerCase(),
      width: video.width || 0,
      height: video.height || 0,
    },
    audio: audio
      ? {
          codec: (audio.codec_name || '').toLowerCase(),
          channels: audio.channels || 0,
          bitRate: parseInt(audio.bit_rate || '0', 10) || 0,
        }
      : null,
  };
}

/**
 * Decide stream transcoding mode according to the Original Quality Lock matrix.
 */
function selectMode(mediaInfo, capabilities) {
  const vCodec = mediaInfo.video.codec;
  const pixFmt = mediaInfo.video.pixFmt;
  const aCodec = mediaInfo.audio ? mediaInfo.audio.codec : null;

  const isVideoChromeSafe = vCodec === 'h264' && pixFmt === 'yuv420p';
  const isAudioDirectSafe = !aCodec || aCodec === 'aac' || aCodec === 'mp3';

  if (isVideoChromeSafe && isAudioDirectSafe) {
    return {
      mode: 'DIRECT_COPY',
      useCudaHwaccel: false,
      fallbackEncoder: null,
      maxrateM: null,
      warning: null,
    };
  }

  if (isVideoChromeSafe && !isAudioDirectSafe) {
    return {
      mode: 'AUDIO_REMUX',
      useCudaHwaccel: false,
      fallbackEncoder: null,
      maxrateM: null,
      warning: null,
    };
  }

  // Video needs transcoding (e.g., HEVC, 10-bit, AV1)
  const capNum = Math.min(Math.max(Math.round(mediaInfo.bitRateMbps || 6), 4), 16);
  const maxrateM = `${capNum}M`;
  const bufsizeM = `${capNum * 2}M`;

  if (capabilities.hasNvencEncoder) {
    const nvTest = testNvencRuntime(capabilities.hasCudaHwaccel);
    if (nvTest.nvencWorks) {
      return {
        mode: 'NVENC_COMPAT',
        useCudaHwaccel: nvTest.cudaDecodeWorks,
        fallbackEncoder: 'libx264',
        maxrateM,
        bufsizeM,
        warning: null,
      };
    }

    return {
      mode: 'X264_FALLBACK',
      useCudaHwaccel: false,
      fallbackEncoder: null,
      maxrateM,
      bufsizeM,
      warning: `h264_nvenc is compiled in but failed runtime probe (${nvTest.reason || 'driver/GPU unavailable'}). Falling back to software libx264.`,
    };
  }

  return {
    mode: 'X264_FALLBACK',
    useCudaHwaccel: false,
    fallbackEncoder: null,
    maxrateM,
    bufsizeM,
    warning: 'h264_nvenc encoder not found in FFmpeg. Falling back to software libx264 (CPU usage will be higher).',
  };
}

/**
 * Find the greatest keyframe timestamp <= requestedSec using ffprobe.
 * Falls back to requestedSec if probe fails or returns no keyframes.
 */
function findKeyframeBefore(moviePath, requestedSec) {
  if (!requestedSec || requestedSec <= 0) return 0;

  const searchStart = Math.max(0, requestedSec - 20).toFixed(3);
  const searchEnd = (requestedSec + 1).toFixed(3);

  const res = probeBinary(
    'ffprobe',
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-read_intervals', `${searchStart}%${searchEnd}`,
      '-show_entries', 'frame=pts_time,flags',
      '-of', 'json',
      moviePath,
    ],
    12000
  );

  if (!res.ok) return requestedSec;

  try {
    const parsed = JSON.parse(res.output);
    const frames = Array.isArray(parsed.frames) ? parsed.frames : [];
    let best = -1;
    for (const f of frames) {
      const flags = String(f.flags || '');
      const pts = parseFloat(f.pts_time);
      if (Number.isFinite(pts) && flags.includes('K') && pts <= requestedSec + 0.05) {
        if (pts > best) best = pts;
      }
    }
    if (best >= 0) {
      return +best.toFixed(3);
    }
  } catch {
    // Fall back silently
  }

  return requestedSec;
}

/**
 * Terminate a child process safely across Windows and POSIX.
 */
function killProcessSafely(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.killed) {
      return resolve();
    }

    const pid = proc.pid;
    let settled = false;
    let forceTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };

    proc.once('exit', finish);
    proc.once('close', finish);

    try {
      if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
        proc.stdin.write('q');
        proc.stdin.end();
      }
    } catch {
      // Ignore stdin errors
    }

    forceTimer = setTimeout(() => {
      if (proc.exitCode !== null) return finish();
      try {
        if (process.platform === 'win32' && pid) {
          const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.once('close', finish);
          killer.once('error', () => {
            try { proc.kill('SIGKILL'); } catch {}
            finish();
          });
        } else {
          proc.kill('SIGKILL');
          setTimeout(finish, 150);
        }
      } catch {
        finish();
      }
    }, 500);
  });
}

class MediaManager {
  constructor(moviePath) {
    this.moviePath = path.resolve(moviePath);
    this.capabilities = checkCapabilities();
    this.mediaInfo = inspectMedia(this.moviePath);
    this.plan = selectMode(this.mediaInfo, this.capabilities);

    this.streamGeneration = 0;
    this.baseOffsetSec = 0;
    this.activeProc = null;
    this.activeGenDir = null;
    this.activeMode = this.plan.mode;
    this.activeUseCuda = this.plan.useCudaHwaccel;
    this.cudaFallbackAttempted = false;
    this.cleanupTimers = new Set();
    this.startLock = Promise.resolve();
    this.lastFfmpegStderr = '';
    this.eofReached = false;

    this.ensureTempRoot();
  }

  ensureTempRoot() {
    fs.mkdirSync(TEMP_ROOT, { recursive: true });
  }

  getTempRoot() {
    return TEMP_ROOT;
  }

  getGenDir(gen) {
    return path.join(TEMP_ROOT, `gen_${gen}`);
  }

  getPlaylistPath(gen) {
    return `/hls/${gen}/playlist.m3u8`;
  }

  getSummary() {
    return {
      fileName: this.mediaInfo.fileName,
      durationSec: this.mediaInfo.durationSec,
      bitRateMbps: this.mediaInfo.bitRateMbps,
      video: this.mediaInfo.video,
      audio: this.mediaInfo.audio,
      mode: this.activeMode,
      useCudaHwaccel: this.activeUseCuda,
      hasReadrate: this.capabilities.hasReadrate,
      warning: this.plan.warning,
      streamGeneration: this.streamGeneration,
      baseOffsetSec: this.baseOffsetSec,
    };
  }

  buildFfmpegArgs(baseOffsetSec, genDir, options = {}) {
    const mode = options.mode || this.activeMode;
    const useCuda = options.useCuda !== undefined ? options.useCuda : this.activeUseCuda;
    const aCodec = this.mediaInfo.audio ? this.mediaInfo.audio.codec : null;

    const args = ['-hide_banner', '-y'];

    // Fast input seek before -i
    if (baseOffsetSec > 0) {
      args.push('-ss', String(baseOffsetSec));
    }

    // Throttle so FFmpeg bursts quickly for pre-buffer then paces cleanly
    if (this.capabilities.hasReadrate && this.capabilities.hasReadrateBurst) {
      args.push('-readrate', '1.5', '-readrate_initial_burst', '120');
    }

    // Hardware decoding only when transcoding via NVENC and CUDA works
    if (mode === 'NVENC_COMPAT' && useCuda) {
      args.push('-hwaccel', 'cuda');
    }

    args.push('-i', this.moviePath);

    // Explicit stream mapping: first video + optional first audio
    args.push('-map', '0:v:0');
    if (this.mediaInfo.audio) {
      args.push('-map', '0:a:0?');
    }

    // Video & audio codec selection
    if (mode === 'DIRECT_COPY') {
      args.push('-c:v', 'copy');
      if (!aCodec) {
        args.push('-an');
      } else {
        args.push('-c:a', 'copy');
      }
    } else if (mode === 'AUDIO_REMUX') {
      args.push('-c:v', 'copy');
      args.push(
        '-c:a', 'aac',
        '-ac', '2',
        '-b:a', '192k',
        '-af', 'aresample=async=1:first_pts=0'
      );
    } else if (mode === 'NVENC_COMPAT') {
      args.push(
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'vbr',
        '-cq', '19',
        '-pix_fmt', 'yuv420p',
        '-maxrate', this.plan.maxrateM || '8M',
        '-bufsize', this.plan.bufsizeM || '16M',
        '-g', '96'
      );
      if (!aCodec) {
        args.push('-an');
      } else if (aCodec === 'aac' || aCodec === 'mp3') {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
      }
    } else {
      // X264_FALLBACK
      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '20',
        '-pix_fmt', 'yuv420p',
        '-maxrate', this.plan.maxrateM || '8M',
        '-bufsize', this.plan.bufsizeM || '16M',
        '-g', '96'
      );
      if (!aCodec) {
        args.push('-an');
      } else if (aCodec === 'aac' || aCodec === 'mp3') {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
      }
    }

    args.push('-avoid_negative_ts', 'make_zero', '-sn', '-dn');

    const listSize = this.capabilities.hasReadrate ? '110' : '150';
    const deleteThreshold = this.capabilities.hasReadrate ? '15' : '20';

    args.push(
      '-f', 'hls',
      '-hls_time', String(SEGMENT_DURATION_SEC),
      '-hls_list_size', listSize,
      '-hls_delete_threshold', deleteThreshold,
      '-hls_flags', 'delete_segments+independent_segments+temp_file',
      '-hls_segment_filename', path.join(genDir, 'seg_%05d.ts'),
      path.join(genDir, 'playlist.m3u8')
    );

    return args;
  }

  /**
   * Poll playlist.m3u8 until at least 2 segments exist or EOF (#EXT-X-ENDLIST) is written.
   */
  waitForPlaylistReady(genDir, proc, timeoutMs = 15000) {
    const playlistFile = path.join(genDir, 'playlist.m3u8');
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      const check = () => {
        if (fs.existsSync(playlistFile)) {
          try {
            const content = fs.readFileSync(playlistFile, 'utf8');
            const segMatches = content.match(/seg_\d+\.ts/g) || [];
            const hasEndlist = content.includes('#EXT-X-ENDLIST');
            if (segMatches.length >= 2 || (hasEndlist && segMatches.length >= 1)) {
              return resolve({ ready: true, segments: segMatches.length, eof: hasEndlist });
            }
          } catch {
            // File may be mid-rename; retry
          }
        }

        if (proc.exitCode !== null) {
          // Process exited before ready; check one final time for short clips
          if (fs.existsSync(playlistFile)) {
            try {
              const content = fs.readFileSync(playlistFile, 'utf8');
              const segMatches = content.match(/seg_\d+\.ts/g) || [];
              if (segMatches.length >= 1) {
                return resolve({ ready: true, segments: segMatches.length, eof: true });
              }
            } catch {
              // ignore
            }
          }
          return reject(
            new Error(`FFmpeg exited early (code ${proc.exitCode}): ${this.lastFfmpegStderr.slice(-600)}`)
          );
        }

        if (Date.now() - startedAt > timeoutMs) {
          return reject(
            new Error(`Timed out waiting for HLS playlist after ${timeoutMs}ms. ${this.lastFfmpegStderr.slice(-400)}`)
          );
        }

        setTimeout(check, 150);
      };

      check();
    });
  }

  scheduleDirRemoval(dirPath, delayMs = 2000) {
    if (!dirPath) return;
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(timer);
      try {
        if (fs.existsSync(dirPath)) {
          fs.rmSync(dirPath, { recursive: true, force: true });
        }
      } catch (err) {
        console.warn(`[media] Failed to remove old dir ${dirPath}:`, err.message);
      }
    }, delayMs);
    timer.unref();
    this.cleanupTimers.add(timer);
  }

  /**
   * Serialized start/seek so concurrent seek requests never leak FFmpeg processes.
   */
  startStream(requestedSec = 0) {
    const run = () => this._startStreamInternal(requestedSec);
    const next = this.startLock.then(run, run);
    this.startLock = next.catch(() => {});
    return next;
  }

  async _startStreamInternal(requestedSec = 0) {
    const clampedSec = Math.max(
      0,
      this.mediaInfo.durationSec > 0
        ? Math.min(requestedSec, Math.max(0, this.mediaInfo.durationSec - 0.5))
        : requestedSec
    );

    const prevProc = this.activeProc;
    const prevDir = this.activeGenDir;
    this.activeProc = null;
    this.eofReached = false;

    if (prevProc) {
      await killProcessSafely(prevProc);
    }
    if (prevDir) {
      this.scheduleDirRemoval(prevDir, 2000);
    }

    const baseOffsetSec =
      this.activeMode === 'DIRECT_COPY' || this.activeMode === 'AUDIO_REMUX'
        ? findKeyframeBefore(this.moviePath, clampedSec)
        : +clampedSec.toFixed(3);

    const nextGen = ++this.streamGeneration;
    const genDir = this.getGenDir(nextGen);
    fs.mkdirSync(genDir, { recursive: true });

    const attemptSpawn = async (mode, useCuda) => {
      const args = this.buildFfmpegArgs(baseOffsetSec, genDir, { mode, useCuda });
      console.log(`[media] Starting gen_${nextGen} (${mode}${useCuda ? ' + CUDA' : ''}) at ${baseOffsetSec}s`);
      console.log(`[media] ffmpeg ${args.join(' ')}`);

      this.lastFfmpegStderr = '';
      const proc = spawn('ffmpeg', args, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });

      this.activeProc = proc;
      this.activeGenDir = genDir;
      this.baseOffsetSec = baseOffsetSec;

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        this.lastFfmpegStderr = (this.lastFfmpegStderr + text).slice(-2000);
      });

      proc.once('exit', (code, signal) => {
        if (this.activeProc === proc) {
          this.activeProc = null;
          if (code === 0) {
            this.eofReached = true;
          }
          console.log(`[media] FFmpeg gen_${nextGen} exited (code=${code}, signal=${signal || 'none'})`);
        }
      });

      const readyInfo = await this.waitForPlaylistReady(genDir, proc, 15000);
      this.activeMode = mode;
      this.activeUseCuda = useCuda;
      return {
        streamGeneration: nextGen,
        playlistPath: this.getPlaylistPath(nextGen),
        baseOffsetSec,
        targetMovieTime: clampedSec,
        durationSec: this.mediaInfo.durationSec,
        mode: this.activeMode,
        readySegments: readyInfo.segments,
      };
    };

    try {
      return await attemptSpawn(this.activeMode, this.activeUseCuda);
    } catch (err) {
      // Graceful fallback if -hwaccel cuda fails during actual movie decode
      if (this.activeMode === 'NVENC_COMPAT' && this.activeUseCuda && !this.cudaFallbackAttempted) {
        this.cudaFallbackAttempted = true;
        console.warn(`[media] -hwaccel cuda failed on input, retrying NVENC without CUDA decode: ${err.message}`);
        await killProcessSafely(this.activeProc);
        this.activeProc = null;
        try {
          fs.rmSync(genDir, { recursive: true, force: true });
          fs.mkdirSync(genDir, { recursive: true });
          return await attemptSpawn('NVENC_COMPAT', false);
        } catch (nvencErr) {
          console.warn(`[media] NVENC failed without CUDA decode, falling back to libx264: ${nvencErr.message}`);
          await killProcessSafely(this.activeProc);
          this.activeProc = null;
          fs.rmSync(genDir, { recursive: true, force: true });
          fs.mkdirSync(genDir, { recursive: true });
          return await attemptSpawn('X264_FALLBACK', false);
        }
      }
      throw err;
    }
  }

  /**
   * Read the playable segment window currently on disk for a generation.
   * Returns { startSec, endSec, eof } or null if unavailable.
   */
  getCurrentWindowRange(gen = this.streamGeneration) {
    if (!gen || gen <= 0) return null;
    const playlistFile = path.join(this.getGenDir(gen), 'playlist.m3u8');
    if (!fs.existsSync(playlistFile)) return null;
    try {
      const content = fs.readFileSync(playlistFile, 'utf8');
      const lines = content.split(/\r?\n/);
      let mediaSeq = 0;
      let totalDur = 0;
      let segCount = 0;
      for (const line of lines) {
        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
          mediaSeq = parseInt(line.split(':')[1], 10) || 0;
        } else if (line.startsWith('#EXTINF:')) {
          const val = parseFloat(line.slice(8));
          if (Number.isFinite(val)) totalDur += val;
          segCount++;
        }
      }
      if (segCount === 0) return null;
      const startSec = this.baseOffsetSec + mediaSeq * SEGMENT_DURATION_SEC;
      const endSec = startSec + totalDur;
      return {
        mediaSeq,
        firstAvailableSec: startSec,
        startSec,
        endSec,
        eof: content.includes('#EXT-X-ENDLIST'),
      };
    } catch {
      return null;
    }
  }

  async shutdown() {
    for (const timer of this.cleanupTimers) {
      clearTimeout(timer);
    }
    this.cleanupTimers.clear();

    const proc = this.activeProc;
    this.activeProc = null;
    if (proc) {
      await killProcessSafely(proc);
    }

    try {
      if (fs.existsSync(TEMP_ROOT)) {
        fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
      }
    } catch (err) {
      console.warn(`[media] Failed to clean temp root ${TEMP_ROOT}:`, err.message);
    }
  }

  /**
   * Synchronous best-effort cleanup for Node 'exit' hook.
   */
  cleanupSync() {
    for (const timer of this.cleanupTimers) {
      clearTimeout(timer);
    }
    this.cleanupTimers.clear();

    if (this.activeProc && this.activeProc.exitCode === null) {
      try {
        if (process.platform === 'win32' && this.activeProc.pid) {
          execFileSync('taskkill', ['/pid', String(this.activeProc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          this.activeProc.kill('SIGKILL');
        }
      } catch {
        // Ignore errors during final exit
      }
      this.activeProc = null;
    }

    try {
      if (fs.existsSync(TEMP_ROOT)) {
        fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
      }
    } catch {
      // Ignore errors during final exit
    }
  }
}

module.exports = {
  MediaManager,
  TEMP_ROOT,
  SEGMENT_DURATION_SEC,
};
