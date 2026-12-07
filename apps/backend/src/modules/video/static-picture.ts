import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Film CDNs sometimes serve a still "download our app" splash in place of the film itself (seen on
// 07.12.2026: the first 29 minutes of a 122-minute film). Duration and codecs look normal, so the only
// way to notice is to look at the picture: sample small grey frames and look for a long unchanged run.

const FRAME_BYTES = 32 * 18;
// Mean difference per pixel (0-255) under which two samples are the same picture.
const SAME_PICTURE = 2;

// The start of a film is checked before anyone is allowed to see it.
export const START_WINDOW_SECONDS = 330;
const START_STEP_SECONDS = 30;
const START_STATIC_SAMPLES = 8; // three and a half minutes without any change

function difference(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

// Longest run of consecutive samples showing the picture the run started with (comparing with the
// first one, not the previous one, so a slow fade does not count as standing still).
export function longestStillRun(frames: Array<Uint8Array | null>): { from: number; length: number } {
  let best = { from: 0, length: 0 };
  let from = 0;
  for (let i = 0; i < frames.length; i++) {
    const first = frames[from];
    const frame = frames[i];
    if (!frame || !first || difference(first, frame) >= SAME_PICTURE) from = i;
    if (frames[i] && i - from + 1 > best.length) best = { from, length: i - from + 1 };
  }
  return best;
}

async function grabFrame(playlist: string, second: number): Promise<Uint8Array | null> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-allowed_extensions",
      "ALL",
      // The nearest keyframe is enough, and decoding only that keeps this cheap on a small server.
      "-noaccurate_seek",
      "-ss",
      String(second),
      "-i",
      playlist,
      "-an",
      "-frames:v",
      "1",
      "-vf",
      "scale=32:18,format=gray",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const timer = setTimeout(() => proc.kill(), 20_000);
  try {
    const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
    return bytes.length === FRAME_BYTES ? bytes : null;
  } finally {
    clearTimeout(timer);
  }
}

// ffmpeg cannot seek in a playlist that is still growing, so it reads a closed copy of it.
async function withClosedCopy<T>(playlistPath: string, run: (copy: string) => Promise<T>): Promise<T> {
  const copy = path.join(path.dirname(playlistPath), "check.m3u8");
  const text = await readFile(playlistPath, "utf8");
  await writeFile(copy, text.includes("#EXT-X-ENDLIST") ? text : `${text}#EXT-X-ENDLIST\n`);
  try {
    return await run(copy);
  } finally {
    await rm(copy, { force: true });
  }
}

async function sample(playlistPath: string, step: number, until: number): Promise<Array<Uint8Array | null>> {
  return withClosedCopy(playlistPath, async (copy) => {
    const frames: Array<Uint8Array | null> = [];
    for (let second = step; second < until; second += step) frames.push(await grabFrame(copy, second));
    return frames;
  });
}

export async function inspectStart(
  playlistPath: string,
  seconds: number,
): Promise<{ still: boolean; readable: number; samples: number }> {
  const frames = await sample(playlistPath, START_STEP_SECONDS, Math.min(seconds, START_WINDOW_SECONDS));
  return {
    still: longestStillRun(frames).length >= START_STATIC_SAMPLES,
    readable: frames.filter(Boolean).length,
    samples: frames.length,
  };
}

// The whole file, one sample a minute: returns the first second of a 4+ minute still stretch.
export async function findStillStretch(
  playlistPath: string,
  seconds: number,
): Promise<{ fromSecond: number; seconds: number } | null> {
  const step = 60;
  const run = longestStillRun(await sample(playlistPath, step, seconds));
  return run.length >= 5 ? { fromSecond: (run.from + 1) * step, seconds: (run.length - 1) * step } : null;
}
