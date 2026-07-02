/** Binary frame header written by gst_video_appsink.py to stdout. */

export const VIDEO_FRAME_MAGIC = Buffer.from('GFRM');
export const VIDEO_FRAME_HEADER_SIZE = 12;

export interface ParsedVideoFrame {
  width: number;
  height: number;
  data: Buffer;
}

export function parseVideoFrameStream(
  chunk: Buffer,
  carry: Buffer,
): { frames: ParsedVideoFrame[]; rest: Buffer } {
  let buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
  const frames: ParsedVideoFrame[] = [];

  while (buf.length >= VIDEO_FRAME_HEADER_SIZE) {
    if (!buf.subarray(0, 4).equals(VIDEO_FRAME_MAGIC)) {
      const next = buf.indexOf(VIDEO_FRAME_MAGIC);
      if (next < 0) {
        buf = Buffer.alloc(0);
        break;
      }
      buf = buf.subarray(next);
      if (buf.length < VIDEO_FRAME_HEADER_SIZE) break;
    }

    const width = buf.readUInt32LE(4);
    const height = buf.readUInt32LE(8);
    const payload = width * height * 4;
    if (width === 0 || height === 0 || payload > 64 * 1024 * 1024) {
      buf = buf.subarray(1);
      continue;
    }

    const total = VIDEO_FRAME_HEADER_SIZE + payload;
    if (buf.length < total) break;

    frames.push({
      width,
      height,
      data: buf.subarray(VIDEO_FRAME_HEADER_SIZE, total),
    });
    buf = buf.subarray(total);
  }

  return { frames, rest: buf };
}
