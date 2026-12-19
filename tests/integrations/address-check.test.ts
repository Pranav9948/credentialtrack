import { afterEach, describe, expect, it } from "vitest";
import {
  AddressRefusedError,
  checkWebhookAddress,
  isPublicAddress,
  normalizeWebhookUrl,
  setHostResolverForTests,
  type HostResolver,
} from "@/server/integrations/address-check";

/**
 * Stage 15.8 (threat T3): the outgoing webhook address check. Addresses first (no DNS), then the
 * DNS answers with a fake resolver: IPv4 and IPv6 both looked up, any private answer refuses.
 */
const problemOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AddressRefusedError) return error.problem;
    throw error;
  }
  return null;
};
const asyncProblemOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    if (error instanceof AddressRefusedError) return error.problem;
    throw error;
  }
  return null;
};

function fakeResolver(answers: Record<string, { v4?: string[]; v6?: string[]; fail?: boolean }>) {
  const calls: string[] = [];
  const resolver: HostResolver = {
    async resolve4(host) {
      calls.push(`A ${host}`);
      if (answers[host]?.fail) throw Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" });
      return answers[host]?.v4 ?? [];
    },
    async resolve6(host) {
      calls.push(`AAAA ${host}`);
      if (answers[host]?.fail) throw Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" });
      return answers[host]?.v6 ?? [];
    },
  };
  return { resolver, calls };
}

afterEach(() => setHostResolverForTests(undefined));

describe("normalizeWebhookUrl (no DNS)", () => {
  it.each([
    ["https://hooks.example.com/ct", "https://hooks.example.com/ct"],
    ["  https://Hooks.Example.COM/ct?a=1&b=2 ", "https://hooks.example.com/ct?a=1&b=2"],
    ["https://hooks.example.com:443/x", "https://hooks.example.com/x"],
    ["https://hooks.example.com", "https://hooks.example.com/"],
    ["https://bücher.de/hook", "https://xn--bcher-kva.de/hook"],
  ])("accepts and normalizes %s", (raw, expected) => {
    expect(normalizeWebhookUrl(raw)).toBe(expected);
  });

  it.each([
    ["", "malformed"],
    ["not a url", "characters"],
    ["hooks.example.com/ct", "malformed"],
    ["http://hooks.example.com/ct", "scheme"],
    ["ftp://hooks.example.com/ct", "scheme"],
    ["javascript:alert(1)", "scheme"],
    ["file:///etc/passwd", "scheme"],
    ["https://user@hooks.example.com/ct", "credentials"],
    ["https://user:pw@hooks.example.com/ct", "credentials"],
    ["https://:pw@hooks.example.com/ct", "credentials"],
    ["https://@hooks.example.com/ct", "credentials"],
    ["https://hooks.example.com:8443/ct", "port"],
    ["https://hooks.example.com:80/ct", "port"],
    ["https://hooks.example.com/ct#frag", "fragment"],
    ["https://127.0.0.1/ct", "ip_literal"],
    ["https://10.0.0.5/ct", "ip_literal"],
    ["https://169.254.169.254/latest/meta-data", "ip_literal"],
    ["https://2130706433/ct", "ip_literal"],
    ["https://0x7f.1/ct", "ip_literal"],
    ["https://[::1]/ct", "ip_literal"],
    ["https://[fd00:ec2::254]/ct", "ip_literal"],
    ["https://[2606:4700::1111]/ct", "ip_literal"],
    ["https://localhost/ct", "reserved_name"],
    ["https://intranet/ct", "reserved_name"],
    ["https://db.internal/ct", "reserved_name"],
    ["https://printer.local/ct", "reserved_name"],
    ["https://api.localhost/ct", "reserved_name"],
    ["https://x.corp/ct", "reserved_name"],
    ["https://1.0.0.127.in-addr.arpa/ct", "reserved_name"],
    ["https://hooks.example/ct", "reserved_name"],
    ["https://hooks.example.com/a b", "characters"],
    ["https://hooks.example.com/a\\b", "characters"],
    ["https://hooks.example.com/\u0000", "characters"],
    ["https://hooks_x.example.com/ct", "characters"],
    [`https://hooks.example.com/${"a".repeat(500)}`, "too_long"],
  ])("refuses %s (%s)", (raw, problem) => {
    expect(problemOf(() => normalizeWebhookUrl(raw))).toBe(problem);
  });

  it("never puts the address into the error message", () => {
    try {
      normalizeWebhookUrl("https://secret-token@hooks.example.com/ct");
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-token");
      expect((error as Error).message).not.toContain("hooks.example.com");
    }
  });
});

