import { getServerEnv } from "@/server/env";
import { FLOW_COOKIE, cookieOptions, type CookieReader, type CookieWriter } from "./cookies";
import { deriveKey, nowSeconds, seal, unseal } from "./crypto";

/** The sign-in attempt must finish within 10 minutes. */
export const FLOW_MAX_AGE_SECONDS = 10 * 60;

/** Safety codes for one sign-in attempt, kept in an encrypted, short-lived cookie. */
export interface AuthFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
}

const flowKey = () => deriveKey(getServerEnv().SESSION_SECRET, "auth-flow");

export async function writeFlow(writer: CookieWriter, flow: AuthFlow) {
  const value = await seal({ ...flow }, flowKey(), nowSeconds() + FLOW_MAX_AGE_SECONDS);
  writer.set(FLOW_COOKIE, value, cookieOptions(FLOW_MAX_AGE_SECONDS));
}

export async function readFlow(reader: CookieReader): Promise<AuthFlow | null> {
  const value = reader.get(FLOW_COOKIE)?.value;
  if (!value) return null;
  const flow = await unseal<AuthFlow>(value, flowKey());
  if (!flow || !flow.state || !flow.nonce || !flow.codeVerifier) return null;
  return flow;
}

export function clearFlow(writer: CookieWriter) {
  writer.set(FLOW_COOKIE, "", cookieOptions(0));
}
