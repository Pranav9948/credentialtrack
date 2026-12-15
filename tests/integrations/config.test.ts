import { describe, expect, it } from "vitest";
import { resolveIntegrations } from "@/server/integrations/config";
import { FakeCognito } from "@/server/integrations/cognito-fake";
import { FakeKms } from "@/server/integrations/kms-fake";

/**
 * Stage 13.2 (T6): integrations configuration. Off when unset; misconfigured (= off) when
 * settings are missing or invalid, naming variables but never values; the fake is refused in
 * production; aws never falls back to the fake.
 */
const FAKE_KEY = "local-fake-kms-key-0123456789abcdef";
const AWS = {
  INTEGRATIONS_DRIVER: "aws",
  INTEGRATIONS_AWS_REGION: "ap-southeast-2",
  INTEGRATIONS_KMS_KEY_ARN:
    "arn:aws:kms:ap-southeast-2:123456789012:key/11111111-2222-3333-4444-555555555555",
  INTEGRATIONS_COGNITO_USER_POOL_ID: "ap-southeast-2_AbCdEf123",
};
const noSend = { send: async () => ({}) } as never;
const deps = { kmsSend: noSend, cognitoSend: noSend };

describe("integrations configuration", () => {
  it.each([undefined, "", " ", "off"])("driver %j -> disabled", (driver) => {
    expect(resolveIntegrations({ INTEGRATIONS_DRIVER: driver })).toEqual({ status: "disabled" });
  });

  it("an unknown driver is misconfigured", () => {
    expect(resolveIntegrations({ INTEGRATIONS_DRIVER: "s3cr3t-value" })).toEqual({
      status: "misconfigured",
      problems: ["INTEGRATIONS_DRIVER must be off, fake or aws"],
    });
  });

  it("fake: ready with the fake KMS and fake Cognito and the default resource server", () => {
    const r = resolveIntegrations({
      INTEGRATIONS_DRIVER: "fake",
      INTEGRATIONS_FAKE_KMS_KEY: FAKE_KEY,
    });
    expect(r.status).toBe("ready");
    if (r.status !== "ready") return;
    expect(r.services.driver).toBe("fake");
    expect(r.services.kms).toBeInstanceOf(FakeKms);
    expect(r.services.cognito).toBeInstanceOf(FakeCognito);
    expect(r.services.resourceServer).toBe("credentialtrack-api");
    // One in-memory Cognito per process: clients survive between requests.
    const again = resolveIntegrations({
      INTEGRATIONS_DRIVER: "fake",
      INTEGRATIONS_FAKE_KMS_KEY: FAKE_KEY,
    });
    expect(again.status === "ready" && again.services.cognito).toBe(r.services.cognito);
  });

  it("fake: refused in production and without a long enough key", () => {
    const r = resolveIntegrations({
      INTEGRATIONS_DRIVER: "fake",
      INTEGRATIONS_FAKE_KMS_KEY: "short-secret-value",
      NODE_ENV: "production",
    });
    expect(r).toEqual({
      status: "misconfigured",
      problems: [
        "INTEGRATIONS_DRIVER=fake is not allowed in production",
        "INTEGRATIONS_FAKE_KMS_KEY must be at least 32 characters",
      ],
    });
  });

  it("aws: ready with valid settings; no Decrypt and no client listing are built", () => {
    const r = resolveIntegrations(AWS, deps);
    expect(r.status).toBe("ready");
    if (r.status !== "ready") return;
    expect(r.services.driver).toBe("aws");
    expect(Object.keys(r.services.kms)).toEqual(["generateDataKey"]);
    expect(Object.keys(r.services.cognito)).not.toContain("findClientByName");
  });

  it("aws: never falls back to the fake, even when a fake key is set", () => {
    const r = resolveIntegrations({ ...AWS, INTEGRATIONS_FAKE_KMS_KEY: FAKE_KEY }, deps);
    expect(r.status === "ready" && r.services.driver).toBe("aws");
    const broken = resolveIntegrations(
      { ...AWS, INTEGRATIONS_AWS_REGION: "", INTEGRATIONS_FAKE_KMS_KEY: FAKE_KEY },
      deps,
    );
    expect(broken.status).toBe("misconfigured");
  });

  it("aws: each problem is named, values never appear", () => {
    const secretLooking = {
      INTEGRATIONS_DRIVER: "aws",
      INTEGRATIONS_AWS_REGION: "Sydney-VALUE-1",
      INTEGRATIONS_KMS_KEY_ARN: "alias/VALUE-integration-secrets",
      INTEGRATIONS_COGNITO_USER_POOL_ID: "VALUE-pool",
      INTEGRATIONS_COGNITO_RESOURCE_SERVER: "Bad VALUE",
    };
    const r = resolveIntegrations(secretLooking, deps);
    expect(r).toEqual({
      status: "misconfigured",
      problems: [
        "INTEGRATIONS_COGNITO_RESOURCE_SERVER must be lower-case letters, digits and -",
        "INTEGRATIONS_AWS_REGION must be an AWS region such as ap-southeast-2",
        "INTEGRATIONS_KMS_KEY_ARN must be a KMS key ARN (not an alias)",
        "INTEGRATIONS_COGNITO_USER_POOL_ID must be a user pool id such as <region>_<id>",
      ],
    });
    expect(JSON.stringify(r)).not.toContain("VALUE");
  });

  it("aws: key and user pool must be in the configured region", () => {
    const r = resolveIntegrations(
      {
        ...AWS,
        INTEGRATIONS_KMS_KEY_ARN:
          "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555",
        INTEGRATIONS_COGNITO_USER_POOL_ID: "us-east-1_AbCdEf123",
      },
      deps,
    );
    expect(r).toEqual({
      status: "misconfigured",
      problems: [
        "INTEGRATIONS_KMS_KEY_ARN must be in INTEGRATIONS_AWS_REGION",
        "INTEGRATIONS_COGNITO_USER_POOL_ID must be in INTEGRATIONS_AWS_REGION",
      ],
    });
  });
});
