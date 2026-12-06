import { isIP } from "node:net";

/**
 * Returns true if the address must NOT be fetched (loopback, private, link-local,
 * CGNAT, multicast, reserved, documentation, ...). Unparseable input is blocked (fail closed).
 */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0]; // strip brackets and IPv6 zone id
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(parseV4(ip));
  if (family === 6) return isBlockedV6(ip);
  return true;
}

// ---------- IPv4 ----------

function parseV4(ip: string): number {
  return ip.split(".").reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

function cidr4(base: string, bits: number): [number, number] {
  const size = 2 ** (32 - bits);
  const start = parseV4(base);
  return [start, start + size - 1];
}

const BLOCKED_V4: ReadonlyArray<[number, number]> = [
  cidr4("0.0.0.0", 8), // "this" network
  cidr4("10.0.0.0", 8), // private
  cidr4("100.64.0.0", 10), // CGNAT
  cidr4("127.0.0.0", 8), // loopback
  cidr4("169.254.0.0", 16), // link-local (incl. cloud metadata 169.254.169.254)
  cidr4("172.16.0.0", 12), // private
  cidr4("192.0.0.0", 24), // IETF protocol assignments
  cidr4("192.0.2.0", 24), // TEST-NET-1
  cidr4("192.88.99.0", 24), // 6to4 relay anycast (deprecated)
  cidr4("192.168.0.0", 16), // private
  cidr4("198.18.0.0", 15), // benchmarking
  cidr4("198.51.100.0", 24), // TEST-NET-2
  cidr4("203.0.113.0", 24), // TEST-NET-3
  cidr4("224.0.0.0", 4), // multicast
  cidr4("240.0.0.0", 4), // reserved + broadcast 255.255.255.255
];

function isBlockedV4(n: number): boolean {
  return BLOCKED_V4.some(([lo, hi]) => n >= lo && n <= hi);
}

// ---------- IPv6 ----------

/** Expand an IPv6 string (incl. embedded dotted IPv4) into 8 16-bit groups. */
function parseV6(ip: string): number[] {
  let s = ip.toLowerCase();
  // Convert trailing dotted IPv4 (e.g. ::ffff:1.2.3.4) into two hex groups.
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = parseV4(v4[1]);
    s = s.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const missing = tail === undefined ? 0 : 8 - h.length - t.length;
  return [...h, ...Array(missing).fill("0"), ...t].map((g) => parseInt(g, 16));
}

function isBlockedV6(ip: string): boolean {
  const g = parseV6(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;

  const allZero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  const embeddedV4 = () => g[6] * 65536 + g[7];

  if (allZero(0, 8)) return true; // ::  unspecified
  if (allZero(0, 7) && g[7] === 1) return true; // ::1 loopback

  // IPv4-mapped ::ffff:a.b.c.d -> judge the embedded IPv4
  if (allZero(0, 5) && g[5] === 0xffff) return isBlockedV4(embeddedV4());
  // IPv4-compatible (deprecated) ::a.b.c.d
  if (allZero(0, 6)) return isBlockedV4(embeddedV4());
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48 -> judge embedded IPv4
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (allZero(2, 6)) return isBlockedV4(embeddedV4());
    if (g[2] === 1) return true;
  }

  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x2002) return true; // 6to4 can embed private IPv4; block conservatively
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo 2001::/32
  if (g[0] === 0x0100 && allZero(1, 4)) return true; // 100::/64 discard-only

  return false;
}
