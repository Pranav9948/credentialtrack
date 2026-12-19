import "server-only";
import { openOutgoingSigningSecret } from "../integrations/envelope";
import type { KmsDecryptor } from "../integrations/kms";
import {
  DELIVERY_ID_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  computeSignature,
} from "../integrations/webhooks/signature";
import type { ClaimedDelivery, SealedDeliverySecret } from "./store";

/**
 * Outgoing webhook requests (Stage 15 E7, design Section 5): the backend builds and SIGNS each
 * claimed delivery; n8n only sends the ready request (POST, 10 s timeout, no redirects) and
 * reports the result. Scheme generic_hmac_v1, same as inbound:
 *   X-CT-Signature = v1=<hex HMAC-SHA256 of "{timestamp}.{deliveryId}.{body}">, one value per
 *   usable endpoint secret (two during a rotation).
 * X-CT-Delivery-Id is the delivery uuid, stable across retries (receivers drop duplicates by it).
 * Secrets are opened with KMS (context: organization, endpoint, secret) and never leave memory.
 */
export const DELIVERY_TIMEOUT_MS = 10_000;
export const USER_AGENT = "CredentialTrack-Webhooks/1";
export const EVENT_HEADER = "x-ct-event";
/** Design 5: the envelope is at most 4 KB. */
export const MAX_DELIVERY_BODY_BYTES = 4096;

export interface SignedDelivery {
  deliveryId: string;
  claimToken: string;
  attempt: number;
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export class DeliveryBuildError extends Error {
  constructor(readonly code: "no_secret" | "body_too_large" | "invalid_url") {
    super(`Cannot build the delivery: ${code}`);
    this.name = "DeliveryBuildError";
  }
}

/** The JSON envelope of design Section 5, as the exact bytes that are signed and sent. */
export function deliveryBody(d: ClaimedDelivery): string {
  const occurredAt = d.occurredAt instanceof Date ? d.occurredAt : new Date(String(d.occurredAt));
  return JSON.stringify({
    id: `evt_${d.eventId}`,
    type: d.eventType,
    occurredAt: occurredAt.toISOString(),
    organizationId: d.organizationId,
    data: d.data ?? {},
  });
}

export async function signDelivery(
  d: ClaimedDelivery,
  sealed: SealedDeliverySecret[],
  kms: KmsDecryptor,
  nowSeconds: number,
  options?: { signal?: AbortSignal },
): Promise<SignedDelivery> {
  if (sealed.length === 0) throw new DeliveryBuildError("no_secret");
  // Saved only as https (database CHECK); checked again because it leaves the system here.
  let url: URL;
  try {
    url = new URL(d.url);
  } catch {
    throw new DeliveryBuildError("invalid_url");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new DeliveryBuildError("invalid_url");
  }
  const body = deliveryBody(d);
  const bytes = Buffer.from(body, "utf8");
  if (bytes.byteLength > MAX_DELIVERY_BODY_BYTES) throw new DeliveryBuildError("body_too_large");

  const signatures: string[] = [];
  for (const s of sealed) {
    const secret = await openOutgoingSigningSecret(
      kms,
      { organizationId: d.organizationId, endpointId: d.endpointId, secretId: s.secretId },
      {
        encryptedDataKey: s.encryptedDataKey,
        iv: s.iv,
        ciphertext: s.ciphertext,
        authTag: s.authTag,
      },
      options,
    );
    signatures.push(
      `v1=${computeSignature(secret, nowSeconds, d.deliveryId, bytes).toString("hex")}`,
    );
  }
  return {
    deliveryId: d.deliveryId,
    claimToken: d.claimToken,
    attempt: d.attempt,
    url: url.toString(),
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      [EVENT_HEADER]: d.eventType,
      [DELIVERY_ID_HEADER]: d.deliveryId,
      [TIMESTAMP_HEADER]: String(nowSeconds),
      [SIGNATURE_HEADER]: signatures.join(", "),
    },
    body,
    timeoutMs: DELIVERY_TIMEOUT_MS,
  };
}
