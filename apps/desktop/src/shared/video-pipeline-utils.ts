/** Placeholder replaced with the native video window handle (decimal). */
export const HWND_PLACEHOLDER = '{HWND}';

/** Example pipeline shown as a grey placeholder in the manual-entry dialog. */
export const PIPELINE_PLACEHOLDER =
  'rtspsrc location=rtsp://192.168.144.119/stream/live?dev=0 latency=41 udp-reconnect=1 timeout=0 do-retransmission=false ! ' +
  'application/x-rtp ! decodebin ! queue max-size-buffers=1 leaky=2 ! ' +
  'videoconvert ! video/x-raw,format=BGRA ! appsink name=outsink sync=false';

/** Legacy default (kept for saved-config naming helpers). */
export const DEFAULT_MP_PIPELINE = PIPELINE_PLACEHOLDER;

/** Derive a filesystem-safe config name from a pipeline string. */
export function pipelineToConfigName(pipeline: string, maxLen = 56): string {
  const oneLine = pipeline.replace(/\s+/g, ' ').trim();
  const sanitized = oneLine.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (sanitized.length <= maxLen) return sanitized;
  return `${sanitized.slice(0, maxLen - 1)}…`;
}

/** Split a gst-launch pipeline string into argv tokens (respects double quotes). */
export function tokenizePipeline(pipeline: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuote = false;

  for (let i = 0; i < pipeline.length; i++) {
    const ch = pipeline.charAt(i);
    if (ch === '"') {
      inQuote = !inQuote;
      current += ch;
    } else if (/\s/.test(ch) && !inQuote) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** Default appsink element name when the pipeline does not set `name=`. */
export const APPSINK_NAME = 'outsink';

/** Read `appsink name=...` from a pipeline string, if present. */
export function extractAppsinkName(pipeline: string): string | null {
  const m = pipeline.match(/\bappsink\b[^!]*\bname\s*=\s*(\w+)/i);
  return m?.[1] ?? null;
}

/** Named sink passed to the native embed helper (gst_video_overlay_set_window_handle). */
export const NATIVE_VIDEO_SINK_NAME = 'ardudeckvideosink';

/** Pick the platform GStreamer video sink element for embedding. */
export function nativeVideoSinkElement(_hwnd: number): string {
  if (process.platform === 'win32') {
    // GStreamer 1.28+: no hwnd= property — HWND is set via GstVideoOverlay API.
    return `d3d11videosink name=${NATIVE_VIDEO_SINK_NAME} sync=false`;
  }
  if (process.platform === 'darwin') {
    return `osxvideosink sync=false`;
  }
  return `xvimagesink sync=false`;
}

/**
 * Prepare a user pipeline for appsink frame capture (active video path).
 * Ensures an `appsink` tail exists; adds `name=outsink` only when no name is set.
 */
export function pipelineForAppsink(pipeline: string): string {
  let p = pipeline.trim();
  if (!p) return p;

  p = p.split(HWND_PLACEHOLDER).join('');

  p = p.replace(
    /\s*!\s*(d3d11videosink|d3dvideosink|glimagesink|autovideosink|osxvideosink|xvimagesink)\b.*$/i,
    '',
  );

  if (/\bappsink\b/i.test(p)) {
    if (!/\bappsink\b[^!]*\bname\s*=/i.test(p)) {
      p = p.replace(/\bappsink\b/i, `appsink name=${APPSINK_NAME}`);
    }
  } else {
    p = `${p} ! videoconvert ! video/x-raw,format=BGRA ! appsink name=${APPSINK_NAME} sync=false max-buffers=1 drop=true`;
  }

  p = p.replace(/location=(rtsp:\/\/[^\s"!]+)/gi, 'location="$1"');
  return p;
}

/**
 * Prepare a user pipeline for native display: substitute `{HWND}` and replace
 * Mission Planner's `appsink` tail with a platform video sink.
 * Reserved for optional low-latency native HWND mode — not used by default.
 */
export function pipelineForNativeSink(pipeline: string, hwnd: number): string {
  let p = pipeline.trim();
  if (!p) return p;

  p = p.split(HWND_PLACEHOLDER).join(String(hwnd));

  if (/\bappsink\b/i.test(p)) {
    p = p.replace(/\s*!\s*appsink\b.*$/i, '');
  }

  // Drop any existing native sink tail (e.g. saved d3dvideosink hwnd=... configs).
  p = p.replace(
    /\s*!\s*(d3d11videosink|d3dvideosink|glimagesink|autovideosink|osxvideosink|xvimagesink)\b.*$/i,
    '',
  );

  const sink = nativeVideoSinkElement(hwnd);
  p = `${p} ! ${sink}`;

  // gst-launch requires quoted RTSP URLs on Windows.
  p = p.replace(/location=(rtsp:\/\/[^\s"!]+)/gi, 'location="$1"');

  return p;
}
