/**
 * Speakable text — turns Genie's written reply into something that sounds
 * natural when read out loud. English only.
 *
 * The written bubble keeps the full answer; the spoken version is a
 * simplified transform of it:
 *  - numbers become words, including decimals ("41.2" -> "forty-one
 *    point two") and percents;
 *  - acronyms are spelled letter by letter ("API" -> "A P I");
 *  - markdown, bullets and symbols are stripped;
 *  - the result is split into short sentence chunks so Genie speaks with
 *    natural pauses instead of one long robotic utterance.
 *
 * Pure functions — no browser APIs.
 */

const EN_ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function under100(n: number): string {
  if (n < 20) return EN_ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o === 0 ? EN_TENS[t] : `${EN_TENS[t]}-${EN_ONES[o]}`;
}

function integerToWords(n: number): string {
  if (n === 0) return "zero";
  if (n < 0) return `minus ${integerToWords(-n)}`;
  if (n < 100) return under100(n);
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const rest = n % 100;
    const head = `${under100(h)} hundred`;
    return rest === 0 ? head : `${head} and ${integerToWords(rest)}`;
  }
  if (n < 1_000_000) {
    const th = Math.floor(n / 1000);
    const rest = n % 1000;
    const head = `${integerToWords(th)} thousand`;
    return rest === 0 ? head : `${head} ${integerToWords(rest)}`;
  }
  if (n < 1_000_000_000) {
    const m = Math.floor(n / 1_000_000);
    const rest = n % 1_000_000;
    const head = `${integerToWords(m)} million`;
    return rest === 0 ? head : `${head} ${integerToWords(rest)}`;
  }
  return String(n);
}

/** "41.2" -> "forty-one point two"; "-0.97" -> "minus zero point nine seven". */
export function numberToWords(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Number.isInteger(value)) return integerToWords(value);
  const sign = value < 0 ? "minus " : "";
  const abs = Math.abs(value);
  const intPart = Math.floor(abs);
  const frac = String(abs).split(".")[1] ?? "";
  const digits = frac
    .split("")
    .map((d) => EN_ONES[Number(d)])
    .join(" ");
  return `${sign}${integerToWords(intPart)} point ${digits}`;
}

/**
 * Turn written text into short speakable sentence chunks. The written
 * text is never modified — only the spoken copy.
 */
export function toSpeakableChunks(text: string): string[] {
  let s = text;
  s = s.replace(/https?:\/\/\S+/g, " ");
  s = s.replace(/[*#`_~|•]/g, " ");
  s = s.replace(/\(([^)]*)\)/g, " $1 ");
  // Ranges: "50–79" -> "50 to 79"; other dashes -> comma.
  s = s.replace(/(\d)\s*[–—]\s*(\d)/g, "$1 to $2");
  s = s.replace(/[–—]/g, ", ");
  // Spell acronyms letter by letter ("API" -> "A P I").
  s = s.replace(/\b[A-Z]{2,}\b/g, (tok) => tok.split("").join(" "));
  // Percents: "78%" -> words + "percent".
  s = s.replace(/(-?[\d,]+(?:\.\d+)?)%/g, (_m, num: string) => {
    const v = parseFloat(num.replace(/,/g, ""));
    return ` ${numberToWords(v)} percent `;
  });
  // Scores: "68/100" -> "sixty-eight out of one hundred".
  s = s.replace(/(\d+)\s*\/\s*100/g, (_m, num: string) => {
    const v = parseInt(num, 10);
    return ` ${numberToWords(v)} out of one hundred `;
  });
  // Remaining numbers -> words.
  s = s.replace(/-?\d[\d,]*(\.\d+)?/g, (tok) => {
    const v = parseFloat(tok.replace(/,/g, ""));
    return ` ${numberToWords(v)} `;
  });
  // Drop leftover symbols that read badly out loud.
  s = s.replace(/[%+<>=/\\]/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return [];
  // Split into sentences, then split over-long ones at commas.
  const sentences = s.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const chunks: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= 180) {
      chunks.push(sentence);
      continue;
    }
    let current = "";
    for (const part of sentence.split(/,\s*/)) {
      if ((current + ", " + part).trim().length > 180 && current) {
        chunks.push(current.trim());
        current = part;
      } else {
        current = current ? `${current}, ${part}` : part;
      }
    }
    if (current.trim()) chunks.push(current.trim());
  }
  return chunks.filter(Boolean);
}
