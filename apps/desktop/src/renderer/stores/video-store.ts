/**
 * Video panel state — pipeline playback status (settings live in saved configs).
 */

import { create } from 'zustand';

export type VideoConnState = 'idle' | 'starting' | 'playing' | 'error';

interface VideoStoreState {
  connState: VideoConnState;
  error: string | null;
  activePipeline: string | null;
  setConnState: (s: VideoConnState) => void;
  setError: (e: string | null) => void;
  setActivePipeline: (p: string | null) => void;
}

export const useVideoStore = create<VideoStoreState>((set) => ({
  connState: 'idle',
  error: null,
  activePipeline: null,
  setConnState: (connState) => set({ connState }),
  setError: (error) => set({ error }),
  setActivePipeline: (activePipeline) => set({ activePipeline }),
}));

export type VideoPipelineConfig = {
  id: string;
  name: string;
  pipeline: string;
  updatedAt: number;
};
