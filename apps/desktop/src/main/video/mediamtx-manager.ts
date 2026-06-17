/**
 * MediaMTX Manager
 *
 * Runs a bundled `mediamtx` sidecar that pulls a low-latency RTSP stream from
 * the aircraft's video link and re-publishes it as WebRTC (WHEP). The renderer
 * then plays that WebRTC stream in a plain <video> element, which gives
 * glass-to-glass latency comparable to Mission Planner's GStreamer pipeline
 * (~150-250 ms) without transcoding — the H.264/H.265 stream is passed through.
 *
 * Lifecycle: one mediamtx process at a time. Changing the RTSP URL restarts the
 * process with a freshly generated config. The process is killed on app quit.
 */

import { spawn, ChildProcess } from 'node:child_process';
import { app } from 'electron';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Fixed localhost ports for the sidecar. Bound to 127.0.0.1 only so the stream
// is never exposed on the network.
const WEBRTC_PORT = 8889;
const WEBRTC_UDP_PORT = 8189;
const PATH_NAME = 'cam';

export interface VideoStartResult {
  success: boolean;
  /** WHEP endpoint the renderer POSTs its SDP offer to. */
  whepUrl?: string;
  error?: string;
}

export interface VideoStatus {
  running: boolean;
  rtspUrl: string | null;
  whepUrl: string | null;
}

class MediaMtxManager {
  private proc: ChildProcess | null = null;
  private currentUrl: string | null = null;
  private lastLog = '';

  /** Resolve the bundled mediamtx binary (dev + packaged). */
  private getBinaryPath(): string | null {
    const platform = process.platform;
    const binaryName = platform === 'win32' ? 'mediamtx.exe' : 'mediamtx';
    const appPath = app.getAppPath();
    const isAsar = appPath.includes('app.asar');

    const candidates = isAsar
      ? [join(appPath.replace('app.asar', 'app.asar.unpacked'), 'resources', 'bin', platform, binaryName)]
      : [
          join(appPath, 'resources', 'bin', platform, binaryName),
          join(appPath, '..', 'resources', 'bin', platform, binaryName),
        ];

    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  private get configDir(): string {
    const dir = join(app.getPath('userData'), 'video');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  }

  private whepUrl(): string {
    return `http://127.0.0.1:${WEBRTC_PORT}/${PATH_NAME}/whep`;
  }

  /**
   * Generate a minimal mediamtx config: everything off except a localhost-only
   * WebRTC server and a single on-demand path that pulls the given RTSP URL
   * over TCP (most reliable for IP links).
   */
  private writeConfig(rtspUrl: string): string {
    // Escape backslashes/quotes defensively; RTSP URLs shouldn't contain them
    // but a user could paste anything.
    const safeUrl = rtspUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const yaml = [
      'logLevel: info',
      'logDestinations: [stdout]',
      'api: false',
      'metrics: false',
      'pprof: false',
      'playback: false',
      'rtsp: false',
      'rtmp: false',
      'hls: false',
      'srt: false',
      'webrtc: true',
      `webrtcAddress: 127.0.0.1:${WEBRTC_PORT}`,
      'webrtcEncryption: false',
      `webrtcLocalUDPAddress: 127.0.0.1:${WEBRTC_UDP_PORT}`,
      'webrtcLocalTCPAddress: ""',
      'webrtcIPsFromInterfaces: false',
      'webrtcAdditionalHosts: [127.0.0.1]',
      'webrtcICEServers2: []',
      'paths:',
      `  ${PATH_NAME}:`,
      `    source: "${safeUrl}"`,
      '    rtspTransport: tcp',
      '    sourceOnDemand: false',
      '',
    ].join('\n');

    const configPath = join(this.configDir, 'mediamtx-runtime.yml');
    writeFileSync(configPath, yaml, 'utf8');
    return configPath;
  }

  isRunning(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  getStatus(): VideoStatus {
    return {
      running: this.isRunning(),
      rtspUrl: this.currentUrl,
      whepUrl: this.isRunning() ? this.whepUrl() : null,
    };
  }

  start(rtspUrl: string): VideoStartResult {
    const url = rtspUrl.trim();
    if (!url) {
      return { success: false, error: 'Empty RTSP URL' };
    }

    // Already streaming this exact URL — reuse the running sidecar.
    if (this.isRunning() && this.currentUrl === url) {
      return { success: true, whepUrl: this.whepUrl() };
    }

    // Different URL (or dead process): restart cleanly.
    this.stop();

    const binary = this.getBinaryPath();
    if (!binary) {
      return {
        success: false,
        error: 'mediamtx binary not found in resources/bin. Reinstall or rebuild the app.',
      };
    }

    let configPath: string;
    try {
      configPath = this.writeConfig(url);
    } catch (err) {
      return { success: false, error: `Failed to write config: ${err instanceof Error ? err.message : err}` };
    }

    try {
      this.proc = spawn(binary, [configPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.proc = null;
      return { success: false, error: `Failed to start mediamtx: ${err instanceof Error ? err.message : err}` };
    }

    this.currentUrl = url;

    this.proc.stdout?.on('data', (d: Buffer) => {
      this.lastLog = d.toString().trim();
      console.log('[mediamtx]', this.lastLog);
    });
    this.proc.stderr?.on('data', (d: Buffer) => {
      this.lastLog = d.toString().trim();
      console.warn('[mediamtx]', this.lastLog);
    });
    this.proc.on('exit', (code) => {
      console.log(`[mediamtx] exited with code ${code}`);
      this.proc = null;
      this.currentUrl = null;
    });
    this.proc.on('error', (err) => {
      console.error('[mediamtx] process error:', err);
    });

    return { success: true, whepUrl: this.whepUrl() };
  }

  stop(): void {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {
        // already gone
      }
    }
    this.proc = null;
    this.currentUrl = null;
  }
}

export const mediaMtxManager = new MediaMtxManager();
