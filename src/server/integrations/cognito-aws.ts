import "server-only";
import {
  AddUserPoolClientSecretCommand,
  CognitoIdentityProviderClient,
  CreateUserPoolClientCommand,
  DeleteUserPoolClientCommand,
  DeleteUserPoolClientSecretCommand,
  ListUserPoolClientSecretsCommand,
  ListUserPoolClientsCommand,
  UpdateUserPoolClientCommand,
  type UserPoolClientType,
} from "@aws-sdk/client-cognito-identity-provider";
import {
  ACCESS_TOKEN_MINUTES,
  CognitoError,
  checkClientConfig,
  checkClientId,
  type ClientConfig,
  type CognitoCallOptions,
  type CognitoClientAdmin,
  type CognitoClientFinder,
  type CognitoErrorCode,
} from "./cognito";

/**
 * The real Cognito adapters (Stage 13.2): AWS SDK v3, credentials from the runtime role.
 *
 * Client settings (design 5.1/5.3), sent in FULL on create and on every update because
 * UpdateUserPoolClient resets settings that are left out:
 *   client_credentials only; scopes "<resource server>/<scope>"; 15-minute access tokens;
 *   only the refresh-token auth flow (no user sign-in flows); token revocation on; user
 *   existence errors hidden. Clients are created with a Cognito-generated secret (not in
 *   Secrets-Manager-managed mode, which would refuse Add/DeleteUserPoolClientSecret).
 *
 * Not used anywhere: DescribeUserPoolClient (can return the secret). ListUserPoolClients is only
 * in the finder, for the clean-up worker (13.8) - never given to the web app.
 *
 * Unverified against a real pool until deployment test 29 (secret rotation APIs) and 25 (tokens).
 */
export type CognitoSend = Pick<CognitoIdentityProviderClient, "send">;

export interface CognitoAdapterConfig {
  userPoolId: string;
  /** Resource server identifier, e.g. "credentialtrack-api". */
  resourceServer: string;
}

const abortable = (options?: CognitoCallOptions) =>
  options?.signal ? { abortSignal: options.signal } : undefined;

/** Maps an SDK error to a short code (the AWS message is never kept). */
export function cognitoErrorCode(error: unknown): CognitoErrorCode {
  const name = (error as { name?: unknown })?.name;
  switch (name) {
    case "ResourceNotFoundException":
      return "not_found";
    case "LimitExceededException":
      return "limit_exceeded";
    case "InvalidParameterException":
    case "InvalidInputException":
    case "InvalidOAuthFlowException":
    case "ScopeDoesNotExistException":
      return "invalid_request";
    case "NotAuthorizedException":
    case "AccessDeniedException":
      return "access_denied";
    case "TooManyRequestsException":
    case "ThrottlingException":
      return "throttled";
    default:
      return "unavailable";
  }
}

/** The full app-client settings (create adds GenerateSecret). */
export function clientSettings(resourceServer: string, config: ClientConfig) {
  return {
    ClientName: config.name,
    AllowedOAuthFlows: ["client_credentials" as const],
    AllowedOAuthFlowsUserPoolClient: true,
    AllowedOAuthScopes: config.scopes.map((scope) => `${resourceServer}/${scope}`),
    ExplicitAuthFlows: ["ALLOW_REFRESH_TOKEN_AUTH" as const],
    AccessTokenValidity: ACCESS_TOKEN_MINUTES,
    TokenValidityUnits: { AccessToken: "minutes" as const },
    EnableTokenRevocation: true,
    PreventUserExistenceErrors: "ENABLED" as const,
  };
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CognitoError) throw error;
    throw new CognitoError(cognitoErrorCode(error));
  }
}

