import { NextResponse } from "next/server";

/**
 * POST /api/genie-live-token — mint a short-lived ephemeral token for
 * Gemini Live (Talk mode), locked to gemini-3.8-live, AUDIO only.
 *
 * The long-lived key lives ONLY in the server env var GEMINI_API_KEY —
 * it is never sent to the browser, never logged, never echoed in any
 * response. The browser gets a single-use token that expires 30 minutes
 * after minting and can only start a new session within 1 minute.
 *
 * No key configured -> clean 503 { error: "not_configured" } and Talk
 * falls back to the browser voice path. Upstream 429 -> 429
 * { error: "rate_limited" } (free tier temporarily unavailable).
 * Any other upstream failure -> 502 { error: "token_unavailable" }.
 * No stack traces, no key material, ever.
 *
 * GET /api/genie-live-token — lightweight configured check, no token
 * minted: { configured: boolean }. Talk entry uses it to decide whether
 * the Live path + free-tier note show, even before mic permission.
 *
 * Wire shape (verified against the live endpoint Nov 29, 2026): the
 * REST field for the constraints is `bidiGenerateContentSetup` — the
 * SDK name `liveConnectConstraints` is NOT a valid REST field and
 * Google rejects the request with "Unknown name ... at 'auth_token'"
 * (that was the live 502: the key was present, the payload was
 * refused). `fieldMask` locks ONLY the model and the audio modality:
 * everything else in the setup (system instruction, tools,
 * transcriptions, session resumption) still comes from the Live
 * connection itself, so per-language grounding keeps working. Without
 * a fieldMask the token's setup would replace the connection's setup
 * entirely and the session would lose its instructions.
 *
 * Test hook (no production effect): GEMINI_AUTH_TOKENS_URL overrides
 * the Google endpoint, so the Playwright suite can point the route at
 * a local stub and prove the token is returned and the key is not.
 */
export const dynamic = "force-dynamic";

const LIVE_MODEL = "gemini-3.8-live";
const AUTH_TOKENS_URL =
  process.env.GEMINI_AUTH_TOKENS_URL ??
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

type TokenResult =
  | { ok: true; token: string }
  | { ok: false; status: number; error: string; reason: string };

function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

export async function POST(): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "voice_key_missing" },
      { status: 503 },
    );
  }
  let upstream: Response;
  try {
    upstream = await fetch(AUTH_TOKENS_URL, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        uses: 1,
        expireTime: isoIn(30),
        newSessionExpireTime: isoIn(1),
        // See the header comment: the wire field is
        // bidiGenerateContentSetup, and fieldMask locks only the model
        // + audio modality so the connection's own system instruction,
        // tools and session resumption still apply.
        fieldMask: "model,generationConfig.responseModalities",
        bidiGenerateContentSetup: {
          model: `models/${LIVE_MODEL}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
          },
        },
      }),
    });
  } catch {
    return NextResponse.json(
      { error: "token_unavailable", reason: "upstream_unreachable" },
      { status: 502 },
    );
  }
  if (!upstream.ok) {
    if (upstream.status === 429) {
      return NextResponse.json(
        { error: "rate_limited", reason: "free_tier_unavailable" },
        { status: 429 },
      );
    }
    return NextResponse.json(
      {
        error: "token_unavailable",
        reason: "upstream_error",
        upstreamStatus: upstream.status,
      },
      { status: 502 },
    );
  }
  let data: unknown;
  try {
    data = await upstream.json();
  } catch {
    return NextResponse.json(
      { error: "token_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const name =
    data && typeof data === "object" && "name" in data
      ? (data as { name?: unknown }).name
      : undefined;
  if (typeof name !== "string" || !name) {
    return NextResponse.json(
      { error: "token_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const result: TokenResult = { ok: true, token: name };
  return NextResponse.json({ token: result.token });
}

/** Lightweight configured check — mints no token, calls no upstream. */
export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(process.env.GEMINI_API_KEY) });
}
