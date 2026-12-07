import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectStart, longestStillRun } from "./static-picture";

const frame = (value: number) => new Uint8Array(576).fill(value);

describe("longestStillRun", () => {
  test("finds the unchanged stretch", () => {
    expect(longestStillRun([frame(0), frame(90), frame(91), frame(90), frame(200)])).toEqual({ from: 1, length: 3 });
  });

  test("a slow fade is not standing still", () => {
    expect(longestStillRun([0, 1.5, 3, 4.5, 6, 7.5].map((v) => frame(Math.round(v * 2)))).length).toBe(1);
  });

  test("an unreadable sample breaks the run", () => {
    expect(longestStillRun([frame(5), frame(5), null, frame(5)]).length).toBe(2);
  });
});

const ffmpeg = Bun.which("ffmpeg");

describe.skipIf(!ffmpeg)("inspectStart", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  // 5.5 minutes of tiny HLS: either one picture for the whole time or a moving test pattern.
  async function playlist(source: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "still-"));
    dirs.push(dir);
    const out = path.join(dir, "playlist.m3u8");
    const proc = Bun.spawn(
      [
        ...["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-t", "330"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
        ...["-f", "hls", "-hls_time", "6", "-hls_list_size", "0", "-hls_segment_type", "fmp4", out],
      ],
      { stderr: "pipe" },
    );
    expect(await proc.exited).toBe(0);
    return out;
  }

  test("flags a splash screen and lets a moving picture through", async () => {
    expect(await inspectStart(await playlist("smptebars=size=320x180:rate=5"), 330)).toMatchObject({
      still: true,
      readable: 10,
    });
    // The test pattern repeats every few seconds, so scroll it to make every sample differ.
    expect(
      await inspectStart(await playlist("testsrc2=size=320x180:rate=5,scroll=horizontal=0.0013"), 330),
    ).toMatchObject({ still: false, readable: 10 });
  }, 120_000);
});
