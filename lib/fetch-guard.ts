// Fetch guard for the Timed sweep's website fetcher (/api/fetch).
//
// Decides whether a URL may be fetched server-side. This is the only
// thing standing between a visitor-supplied URL and our server making
// the request, so the rules are deliberately narrow:
//
//   - http/https only (no ftp:, file:, gopher:, …).
//   - No localhost, no *.localhost.
//   - No private / loopback / link-local IP literals:
//       0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16,
//       172.16.0.0/12, 192.168.0.0/16, plus IPv6 ::1 / :: / fe80::/10
//       and IPv4-mapped IPv6 (::ffff:a.b.c.d, checked as IPv4).
//
// This module has no imports (no Node or Next.js APIs), so it can be
// unit-tested with plain node. It is also what /api/fetch re-checks
// every redirect target with, so a redirect to a private address is
// refused the same way.
//
// Residual risk, stated plainly: a public hostname that resolves (DNS)
// to a private IP — DNS rebinding — is NOT caught here, because this
// module never resolves names. The route only fetches text, caps the
// response, and returns nothing but that text, which keeps the blast
// radius small, but a rebinding attack could still make the server
// request an internal address that happens to serve text.

export type FetchGuardResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

/** Parse a dotted-quad IPv4 address; null when the host is not one. */
export function parseIPv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

/** True when an IPv4 address is in a blocked (non-public) range. */
export function isPrivateIPv4(host: string): boolean {
  const ip = parseIPv4(host);
  if (!ip) return false;
  const [a, b] = ip;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (private)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (private)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (private)
  return false;
}

/** True when an IPv6 literal is loopback, unspecified, or link-local. */
export function isBlockedIPv6(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) {
    // fe80::/10 link-local (fe80–febf).
    return true;
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) — judge the embedded IPv4.
  if (h.startsWith("::ffff:")) {
    return isPrivateIPv4(h.slice("::ffff:".length));
  }
  return false;
}

/**
 * Validate a URL for server-side fetching. Returns the parsed URL when
 * it is allowed, or a plain-language reason when it is not.
 */
export function checkFetchUrl(raw: string): FetchGuardResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "No URL given." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: `That is not a valid URL: ${trimmed}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "Only http:// and https:// pages can be fetched." };
  }
  const host = url.hostname.toLowerCase();
  if (!host) return { ok: false, reason: "That URL has no host." };
  if (host === "localhost" || host.endsWith(".localhost")) {
    return { ok: false, reason: "localhost addresses are not fetched." };
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    // IPv6 literal, brackets kept by URL.hostname in some runtimes.
    if (isBlockedIPv6(host.slice(1, -1))) {
      return { ok: false, reason: "Private or loopback addresses are not fetched." };
    }
    return { ok: true, url };
  }
  if (isPrivateIPv4(host) || isBlockedIPv6(host)) {
    return { ok: false, reason: "Private or loopback addresses are not fetched." };
  }
  return { ok: true, url };
}
