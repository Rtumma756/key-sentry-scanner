"use client";

/**
 * KeySentry Scanner Genie — TALK ONLY (voice, no typing).
 * Ported from IndiaInvest's components/Genie.tsx Talk path, English only
 * (no language toggle, no Telugu/Gujarati anywhere).
 *
 * There is NO Type mode anywhere in this panel: no text input box, no
 * typed messages, no suggestion chips. The panel is a Talk session UI
 * only — opening it starts a live call, and End (or closing the panel)
 * ends it.
 *
 * TALK mode: a live call. Continuous recognition with interim results;
 * the user's turn ends on ~1.8s of silence after speech started, then
 * Genie answers out loud (the reply is also shown as text) and listening
 * resumes. While Genie speaks, recognition is PAUSED — it never listens
 * to its own voice. Chrome ends recognition on its own (~60s / onend),
 * so Talk mode auto-restarts listening while active. Errors show a short
 * friendly note and retry instead of dying silently. One big "End"
 * button stops everything: cancels speech, aborts recognition, closes
 * the panel.
 *
 * Voice path: Gemini Live first (lib/genie-live.ts, free tier,
 * ephemeral token from /api/genie-live-token — the key never reaches
 * the browser), falling back to the Web Speech API when Live is not
 * set up, busy, or fails — and the panel always says which path is
 * active, in plain words. There is NO typing fallback: if no voice
 * path works, the panel shows a plain notice naming the reason.
 * Where the browser has no SpeechRecognition (e.g. iOS Safari), Talk
 * says so plainly. Real voice quality can only be confirmed on the
 * user's own phone.
 *
 * Grounding: the Live voice snapshot (lib/genie.ts buildLiveSnapshot)
 * + the getScanSnapshot function tool, fed by this app's own live data
 * (repo-scan flow, scan results, score policy, shareable reports,
 * timed sweep). Browser-voice turns answer from the same rule-based
 * engine (lib/genie.ts answerQuestion). No LLM chat route exists in
 * this app.
 *
 * STANDING RULE — Talk conversations are EPHEMERAL. Different people
 * may use the live Talk (the user may share an app link with different
 * people), so one person's Talk history must never be available to
 * another. Live/Talk transcripts live in memory only while the session
 * runs (talkMessages state) and are discarded when it ends (End, idle
 * auto-end, or panel close) — they are NEVER written to localStorage
 * or any persisted store. Every Talk session starts fresh with no
 * prior conversation loaded. With no Type mode, there is no persisted
 * chat history at all — this component touches no storage.
 */
import { useEffect, useRef, useState } from "react";
import {
  answerQuestion,
  buildLiveSnapshot,
  buildLiveSystemInstruction,
  executeScanSnapshot,
  FREE_DETAILS,
  FREE_NOTE,
  GREETING,
  type GenieContext,
} from "../lib/genie";
import { hasVoiceFor, pickVoice, speechLang } from "../lib/voice";
import { toSpeakableChunks } from "../lib/speakable";
import { playPcmAudio } from "../lib/audio-playback";
import {
  GenieLiveSession,
  liveTools,
  type LiveFailureKind,
  type LiveVoiceState,
} from "../lib/genie-live";

const MAX_MESSAGES = 50;
/** Silence after speech started that ends the user's turn in Talk mode. */
const SILENCE_MS = 1800;
/** Delay before restarting recognition after it ends on its own. */
const RESTART_MS = 400;
/** Consecutive recognition errors before auto-retry stops (tap the circle to retry). */
const MAX_AUTO_RETRIES = 3;

interface Msg {
  id: number;
  role: "user" | "genie";
  text: string;
}

interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string; isFinal: boolean }>>;
}

type RecognitionCtor = new () => RecognitionLike;

function getRecognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Voices load async — on iOS getVoices() is often empty on the first
 * call, so a reply must not conclude "no voice for this language"
 * until voiceschanged has had a chance to deliver the list.
 */
