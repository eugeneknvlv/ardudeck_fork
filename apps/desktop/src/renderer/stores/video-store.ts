/**
 * Video Store
 *
 * Holds the RTSP source URL (persisted) and high-level streaming state for the
 * low-latency video panel. The actual WebRTC PeerConnection lives in the panel
 * because it's bound to a <video> DOM element; this store just keeps the URL
 * and status so they survive panel remounts.
 */

import { create } from 'zustand';

const STORAGE_KEY = 'ardudeck.video.rtspUrl';

function loadUrl(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export type VideoConnState = 'idle' | 'starting' | 'connecting' | 'playing' | 'error';

interface VideoStoreState {
  rtspUrl: string;
  connState: VideoConnState;
  error: string | null;
  setRtspUrl: (url: string) => void;
  setConnState: (s: VideoConnState) => void;
  setError: (e: string | null) => void;
}

export const useVideoStore = create<VideoStoreState>((set) => ({
  rtspUrl: loadUrl(),
  connState: 'idle',
  error: null,
  setRtspUrl: (url) => {
    try {
      localStorage.setItem(STORAGE_KEY, url);
    } catch {
      // storage unavailable — non-fatal
    }
    set({ rtspUrl: url });
  },
  setConnState: (connState) => set({ connState }),
  setError: (error) => set({ error }),
}));
