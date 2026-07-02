/**
 * Host window for GStreamer native video sink.
 *
 * Creates a frameless child BrowserWindow positioned over the video panel.
 * GStreamer renders into its HWND via d3d11videosink + GstVideoOverlay (Windows).
 * Mouse events are forwarded so the renderer can still handle right-click menus above.
 */

import { BrowserWindow, type Rectangle } from 'electron';

export interface VideoBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function hwndFromBuffer(buf: Buffer): number {
  if (buf.length >= 8) return Number(buf.readBigUInt64LE(0));
  return buf.readUInt32LE(0);
}

/** Map renderer viewport coordinates to screen coordinates for the host window. */
export function viewportToScreenBounds(
  win: BrowserWindow,
  rect: VideoBounds,
): Rectangle {
  const content = win.getContentBounds();
  const zoom = win.webContents.getZoomFactor();
  return {
    x: content.x + Math.round(rect.x * zoom),
    y: content.y + Math.round(rect.y * zoom),
    width: Math.max(1, Math.round(rect.width * zoom)),
    height: Math.max(1, Math.round(rect.height * zoom)),
  };
}

export class NativeVideoHost {
  private hostWin: BrowserWindow | null = null;

  /** Create (or recreate) the host window and return its HWND for GStreamer. */
  create(parent: BrowserWindow, screenBounds: Rectangle): number {
    this.destroy();

    this.hostWin = new BrowserWindow({
      parent,
      frame: false,
      show: false,
      resizable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      thickFrame: false,
      backgroundColor: '#000000',
      x: screenBounds.x,
      y: screenBounds.y,
      width: screenBounds.width,
      height: screenBounds.height,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    void this.hostWin.loadURL('about:blank');
    this.hostWin.setIgnoreMouseEvents(true, { forward: true });
    this.hostWin.show();

    return hwndFromBuffer(this.hostWin.getNativeWindowHandle());
  }

  setBounds(screenBounds: Rectangle): void {
    if (!this.hostWin || this.hostWin.isDestroyed()) return;
    this.hostWin.setBounds(screenBounds);
  }

  getHwnd(): number | null {
    if (!this.hostWin || this.hostWin.isDestroyed()) return null;
    return hwndFromBuffer(this.hostWin.getNativeWindowHandle());
  }

  destroy(): void {
    if (this.hostWin && !this.hostWin.isDestroyed()) {
      this.hostWin.close();
    }
    this.hostWin = null;
  }
}
