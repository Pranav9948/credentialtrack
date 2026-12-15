import "server-only";

/**
 * Cognito app clients for integrations (Stage 13.2, design Section 5). One confidential app
 * client per API credential: client-credentials grant only, the integration's scopes, 15-minute
 * access tokens. Two separate capabilities:
 *
 *   CognitoClientAdmin   the web app: create / update / delete clients, add / delete / list
 *                        client secrets. NO DescribeUserPoolClient (it can return the secret)
 *                        and NO ListUserPoolClients.
 *   CognitoClientFinder  the Cognito clean-up worker only (step 13.8): finds a client by its
 *                        reserved name ct-<task id> (ListUserPoolClients). Never given to the
 *                        web app (decision C).
 *
 * Implementations: cognito-aws.ts (AWS SDK) and cognito-fake.ts (local development and tests).
 * Secrets are returned only by create/addSecret (to be shown once); list returns ids and dates.
 */

export const ACCESS_TOKEN_MINUTES = 15;
/** Cognito allows at most two client secrets per app client. */
export const MAX_CLIENT_SECRETS = 2;

export interface ClientConfig {
  /** ct-<reservation task id> (no organization or personal names). */
  name: string;
  /** Integration scopes without the resource-server prefix, e.g. "enrollments.read". */
  scopes: readonly string[];
}

export interface CreatedClient {
  clientId: string;
  /** Shown once; never stored or logged. */
  clientSecret: string;
}

export interface ClientSecretInfo {
  secretId: string;
  createdAt: Date | null;
}

export interface CreatedClientSecret extends ClientSecretInfo {
  /** Shown once; never stored or logged. */
  clientSecret: string;
}

export interface CognitoCallOptions {
  signal?: AbortSignal;
}

export interface CognitoClientAdmin {
  createClient(config: ClientConfig, options?: CognitoCallOptions): Promise<CreatedClient>;
  /** Sends the FULL configuration (UpdateUserPoolClient resets omitted settings). */
  updateClient(clientId: string, config: ClientConfig, options?: CognitoCallOptions): Promise<void>;
  /** Idempotent: a client that no longer exists is "already_gone". */
  deleteClient(clientId: string, options?: CognitoCallOptions): Promise<"deleted" | "already_gone">;
  addClientSecret(clientId: string, options?: CognitoCallOptions): Promise<CreatedClientSecret>;
  deleteClientSecret(
    clientId: string,
    secretId: string,
    options?: CognitoCallOptions,
  ): Promise<void>;
  listClientSecrets(clientId: string, options?: CognitoCallOptions): Promise<ClientSecretInfo[]>;
}

export interface CognitoClientFinder {
  findClientByName(name: string, options?: CognitoCallOptions): Promise<string | null>;
}

export type CognitoErrorCode =
  | "not_found"
  | "limit_exceeded"
  | "last_secret"
  | "invalid_request"
  | "access_denied"
  | "throttled"
  | "unavailable";

export class CognitoError extends Error {
  constructor(readonly code: CognitoErrorCode) {
    super(`Cognito request failed: ${code}`);
    this.name = "CognitoError";
  }
}

const RESERVED_NAME = /^ct-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPE = /^[a-z]+\.[a-z]+$/;
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_+]{1,128}$/;

/** The reserved client name of a clean-up task: ct-<task id>. */
export function reservedClientName(taskId: string): string {
  const name = `ct-${taskId.toLowerCase()}`;
  if (!RESERVED_NAME.test(name)) throw new TypeError("taskId must be a UUID");
  return name;
}

/** Validates a configuration before it is sent anywhere. */
export function checkClientConfig(config: ClientConfig): void {
  if (!RESERVED_NAME.test(config.name)) throw new CognitoError("invalid_request");
  if (
    !Array.isArray(config.scopes) ||
    config.scopes.length === 0 ||
    config.scopes.some((scope) => typeof scope !== "string" || !SCOPE.test(scope))
  ) {
    throw new CognitoError("invalid_request");
  }
}

export function checkClientId(clientId: string): void {
  if (typeof clientId !== "string" || !CLIENT_ID_PATTERN.test(clientId)) {
    throw new CognitoError("invalid_request");
  }
}
