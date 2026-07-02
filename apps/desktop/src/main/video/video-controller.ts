/**
 * Video Controller — GStreamer appsink → canvas (active path).
 */

import type { BrowserWindow, WebContents } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc-channels.js';
import { gstreamerAppsinkManager } from './gstreamer-appsink-manager.js';
import { VideoFramePump } from './video-frame-pump.js';

export interface VideoStartResult {
  success: boolean;
  error?: string;
}

export interface VideoStatus {
  running: boolean;
  pipeline: string | null;
  gstreamerAvailable: boolean;
  reconnecting: boolean;
}

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 5000;

class VideoController {
  private readonly pump = new VideoFramePump();
  private currentPipeline: string | null = null;
  private windowDeliver = true;
  private panelDeliver = true;
  private intentionalStop = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private activeWin: BrowserWindow | null = null;
  private isReconnecting = false;

  private syncDeliver(): void {
    this.pump.setDeliver(this.windowDeliver && this.panelDeliver);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    if (this.isReconnecting) {
      this.isReconnecting = false;
      this.notifyReconnecting(null, false);
    }
  }

  private notifyReconnecting(subscriber: WebContents | null, active: boolean): void {
    if (!subscriber || subscriber.isDestroyed()) return;
    subscriber.send(IPC_CHANNELS.VIDEO_RECONNECTING, { active });
  }

  bindWindow(win: BrowserWindow): void {
    const update = (): void => {
      this.windowDeliver = win.isVisible() && !win.isMinimized();
      this.syncDeliver();
    };
    win.on('minimize', update);
    win.on('restore', update);
    win.on('hide', update);
    win.on('show', update);
    update();
  }

  attachPanel(webContents: WebContents): void {
    this.panelDeliver = true;
    this.syncDeliver();
    this.pump.setSubscriber(webContents);
  }

  detachPanel(): void {
    this.panelDeliver = false;
    this.pump.setSubscriber(null);
    this.syncDeliver();
  }

  setPanelDeliver(enabled: boolean): void {
    this.panelDeliver = enabled;
    this.syncDeliver();
  }

  private async runPipeline(win: BrowserWindow, pipeline: string): Promise<VideoStartResult> {
    const subscriber = win.webContents;

    const gst = await gstreamerAppsinkManager.start(pipeline, {
      onFrame: (frame) => {
        if (this.isReconnecting) {
          this.isReconnecting = false;
          this.reconnectAttempt = 0;
          this.notifyReconnecting(subscriber, false);
        }
        this.pump.push(frame);
      },
      onEnded: (error) => {
        if (subscriber.isDestroyed()) return;
        if (this.intentionalStop || !this.currentPipeline) return;
        console.warn('[video] GStreamer sidecar ended, scheduling reconnect:', error ?? '(no error)');
        this.scheduleReconnect(win, subscriber);
      },
    });

    if (!gst.success) {
      return gst;
    }

    this.pump.setSubscriber(subscriber);
    this.syncDeliver();
    return { success: true };
  }

  private scheduleReconnect(win: BrowserWindow, subscriber: WebContents): void {
    if (this.reconnectTimer || this.intentionalStop || !this.currentPipeline) return;

    this.isReconnecting = true;
    this.reconnectAttempt += 1;
    this.notifyReconnecting(subscriber, true);

    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.min(this.reconnectAttempt, 5),
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryReconnect(win);
    }, delay);
  }

  private async tryReconnect(win: BrowserWindow): Promise<void> {
    if (this.intentionalStop || !this.currentPipeline || win.isDestroyed()) {
      this.clearReconnect();
      return;
    }

    const pipeline = this.currentPipeline;
    this.stopPipeline();

    const result = await this.runPipeline(win, pipeline);
    if (result.success) {
      return;
    }

    console.warn('[video] reconnect failed:', result.error);
    const subscriber = win.webContents;
    if (!subscriber.isDestroyed()) {
      this.scheduleReconnect(win, subscriber);
    }
  }

  async start(win: BrowserWindow, pipeline: string): Promise<VideoStartResult> {
    const trimmed = pipeline.trim();
    if (!trimmed) return { success: false, error: 'Empty pipeline' };

    if (!gstreamerAppsinkManager.isAvailable()) {
      return {
        success: false,
        error: 'GStreamer appsink helper not found. Install GStreamer and Python 3.',
      };
    }

    this.intentionalStop = false;
    this.clearReconnect();
    this.activeWin = win;
    this.stopPipeline();
    this.pump.clear();

    const result = await this.runPipeline(win, trimmed);
    if (result.success) {
      this.currentPipeline = trimmed;
    } else {
      this.currentPipeline = null;
    }
    return result;
  }

  /** Stop playback (user action or app shutdown). */
  stop(): void {
    this.intentionalStop = true;
    this.clearReconnect();
    this.stopPipeline();
    this.pump.clear();
    this.currentPipeline = null;
    this.activeWin = null;
  }

  private stopPipeline(): void {
    gstreamerAppsinkManager.stop();
  }

  getStatus(): VideoStatus {
    return {
      running: gstreamerAppsinkManager.isRunning(),
      pipeline: this.currentPipeline,
      gstreamerAvailable: gstreamerAppsinkManager.isAvailable(),
      reconnecting: this.isReconnecting,
    };
  }
}

export const videoController = new VideoController();