function getVoicesReady(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !window.speechSynthesis) return Promise.resolve([]);
  const have = window.speechSynthesis.getVoices();
  if (have.length) return Promise.resolve(have);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.speechSynthesis.removeEventListener("voiceschanged", onChange);
      resolve(window.speechSynthesis.getVoices());
    };
    const onChange = () => finish();
    window.speechSynthesis.addEventListener("voiceschanged", onChange);
    setTimeout(finish, 1500);
  });
}

function GenieLamp() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 15c-1.5 0-2.5 1-2.5 2.2 0 .9.6 1.6 1.4 1.9C5.7 19.7 7 20 9 20h7.5c2.8 0 4.5-1.6 4.5-3.6 0-1.9-1.6-3.2-3.6-3.2-.3-2.3-1.6-4.3-3.5-5.4.3-.5.5-1.1.5-1.8 0-1.7-1.3-3-3-3s-3 1.3-3 3c0 .6.2 1.2.5 1.7C7.3 9.4 6.3 12 6 15Z"
        fill="currentColor"
      />
      <path d="M13.5 3.5c.8-.4 1.7-.6 2.5-.4M15.5 5.5c.6.3 1 .9 1.1 1.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** Which voice path is actually talking right now. Shown in the Talk
 * screen in plain words, so the user always knows what he is talking
 * to: "live" = Gemini Live, "browser" = the device voice. Before
 * either connects, the panel says "Connecting…" — it never names a
 * text path, because there is no typing fallback in this app. */
type VoicePath = "live" | "browser" | "connecting";

/** Keys for the Talk state messages. */
type TalkNoteKey =
  | "micDenied"
  | "retry"
  | "unsupported"
  | "cloudVoiceUnavailable"
  | "fallbackNoKey"
  | "fallbackRateLimited"
  | "fallbackFailed";
const TALK_NOTES: Record<TalkNoteKey, string> = {
  micDenied: "Microphone access was denied. You can allow the mic in your browser settings and try again.",
  retry: "Voice had a hiccup — listening again…",
  unsupported: "Live talk isn't supported in this browser, and there is no typing fallback — please try a browser that supports voice, such as Chrome.",
  cloudVoiceUnavailable: "There's no English voice on this phone, and the cloud voice isn't available right now — so I can't read this out loud. You can add one in your phone's voice settings and try again.",
  fallbackNoKey: "Live voice isn't set up yet, so Talk is using your browser's voice instead.",
  fallbackRateLimited: "The free voice service is busy right now, so Talk is using your browser's voice instead.",
  fallbackFailed: "Live voice couldn't connect, so Talk is using your browser's voice instead.",
};