export function createAwsCognitoClientAdmin(
  client: CognitoSend,
  config: CognitoAdapterConfig,
): CognitoClientAdmin {
  const { userPoolId, resourceServer } = config;
  return {
    async createClient(clientConfig, options) {
      checkClientConfig(clientConfig);
      const result = await call(() =>
        client.send(
          new CreateUserPoolClientCommand({
            UserPoolId: userPoolId,
            GenerateSecret: true,
            ...clientSettings(resourceServer, clientConfig),
          }),
          abortable(options),
        ),
      );
      const created: UserPoolClientType | undefined = result.UserPoolClient;
      if (!created?.ClientId || !created.ClientSecret) throw new CognitoError("unavailable");
      return { clientId: created.ClientId, clientSecret: created.ClientSecret };
    },

    async updateClient(clientId, clientConfig, options) {
      checkClientId(clientId);
      checkClientConfig(clientConfig);
      await call(() =>
        client.send(
          new UpdateUserPoolClientCommand({
            UserPoolId: userPoolId,
            ClientId: clientId,
            ...clientSettings(resourceServer, clientConfig),
          }),
          abortable(options),
        ),
      );
    },

    async deleteClient(clientId, options) {
      checkClientId(clientId);
      try {
        await call(() =>
          client.send(
            new DeleteUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: clientId }),
            abortable(options),
          ),
        );
        return "deleted";
      } catch (error) {
        if (error instanceof CognitoError && error.code === "not_found") return "already_gone";
        throw error;
      }
    },

    async addClientSecret(clientId, options) {
      checkClientId(clientId);
      const result = await call(() =>
        client.send(
          new AddUserPoolClientSecretCommand({ UserPoolId: userPoolId, ClientId: clientId }),
          abortable(options),
        ),
      );
      const d = result.ClientSecretDescriptor;
      if (!d?.ClientSecretId || !d.ClientSecretValue) throw new CognitoError("unavailable");
      return {
        secretId: d.ClientSecretId,
        createdAt: d.ClientSecretCreateDate ?? null,
        clientSecret: d.ClientSecretValue,
      };
    },

    async deleteClientSecret(clientId, secretId, options) {
      checkClientId(clientId);
      if (typeof secretId !== "string" || secretId.length < 1 || secretId.length > 128) {
        throw new CognitoError("invalid_request");
      }
      await call(() =>
        client.send(
          new DeleteUserPoolClientSecretCommand({
            UserPoolId: userPoolId,
            ClientId: clientId,
            ClientSecretId: secretId,
          }),
          abortable(options),
        ),
      );
    },

    async listClientSecrets(clientId, options) {
      checkClientId(clientId);
      const secrets: { secretId: string; createdAt: Date | null }[] = [];
      let nextToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await call(() =>
          client.send(
            new ListUserPoolClientSecretsCommand({
              UserPoolId: userPoolId,
              ClientId: clientId,
              NextToken: nextToken,
            }),
            abortable(options),
          ),
        );
        // Ids and dates only - a value, if Cognito ever returned one, is dropped here.
        for (const s of result.ClientSecrets ?? []) {
          if (s.ClientSecretId) {
            secrets.push({
              secretId: s.ClientSecretId,
              createdAt: s.ClientSecretCreateDate ?? null,
            });
          }
        }
        nextToken = result.NextToken;
        if (!nextToken) break;
      }
      return secrets;
    },
  };
}

/** For the Cognito clean-up worker only (step 13.8; IAM cognito-idp:ListUserPoolClients). */
export function createAwsCognitoClientFinder(
  client: CognitoSend,
  config: Pick<CognitoAdapterConfig, "userPoolId">,
): CognitoClientFinder {
  return {
    async findClientByName(name, options) {
      let nextToken: string | undefined;
      // A pool holds at most a few thousand clients: 60 per page, bounded to 200 pages.
      for (let page = 0; page < 200; page++) {
        const result = await call(() =>
          client.send(
            new ListUserPoolClientsCommand({
              UserPoolId: config.userPoolId,
              MaxResults: 60,
              NextToken: nextToken,
            }),
            abortable(options),
          ),
        );
        const match = (result.UserPoolClients ?? []).find((c) => c.ClientName === name);
        if (match?.ClientId) return match.ClientId;
        nextToken = result.NextToken;
        if (!nextToken) return null;
      }
      throw new CognitoError("unavailable");
    },
  };
}

/** A Cognito client for one region (credentials from the runtime). */
export function createCognitoClient(region: string): CognitoIdentityProviderClient {
  return new CognitoIdentityProviderClient({ region, maxAttempts: 2 });
}
