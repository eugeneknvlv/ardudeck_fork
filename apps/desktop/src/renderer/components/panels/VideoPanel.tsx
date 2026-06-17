/**
 * Video Panel
 *
 * Low-latency RTSP video for the GCS, like Mission Planner's video feed.
 *
 * Pipeline: the main process starts a bundled `mediamtx` sidecar that pulls the
 * RTSP stream and re-publishes it as WebRTC. This panel connects to that local
 * WebRTC endpoint (WHEP) and renders it in a <video> element. H.264/H.265 is
 * passed through without transcoding, so latency stays low (~150-250 ms).
 */

import { useEffect, useRef, useCallback } from 'react';
import { useVideoStore } from '../../stores/video-store';
import { PanelContainer } from './panel-utils';

/** Wait until ICE gathering finishes so the offer carries all candidates. */
function waitIceGatheringComplete(pc: RTCPeerConnection, timeoutMs = 2000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    pc.addEventListener('icegatheringstatechange', check);
    // Localhost gathering is near-instant; cap the wait just in case.
    setTimeout(done, timeoutMs);
  });
}

export function VideoPanel() {
  const { rtspUrl, connState, error, setRtspUrl, setConnState, setError } = useVideoStore();
  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const whepResourceRef = useRef<string | null>(null);

  const teardownPc = useCallback(() => {
    if (pcRef.current) {
      try { pcRef.current.close(); } catch { /* ignore */ }
      pcRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const stop = useCallback(async () => {
    teardownPc();
    // Best-effort WHEP resource delete.
    if (whepResourceRef.current) {
      try { await fetch(whepResourceRef.current, { method: 'DELETE' }); } catch { /* ignore */ }
      whepResourceRef.current = null;
    }
    try { await window.electronAPI.videoStop(); } catch { /* ignore */ }
    setConnState('idle');
    setError(null);
  }, [teardownPc, setConnState, setError]);

  const start = useCallback(async () => {
    const url = rtspUrl.trim();
    if (!url) {
      setError('Enter an RTSP URL first');
      setConnState('error');
      return;
    }

    await stop();
    setError(null);
    setConnState('starting');

    // 1) Ask main to (re)start the mediamtx sidecar for this RTSP source.
    let whepUrl: string | undefined;
    try {
      const res = await window.electronAPI.videoStart(url);
      if (!res.success || !res.whepUrl) {
        setError(res.error ?? 'Failed to start video sidecar');
        setConnState('error');
        return;
      }
      whepUrl = res.whepUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start video');
      setConnState('error');
      return;
    }

    // 2) Connect to the local WebRTC endpoint (WHEP).
    setConnState('connecting');
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;

      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });

      const stream = new MediaStream();
      pc.ontrack = (e) => {
        stream.addTrack(e.track);
        // Minimise the receiver jitter buffer for lowest latency where supported.
        try {
          // jitterBufferTarget is experimental but honoured by Chromium.
          (e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 0;
        } catch { /* not supported — ignore */ }
        if (videoRef.current && videoRef.current.srcObject !== stream) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => { /* autoplay handled by muted */ });
        }
      };

      pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        if (s === 'connected') setConnState('playing');
        else if (s === 'failed' || s === 'disconnected' || s === 'closed') {
          if (pcRef.current === pc) {
            setError('WebRTC connection lost');
            setConnState('error');
          }
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceGatheringComplete(pc);

      const resp = await fetch(whepUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription?.sdp ?? offer.sdp ?? '',
      });
      if (!resp.ok) {
        throw new Error(`WHEP server returned ${resp.status}`);
      }
      const location = resp.headers.get('Location');
      if (location) {
        // Resolve relative Location against the WHEP URL for the DELETE later.
        try { whepResourceRef.current = new URL(location, whepUrl).toString(); } catch { /* ignore */ }
      }
      const answerSdp = await resp.text();
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (err) {
      teardownPc();
      setError(err instanceof Error ? err.message : 'WebRTC setup failed');
      setConnState('error');
    }
  }, [rtspUrl, stop, teardownPc, setConnState, setError]);

  // Release everything when the panel unmounts.
  useEffect(() => {
    return () => { void stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isLive = connState === 'playing';
  const isBusy = connState === 'starting' || connState === 'connecting';

  return (
    <PanelContainer className="flex flex-col gap-2 !p-2">
      {/* Source + controls */}
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={rtspUrl}
          onChange={(e) => setRtspUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !isBusy) void start(); }}
          placeholder="rtsp://192.168.1.10:8554/stream"
          spellCheck={false}
          className="flex-1 text-xs font-mono bg-surface-input border border-subtle rounded px-2 py-1.5 text-content"
        />
        {connState === 'idle' || connState === 'error' ? (
          <button
            onClick={() => void start()}
            className="text-xs px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
          >
            Start
          </button>
        ) : (
          <button
            onClick={() => void stop()}
            className="text-xs px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 text-white font-medium"
          >
            Stop
          </button>
        )}
      </div>

      {/* Video surface */}
      <div className="relative flex-1 min-h-0 bg-black rounded overflow-hidden flex items-center justify-center">
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          autoPlay
          muted
          playsInline
        />
        {!isLive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
            {isBusy ? (
              <>
                <svg className="w-8 h-8 animate-spin text-blue-400 mb-2" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span className="text-content-secondary text-xs">
                  {connState === 'starting' ? 'Starting video sidecar…' : 'Connecting…'}
                </span>
              </>
            ) : connState === 'error' ? (
              <span className="text-red-400 text-xs px-4">{error ?? 'Video error'}</span>
            ) : (
              <span className="text-content-tertiary text-xs px-4">
                Enter the aircraft RTSP URL and press Start
              </span>
            )}
          </div>
        )}

        {/* Live indicator */}
        {isLive && (
          <div className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-0.5 rounded bg-black/50">
            <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
            <span className="text-[10px] font-medium text-white uppercase tracking-wider">Live</span>
          </div>
        )}
      </div>

      {error && connState !== 'error' && (
        <div className="text-[11px] text-amber-400">{error}</div>
      )}
    </PanelContainer>
  );
}
