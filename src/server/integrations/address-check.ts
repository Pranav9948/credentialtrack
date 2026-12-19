import "server-only";
import { Resolver } from "node:dns/promises";
import { BlockList, isIP, isIPv4, isIPv6 } from "node:net";

/**
 * Address check for OUTGOING webhook endpoints (Stage 15.8, design threat T3).
 *
 * Runs when an endpoint is created and on EVERY update of it:
 *   1. the address itself: https only, no user name or password, no port other than 443, a host
 *      NAME (no IP literal), no local or reserved names, no fragment, length and characters as
 *      the database CHECK webhook_endpoints_url_format (which checks it again);
 *   2. the DNS answers: A AND AAAA records are both looked up; the address is refused when ANY
 *      answer is not a public unicast address (a mix of public and private answers is refused),
 *      and when the name has no answer at all.
 *
 * Limit (documented in docs/integrator-guide.md and docs/stage-15.1-design.md): this check runs
 * when the address is saved. It cannot stop DNS rebinding (a name that resolves to a public
 * address now and to 10.x or 169.254.169.254 later). The real protection is the network of the
 * sending n8n task on AWS (security group and network ACL, Stage 15.11). Nothing here is logged:
 * addresses can carry customer tokens in their query string.
 */

export type AddressProblem =
  | "malformed"
  | "scheme"
  | "credentials"
  | "port"
  | "ip_literal"
  | "reserved_name"
  | "fragment"
  | "too_long"
  | "characters"
  | "not_resolved"
  | "private_address";

export class AddressRefusedError extends Error {
  constructor(readonly problem: AddressProblem) {
    super(ADDRESS_MESSAGES[problem]);
    this.name = "AddressRefusedError";
  }
}

/** What people see. Never contains the address or a resolved IP. */
export const ADDRESS_MESSAGES: Record<AddressProblem, string> = {
  malformed: "Enter a full web address, for example https://hooks.example.com/credentialtrack.",
  scheme: "The address must start with https://.",
  credentials: "The address must not contain a user name or password.",
  port: "The address must use the standard HTTPS port (443).",
  ip_literal: "Use a host name, not an IP address.",
  reserved_name: "Local, internal and reserved host names are not allowed.",
  fragment: "Remove the part after # from the address.",
  too_long: "The address must be 500 characters or fewer.",
  characters: "The address contains characters that are not allowed.",
  not_resolved: "The host name could not be found. Check the address and try again.",
  private_address:
    "The host name points to a private, local or reserved network address. Use a public address.",
};

/** Same reserved suffixes as the database CHECK (0060 webhook_endpoints_url_format). */
const RESERVED_SUFFIXES = [
  "local",
  "localhost",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "arpa",
  "test",
  "invalid",
  "example",
];
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Path and query characters the database CHECK accepts. */
const PATH = /^(\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/;
const QUERY = /^(\?[A-Za-z0-9._~%!$&'()*+,;=:@/?-]*)?$/;

/**
 * Checks the address without DNS and returns it normalized (lower-case host, :443 removed,
 * punycode for international names). Throws AddressRefusedError.
 */
export function normalizeWebhookUrl(raw: string): string {
  const input = raw.trim();
  if (input.length > 500) throw new AddressRefusedError("too_long");
  if (input === "" || /[\s\u0000-\u001f\u007f\\]/.test(input)) {
    throw new AddressRefusedError(input === "" ? "malformed" : "characters");
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AddressRefusedError("malformed");
  }
  if (url.protocol !== "https:") throw new AddressRefusedError("scheme");
  // "https://user@host" and "https://:pw@host": URL keeps them; also refuse a bare "@".
  if (url.username !== "" || url.password !== "" || /^https:\/\/[^/?#]*@/i.test(input)) {
    throw new AddressRefusedError("credentials");
  }
  if (url.port !== "" && url.port !== "443") throw new AddressRefusedError("port");
  if (url.hash !== "" || input.includes("#")) throw new AddressRefusedError("fragment");

  const host = url.hostname;
  // URL turns "0x7f.1" and "2130706433" into 127.0.0.1, and keeps [::1] in brackets.
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0 || /^[0-9.]+$/.test(host)) throw new AddressRefusedError("ip_literal");
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((label) => !LABEL.test(label))) {
    throw new AddressRefusedError(labels.length < 2 ? "reserved_name" : "characters");
  }
  if (RESERVED_SUFFIXES.includes(labels[labels.length - 1])) {
    throw new AddressRefusedError("reserved_name");
  }
  if (!PATH.test(url.pathname) || !QUERY.test(url.search)) {
    throw new AddressRefusedError("characters");
  }

  const normalized = `https://${host}${url.pathname}${url.search}`;
  if (normalized.length < 12 || normalized.length > 500) throw new AddressRefusedError("too_long");
  return normalized;
}

// ---------------------------------------------------------------------------- DNS

/** Addresses a webhook must never reach (IANA special-purpose registries). */
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
/** IPv6: only global unicast (2000::/3) is allowed, minus these special ranges. */
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 23], // IETF protocol assignments (Teredo 2001::/32 included)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (embeds any IPv4 address)
  ["3fff::", 20], // documentation
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv6");
}

/**
 * True when a webhook may be sent to this IP address. Everything outside global unicast is
 * refused, including IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96), unique local
 * (fc00::/7, also AWS fd00:ec2::254), link-local (fe80::/10), loopback and multicast.
 */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !BLOCKED.check(address, "ipv4");
  if (isIPv6(address)) {
    return GLOBAL_UNICAST.check(address, "ipv6") && !BLOCKED.check(address, "ipv6");
  }
  return false;
}

/** The DNS answers for a host name: A and AAAA records (empty arrays when there are none). */
export interface HostResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

const NO_ANSWER = new Set(["ENODATA", "ENOTFOUND", "ENONAME", "NXDOMAIN"]);

function systemResolver(): HostResolver {
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  const lookup = async (fn: () => Promise<string[]>) => {
    try {
      return await fn();
    } catch (error) {
      if (NO_ANSWER.has((error as { code?: string })?.code ?? "")) return [];
      throw error;
    }
  };
  return {
    resolve4: (host) => lookup(() => resolver.resolve4(host)),
    resolve6: (host) => lookup(() => resolver.resolve6(host)),
  };
}

let resolverOverride: HostResolver | undefined;

/** Tests only: replace the DNS resolver (undefined restores the system resolver). */
export function setHostResolverForTests(resolver: HostResolver | undefined): void {
  resolverOverride = resolver;
}

/**
 * Full check: the address, then BOTH record types. Any non-public answer refuses the address;
 * a DNS failure (timeout, server failure) refuses it too ("not_resolved"). Returns the
 * normalized address.
 */
export async function checkWebhookAddress(raw: string): Promise<string> {
  const normalized = normalizeWebhookUrl(raw);
  const host = new URL(normalized).hostname;
  const resolver = resolverOverride ?? systemResolver();
  let answers: string[];
  try {
    const [v4, v6] = await Promise.all([resolver.resolve4(host), resolver.resolve6(host)]);
    answers = [...v4, ...v6];
  } catch {
    throw new AddressRefusedError("not_resolved");
  }
  if (answers.length === 0) throw new AddressRefusedError("not_resolved");
  if (!answers.every(isPublicAddress)) throw new AddressRefusedError("private_address");
  return normalized;
}
