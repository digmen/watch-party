import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { VideoCacheService } from "./video-cache.service";
import { VideoPrefetchProcessor } from "./video-prefetch.processor";

// The whole download path against a local "CDN": a real ffmpeg, a real cache directory, fake database.

let root: string;
let server: ReturnType<typeof Bun.serve>;

async function makeSource(name: string, filter: string): Promise<void> {
  const dir = path.join(root, name);
  await Bun.$`mkdir -p ${dir}`;
  const proc = Bun.spawn([
    "ffmpeg",
    ...["-v", "error", "-f", "lavfi", "-i", filter, "-t", "420"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
    ...["-f", "hls", "-hls_time", "6", "-hls_list_size", "0", path.join(dir, "playlist.m3u8")],
  ]);
  expect(await proc.exited).toBe(0);
}

// One scripted run: `served` names what the CDN hands out on each successive fetch.
async function run(served: string[]) {
  const statuses: string[] = [];
  const fetched: string[] = [];
  const db = {
    update: () => ({
      set: (values: { status?: string }) => ({
        where: async () => {
          if (values.status) statuses.push(values.status);
        },
      }),
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  };
  const cache = new VideoCacheService({ get: () => path.join(root, "cache") } as never);
  const resolver = {
    isExtractorHost: () => false,
    resolveForFetch: async () => {
      const name = served[Math.min(fetched.length, served.length - 1)] as string;
      fetched.push(name);
      return { kind: "direct_mp4", playbackUrl: `${server.url}${name}/playlist.m3u8`, headers: {} };
    },
  };
  class Processor extends VideoPrefetchProcessor {
    protected override stillRetryPauseMs = 0;
    protected override async openProxy(url: string) {
      return { manifestUrl: url, expectedSeconds: 420, close: () => {} };
    }
  }
  const processor = new Processor(db as never, cache, resolver as never, {} as never, {} as never);
  const hash = `run-${served.join("-")}`;
  await processor.process({ data: { assetId: "a", assetHash: hash, sourceUrl: "https://films.test/1" } } as never);
  return { statuses, fetched, seconds: await cache.playlistSeconds(hash) };
}

describe.skipIf(!Bun.which("ffmpeg"))("film download with a splash instead of the film", () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "still-"));
    await makeSource("splash", "smptebars=size=320x180:rate=5");
    await makeSource("film", "testsrc2=size=320x180:rate=5,scroll=horizontal=0.0013");
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        await Bun.sleep(40);
        return new Response(Bun.file(path.join(root, new URL(req.url).pathname)));
      },
    });
  }, 120_000);

  afterAll(async () => {
    server?.stop(true);
    await rm(root, { recursive: true, force: true });
  });

  test("a good film is fetched once and shown", async () => {
    const result = await run(["film"]);
    expect(result.fetched).toEqual(["film"]);
    expect(result.statuses).toEqual(["processing", "ready"]);
    expect(result.seconds).toBeGreaterThan(400);
  }, 120_000);

  test("a splash is thrown away and the film fetched again", async () => {
    const result = await run(["splash", "film"]);
    expect(result.fetched).toEqual(["splash", "film"]);
    expect(result.statuses).toEqual(["processing", "ready"]);
    expect(result.seconds).toBeGreaterThan(400);
  }, 120_000);

  test("after three tries the video is shown as it is", async () => {
    const result = await run(["splash"]);
    expect(result.fetched).toEqual(["splash", "splash", "splash"]);
    expect(result.statuses).toEqual(["processing", "ready"]);
  }, 120_000);
});
