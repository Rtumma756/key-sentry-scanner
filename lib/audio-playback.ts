/**
 * Play base64 16-bit PCM audio (e.g. Gemini TTS output, audio/l16) through
 * a shared AudioContext. Single-shot player for Hear reply / Talk replies
 * when the cloud voice is used — the Gemini Live engine (lib/genie-live.ts)
 * has its own gapless scheduler and does not use this.
 *
 * Returns a stop function. `onDone` fires exactly once when playback
 * finishes naturally — never after stop(). Safe to call from a user
 * gesture (Hear reply tap) or from the Talk loop.
 */
let sharedCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (sharedCtx) return sharedCtx;
  const AC =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  try {
    sharedCtx = new AC();
  } catch {
    return null;
  }
  return sharedCtx;
}

function base64ToPcm(b64: string): Int16Array | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Int16Array(bytes.buffer);
  } catch {
    return null;
  }
}

export function playPcmAudio(
  base64: string,
  sampleRate: number,
  onDone: () => void,
): (() => void) | null {
  const ctx = getCtx();
  const pcm = base64ToPcm(base64);
  if (!ctx || !pcm || !pcm.length) {
    return null;
  }
  if (ctx.state === "suspended") {
    void ctx.resume().catch(() => undefined);
  }
  const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try {
      src.disconnect();
    } catch {
      /* ignore */
    }
    onDone();
  };
  src.onended = finish;
  try {
    src.start();
  } catch {
    return null;
  }
  return () => {
    if (done) return;
    done = true;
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
  };
}
