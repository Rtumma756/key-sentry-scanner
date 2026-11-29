/**
 * Gemini Live Talk engine for KeySentry Scanner Genie — the "live voice" path.
 *
 * Ported from IndiaInvest's lib/genie-live.ts, English only (no language
 * toggle, no Telugu/Gujarati anywhere).
 *
 * Why this exists: the Web Speech API cannot reach Gemini voice quality,
 * and on iOS Safari its speech recognition is limited. Gemini Live is a
 * native speech-to-speech session: it listens AND speaks, with barge-in
 * (interrupt Genie mid-sentence) and sub-second turn-taking.
 *
 * Free tier: model gemini-3.8-live on the Gemini free tier ($0 at the
 * user's usage; input/output audio free up to the published caps, hard
 * stop on 429 — no charge). The browser never sees the API key: the
 * session connects with a short-lived ephemeral token minted by
 * /api/genie-live-token (single use, 1 minute to start, 30 min expiry).
 *
 * Audio: mic via getUserMedia + AudioWorklet, resampled to 16 kHz PCM
 * in the worklet; model audio comes back as 24 kHz PCM and is played
 * gaplessly through scheduled AudioContext buffers. Barge-in stops
 * playback the moment the server says the user interrupted.
 *
 * Safety valves (an open mic bills input, and a session can run away):
 *  - idle auto-end: ~60 s with no user speech and no model speech ends
 *    the session (mandatory);
 *  - max session: a proactive resumption reconnect at ~9 minutes, so
 *    the server never force-closes the call mid-sentence (GoAway is
 *    handled the same way);
 *  - one automatic reconnect on an unexpected drop, using the session
 *    resumption handle + a fresh token; after that the failure is
 *    surfaced honestly and Talk falls back (browser voice / Type).
 *
 * Test hook (no production effect): when `window.__GENIE_LIVE_TEST__`
 * is set, `connect` is taken from there instead of the real SDK, and
 * `idleMs` overrides the idle timeout — the Playwright suite drives
 * the whole engine through a mock transport this way.
 */
import {
  GoogleGenAI,
  Modality,
  type FunctionDeclaration,
  type LiveServerMessage,
  type Session,
  type Tool,
} from "@google/genai";

/** English only — this app has no language toggle. */
export type Lang = "en";

export const LIVE_MODEL = "gemini-3.8-live";
/** Mic in: 16 kHz 16-bit PCM mono. Model out: 24 kHz 16-bit PCM mono. */
export const LIVE_INPUT_RATE = 16000;
export const LIVE_OUTPUT_RATE = 24000;
/** Silence (no user speech, no model speech) that ends the session. */
export const LIVE_IDLE_END_MS = 60_000;
/** Proactive resumption reconnect before the server ends a long call. */
export const LIVE_MAX_SESSION_MS = 9 * 60 * 1000;

export type LiveVoiceState = "connecting" | "listening" | "speaking" | "ended";
export type LiveFailureKind =
  | "no-key"
  | "rate-limited"
  | "unavailable"
  | "mic-denied"
  | "unsupported";

export interface LiveEngineCallbacks {
  onState: (state: LiveVoiceState) => void;
  onUserTranscript: (text: string, isFinal: boolean) => void;
  onModelTranscript: (text: string, isFinal: boolean) => void;
  onTurnComplete: (userText: string, modelText: string) => void;
  onFailure: (kind: LiveFailureKind) => void;
  onIdleEnd: () => void;
}

export type LiveToolHandler = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface LiveFetchTokenResult {
  token?: string;
  /** "no-key" | "rate-limited" | "unavailable" — mirrors the token route. */
  error?: string;
}

export interface LiveSessionLike {
  sendRealtimeInput: (params: { audio?: { data?: string; mimeType?: string } }) => void;
  sendClientContent: (params: {
    turns?: Array<{ role: string; parts: Array<{ text: string }> }>;
    turnComplete?: boolean;
  }) => void;
  sendToolResponse: (params: {
    functionResponses: Array<{
      id?: string;
      name?: string;
      response?: Record<string, unknown>;
    }>;
  }) => void;
  sendContextUpdate: (params: { systemInstruction?: string }) => void;
  close: () => void;
}

export interface LiveTransport {
  connect: (opts: {
    model: string;
    config: Record<string, unknown>;
    callbacks: {
      onopen: () => void;
      onmessage: (msg: LiveServerMessage) => void;
      onerror: (e: unknown) => void;
      onclose: () => void;
    };
  }) => Promise<LiveSessionLike>;
}

interface TestHook {
  connect?: LiveTransport["connect"];
  idleMs?: number;
}

