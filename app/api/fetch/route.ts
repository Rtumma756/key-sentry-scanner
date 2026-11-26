// Website fetcher for the Timed sweep (public-websites area).
// GET /api/fetch?url=<encoded> -> the page as plain text.
//
// Browsers block cross-site reads (CORS), so the sweep cannot fetch a
// public website directly from the visitor's tab. This route fetches it
// server-side and hands back only the text.
//
// Safety limits (see lib/fetch-guard.ts for the URL rules):
//   - http/https only; localhost and private / loopback / link-local
//     addresses refused — every redirect target is re-checked too.
//   - At most 3 redirects.
//   - 10-second timeout.
//   - Response capped at 500 KB (413 when over).
//   - Text pages only — images, video, audio, PDFs, archives refused.
//   - No storage: nothing is written anywhere, and no page content is
//     logged. The response is not cached (no-store).

import { NextResponse } from "next/server";
import { checkFetchUrl } from "@/lib/fetch-guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_REDIRECTS = 3;
const MAX_BYTES = 500 * 1024;
const TIMEOUT_MS = 10_000;

const BLOCKED_CONTENT_TYPES = [
  "image/",
  "video/",
  "audio/",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/x-",
  "application/octet-stream",
];

export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("url");
  if (!raw) {
    return NextResponse.json(
      { error: "Missing ?url= parameter." },
      { status: 400 },
    );
  }
  const first = checkFetchUrl(raw);
  if (!first.ok) {
    return NextResponse.json({ error: first.reason }, { status: 400 });
  }
  let url = first.url;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(url, {
        redirect: "manual",
        signal: controller.signal,
        cache: "no-store",
        headers: {
          "User-Agent":
            "KeySentry-Scanner/0.1 (+https://key-sentry-scanner.vercel.app)",
          Accept: "text/*, application/json, */*;q=0.1",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) break;
        if (hop === MAX_REDIRECTS) {
          return NextResponse.json(
            { error: "Too many redirects (max 3)." },
            { status: 502 },
          );
        }
        const next = checkFetchUrl(new URL(location, url).toString());
        if (!next.ok) {
          return NextResponse.json({ error: next.reason }, { status: 400 });
        }
        url = next.url;
        continue;
      }
      break;
    }
    if (!res) {
      return NextResponse.json(
        { error: "No response from that site." },
        { status: 502 },
      );
    }
    if (!res.ok) {
      return NextResponse.json(
        { error: `That site answered HTTP ${res.status}.` },
        { status: 502 },
      );
    }
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (
      BLOCKED_CONTENT_TYPES.some((blocked) => contentType.startsWith(blocked))
    ) {
      return NextResponse.json(
        { error: "That URL is not a text page." },
        { status: 415 },
      );
    }
    const reader = res.body?.getReader();
    if (!reader) {
      return NextResponse.json(
        { error: "That site sent no page." },
        { status: 502 },
      );
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > MAX_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Already closed — nothing to do.
          }
          return NextResponse.json(
            { error: "That page is over the 500 KB limit." },
            { status: 413 },
          );
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    return new Response(text, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return NextResponse.json(
        { error: "That site took over 10 seconds to answer." },
        { status: 504 },
      );
    }
    return NextResponse.json(
      { error: "Could not fetch that page." },
      { status: 502 },
    );
  } finally {
    clearTimeout(timer);
  }
}
