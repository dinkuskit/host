/*
 * Two things the store never takes a request's own word for: the store's address, which comes from its settings, and
 * the visitor's, which comes from Cloudflare.
 */

const LOCAL_PROOF_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The store's own origin (`EMDASH_SITE_URL`), or null when it is absent or not a bare origin. It needs https; a
 * loopback http origin is accepted only for a local proof (`DINKUS_LOCAL_PROOF=1`). A payment comes back to this
 * origin and Commerce is sent it, so it is read from the settings alone, never from a request's Host, Origin, Referer
 * or X-Forwarded-Host.
 */
export function readTrustedReturnOrigin(env: object = process.env): string | null {
  const { EMDASH_SITE_URL: raw, DINKUS_LOCAL_PROOF: localProof } = env as Record<string, unknown>;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && localProof === "1" && LOCAL_PROOF_HOSTS.has(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const IPV6_GROUP = /^[0-9A-Fa-f]{1,4}$/u;

/** RFC 4291's text forms, without a zone. Written out because `net.isIP` needs Node. */
function isIPv6(ip: string): boolean {
  const sides = ip.split("::");
  if (sides.length > 2) return false;
  const groups = sides.flatMap((side) => (side === "" ? [] : side.split(":")));
  const last = groups.at(-1) ?? "";
  // The last 32 bits may be written as an IPv4 address, in place of two groups.
  const tail = ip.endsWith(last) && IPV4.test(last) ? 1 : 0;
  if (!groups.slice(0, groups.length - tail).every((group) => IPV6_GROUP.test(group))) return false;
  const size = groups.length + tail;
  return sides.length === 2 ? size < 8 : size === 8;
}

/**
 * The visitor's IP from CF-Connecting-IP, or null when absent or malformed. Cloudflare sets that header itself; on
 * another server a visitor can send one, so there it is a hint and no proof of who is asking.
 */
export function visitorIp(request: Request | null): string | null {
  const ip = request?.headers.get("cf-connecting-ip")?.trim() ?? "";
  return IPV4.test(ip) || isIPv6(ip) ? ip : null;
}