function getTestHook(): TestHook | null {
  if (typeof window === "undefined") return null;
  const hook = (window as unknown as { __GENIE_LIVE_TEST__?: TestHook }).__GENIE_LIVE_TEST__;
  return hook && typeof hook === "object" ? hook : null;
}

/** AudioWorklet processor: resample mic input to 16 kHz Int16 PCM. */
const CAPTURE_WORKLET = `
class GenieCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.carry = new Float32Array(0);
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    const out = [];
    while (this.pos + 1 < this.carry.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
      this.pos += this.step;
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    if (out.length > 0) {
      const pcm = new Int16Array(out.length);
      for (let n = 0; n < out.length; n++) {
        const s = Math.max(-1, Math.min(1, out[n]));
        pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('genie-capture', GenieCaptureProcessor);
`;

function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToPcm(b64: string): Int16Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function isRateLimitError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /429|RESOURCE_EXHAUSTED|quota|exceeded/i.test(msg);
}

export interface GenieLiveOptions {
  fetchToken: () => Promise<LiveFetchTokenResult>;
  lang: Lang;
  systemInstruction: string;
  tools: Tool[];
  onToolCall: LiveToolHandler;
  callbacks: LiveEngineCallbacks;
  /** Idle auto-end override (tests only) — defaults to LIVE_IDLE_END_MS. */
  idleMs?: number;
}

export class GenieLiveSession {
  private opts: GenieLiveOptions;
  private session: LiveSessionLike | null = null;
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private playSources = new Set<AudioBufferSourceNode>();
  private playCursor = 0;
  private resumptionHandle: string | null = null;
  private state: LiveVoiceState = "connecting";
  private ended = false;
  private reconnectAttempts = 0;
  private lastActivityAt = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private userTranscript = "";
  private modelTranscript = "";
  private pendingLangCheck: Lang | null = null;

  constructor(opts: GenieLiveOptions) {
    this.opts = opts;
  }

  private setState(s: LiveVoiceState) {
    if (this.state === s) return;
    this.state = s;
    this.opts.callbacks.onState(s);
    this.debug();
  }

  /** Test-only: expose state + playback activity when the test hook is
   * present, so Playwright can prove barge-in stops playback and the
   * idle timer ends the session. No production effect. */
  private debug() {
    if (typeof window === "undefined" || !getTestHook()) return;
    (window as unknown as { __GENIE_LIVE_DEBUG__?: unknown }).__GENIE_LIVE_DEBUG__ = {
      state: this.state,
      playing: this.playSources.size > 0,
      hasResumptionHandle: this.resumptionHandle !== null,
    };
  }

  private touchActivity() {
    this.lastActivityAt = Date.now();
  }

  /** Start the session: token -> mic -> Live connect. */
  async start(): Promise<void> {
    if (this.ended) return;
    this.setState("connecting");
    this.touchActivity();
    if (
      typeof window === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      !(window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) ||
      !window.WebSocket
    ) {
      this.fail("unsupported");
      return;
    }
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    try {
      await this.startMic();
    } catch (e) {
      if (this.ended) return;
      const name = e instanceof Error ? e.name : "";
      this.fail(name === "NotAllowedError" || name === "SecurityError" ? "mic-denied" : "unsupported");
      return;
    }
    if (this.ended) return;
    try {
      await this.connectLive(tokenResult.token, null);
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
      return;
    }
    this.startTimers();
  }

  private async connectLive(token: string, resumptionHandle: string | null): Promise<void> {
    const config: Record<string, unknown> = {
      responseModalities: [Modality.AUDIO],
      systemInstruction: this.opts.systemInstruction,
      tools: this.opts.tools,
      sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
    const callbacks = {
      onopen: () => {
        this.touchActivity();
        this.setState("listening");
      },
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: unknown) => {
        if (this.ended) return;
        if (isRateLimitError(e)) {
          this.fail("rate-limited");
          return;
        }
        this.handleUnexpectedClose();
      },
      onclose: () => {
        if (this.ended) return;
        this.handleUnexpectedClose();
      },
    };
    const hook = getTestHook();
    if (hook?.connect) {
      this.session = await hook.connect({ model: LIVE_MODEL, config, callbacks });
    } else {
      const ai = new GoogleGenAI({
        apiKey: token,
        httpOptions: { apiVersion: "v1beta" },
      });
      this.session = (await ai.live.connect({
        model: LIVE_MODEL,
        config: config as never,
        callbacks: callbacks as never,
      })) as unknown as LiveSessionLike;
    }
  }

