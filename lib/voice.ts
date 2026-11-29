/**
 * Voice selection — pick the best voice on the device for English,
 * never the default and never a mismatched language.
 *
 * Ranking: voices whose name contains Natural / Enhanced / Premium
 * first, then Google voices for that language, then the system
 * default for that language. Only voices whose lang actually matches
 * English are ever returned. Voices load async, so callers re-read
 * getVoices() on every speak (and the app warms the list on
 * voiceschanged); ranking is pure.
 *
 * English only — this app has no language toggle.
 */

export function speechLang(): string {
  return "en-US";
}

export function rankVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return voices
    .filter((v) => v.lang.toLowerCase().startsWith("en"))
    .map((v) => {
      const name = v.name.toLowerCase();
      let score = 0;
      if (name.includes("natural")) score += 40;
      if (name.includes("enhanced") || name.includes("premium")) score += 30;
      if (name.includes("google")) score += 20;
      if (v.lang.toLowerCase() === "en-us") score += 5;
      if (v.default) score += 1;
      return { voice: v, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((s) => s.voice);
}

/** Best English voice on the device, or null when there is none. */
export function pickVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  return rankVoices(voices)[0] ?? null;
}

/** Does the device have any English voice at all? */
export function hasVoiceFor(voices: SpeechSynthesisVoice[]): boolean {
  return rankVoices(voices).length > 0;
}
