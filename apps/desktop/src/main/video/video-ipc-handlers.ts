/**
 * Video IPC handlers — wire the renderer's VideoPanel to the mediamtx sidecar.
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc-channels.js';
import { mediaMtxManager, type VideoStartResult, type VideoStatus } from './mediamtx-manager.js';

export function setupVideoIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.VIDEO_START, (_e, rtspUrl: string): VideoStartResult => {
    return mediaMtxManager.start(rtspUrl);
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_STOP, (): { success: boolean } => {
    mediaMtxManager.stop();
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.VIDEO_STATUS, (): VideoStatus => {
    return mediaMtxManager.getStatus();
  });
}

export function cleanupVideo(): void {
  mediaMtxManager.stop();
}
