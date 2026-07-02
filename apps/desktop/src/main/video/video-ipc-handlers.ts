/**
 * Video IPC handlers — GStreamer appsink + saved pipeline configs.
 */

import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc-channels.js';
import { videoController, type VideoStartResult, type VideoStatus } from './video-controller.js';
import { videoConfigStore, type VideoPipelineConfig } from './video-config-store.js';

interface VideoStartPayload {
  pipeline: string;
}

const boundWindows = new WeakSet<BrowserWindow>();

function senderWindow(event: IpcMainInvokeEvent): BrowserWindow | null {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win && !win.isDestroyed() ? win : null;
}

function ensureWindowBound(win: BrowserWindow): void {
  if (boundWindows.has(win)) return;
  boundWindows.add(win);
  videoController.bindWindow(win);
}

export function setupVideoIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.VIDEO_START, (event, payload: VideoStartPayload): Promise<VideoStartResult> => {
    const win = senderWindow(event);
    if (!win) return Promise.resolve({ success: false, error: 'No parent window' });
    ensureWindowBound(win);
    return videoController.start(win, payload.pipeline);
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_PANEL_ATTACH, (event): { success: boolean } => {
    const win = senderWindow(event);
    if (!win) return { success: false };
    ensureWindowBound(win);
    videoController.attachPanel(event.sender);
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_PANEL_DETACH, (): { success: boolean } => {
    videoController.detachPanel();
    return { success: true };
  });

  ipcMain.handle(
    IPC_CHANNELS.VIDEO_SET_DELIVERY,
    (_event, enabled: boolean): { success: boolean } => {
      videoController.setPanelDeliver(enabled);
      return { success: true };
    },
  );

  ipcMain.handle(IPC_CHANNELS.VIDEO_SET_BOUNDS, (): { success: boolean } => ({ success: true }));

  ipcMain.handle(IPC_CHANNELS.VIDEO_STOP, (): { success: boolean } => {
    videoController.stop();
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_STATUS, (): VideoStatus => videoController.getStatus());

  ipcMain.handle(IPC_CHANNELS.VIDEO_CONFIG_LIST, (): VideoPipelineConfig[] => videoConfigStore.list());

  ipcMain.handle(IPC_CHANNELS.VIDEO_CONFIG_GET_ACTIVE, (): string | null => videoConfigStore.getActiveId());

  ipcMain.handle(
    IPC_CHANNELS.VIDEO_CONFIG_SAVE,
    (_e, input: { id?: string; name?: string; pipeline: string }): VideoPipelineConfig =>
      videoConfigStore.save(input),
  );

  ipcMain.handle(IPC_CHANNELS.VIDEO_CONFIG_DELETE, (_e, id: string): { success: boolean } => {
    videoConfigStore.delete(id);
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_CONFIG_SET_ACTIVE, (_e, id: string | null): { success: boolean } => {
    videoConfigStore.setActive(id);
    return { success: true };
  });
}

export function cleanupVideo(): void {
  videoController.stop();
}
