import { randomUUID } from "node:crypto";
import {
  AddUserPoolClientSecretCommand,
  CreateUserPoolClientCommand,
  DeleteUserPoolClientCommand,
  DeleteUserPoolClientSecretCommand,
  ListUserPoolClientSecretsCommand,
  ListUserPoolClientsCommand,
  UpdateUserPoolClientCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CognitoError, reservedClientName } from "@/server/integrations/cognito";
import {
  clientSettings,
  cognitoErrorCode,
  createAwsCognitoClientAdmin,
  createAwsCognitoClientFinder,
} from "@/server/integrations/cognito-aws";
import { FakeCognito } from "@/server/integrations/cognito-fake";

/**
 * Stage 13.2 (T5): the Cognito app-client adapters - the AWS SDK adapter with a fake client
 * (NO AWS calls) and the in-memory fake. Both must follow the same rules.
 */
type Sent = {
  command: { constructor: { name: string }; input: Record<string, unknown> };
  options?: unknown;
};
const POOL = "ap-southeast-2_AbCdEf123";
const RS = "credentialtrack-api";

function fakeClient(answer: (command: Sent["command"]) => unknown) {
  const sent: Sent[] = [];
  const client = {
    send: async (command: Sent["command"], options?: unknown) => {
      sent.push({ command, options });
      const r = answer(command);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { client: client as never, sent };
}
const awsError = (name: string) => Object.assign(new Error(`${name}: detail`), { name });
const name = () => reservedClientName(randomUUID());

const EXPECTED_SETTINGS = (clientName: string, scopes: string[]) => ({
  ClientName: clientName,
  AllowedOAuthFlows: ["client_credentials"],
  AllowedOAuthFlowsUserPoolClient: true,
  AllowedOAuthScopes: scopes.map((s) => `${RS}/${s}`),
  ExplicitAuthFlows: ["ALLOW_REFRESH_TOKEN_AUTH"],
  AccessTokenValidity: 15,
  TokenValidityUnits: { AccessToken: "minutes" },
  EnableTokenRevocation: true,
  PreventUserExistenceErrors: "ENABLED",
});

describe("AWS adapter: app clients", () => {
  it("creates a client-credentials-only client with a generated secret and 15-minute tokens", async () => {
    const { client, sent } = fakeClient(() => ({
      UserPoolClient: { ClientId: "abc123", ClientSecret: "s3cret" },
    }));
    const n = name();
    const signal = AbortSignal.timeout(5000);
    const created = await createAwsCognitoClientAdmin(client, {
      userPoolId: POOL,
      resourceServer: RS,
    }).createClient({ name: n, scopes: ["enrollments.read", "members.read"] }, { signal });
    expect(created).toEqual({ clientId: "abc123", clientSecret: "s3cret" });
    expect(sent[0].command).toBeInstanceOf(CreateUserPoolClientCommand);
    expect(sent[0].command.input).toEqual({
      UserPoolId: POOL,
      GenerateSecret: true,
      ...EXPECTED_SETTINGS(n, ["enrollments.read", "members.read"]),
    });
    expect(sent[0].options).toEqual({ abortSignal: signal });
  });

  it("update always sends the FULL configuration (Cognito resets omitted settings)", async () => {
    const { client, sent } = fakeClient(() => ({}));
    const n = name();
    await createAwsCognitoClientAdmin(client, {
      userPoolId: POOL,
      resourceServer: RS,
    }).updateClient("abc123", { name: n, scopes: ["events.read"] });
    expect(sent[0].command).toBeInstanceOf(UpdateUserPoolClientCommand);
    expect(sent[0].command.input).toEqual({
      UserPoolId: POOL,
      ClientId: "abc123",
      ...EXPECTED_SETTINGS(n, ["events.read"]),
    });
    expect(clientSettings(RS, { name: n, scopes: ["events.read"] })).toEqual(
      EXPECTED_SETTINGS(n, ["events.read"]),
    );
  });

  it("delete is idempotent: not found -> already_gone", async () => {
    const admin = (answer: () => unknown) =>
      createAwsCognitoClientAdmin(fakeClient(answer).client, {
        userPoolId: POOL,
        resourceServer: RS,
      });
    expect(await admin(() => ({})).deleteClient("abc123")).toBe("deleted");
    expect(await admin(() => awsError("ResourceNotFoundException")).deleteClient("abc123")).toBe(
      "already_gone",
    );
    await expect(
      admin(() => awsError("TooManyRequestsException")).deleteClient("abc123"),
    ).rejects.toEqual(new CognitoError("throttled"));
    const { client, sent } = fakeClient(() => ({}));
    await createAwsCognitoClientAdmin(client, {
      userPoolId: POOL,
      resourceServer: RS,
    }).deleteClient("abc123");
    expect(sent[0].command).toBeInstanceOf(DeleteUserPoolClientCommand);
    expect(sent[0].command.input).toEqual({ UserPoolId: POOL, ClientId: "abc123" });
  });

  it("refuses bad names, scopes and client ids before calling Cognito", async () => {
    const { client, sent } = fakeClient(() => ({}));
    const admin = createAwsCognitoClientAdmin(client, { userPoolId: POOL, resourceServer: RS });
    await expect(admin.createClient({ name: "Acme HR", scopes: ["events.read"] })).rejects.toEqual(
      new CognitoError("invalid_request"),
    );
    await expect(admin.createClient({ name: name(), scopes: [] })).rejects.toEqual(
      new CognitoError("invalid_request"),
    );
    await expect(
      admin.createClient({ name: name(), scopes: ["credentialtrack-api/events.read"] }),
    ).rejects.toEqual(new CognitoError("invalid_request"));
    await expect(admin.deleteClient("bad id!")).rejects.toEqual(
      new CognitoError("invalid_request"),
    );
    expect(sent).toEqual([]);
  });
});

describe("AWS adapter: client secrets", () => {
  it("add returns the new secret once; list returns ids and dates only (values dropped)", async () => {
    const created = new Date("2026-12-14T10:00:00Z");
    const { client, sent } = fakeClient((command) =>
      command instanceof AddUserPoolClientSecretCommand
        ? {
            ClientSecretDescriptor: {
              ClientSecretId: "sec2",
              ClientSecretValue: "value2",
              ClientSecretCreateDate: created,
            },
          }
        : command.input.NextToken
          ? {
              ClientSecrets: [
                {
                  ClientSecretId: "sec2",
                  ClientSecretValue: "value2",
                  ClientSecretCreateDate: created,
                },
              ],
            }
          : {
              ClientSecrets: [{ ClientSecretId: "sec1", ClientSecretValue: "value1" }],
              NextToken: "p2",
            },
    );
    const admin = createAwsCognitoClientAdmin(client, { userPoolId: POOL, resourceServer: RS });
    expect(await admin.addClientSecret("abc123")).toEqual({
      secretId: "sec2",
      createdAt: created,
      clientSecret: "value2",
    });
    expect(sent[0].command.input).toEqual({ UserPoolId: POOL, ClientId: "abc123" });
    const list = await admin.listClientSecrets("abc123");
    expect(list).toEqual([
      { secretId: "sec1", createdAt: null },
      { secretId: "sec2", createdAt: created },
    ]);
    expect(JSON.stringify(list)).not.toContain("value");
    expect(sent.filter((s) => s.command instanceof ListUserPoolClientSecretsCommand)).toHaveLength(
      2,
    );
  });

  it("delete names the exact secret; limit and not-found are mapped", async () => {
    const { client, sent } = fakeClient(() => ({}));
    await createAwsCognitoClientAdmin(client, {
      userPoolId: POOL,
      resourceServer: RS,
    }).deleteClientSecret("abc123", "sec1");
    expect(sent[0].command).toBeInstanceOf(DeleteUserPoolClientSecretCommand);
    expect(sent[0].command.input).toEqual({
      UserPoolId: POOL,
      ClientId: "abc123",
      ClientSecretId: "sec1",
    });
    const failing = (n: string) =>
      createAwsCognitoClientAdmin(fakeClient(() => awsError(n)).client, {
        userPoolId: POOL,
        resourceServer: RS,
      });
    await expect(failing("LimitExceededException").addClientSecret("abc123")).rejects.toEqual(
      new CognitoError("limit_exceeded"),
    );
    await expect(
      failing("ResourceNotFoundException").deleteClientSecret("abc123", "x"),
    ).rejects.toEqual(new CognitoError("not_found"));
  });
});

describe("AWS adapter: finder (13.8 clean-up worker only)", () => {
  it("finds a client by its reserved name across pages, or returns null", async () => {
    const n = name();
    const { client, sent } = fakeClient((command) =>
      command.input.NextToken
        ? { UserPoolClients: [{ ClientId: "found1", ClientName: n }] }
        : { UserPoolClients: [{ ClientId: "web", ClientName: "WebClient" }], NextToken: "p2" },
    );
    expect(
      await createAwsCognitoClientFinder(client, { userPoolId: POOL }).findClientByName(n),
    ).toBe("found1");
    expect(sent.every((s) => s.command instanceof ListUserPoolClientsCommand)).toBe(true);
    expect(sent[0].command.input).toEqual({
      UserPoolId: POOL,
      MaxResults: 60,
      NextToken: undefined,
    });
    const empty = fakeClient(() => ({ UserPoolClients: [] }));
    expect(
      await createAwsCognitoClientFinder(empty.client, { userPoolId: POOL }).findClientByName(n),
    ).toBeNull();
  });

  it("is not part of the web app's admin interface; DescribeUserPoolClient is never used", () => {
    const admin = createAwsCognitoClientAdmin(fakeClient(() => ({})).client, {
      userPoolId: POOL,
      resourceServer: RS,
    });
    expect(Object.keys(admin).sort()).toEqual([
      "addClientSecret",
      "createClient",
      "deleteClient",
      "deleteClientSecret",
      "listClientSecrets",
      "updateClient",
    ]);
    const source = readFileSync("src/server/integrations/cognito-aws.ts", "utf8");
    expect(source).not.toMatch(/DescribeUserPoolClientCommand/);
    const config = readFileSync("src/server/integrations/config.ts", "utf8");
    expect(config).not.toMatch(/createAwsCognitoClientFinder|ListUserPoolClientsCommand/);
  });
});

describe("error mapping (the AWS message is never kept)", () => {
  it.each([
    ["ResourceNotFoundException", "not_found"],
    ["LimitExceededException", "limit_exceeded"],
    ["InvalidParameterException", "invalid_request"],
    ["ScopeDoesNotExistException", "invalid_request"],
    ["NotAuthorizedException", "access_denied"],
    ["TooManyRequestsException", "throttled"],
    ["InternalErrorException", "unavailable"],
  ])("%s -> %s", (n, code) => {
    expect(cognitoErrorCode(awsError(n))).toBe(code);
    expect(new CognitoError(code as never).message).not.toContain("detail");
  });
});

describe("fake Cognito follows the same rules", () => {
  it("client credentials only, prefixed scopes, 15-minute tokens, update replaces scopes", async () => {
    const fake = new FakeCognito(RS);
    const n = name();
    const { clientId, clientSecret } = await fake.createClient({
      name: n,
      scopes: ["events.read"],
    });
    expect(clientId).toMatch(/^[A-Za-z0-9_+]{1,128}$/);
    expect(clientSecret.length).toBeGreaterThanOrEqual(40);
    expect(fake.inspect(clientId)).toMatchObject({
      name: n,
      scopes: [`${RS}/events.read`],
      allowedFlows: ["client_credentials"],
      accessTokenMinutes: 15,
    });
    await fake.updateClient(clientId, { name: n, scopes: ["members.read", "enrollments.read"] });
    expect(fake.inspect(clientId)?.scopes).toEqual([
      `${RS}/members.read`,
      `${RS}/enrollments.read`,
    ]);
    expect(await fake.findClientByName(n)).toBe(clientId);
    expect(await fake.findClientByName(name())).toBeNull();
  });

  it("at most two secrets; the last one cannot be deleted; list has no values", async () => {
    const fake = new FakeCognito(RS);
    const { clientId, clientSecret } = await fake.createClient({
      name: name(),
      scopes: ["events.read"],
    });
    const [first] = await fake.listClientSecrets(clientId);
    const second = await fake.addClientSecret(clientId);
    expect(second.clientSecret).not.toBe(clientSecret);
    await expect(fake.addClientSecret(clientId)).rejects.toEqual(
      new CognitoError("limit_exceeded"),
    );
    const list = await fake.listClientSecrets(clientId);
    expect(list.map((s) => s.secretId)).toEqual([first.secretId, second.secretId]);
    expect(JSON.stringify(list)).not.toContain(clientSecret);
    expect(JSON.stringify(list)).not.toContain(second.clientSecret);
    await fake.deleteClientSecret(clientId, first.secretId);
    await expect(fake.deleteClientSecret(clientId, second.secretId)).rejects.toEqual(
      new CognitoError("last_secret"),
    );
    await expect(fake.deleteClientSecret(clientId, "nope")).rejects.toEqual(
      new CognitoError("not_found"),
    );
  });

  it("delete is idempotent; unknown clients are not found", async () => {
    const fake = new FakeCognito(RS);
    const { clientId } = await fake.createClient({ name: name(), scopes: ["events.read"] });
    expect(await fake.deleteClient(clientId)).toBe("deleted");
    expect(await fake.deleteClient(clientId)).toBe("already_gone");
    await expect(fake.addClientSecret(clientId)).rejects.toEqual(new CognitoError("not_found"));
    await expect(fake.createClient({ name: "x", scopes: ["events.read"] })).rejects.toEqual(
      new CognitoError("invalid_request"),
    );
  });
});