  private handleMessage(msg: LiveServerMessage) {
    if (this.ended) return;
    const content = msg.serverContent;
    if (msg.setupComplete) {
      this.touchActivity();
      this.setState("listening");
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      // Server will end the call soon — resume proactively instead.
      void this.reconnectWithResumption();
      return;
    }
    if (msg.toolCall?.functionCalls?.length) {
      this.touchActivity();
      void this.handleToolCalls(msg.toolCall.functionCalls);
    }
    if (content?.inputTranscription?.text) {
      const text = content.inputTranscription.text;
      this.touchActivity();
      this.userTranscript = (this.userTranscript + " " + text).trim();
      this.opts.callbacks.onUserTranscript(this.userTranscript, !!content.inputTranscription.finished);
    }
    if (content?.outputTranscription?.text) {
      const text = content.outputTranscription.text;
      this.touchActivity();
      this.modelTranscript = (this.modelTranscript + " " + text).trim();
      this.setState("speaking");
      this.opts.callbacks.onModelTranscript(this.modelTranscript, !!content.outputTranscription.finished);
    }
    const parts = content?.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inline = (part as { inlineData?: { data?: string; mimeType?: string } }).inlineData;
      if (inline?.data && (inline.mimeType ?? "").startsWith("audio/")) {
        this.touchActivity();
        this.setState("speaking");
        this.playAudio(inline.data);
      }
    }
    if (content?.interrupted) {
      // Barge-in: the user spoke over Genie — stop playback at once.
      this.stopPlayback();
      this.setState("listening");
      this.touchActivity();
    }
    if (content?.turnComplete) {
      this.finishTurn();
    }
  }

  private finishTurn() {
    const user = this.userTranscript.trim();
    const model = this.modelTranscript.trim();
    this.userTranscript = "";
    this.modelTranscript = "";
    this.setState("listening");
    this.touchActivity();
    if (!user && !model) return;
    this.opts.callbacks.onTurnComplete(user, model);
    // English only: no language check can fail, so the pending check
    // (if any) is simply cleared.
    this.pendingLangCheck = null;
  }

  private async handleToolCalls(
    calls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
  ) {
    const responses: Array<{ id?: string; name?: string; response?: Record<string, unknown> }> = [];
    for (const call of calls) {
      if (!call.name) continue;
      try {
        const result = await this.opts.onToolCall(call.name, call.args ?? {});
        responses.push({
          id: call.id,
          name: call.name,
          response: { output: result as Record<string, unknown> },
        });
      } catch {
        responses.push({
          id: call.id,
          name: call.name,
          response: { error: "tool failed" },
        });
      }
    }
    if (responses.length && this.session && !this.ended) {
      try {
        this.session.sendToolResponse({ functionResponses: responses });
      } catch {
        /* session closing — the turn will end on its own */
      }
    }
  }

  /** Re-instruct mid-session (English only): push a fresh snapshot as
   * context (no new turn). */
  setLanguage(lang: Lang, systemInstruction: string, snapshotText: string) {
    this.opts.systemInstruction = systemInstruction;
    this.pendingLangCheck = lang;
    if (!this.session || this.ended) return;
    try {
      this.session.sendClientContent({
        turns: [
          { role: "user", parts: [{ text: "From now on, reply in English only." }] },
          { role: "user", parts: [{ text: snapshotText }] },
        ],
        turnComplete: false,
      });
    } catch {
      /* session closing — the next connect uses the new instruction */
    }
  }

  /** Scan state changed mid-conversation: push the new snapshot. */
  pushSnapshot(snapshotText: string) {
    if (!this.session || this.ended) return;
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text: snapshotText }] }],
        turnComplete: false,
      });
    } catch {
      /* session closing — ignore */
    }
  }

  private async reconnectWithResumption() {
    if (this.ended || this.reconnectAttempts >= 1) return;
    this.reconnectAttempts++;
    await this.reconnect();
  }

  private async reconnect() {
    if (this.ended) return;
    this.closeSessionOnly();
    this.stopPlayback();
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    try {
      await this.connectLive(tokenResult.token, this.resumptionHandle);
      this.touchActivity();
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
    }
  }

  private handleUnexpectedClose() {
    if (this.ended) return;
    if (this.reconnectAttempts < 1 && this.resumptionHandle) {
      this.reconnectAttempts++;
      void this.reconnect();
      return;
    }
    this.fail("unavailable");
  }

  private startTimers() {
    const hook = getTestHook();
    const idleMs = this.opts.idleMs ?? hook?.idleMs ?? LIVE_IDLE_END_MS;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = setInterval(() => {
      if (this.ended) return;
      if (Date.now() - this.lastActivityAt > idleMs) {
        this.end("idle");
        this.opts.callbacks.onIdleEnd();
      }
    }, 1000);
    if (this.maxSessionTimer) clearTimeout(this.maxSessionTimer);
    this.maxSessionTimer = setTimeout(() => {
      if (!this.ended) void this.reconnectWithResumption();
    }, LIVE_MAX_SESSION_MS);
  }

  private async startMic(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    this.micStream = stream;
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) throw new Error("no AudioContext");
    const ctx = new AC();
    this.audioCtx = ctx;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* resume on next gesture */
      }
    }
    const source = ctx.createMediaStreamSource(stream);
    let node: AudioWorkletNode | ScriptProcessorNode | null = null;
    try {
      const blob = new Blob([CAPTURE_WORKLET], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const worklet = new AudioWorkletNode(ctx, "genie-capture");
      worklet.port.onmessage = (e: MessageEvent) => {
        if (this.ended || !this.session) return;
        const pcm = new Int16Array(e.data as ArrayBuffer);
        if (!pcm.length) return;
        try {
          this.session.sendRealtimeInput({
            audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
          });
        } catch {
          /* session closing */
        }
      };
      node = worklet;
    } catch {
      // AudioWorklet unavailable (older Safari) — ScriptProcessor fallback.
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / LIVE_INPUT_RATE;
      let carry = new Float32Array(0);
      let pos = 0;
      proc.onaudioprocess = (e) => {
        if (this.ended || !this.session) return;
        const input = e.inputBuffer.getChannelData(0);
        const merged = new Float32Array(carry.length + input.length);
        merged.set(carry, 0);
        merged.set(input, carry.length);
        carry = merged;
        const out: number[] = [];
        while (pos + 1 < carry.length) {
          const i = Math.floor(pos);
          const frac = pos - i;
          out.push(carry[i] + (carry[i + 1] - carry[i]) * frac);
          pos += ratio;
        }
        const consumed = Math.floor(pos);
        if (consumed > 0) {
          carry = carry.slice(consumed);
          pos -= consumed;
        }
        if (!out.length) return;
        const pcm = new Int16Array(out.length);
        for (let n = 0; n < out.length; n++) {
          const s = Math.max(-1, Math.min(1, out[n]));
          pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        try {
          this.session.sendRealtimeInput({
            audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
          });
        } catch {
          /* session closing */
        }
      };
      node = proc;
    }
    if (node) {
      source.connect(node);
      // ScriptProcessor needs a destination connection to run; the
      // worklet does not, but connecting a zero-gain node is harmless
      // for both and keeps one code path.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.captureNode = node;
    }
  }

  private playAudio(base64: string) {
    if (!this.audioCtx || this.ended) return;
    const ctx = this.audioCtx;
    let pcm: Int16Array;
    try {
      pcm = base64ToPcm(base64);
    } catch {
      return;
    }
    if (!pcm.length) return;
    const buffer = ctx.createBuffer(1, pcm.length, LIVE_OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const startAt = Math.max(this.playCursor, ctx.currentTime + 0.02);
    try {
      src.start(startAt);
    } catch {
      return;
    }
    this.playCursor = startAt + buffer.duration;
    this.playSources.add(src);
    this.debug();
    src.onended = () => {
      this.playSources.delete(src);
      this.debug();
    };
  }

  /** Barge-in / End: stop every scheduled playback buffer at once. */
  private stopPlayback() {
    for (const src of this.playSources) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.playSources.clear();
    if (this.audioCtx) this.playCursor = this.audioCtx.currentTime;
    this.debug();
  }

  private closeSessionOnly() {
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  }

  private fail(kind: LiveFailureKind) {
    if (this.ended) return;
    this.end("failed");
    this.opts.callbacks.onFailure(kind);
  }

  /** End everything: session, mic, audio, timers. One tap ends all voice. */
  end(_reason: "user" | "idle" | "failed" = "user") {
    if (this.ended) {
      this.setState("ended");
      return;
    }
    this.ended = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.maxSessionTimer) {
      clearTimeout(this.maxSessionTimer);
      this.maxSessionTimer = null;
    }
    this.stopPlayback();
    this.closeSessionOnly();
    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        /* ignore */
      }
      this.captureNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      this.micStream = null;
    }
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => undefined);
    }
    this.setState("ended");
  }
}

/** The function tool the model can call for anything not in the snapshot. */
export const SCAN_SNAPSHOT_TOOL: FunctionDeclaration = {
  name: "getScanSnapshot",
  description:
    "Get the latest KeySentry Scanner snapshot from the app's live data: whether a scan is running, the latest report's summary (finding counts by severity), the top findings with masked keys only, the timed-sweep state, and the app's limits. Call this when the user asks about anything not already in the conversation context, or when you need fresh numbers. It costs nothing — it reads data already loaded in the app. Keys are always masked (first 4 characters only); never ask for or show a full key.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      severity: {
        type: "string",
        enum: ["critical", "high", "medium", "low"],
        description: "Optional severity to filter the top findings by.",
      },
    },
  },
};

export function liveTools(): Tool[] {
  return [{ functionDeclarations: [SCAN_SNAPSHOT_TOOL] }];
}