export default function Genie({ ctx }: { ctx: GenieContext }) {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  /** Talk turns for the CURRENT session only — in-memory, never
   * persisted. Talk is ephemeral: when the session ends (End button,
   * idle auto-end, panel close, unmount) this list is wiped, so a
   * Talk conversation can never be read back by the next person who
   * opens Genie on this device. There is no persisted chat history
   * at all in this component. */
  const [talkMessages, setTalkMessages] = useState<Msg[]>([]);
  const [thinking, setThinking] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [talkUnsupported, setTalkUnsupported] = useState(false);
  /** Recognition kept failing and auto-retry gave up — the panel must
   * say so instead of still claiming "Listening…". Tapping the
   * microphone retries. */
  const [talkStalled, setTalkStalled] = useState(false);
  const [talkNote, setTalkNote] = useState<TalkNoteKey | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [voicePath, setVoicePath] = useState<VoicePath>("connecting");
  const [liveFreeExpanded, setLiveFreeExpanded] = useState(false);
  /** Live is configured (server key present), from a lightweight GET
   * on Talk entry that mints no token. The free-tier note shows
   * whenever this is true in Talk — even before mic permission is
   * granted, and even after a fallback to the browser voice. */
  const [liveConfigured, setLiveConfigured] = useState(false);

  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const talkActiveRef = useRef(false);
  const liveSessionRef = useRef<GenieLiveSession | null>(null);
  /** Which Talk engine is in use: "live" while a Live session is being
   * attempted or is running, "browser" after a Live fallback. The
   * mic-circle retry follows it — Live retries the Live session,
   * browser restarts recognition. */
  const talkEngineRef = useRef<"live" | "browser" | null>(null);
  /** Stop function for a cloud-TTS playback in progress. */
  const cloudAudioStopRef = useRef<(() => void) | null>(null);
  /** Accumulated Live transcripts for the current turn — flushed to the
   * in-memory Talk list when the model finishes the turn (or on End). */
  const liveUserTextRef = useRef("");
  const liveModelTextRef = useRef("");
  /** Last snapshot pushed to the Live session, so scan-state changes
   * only push when the data actually changed. */
  const lastSnapshotRef = useRef("");
  const recognitionRef = useRef<RecognitionLike | null>(null);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTokenRef = useRef(0);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const heardRef = useRef(false);
  const finalizingRef = useRef(false);
  const speakingRef = useRef(false);
  const micDeniedRef = useRef(false);
  const errCountRef = useRef(0);
  /** The no-voice note is sticky: it must survive the listening resume
   * that follows a text-only reply, and clear only on the next finished
   * turn, entering Talk, or End. (Without this, startListening cleared
   * it the moment it was set and the user never saw it.) */
  const stickyNoteRef = useRef(false);
  const idRef = useRef(1);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Warm the TTS voice list (client-only; keeps the server prerender
  // and the first client render in agreement).
  useEffect(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.getVoices();
      const onVoices = () => window.speechSynthesis.getVoices();
      window.speechSynthesis.addEventListener("voiceschanged", onVoices);
      return () => window.speechSynthesis.removeEventListener("voiceschanged", onVoices);
    }
    return undefined;
  }, []);

  // Scan state changed mid-conversation (Live Talk): push the new
  // snapshot into the session — only when the data actually changed,
  // so a re-render never spams the model.
  useEffect(() => {
    const live = liveSessionRef.current;
    if (!live || !talkActiveRef.current) return;
    const snapshot = buildLiveSnapshot(ctx);
    if (snapshot !== lastSnapshotRef.current) {
      lastSnapshotRef.current = snapshot;
      live.pushSnapshot(snapshot);
    }
  }, [ctx]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [talkMessages, thinking, liveTranscript]);

  // Stop everything on unmount.
  useEffect(() => () => stopAll(), []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Talk turns for the current session, in-memory only. Never
   * persisted — no storage is touched anywhere in this component. */
  function pushTalkMsg(role: Msg["role"], text: string) {
    const id = idRef.current++;
    setTalkMessages((prev) => [
      ...prev.slice(-(MAX_MESSAGES - 1)),
      { id, role, text },
    ]);
    return id;
  }

  /** Flush accumulated Live transcripts into the current Talk
   * session's in-memory list (user turn first, then Genie's spoken
   * reply) — so the user still sees what was said during the call.
   * In-memory only. The list is wiped when the Talk session ends.
   * No-op in browser Talk mode, where turns already push messages
   * directly. */
  function flushLiveTurn() {
    const user = liveUserTextRef.current.trim();
    const model = liveModelTextRef.current.trim();
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    if (user) pushTalkMsg("user", user);
    if (model) pushTalkMsg("genie", model);
  }

  /** Cancel speech AND abort recognition, clear every voice timer. One tap ends all voice. */
  function stopAll() {
    // End of a Talk session: discard any un-flushed Live transcript
    // text and wipe the session's in-memory Talk turns. Talk is
    // ephemeral — nothing from it may survive or be visible to the
    // next person who opens Genie.
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setTalkMessages([]);
    liveSessionRef.current?.end();
    liveSessionRef.current = null;
    talkEngineRef.current = null;
    setVoicePath("connecting");
    setLiveFreeExpanded(false);
    cloudAudioStopRef.current?.();
    cloudAudioStopRef.current = null;
    setListening(false);
    setSpeaking(false);
    setMicDenied(false);
    micDeniedRef.current = false;
    setTalkStalled(false);
    setLiveTranscript("");
    setTalkNote(null);
    stickyNoteRef.current = false;
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    finalizingRef.current = false;
    speakingRef.current = false;
    errCountRef.current = 0;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
    utteranceRef.current = null;
    speakTokenRef.current++; // invalidate any in-flight chunk chain
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    for (const ref of [timerRef, speakTimerRef, silenceTimerRef, restartTimerRef]) {
      if (ref.current) {
        clearTimeout(ref.current);
        ref.current = null;
      }
    }
    setThinking(false);
  }

  function scheduleRestart(ms: number) {
    if (restartTimerRef.current) return;
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, ms);
  }

  /**
   * Cloud voice (Gemini TTS, server-side route /api/genie-tts): the
   * fallback when the device has no English voice. The key never
   * reaches the browser — the route returns audio only. If the cloud
   * voice is also unavailable (no key / 429), say so plainly. When a
   * native voice DOES exist, this is never called.
   */
  function speakViaCloud(text: string, onDone?: () => void, onNoVoice?: () => void) {
    const speakable = toSpeakableChunks(text).join(" ");
    fetch("/api/genie-tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: speakable, lang: "en" }),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`tts-${res.status}`);
        const data = (await res.json()) as { audio?: unknown; sampleRate?: unknown };
        if (typeof data?.audio !== "string" || !data.audio) throw new Error("tts-no-audio");
        setSpeaking(true);
        speakingRef.current = true;
        const stop = playPcmAudio(
          data.audio,
          typeof data.sampleRate === "number" ? data.sampleRate : 24000,
          () => {
            setSpeaking(false);
            speakingRef.current = false;
            cloudAudioStopRef.current = null;
            onDone?.();
          },
        );
        if (!stop) {
          setSpeaking(false);
          speakingRef.current = false;
          onDone?.();
          return;
        }
        cloudAudioStopRef.current = stop;
        if (typeof window !== "undefined") {
          (window as unknown as { __GENIE_CLOUD_TTS__?: unknown }).__GENIE_CLOUD_TTS__ = {
            played: true,
            lang: "en",
          };
        }
      })
      .catch(() => {
        stickyNoteRef.current = true;
        setTalkNote("cloudVoiceUnavailable");
        onNoVoice?.();
        onDone?.();
      });
  }

  /**
   * Speak a reply naturally: the written bubble keeps the full answer,
   * but the spoken version is first made speakable (numbers and
   * acronyms expanded into words), then spoken sentence by sentence
   * as separate utterances with a short pause between them, at a
   * slightly slower rate (~0.9). The best English voice is picked per
   * utterance. If the device has no English voice at all, the cloud
   * voice is tried first (speakViaCloud — Gemini TTS, server-side);
   * only if that is also unavailable does the panel say so honestly
   * and the reply stays text-only. End/Stop invalidates the chunk
   * token, so the chain stops cleanly mid-reply.
   */
  function speak(text: string, onDone?: () => void, onNoVoice?: () => void) {
    if (typeof window === "undefined" || !window.speechSynthesis) {
      onDone?.();
      return;
    }
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
    cloudAudioStopRef.current?.();
    cloudAudioStopRef.current = null;
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    const chunks = toSpeakableChunks(text);
    const token = ++speakTokenRef.current;
    // Voices may still be loading (on iOS getVoices() is often empty
    // at first) — wait for them before deciding the device has none.
    // If End/Stop lands while waiting, the token is stale and nothing speaks.
    void getVoicesReady().then((voices) => {
      if (token !== speakTokenRef.current) return; // stopped while waiting
      if (!hasVoiceFor(voices)) {
        // No native English voice — fall back to the cloud voice,
        // never fail silently.
        speakViaCloud(text, onDone, onNoVoice);
        return;
      }
      const rate = 0.9;
      let idx = 0;
      setSpeaking(true);
      speakingRef.current = true;
      const finish = () => {
        if (speakTimerRef.current) {
          clearTimeout(speakTimerRef.current);
          speakTimerRef.current = null;
        }
        setSpeaking(false);
        speakingRef.current = false;
        utteranceRef.current = null;
        onDone?.();
      };
      const speakNext = () => {
        if (token !== speakTokenRef.current) return; // stopped / superseded
        if (idx >= chunks.length) {
          finish();
          return;
        }
        const chunk = chunks[idx++];
        const utter = new SpeechSynthesisUtterance(chunk);
        utter.lang = speechLang();
        const voice = pickVoice(voices);
        if (voice) {
          try {
            utter.voice = voice;
          } catch {
            /* a foreign voice object (e.g. a test stub) is rejected — the
               utterance still speaks in the right language without it */
          }
        }
        utter.rate = rate;
        utter.pitch = 1;
        utteranceRef.current = utter;
        const startedAt = Date.now();
        let done = false;
        const next = () => {
          if (done) return;
          done = true;
          if (speakTimerRef.current) {
            clearTimeout(speakTimerRef.current);
            speakTimerRef.current = null;
          }
          // Short pause between sentences, then the next chunk.
          speakTimerRef.current = setTimeout(speakNext, 250);
        };
        // Safety timer: if the browser never fires onend (headless, or no
        // voice installed), move on after an estimated duration instead of
        // hanging the Talk loop. An onend/onerror within half a second of
        // starting is ignored as spurious.
        const estimateMs = Math.min(30000, Math.max(2000, (chunk.length / 12) * 1000));
        speakTimerRef.current = setTimeout(next, estimateMs);
        utter.onend = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        utter.onerror = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        try {
          window.speechSynthesis.speak(utter);
        } catch {
          next();
        }
      };
      speakNext();
    });
  }

  /** Answer a spoken question (browser Talk path): rule-based reply
   * from the app's own live data, shown as text and spoken aloud. */
  function answer(text: string) {
    const currentCtx = ctxRef.current;
    setThinking(true);
    timerRef.current = setTimeout(() => {
      const { text: reply } = answerQuestion(text, currentCtx);
      setThinking(false);
      finalizingRef.current = false;
      setTalkNote(null); // any stale voice note is done once the reply lands
      pushTalkMsg("genie", reply);
      speak(reply, () => {
        // Talk loop: once the reply finishes, listen for the next turn.
        if (talkActiveRef.current) startListening();
      });
    }, 450);
  }

  /** Start one listening pass in Talk mode. Recognition is paused while Genie speaks. */
  function startListening() {
    if (!talkActiveRef.current) return;
    if (recognitionRef.current) return;
    if (micDeniedRef.current) return;
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      setTalkUnsupported(true);
      setTalkNote("unsupported");
      return;
    }
    const rec: RecognitionLike = new Ctor();
    rec.lang = speechLang();
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;
    recognitionRef.current = rec;
    setListening(true);
    setTalkStalled(false);
    // A sticky note (no voice for this language) survives the resume;
    // a transient note (e.g. the retry note) clears once listening is
    // live again.
    if (!stickyNoteRef.current) setTalkNote(null);
    rec.onresult = (e) => {
      let newFinal = "";
      let newInterim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const transcript = r[0]?.transcript ?? "";
        if (!transcript) continue;
        if (r[0]?.isFinal) newFinal += transcript;
        else newInterim += transcript;
      }
      if (newFinal) {
        finalRef.current = (finalRef.current + " " + newFinal).trim();
        errCountRef.current = 0;
      }
      if (newInterim) interimRef.current = newInterim;
      if (newFinal || newInterim) {
        heardRef.current = true;
        errCountRef.current = 0;
        setLiveTranscript((finalRef.current + " " + interimRef.current).trim());
        // Reset the silence clock on every bit of speech — the turn ends
        // only after SILENCE_MS with nothing heard.
        if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = setTimeout(finalizeTurn, SILENCE_MS);
      }
    };
    rec.onerror = (e) => {
      recognitionRef.current = null;
      setListening(false);
      if (e.error === "aborted") return; // our own Stop/End — stay silent
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        micDeniedRef.current = true;
        setMicDenied(true);
        // A sticky fallback notice (Live failed, Talk is on the browser
        // voice) must survive: the status line already says the mic is
        // denied, and wiping the note would hide why Talk fell back.
        if (!stickyNoteRef.current) setTalkNote("micDenied");
        return;
      }
      // no-speech / network / audio-capture: keep Talk alive, retry.
      errCountRef.current += 1;
      setTalkNote("retry");
      if (errCountRef.current >= MAX_AUTO_RETRIES) {
        // Auto-retry gave up — say so plainly instead of claiming to
        // still be listening. Tapping the microphone retries.
        setTalkStalled(true);
      }
      if (talkActiveRef.current && errCountRef.current < MAX_AUTO_RETRIES) {
        scheduleRestart(1000);
      }
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
      // Chrome ends recognition on its own — restart while Talk is active,
      // unless we are mid-turn (speaking) or finalizing a turn.
      if (
        talkActiveRef.current &&
        !speakingRef.current &&
        !finalizingRef.current &&
        !micDeniedRef.current
      ) {
        scheduleRestart(RESTART_MS);
      }
    };
    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      setListening(false);
      setTalkNote("retry");
      if (talkActiveRef.current && errCountRef.current < MAX_AUTO_RETRIES) {
        scheduleRestart(1000);
      }
    }
  }

  /** Silence ended the user's turn: send what was heard to Genie. */
  function finalizeTurn() {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    const q = (finalRef.current + " " + interimRef.current).trim();
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    setLiveTranscript("");
    setTalkNote(null); // a finished turn clears any stale voice note
    stickyNoteRef.current = false;
    setTalkStalled(false);
    if (!q) {
      // Silence with no speech: just keep listening.
      if (talkActiveRef.current && !speakingRef.current) startListening();
      return;
    }
    if (!talkActiveRef.current) return;
    finalizingRef.current = true;
    // Stop recognition before Genie speaks — it must not hear its own voice.
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* ignore */
      }
    }
    setListening(false);
    pushTalkMsg("user", q);
    answer(q);
  }

  /** Mint a Live token from the server route. The engine maps the
   * machine-readable error to its failure kinds. The key never
   * reaches the browser — the route returns a token only. */
  async function fetchLiveToken(): Promise<{ token?: string; error?: string }> {
    try {
      const res = await fetch("/api/genie-live-token", { method: "POST" });
      if (!res.ok) {
        if (res.status === 503) return { error: "no-key" };
        if (res.status === 429) return { error: "rate-limited" };
        return { error: "unavailable" };
      }
      const data = (await res.json()) as { token?: unknown };
      if (typeof data?.token !== "string" || !data.token) return { error: "unavailable" };
      return { token: data.token };
    } catch {
      return { error: "unavailable" };
    }
  }

  /** Live session failed (or the key isn't set up): say so plainly
   * and fall back to the browser voice — never a silent downgrade. If
   * the browser can't listen either, Talk says that instead. There is
   * no typing fallback. */
  function handleLiveFailure(kind: LiveFailureKind) {
    liveSessionRef.current = null;
    if (kind === "mic-denied") {
      micDeniedRef.current = true;
      setMicDenied(true);
      // Keep a sticky fallback notice if one is showing — the status
      // line already says the mic is denied.
      if (!stickyNoteRef.current) setTalkNote("micDenied");
      return; // talkEngineRef stays "live" — the circle retries Live
    }
    if (kind === "unsupported") {
      talkEngineRef.current = null;
      setTalkUnsupported(true);
      setTalkNote("unsupported");
      return;
    }
    talkEngineRef.current = "browser";
    setVoicePath("browser");
    const noteKey: TalkNoteKey =
      kind === "no-key"
        ? "fallbackNoKey"
        : kind === "rate-limited"
          ? "fallbackRateLimited"
          : "fallbackFailed";
    // The fallback notice must survive startListening() below (which
    // clears transient notes) — like the no-voice note, it is sticky
    // until the next finished turn. Without this the user never sees
    // why Talk is on the browser voice.
    stickyNoteRef.current = true;
    setTalkNote(noteKey);
    if (getRecognitionCtor()) {
      startListening();
    } else {
      setTalkUnsupported(true);
      setTalkNote("unsupported");
    }
  }

  /** Start a Gemini Live Talk session. Failures surface through
   * onFailure -> handleLiveFailure (plain-language fallback). */
  function startLiveTalk() {
    talkEngineRef.current = "live";
    setVoicePath("live");
    const snapshot = buildLiveSnapshot(ctxRef.current);
    lastSnapshotRef.current = snapshot;
    const session = new GenieLiveSession({
      fetchToken: fetchLiveToken,
      lang: "en",
      systemInstruction: buildLiveSystemInstruction(snapshot),
      tools: liveTools(),
      onToolCall: async (name, args) => {
        if (name !== "getScanSnapshot") return { error: "unknown_tool" };
        return executeScanSnapshot(ctxRef.current, args);
      },
      callbacks: {
        onState: (s: LiveVoiceState) => {
          if (s === "listening") {
            setListening(true);
            setSpeaking(false);
          } else if (s === "speaking") {
            setSpeaking(true);
            setListening(false);
          } else {
            setListening(false);
            setSpeaking(false);
          }
        },
        onUserTranscript: (text) => {
          liveUserTextRef.current = text;
          setLiveTranscript(text);
        },
        onModelTranscript: (text) => {
          liveModelTextRef.current = text;
        },
        onTurnComplete: (userText, modelText) => {
          // The turn is done: the accumulated transcripts become chat
          // messages (user first, then Genie's spoken reply) — in the
          // in-memory Talk list only, never any persisted store.
          liveUserTextRef.current = userText;
          liveModelTextRef.current = modelText;
          setLiveTranscript("");
          setTalkNote(null);
          flushLiveTurn();
        },
        onFailure: (kind) => {
          if (!talkActiveRef.current) return;
          handleLiveFailure(kind);
        },
        onIdleEnd: () => {
          // ~60 s of silence: the session ended itself. Close the
          // panel — an open mic bills input, so staying in Talk is
          // not an option.
          endTalk();
        },
      },
    });
    liveSessionRef.current = session;
    void session.start();
  }

  /** Opening the panel starts a Talk session, fresh — no trace of any
   * earlier Talk session is ever shown (the list is wiped on session
   * end too). */
  function startTalkSession() {
    talkActiveRef.current = true;
    setTalkUnsupported(false);
    setTalkNote(null);
    stickyNoteRef.current = false;
    micDeniedRef.current = false;
    setMicDenied(false);
    setTalkStalled(false);
    errCountRef.current = 0;
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setLiveTranscript("");
    setTalkMessages([]);
    // Lightweight configured check (GET mints no token): the free-tier
    // note shows whenever Live is configured, even before the mic is
    // granted — a mic-denied browser must still see the Live path.
    setLiveConfigured(false);
    fetch("/api/genie-live-token", { method: "GET" })
      .then((r) => r.json())
      .then((d) => {
        if (talkActiveRef.current)
          setLiveConfigured((d as { configured?: unknown }).configured === true);
      })
      .catch(() => undefined);
    // Live first (Gemini, free tier). If the key isn't set up, the
    // free tier is busy, or the session fails, Talk falls back to the
    // browser voice and says so plainly — never a silent downgrade.
    // There is no typing fallback.
    startLiveTalk();
  }

  function endTalk() {
    talkActiveRef.current = false;
    stopAll();
    setOpen(false);
  }

  function openPanel() {
    setOpen(true);
    setMinimized(false);
    startTalkSession();
  }

  function closePanel() {
    endTalk();
  }

  const talkNoteText = talkNote ? TALK_NOTES[talkNote] : "";
  // When the mic is denied, the status must say so — it used to keep
  // saying "Listening…" while the red banner said otherwise.
  const talkStatus = talkUnsupported
    ? talkNoteText
    : micDenied
      ? "Mic denied — not listening"
      : talkStalled
        ? "Voice isn't responding — tap the microphone to retry"
        : thinking
          ? "Genie is thinking…"
          : speaking
            ? "Speaking…"
            : "Listening…";

  return (
    <>
      {!open && (
        <button
          type="button"
          className="genie-fab no-print"
          onClick={openPanel}
          aria-label="Talk to Genie"
          data-testid="genie-fab"
        >
          <GenieLamp />
          <span>Talk to Genie</span>
        </button>
      )}

      {open && (
        <section
          className={`genie-panel no-print ${minimized ? "genie-minimized" : ""}`}
          role="dialog"
          aria-label="Genie"
          data-testid="genie-panel"
        >
          <div className="genie-header">
            <span className="genie-header-title">
              <GenieLamp /> Genie
              <span className="badge bg-danger ms-2">Talk</span>
            </span>
            <span className="d-flex align-items-center gap-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => setMinimized((m) => !m)}
                aria-label="Minimize"
                data-testid="genie-minimize"
              >
                {minimized ? "▢" : "—"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={closePanel}
                aria-label="Close"
                data-testid="genie-close"
              >
                ✕
              </button>
            </span>
          </div>

          {!minimized && (
            <>
              {/* genie-body is the panel's single internal scroll region:
               * the status area (incl. the expandable "Learn more"
               * details) and the messages scroll here, while the header
               * and the End call button stay pinned — so expanding
               * "Learn more" can never push End call below the fold. */}
              <div className="genie-body">
              <div className="genie-talk-status" data-testid="genie-talk-status">
                <div className="genie-voice-path" data-testid="genie-voice-path">
                  {talkUnsupported
                    ? "No voice available"
                    : voicePath === "live"
                      ? "Live voice (Gemini)"
                      : voicePath === "browser"
                        ? "Browser voice"
                        : "Connecting…"}
                </div>
                {liveConfigured && (
                  <div className="genie-live-note" data-testid="genie-live-free-note">
                    {FREE_NOTE}{" "}
                    <button
                      type="button"
                      className="genie-live-more"
                      onClick={() => setLiveFreeExpanded((v) => !v)}
                      aria-expanded={liveFreeExpanded}
                      data-testid="genie-live-free-more"
                    >
                      Learn more
                    </button>
                    {liveFreeExpanded && (
                      <div className="genie-live-details">{FREE_DETAILS}</div>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className={`genie-listen-circle ${listening ? "genie-listening-on" : speaking ? "genie-speaking-on" : micDenied ? "genie-mic-denied" : ""}`}
                  onClick={() => {
                    if (speaking) return;
                    if (micDeniedRef.current) {
                      // Tapping the circle retries the mic: clear the
                      // denied flag and start listening again. If the
                      // browser still refuses, onerror fires and the
                      // state comes back with its note. In Live mode
                      // the retry re-starts the Live session; after a
                      // Live fallback it restarts browser recognition.
                      micDeniedRef.current = false;
                      setMicDenied(false);
                      errCountRef.current = 0;
                      if (talkEngineRef.current === "live") {
                        startLiveTalk();
                      } else {
                        startListening();
                      }
                      return;
                    }
                    if (talkEngineRef.current === "live") {
                      if (!liveSessionRef.current) startLiveTalk();
                      return;
                    }
                    if (!listening) {
                      errCountRef.current = 0;
                      startListening();
                    }
                  }}
                  aria-label={talkStatus}
                  data-testid="genie-listen-circle"
                >
                  🎙️
                </button>
                <div className="genie-talk-state">{talkStatus}</div>
                <div className="genie-transcript" data-testid="genie-transcript">
                  {liveTranscript ? `“${liveTranscript}”` : " "}
                </div>
                {talkNoteText && (
                  <div className="genie-talk-note" data-testid="genie-talk-note">
                    {talkNoteText}
                  </div>
                )}
              </div>

              <div className="genie-messages" data-testid="genie-messages">
                {talkMessages.length === 0 && !thinking && (
                  <div className="genie-msg genie-msg-genie" data-testid="genie-intro">
                    <div className="genie-msg-text">{GREETING}</div>
                  </div>
                )}
                {talkMessages.map((m) => (
                  <div key={m.id} className={`genie-msg ${m.role === "user" ? "genie-msg-user" : "genie-msg-genie"}`}>
                    <div className="genie-msg-text">{m.text}</div>
                  </div>
                ))}
                {thinking && (
                  <div className="genie-msg genie-msg-genie" data-testid="genie-thinking">
                    <div className="genie-msg-text">
                      <span className="genie-dots">
                        <span>.</span>
                        <span>.</span>
                        <span>.</span>
                      </span>{" "}
                      Genie is thinking…
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>
              </div>

              <button
                type="button"
                className="btn btn-danger w-100 genie-end"
                onClick={endTalk}
                data-testid="genie-end"
              >
                ■ End call
              </button>
            </>
          )}
        </section>
      )}
    </>
  );
}
