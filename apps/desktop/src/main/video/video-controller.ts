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
}

class VideoController {
  private readonly pump = new VideoFramePump();
  private currentPipeline: string | null = null;
  private windowDeliver = true;
  private panelDeliver = true;

  private syncDeliver(): void {
    this.pump.setDeliver(this.windowDeliver && this.panelDeliver);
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

  async start(win: BrowserWindow, pipeline: string): Promise<VideoStartResult> {
    const trimmed = pipeline.trim();
    if (!trimmed) return { success: false, error: 'Empty pipeline' };

    if (!gstreamerAppsinkManager.isAvailable()) {
      return {
        success: false,
        error: 'GStreamer appsink helper not found. Install GStreamer and Python 3.',
      };
    }

    this.stopPipeline();

    const subscriber = win.webContents;
    const gst = await gstreamerAppsinkManager.start(trimmed, {
      onFrame: (frame) => this.pump.push(frame),
      onEnded: (error) => {
        if (subscriber.isDestroyed()) return;
        subscriber.send(IPC_CHANNELS.VIDEO_STREAM_END, { error: error ?? null });
      },
    });

    if (!gst.success) {
      return { success: false, error: gst.error ?? 'Failed to start GStreamer' };
    }

    this.pump.setSubscriber(subscriber);
    this.syncDeliver();
    this.currentPipeline = trimmed;
    return { success: true };
  }

  /** Stop playback (user action or app shutdown). */
  stop(): void {
    this.stopPipeline();
    this.pump.clear();
    this.currentPipeline = null;
  }

  private stopPipeline(): void {
    gstreamerAppsinkManager.stop();
  }

  getStatus(): VideoStatus {
    return {
      running: gstreamerAppsinkManager.isRunning(),
      pipeline: this.currentPipeline,
      gstreamerAvailable: gstreamerAppsinkManager.isAvailable(),
    };
  }
}

export const videoController = new VideoController();
