import "server-only";
import { randomBytes } from "node:crypto";
import {
  ACCESS_TOKEN_MINUTES,
  CognitoError,
  MAX_CLIENT_SECRETS,
  checkClientConfig,
  checkClientId,
  type ClientConfig,
  type ClientSecretInfo,
  type CognitoClientAdmin,
  type CognitoClientFinder,
  type CreatedClient,
  type CreatedClientSecret,
} from "./cognito";

/**
 * An in-memory stand-in for the Cognito user pool's app clients (development and tests only;
 * refused in production by config.ts). It enforces the same rules as Cognito: at most two
 * secrets per client, the last secret cannot be deleted, unknown clients are "not found". Data
 * is lost on restart - acceptable for local development (no real tokens are ever issued).
 */
export interface FakeClientRecord {
  clientId: string;
  name: string;
  scopes: string[];
  allowedFlows: string[];
  accessTokenMinutes: number;
  secrets: { secretId: string; value: string; createdAt: Date }[];
}

export class FakeCognito implements CognitoClientAdmin, CognitoClientFinder {
  readonly resourceServer: string;
  private readonly clients = new Map<string, FakeClientRecord>();

  constructor(resourceServer = "credentialtrack-api") {
    this.resourceServer = resourceServer;
  }

  private secret(): { secretId: string; value: string; createdAt: Date } {
    return {
      secretId: `fakesecret${randomBytes(8).toString("hex")}`,
      value: randomBytes(39).toString("base64url"),
      createdAt: new Date(),
    };
  }

  private get(clientId: string): FakeClientRecord {
    checkClientId(clientId);
    const client = this.clients.get(clientId);
    if (!client) throw new CognitoError("not_found");
    return client;
  }

  async createClient(config: ClientConfig): Promise<CreatedClient> {
    checkClientConfig(config);
    const clientId = `fake${randomBytes(12).toString("hex")}`;
    const secret = this.secret();
    this.clients.set(clientId, {
      clientId,
      name: config.name,
      scopes: config.scopes.map((s) => `${this.resourceServer}/${s}`),
      allowedFlows: ["client_credentials"],
      accessTokenMinutes: ACCESS_TOKEN_MINUTES,
      secrets: [secret],
    });
    return { clientId, clientSecret: secret.value };
  }

  async updateClient(clientId: string, config: ClientConfig): Promise<void> {
    checkClientConfig(config);
    const client = this.get(clientId);
    client.name = config.name;
    client.scopes = config.scopes.map((s) => `${this.resourceServer}/${s}`);
  }

  async deleteClient(clientId: string): Promise<"deleted" | "already_gone"> {
    checkClientId(clientId);
    return this.clients.delete(clientId) ? "deleted" : "already_gone";
  }

  async addClientSecret(clientId: string): Promise<CreatedClientSecret> {
    const client = this.get(clientId);
    if (client.secrets.length >= MAX_CLIENT_SECRETS) throw new CognitoError("limit_exceeded");
    const secret = this.secret();
    client.secrets.push(secret);
    return { secretId: secret.secretId, createdAt: secret.createdAt, clientSecret: secret.value };
  }

  async deleteClientSecret(clientId: string, secretId: string): Promise<void> {
    const client = this.get(clientId);
    const index = client.secrets.findIndex((s) => s.secretId === secretId);
    if (index < 0) throw new CognitoError("not_found");
    if (client.secrets.length === 1) throw new CognitoError("last_secret");
    client.secrets.splice(index, 1);
  }

  async listClientSecrets(clientId: string): Promise<ClientSecretInfo[]> {
    return this.get(clientId).secrets.map(({ secretId, createdAt }) => ({ secretId, createdAt }));
  }

  async findClientByName(name: string): Promise<string | null> {
    for (const client of this.clients.values()) if (client.name === name) return client.clientId;
    return null;
  }

  /** Tests: the stored record (never exposes anything the real API would not). */
  inspect(clientId: string): FakeClientRecord | undefined {
    return this.clients.get(clientId);
  }
}
