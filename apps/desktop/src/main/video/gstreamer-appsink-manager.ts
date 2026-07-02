/**
 * GStreamer appsink manager — pulls BGRA frames and streams them to a callback.
 */

import type { ChildProcess } from 'node:child_process';
import { pipelineForAppsink, tokenizePipeline } from '../../shared/video-pipeline-utils.js';
import { parseVideoFrameStream, type ParsedVideoFrame } from './video-frame-protocol.js';
import { getGStreamerLaunchBinary, resolveBundledPythonScript } from './gstreamer-python.js';
import { formatPythonSpawnError, spawnPythonScript } from './python-spawn.js';

export interface GStreamerStartResult {
  success: boolean;
  error?: string;
}

export interface AppsinkStreamHandlers {
  onFrame: (frame: ParsedVideoFrame) => void;
  /** Called when the GStreamer process exits after playback started. */
  onEnded?: (error?: string) => void;
}

const APPSINK_SCRIPT = 'gst_video_appsink.py';
const STARTUP_TIMEOUT_MS = 15000;

class GStreamerAppsinkManager {
  private proc: ChildProcess | null = null;
  private stopHandle: (() => void) | null = null;
  private lastLog = '';
  private frameCarry: Buffer = Buffer.alloc(0);
  private endedHandler: ((error?: string) => void) | null = null;

  isAvailable(): boolean {
    return resolveBundledPythonScript(APPSINK_SCRIPT) !== null && getGStreamerLaunchBinary().length > 0;
  }

  isRunning(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  getLastLog(): string {
    return this.lastLog;
  }

  start(userPipeline: string, handlers: AppsinkStreamHandlers): Promise<GStreamerStartResult> {
    return new Promise((resolve) => {
      this.stop();

      const pipeline = pipelineForAppsink(userPipeline);
      if (!pipeline.trim()) {
        resolve({ success: false, error: 'Empty pipeline' });
        return;
      }

      const script = resolveBundledPythonScript(APPSINK_SCRIPT);
      if (!script) {
        resolve({ success: false, error: `${APPSINK_SCRIPT} not found in resources/bin` });
        return;
      }

      const args = tokenizePipeline(pipeline);
      console.log('[gstreamer:appsink] pipeline:', pipeline);

      let settled = false;
      let gotFrame = false;
      this.endedHandler = handlers.onEnded ?? null;

      const finish = (result: GStreamerStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        resolve(result);
      };

      const handle = spawnPythonScript(script, args, {
        onStdout: (chunk) => {
          const { frames, rest } = parseVideoFrameStream(chunk, this.frameCarry);
          this.frameCarry = rest.length > 0 ? Buffer.from(rest) : Buffer.alloc(0);
          for (const frame of frames) {
            if (!gotFrame) {
              gotFrame = true;
              finish({ success: true });
            }
            handlers.onFrame(frame);
          }
        },
        onStderr: (text) => {
          const line = text.trim();
          if (!line) return;
          this.lastLog = this.lastLog ? `${this.lastLog}\n${line}` : line;
          console.warn('[gstreamer:appsink]', line);
        },
        onExit: (code) => {
          console.log(`[gstreamer:appsink] exited with code ${code}`);
          if (this.proc) this.proc = null;

          if (!gotFrame) {
            const detail = this.lastLog || (code === 0
              ? 'Pipeline ended before the first frame (check RTSP URL, network, and codecs).'
              : '');
            finish({
              success: false,
              error: `Could not start video.${detail ? ' ' + detail : ''}`,
            });
            return;
          }

          const ended = this.endedHandler;
          this.endedHandler = null;
          if (code !== 0 && code !== null) {
            ended?.(this.lastLog || `GStreamer exited with code ${code}`);
          } else {
            ended?.(this.lastLog || undefined);
          }
        },
        onSpawnError: (err) => {
          console.warn('[gstreamer:appsink] spawn candidate failed:', err.message);
        },
      });

      if (!handle) {
        finish({ success: false, error: formatPythonSpawnError() });
        return;
      }

      this.proc = handle.proc;
      this.stopHandle = handle.stop;

      const startupTimer = setTimeout(() => {
        if (!gotFrame) {
          this.stop();
          finish({
            success: false,
            error: `No video frames within ${STARTUP_TIMEOUT_MS / 1000}s.${this.lastLog ? ' ' + this.lastLog : ''}`,
          });
        }
      }, STARTUP_TIMEOUT_MS);
    });
  }

  stop(): void {
    this.endedHandler = null;
    this.stopHandle?.();
    this.stopHandle = null;
    this.proc = null;
    this.frameCarry = Buffer.alloc(0);
  }
}

export const gstreamerAppsinkManager = new GStreamerAppsinkManager();
