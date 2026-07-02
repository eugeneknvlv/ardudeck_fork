/**
 * rAF-throttled BGRA frame renderer for VideoPanel.
 */

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { bgraToRgbaInto, paintFrameContained } from '../lib/video-frame-canvas';

export interface PendingVideoFrame {
  width: number;
  height: number;
  data: ArrayBuffer;
}

export function useVideoFrameRenderer(
  containerRef: RefObject<HTMLElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
) {
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rgbaScratchRef = useRef<Uint8ClampedArray | null>(null);
  const pendingRef = useRef<PendingVideoFrame | null>(null);
  const rafRef = useRef<number>(0);
  const deliverRef = useRef(true);

  const drawFrame = useCallback((width: number, height: number, data: ArrayBuffer) => {
    const display = canvasRef.current;
    const container = containerRef.current;
    if (!display || !container) return;

    let frameCanvas = frameCanvasRef.current;
    if (!frameCanvas || frameCanvas.width !== width || frameCanvas.height !== height) {
      frameCanvas = document.createElement('canvas');
      frameCanvas.width = width;
      frameCanvas.height = height;
      frameCanvasRef.current = frameCanvas;
    }

    const fctx = frameCanvas.getContext('2d');
    if (!fctx) return;

    const bgra = new Uint8Array(data);
    const rgba = bgraToRgbaInto(bgra, rgbaScratchRef);
    fctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    paintFrameContained(frameCanvas, display, container);
  }, [canvasRef, containerRef]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      if (!deliverRef.current) return;
      const pending = pendingRef.current;
      if (!pending) return;
      drawFrame(pending.width, pending.height, pending.data);
    });
  }, [drawFrame]);

  const pushFrame = useCallback((frame: PendingVideoFrame) => {
    pendingRef.current = frame;
    scheduleDraw();
  }, [scheduleDraw]);

  const setDeliver = useCallback((enabled: boolean) => {
    deliverRef.current = enabled;
    if (enabled && pendingRef.current) scheduleDraw();
  }, [scheduleDraw]);

  const repaintLast = useCallback(() => {
    const last = frameCanvasRef.current;
    const display = canvasRef.current;
    const container = containerRef.current;
    if (last && display && container) {
      paintFrameContained(last, display, container);
    }
  }, [canvasRef, containerRef]);

  const clear = useCallback(() => {
    pendingRef.current = null;
    frameCanvasRef.current = null;
    rgbaScratchRef.current = null;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }, [canvasRef]);

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  }, []);

  return { pushFrame, repaintLast, clear, setDeliver, frameCanvasRef };
}