describe("isPublicAddress", () => {
  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "1.1.1.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001:82a::200e",
  ])("allows public %s", (ip) => expect(isPublicAddress(ip)).toBe(true));

  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "100::1",
    "2001::1",
    "2001:db8::1",
    "2002:a00:1::1",
    "3fff::1",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "not-an-ip",
  ])("refuses %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
});

describe("checkWebhookAddress (DNS)", () => {
  it("looks up BOTH A and AAAA and accepts all-public answers", async () => {
    const { resolver, calls } = fakeResolver({
      "hooks.example.com": { v4: ["93.184.216.34"], v6: ["2606:4700:4700::1111"] },
    });
    setHostResolverForTests(resolver);
    await expect(checkWebhookAddress("https://hooks.example.com/ct")).resolves.toBe(
      "https://hooks.example.com/ct",
    );
    expect(calls.sort()).toEqual(["A hooks.example.com", "AAAA hooks.example.com"]);
  });

  it.each([
    ["IPv4 only, public", { v4: ["8.8.8.8"] }, null],
    ["IPv6 only, public", { v6: ["2606:4700:4700::1111"] }, null],
    ["IPv4 private", { v4: ["10.0.0.7"] }, "private_address"],
    ["IPv4 metadata", { v4: ["169.254.169.254"] }, "private_address"],
    ["IPv6 loopback", { v6: ["::1"] }, "private_address"],
    ["IPv6 unique local (AWS metadata)", { v6: ["fd00:ec2::254"] }, "private_address"],
    ["IPv6 mapped private", { v6: ["::ffff:192.168.0.1"] }, "private_address"],
    ["mixed: public A + private A", { v4: ["8.8.8.8", "10.0.0.1"] }, "private_address"],
    ["mixed: public A + private AAAA", { v4: ["8.8.8.8"], v6: ["fe80::1"] }, "private_address"],
    [
      "mixed: private A + public AAAA",
      { v4: ["127.0.0.1"], v6: ["2606:4700:4700::1111"] },
      "private_address",
    ],
    ["no answers", {}, "not_resolved"],
    ["DNS server failure", { fail: true }, "not_resolved"],
  ])("%s", async (_name, answer, problem) => {
    setHostResolverForTests(fakeResolver({ "hooks.example.com": answer }).resolver);
    expect(await asyncProblemOf(checkWebhookAddress("https://hooks.example.com/ct"))).toBe(problem);
  });

  it("checks the address before any DNS lookup", async () => {
    const { resolver, calls } = fakeResolver({});
    setHostResolverForTests(resolver);
    expect(await asyncProblemOf(checkWebhookAddress("http://hooks.example.com/"))).toBe("scheme");
    expect(await asyncProblemOf(checkWebhookAddress("https://10.0.0.1/"))).toBe("ip_literal");
    expect(calls).toEqual([]);
  });

  it("error messages are plain and hold no resolved address", async () => {
    setHostResolverForTests(fakeResolver({ "hooks.example.com": { v4: ["10.9.8.7"] } }).resolver);
    const error = await checkWebhookAddress("https://hooks.example.com/ct").catch((e) => e);
    expect(error).toBeInstanceOf(AddressRefusedError);
    expect(error.message).toMatch(/private, local or reserved network address/);
    expect(error.message).not.toContain("10.9.8.7");
  });
});
