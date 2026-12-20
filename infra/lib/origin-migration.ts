/**
 * H1 (P2 security): move CloudFront's origin from the internet-facing load balancer to an INTERNAL
 * one reached through a CloudFront VPC origin, in three separate deployments
 * (docs/DEPLOYMENT.md, "Private load balancer migration"):
 *
 *   step 0  NOT started: no internal load balancer, no VPC origin and no outputs for them - the
 *           stack as it was before this migration code (what is live today). A deployment that
 *           must leave the migration out (Stage 13) passes -c originStep=0 explicitly.
 *   step 1  add the internal load balancer, its target group and the VPC origin; the web service
 *           registers with BOTH target groups. CloudFront still uses the public load balancer.
 *   step 2  allow the CloudFront VPC origin service security group (-c vpcOriginSgId=sg-...) into
 *           the internal load balancer, THEN switch CloudFront to the VPC origin. The public load
 *           balancer stays (rollback = deploy step 1 again).
 *   step 3  remove the public load balancer, its listener, target group and security group.
 *
 * -c originStep=0|1|2|3 selects the step. Without it: step 1 (only ADDS to what was deployed before
 * this change), with a synthesis warning. Steps 2 and 3 need the security group id; steps 0 and 1
 * refuse one, so a value meant for a later step cannot be applied too early by mistake.
 */
export const ORIGIN_STEPS = [0, 1, 2, 3] as const;
export type OriginStep = (typeof ORIGIN_STEPS)[number];

/** The default when -c originStep is not given (see above). */
export const DEFAULT_ORIGIN_STEP: OriginStep = 1;

/** An EC2 security group id: "sg-" and 8 or 17 lowercase hex characters. */
const SECURITY_GROUP_ID = /^sg-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;

export interface OriginMigration {
  step: OriginStep;
  /** Only for steps 2 and 3: the CloudFront-VPCOrigins-Service-SG id in the app VPC. */
  vpcOriginSgId?: string;
}

/** -c originStep: undefined -> the default; otherwise exactly 0, 1, 2 or 3 (string or number). */
export function parseOriginStep(value: unknown): OriginStep {
  if (value === undefined) return DEFAULT_ORIGIN_STEP;
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text === "string" && /^[0123]$/.test(text.trim())) {
    return Number(text.trim()) as OriginStep;
  }
  throw new Error(`originStep must be 0, 1, 2 or 3 (got: ${JSON.stringify(value)})`);
}

/** -c vpcOriginSgId: undefined, or a well-formed security group id. Never guessed or looked up. */
export function parseVpcOriginSgId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && SECURITY_GROUP_ID.test(value)) return value;
  throw new Error(
    `vpcOriginSgId must be a security group id like sg-0123456789abcdef0 (got: ${JSON.stringify(value)})`,
  );
}

/** Both context values together, with the rules between them. */
export function resolveOriginMigration(input: {
  originStep?: unknown;
  vpcOriginSgId?: unknown;
}): OriginMigration {
  const step = parseOriginStep(input.originStep);
  const vpcOriginSgId = parseVpcOriginSgId(input.vpcOriginSgId);
  if (step <= 1 && vpcOriginSgId !== undefined) {
    throw new Error(
      "vpcOriginSgId is only used from originStep=2 (step 1 creates the VPC origin; look the " +
        "security group up after that deployment)",
    );
  }
  if (step >= 2 && vpcOriginSgId === undefined) {
    throw new Error(
      `originStep=${step} needs -c vpcOriginSgId=<CloudFront-VPCOrigins-Service-SG id> ` +
        "(docs/DEPLOYMENT.md, read-only lookup)",
    );
  }
  return { step, vpcOriginSgId };
}
