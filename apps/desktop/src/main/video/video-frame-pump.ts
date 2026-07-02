/**
 * Coalesces GStreamer frames to the latest sample and delivers at most once per tick.
 */

import type { WebContents } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc-channels.js';
import type { ParsedVideoFrame } from './video-frame-protocol.js';

export class VideoFramePump {
  private subscriber: WebContents | null = null;
  private deliver = true;
  private latest: ParsedVideoFrame | null = null;
  private flushScheduled = false;

  setSubscriber(subscriber: WebContents | null): void {
    this.subscriber = subscriber;
    this.replayLatest();
  }

  setDeliver(enabled: boolean): void {
    this.deliver = enabled;
    if (enabled) {
      this.replayLatest();
      this.scheduleFlush();
    }
  }

  /** Push the most recent frame to the active subscriber (e.g. after tab switch). */
  replayLatest(): void {
    if (!this.latest) return;
    const sub = this.subscriber;
    if (!sub || sub.isDestroyed()) return;
    this.send(this.latest);
  }

  push(frame: ParsedVideoFrame): void {
    this.latest = frame;
    if (!this.deliver) return;
    this.scheduleFlush();
  }

  getLatest(): ParsedVideoFrame | null {
    return this.latest;
  }

  clear(): void {
    this.latest = null;
    if (this.subscriber && !this.subscriber.isDestroyed()) {
      this.subscriber.send(IPC_CHANNELS.VIDEO_FRAME, null);
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      if (!this.deliver || !this.latest) return;
      const sub = this.subscriber;
      if (!sub || sub.isDestroyed()) return;
      this.send(this.latest);
    });
  }

  private send(frame: ParsedVideoFrame): void {
    const sub = this.subscriber;
    if (!sub || sub.isDestroyed()) return;
    sub.send(IPC_CHANNELS.VIDEO_FRAME, {
      width: frame.width,
      height: frame.height,
      data: frame.data,
    });
  }
}
