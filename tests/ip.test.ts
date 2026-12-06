import { describe, expect, it } from "vitest";
import { isBlockedAddress } from "@/lib/ip";

describe("isBlockedAddress", () => {
  const blocked = [
    // IPv4
    "0.0.0.0", "0.255.255.255",
    "10.0.0.1", "10.255.255.255",
    "100.64.0.0", "100.100.100.100", "100.127.255.255", // CGNAT edges
    "127.0.0.1", "127.255.255.254",
    "169.254.0.1", "169.254.169.254", // link-local / cloud metadata
    "172.16.0.0", "172.20.1.1", "172.31.255.255",
    "192.0.0.8", "192.0.2.1", "192.168.0.1", "192.168.255.255",
    "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9",
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    // IPv6
    "::", "::1", "[::1]",
    "fc00::1", "fd12:3456::1", // unique local
    "fe80::1", "fe80::1%eth0", // link-local (+ zone id)
    "ff02::1", // multicast
    "2001:db8::1", // documentation
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", // IPv4-mapped
    "64:ff9b::a9fe:a9fe", "64:ff9b::127.0.0.1", // NAT64 embedding private v4
    "2002:7f00:1::", // 6to4
  ];

  const allowed = [
    "8.8.8.8", "1.1.1.1", "93.184.216.34",
    "100.63.255.255", "100.128.0.0", // just outside CGNAT
    "172.15.255.255", "172.32.0.0", // just outside 172.16/12
    "169.253.255.255", "169.255.0.0", // just outside link-local
    "11.0.0.1", "126.255.255.255", "128.0.0.1",
    "2606:4700:4700::1111", "2a00:1450:4001::200e",
    "::ffff:8.8.8.8", "64:ff9b::808:808",
  ];

  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it.each(["", "localhost", "not-an-ip", "1.2.3", "999.1.1.1", "gggg::1"])("fails closed on %j", (v) =>
    expect(isBlockedAddress(v)).toBe(true),
  );
});
