/**
 * Native HWND video controller — reserved for optional low-latency mode.
 *
 * Not wired into IPC by default. Import and use manually if needed.
 */

import type { BrowserWindow } from 'electron';
import { gstreamerNativeManager } from './gstreamer-native-manager.js';
import { NativeVideoHost, viewportToScreenBounds, type VideoBounds } from './native-video-host.js';

export interface NativeVideoStartResult {
  success: boolean;
  error?: string;
}

class NativeVideoController {
  private readonly host = new NativeVideoHost();
  private currentPipeline: string | null = null;

  async start(
    win: BrowserWindow,
    pipeline: string,
    bounds: VideoBounds,
  ): Promise<NativeVideoStartResult> {
    const trimmed = pipeline.trim();
    if (!trimmed) return { success: false, error: 'Empty pipeline' };

    if (!gstreamerNativeManager.isAvailable()) {
      return {
        success: false,
        error: 'GStreamer native embed helper not available.',
      };
    }

    this.stop();

    const hwnd = this.host.create(win, viewportToScreenBounds(win, bounds));
    const gst = await gstreamerNativeManager.startNative(trimmed, hwnd);

    if (!gst.success) {
      this.host.destroy();
      return { success: false, error: gst.error ?? 'Failed to start GStreamer' };
    }

    this.currentPipeline = trimmed;
    return { success: true };
  }

  setBounds(win: BrowserWindow, bounds: VideoBounds): void {
    if (!this.host.getHwnd()) return;
    this.host.setBounds(viewportToScreenBounds(win, bounds));
  }

  stop(): void {
    gstreamerNativeManager.stop();
    this.host.destroy();
    this.currentPipeline = null;
  }

  isRunning(): boolean {
    return gstreamerNativeManager.isRunning();
  }
}

export const nativeVideoController = new NativeVideoController();
