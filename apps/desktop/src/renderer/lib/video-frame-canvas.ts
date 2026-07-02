/** GStreamer MP-style frames are BGRA; canvas ImageData expects RGBA. */
export function bgraToRgba(bgra: Uint8Array): Uint8ClampedArray {
  const scratch: { current: Uint8ClampedArray | null } = { current: null };
  return bgraToRgbaInto(bgra, scratch);
}

/** Convert BGRA → RGBA reusing a scratch buffer when size matches. */
export function bgraToRgbaInto(
  bgra: Uint8Array,
  scratchRef: { current: Uint8ClampedArray | null },
): Uint8ClampedArray {
  let rgba = scratchRef.current;
  if (!rgba || rgba.length !== bgra.length) {
    rgba = new Uint8ClampedArray(bgra.length);
    scratchRef.current = rgba;
  }
  for (let i = 0; i < bgra.length; i += 4) {
    rgba[i] = bgra[i + 2]!;
    rgba[i + 1] = bgra[i + 1]!;
    rgba[i + 2] = bgra[i]!;
    rgba[i + 3] = bgra[i + 3]!;
  }
  return rgba;
}

/** Fit source rect inside destination preserving aspect ratio (letterbox / pillarbox). */
export function containRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): { x: number; y: number; w: number; h: number } {
  const scale = Math.min(dstW / srcW, dstH / srcH);
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  return {
    x: Math.round((dstW - w) / 2),
    y: Math.round((dstH - h) / 2),
    w,
    h,
  };
}

/** Paint a source frame canvas centered with black bars. */
export function paintFrameContained(
  frameCanvas: HTMLCanvasElement,
  display: HTMLCanvasElement,
  container: HTMLElement,
): void {
  const displayW = Math.max(1, container.clientWidth);
  const displayH = Math.max(1, container.clientHeight);
  if (display.width !== displayW || display.height !== displayH) {
    display.width = displayW;
    display.height = displayH;
  }

  const dctx = display.getContext('2d');
  if (!dctx || frameCanvas.width < 1 || frameCanvas.height < 1) return;

  const { x, y, w, h } = containRect(frameCanvas.width, frameCanvas.height, displayW, displayH);
  dctx.fillStyle = '#000';
  dctx.fillRect(0, 0, displayW, displayH);
  dctx.drawImage(frameCanvas, x, y, w, h);
}
