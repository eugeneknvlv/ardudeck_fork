/**
 * GStreamer native HWND manager — reserved for optional low-latency mode.
 *
 * Not used by the app by default. Requires Python + GstVideoOverlay embed helper.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pipelineForNativeSink, tokenizePipeline } from '../../shared/video-pipeline-utils.js';
import { getGStreamerLaunchBinary, gstreamerChildEnv, resolveBundledPythonScript } from './gstreamer-python.js';
import { formatPythonSpawnError, spawnPythonScript } from './python-spawn.js';

export interface GStreamerStartResult {
  success: boolean;
  error?: string;
}

const EMBED_SCRIPT = 'gst_video_embed.py';
const NATIVE_STARTUP_GRACE_MS = 2500;

class GStreamerNativeManager {
  private proc: ChildProcess | null = null;
  private stopHandle: (() => void) | null = null;
  private lastLog = '';

  getBinaryPath(): string {
    return getGStreamerLaunchBinary();
  }

  isAvailable(): boolean {
    if (process.platform === 'win32') {
      return resolveBundledPythonScript(EMBED_SCRIPT) !== null;
    }
    const p = this.getBinaryPath();
    if (p.includes('\\') || p.includes('/')) return existsSync(p);
    return true;
  }

  isRunning(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  getLastLog(): string {
    return this.lastLog;
  }

  startNative(userPipeline: string, hwnd: number): Promise<GStreamerStartResult> {
    return new Promise((resolve) => {
      this.stop();

      const pipeline = pipelineForNativeSink(userPipeline, hwnd);
      if (!pipeline.trim()) {
        resolve({ success: false, error: 'Empty pipeline' });
        return;
      }

      const pipelineTokens = tokenizePipeline(pipeline);
      let settled = false;

      const finish = (result: GStreamerStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        resolve(result);
      };

      let graceTimer: ReturnType<typeof setTimeout>;

      if (process.platform === 'win32') {
        const embedScript = resolveBundledPythonScript(EMBED_SCRIPT);
        if (!embedScript) {
          resolve({ success: false, error: `${EMBED_SCRIPT} not found in resources/bin/win32` });
          return;
        }

        console.log('[gstreamer:native] embed hwnd=', hwnd, 'pipeline:', pipeline);

        const handle = spawnPythonScript(embedScript, [String(hwnd), ...pipelineTokens], {
          onStdout: (chunk) => {
            this.lastLog = chunk.toString().trim();
            if (this.lastLog) console.log('[gstreamer:native]', this.lastLog);
          },
          onStderr: (text) => {
            this.lastLog = text.trim();
            if (this.lastLog) console.warn('[gstreamer:native]', this.lastLog);
          },
          onExit: (code) => {
            console.log(`[gstreamer:native] exited with code ${code}`);
            if (this.proc) this.proc = null;
            finish({
              success: false,
              error: `GStreamer exited (code ${code}).${this.lastLog ? ' ' + this.lastLog : ''}`,
            });
          },
          onSpawnError: (err) => {
            console.warn('[gstreamer:native] spawn candidate failed:', err.message);
          },
        });

        if (!handle) {
          finish({ success: false, error: formatPythonSpawnError() });
          return;
        }

        this.proc = handle.proc;
        this.stopHandle = handle.stop;
        graceTimer = setTimeout(() => finish({ success: true }), NATIVE_STARTUP_GRACE_MS);
        return;
      }

      const binary = this.getBinaryPath();
      const args = ['-e', ...pipelineTokens];
      console.log('[gstreamer:native]', binary, args.join(' '));

      let proc: ChildProcess;
      try {
        proc = spawn(binary, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: gstreamerChildEnv(),
        });
      } catch (err) {
        finish({
          success: false,
          error: `Failed to start GStreamer: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      this.proc = proc;
      proc.stdout?.on('data', (d: Buffer) => {
        this.lastLog = d.toString().trim();
        console.log('[gstreamer:native]', this.lastLog);
      });
      proc.stderr?.on('data', (d: Buffer) => {
        this.lastLog = d.toString().trim();
        console.warn('[gstreamer:native]', this.lastLog);
      });
      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        finish({
          success: false,
          error: `GStreamer exited (code ${code}).${this.lastLog ? ' ' + this.lastLog : ''}`,
        });
      });
      proc.on('error', (err) => {
        if (this.proc === proc) this.proc = null;
        finish({ success: false, error: `GStreamer error: ${err instanceof Error ? err.message : String(err)}` });
      });

      graceTimer = setTimeout(() => finish({ success: true }), NATIVE_STARTUP_GRACE_MS);
    });
  }

  stop(): void {
    this.stopHandle?.();
    this.stopHandle = null;
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {
        // already gone
      }
    }
    this.proc = null;
  }
}

export const gstreamerNativeManager = new GStreamerNativeManager();
