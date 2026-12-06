// Some DASH CDNs (the ones film sites sit on) answer 404 for segments that do exist: a segment is
// missing for a few seconds on one mirror and present on the other, then the other way round.
// ffmpeg treats the first miss as final — after 100 quick misses it quietly ends the stream with
// exit code 0, so a two-hour film arrives as 29 minutes and looks "fully downloaded".
//
// This puts a tiny local proxy between ffmpeg and the CDN: ffmpeg is given a rewritten manifest
// whose only BaseURL is the proxy, and the proxy asks every mirror in turn and retries with a
// pause before it lets a miss through.

const MAX_ROUNDS = 10;
const ROUND_PAUSE_MS = 3_000;

export interface DashRetryProxy {
  manifestUrl: string;
  expectedSeconds: number | null;
  close: () => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startDashRetryProxy(
  manifestUrl: string,
  headers: Record<string, string>,
): Promise<DashRetryProxy | null> {
  let text: string;
  try {
    const res = await fetch(manifestUrl, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    text = await res.text();
  } catch {
    return null;
  }
  if (!text.includes("<MPD")) return null;

  const bases = [...text.matchAll(/<BaseURL>\s*([^<\s]+)\s*<\/BaseURL>/g)]
    .map((m) => (m[1] as string).replace(/&amp;/g, "&"))
    .filter((b) => /^https?:\/\//i.test(b));
  if (bases.length === 0) return null; // segments are relative to the manifest URL — nothing to mirror

  const dur = text.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/);
  const expectedSeconds = dur ? Number(dur[1] ?? 0) * 3600 + Number(dur[2] ?? 0) * 60 + Number(dur[3] ?? 0) : null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/manifest.mpd") {
        const rewritten = text
          .replace(/<BaseURL>[\s\S]*?<\/BaseURL>\s*/g, "")
          .replace(/(<Period\b)/, `<BaseURL>${url.origin}/seg/</BaseURL>\n  $1`);
        return new Response(rewritten, { headers: { "content-type": "application/dash+xml" } });
      }
      if (!url.pathname.startsWith("/seg/")) return new Response("not found", { status: 404 });
      const rest = url.pathname.slice("/seg/".length) + url.search;
      let lastStatus = 502;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        for (const base of bases) {
          try {
            const res = await fetch(base + rest, { headers, signal: AbortSignal.timeout(30_000) });
            if (res.ok) {
              return new Response(res.body, {
                status: 200,
                headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
              });
            }
            lastStatus = res.status;
            await res.body?.cancel();
          } catch {
            lastStatus = 502;
          }
        }
        await sleep(ROUND_PAUSE_MS);
      }
      return new Response("segment unavailable", { status: lastStatus });
    },
  });

  return {
    manifestUrl: `http://127.0.0.1:${server.port}/manifest.mpd`,
    expectedSeconds,
    close: () => server.stop(true),
  };
}
