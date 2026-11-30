import {
  Annotations,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  Token,
  type StackProps,
} from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { createHash } from "node:crypto";

export interface AuthStackProps extends StackProps {
  /** Deployment stage, e.g. "dev" or "prod". */
  stage: string;
  /** Base URL of the Next.js app (no trailing slash). */
  appUrl: string;
}

/**
 * Authentication resources:
 * - Cognito User Pool (email sign-in, verification, recovery, optional MFA)
 * - Managed Login domain + default branding (hosted sign-up / sign-in / reset pages)
 * - Confidential app client for the Next.js server (OAuth 2.0 authorization code flow)
 * - Secrets Manager secret holding the client secret and the session encryption key
 */
const LOCAL_URL = "http://localhost:3000";

export class AuthStack extends Stack {
  /** Values the app stack needs (CDK passes them across stacks). */
  public readonly issuerUrl: string;
  public readonly domainUrl: string;
  public readonly clientId: string;
  public readonly authSecret: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    const { stage, appUrl } = props;
    const isProd = stage === "prod";

    // The account is known when running with an AWS profile (deploy/diff/synth --profile ...).
    // Tools that run without one (e.g. CI synth, `cdk flags`) get a placeholder domain suffix.
    const accountKnown = !Token.isUnresolved(this.account);
    if (!accountKnown) {
      Annotations.of(this).addWarningV2(
        "credentialtrack:unknown-account",
        "AWS account unknown; using a placeholder Cognito domain. Deploy with --profile credentialtrack.",
      );
    }

    // ---------------------------------------------------------------- User Pool
    const userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: `credentialtrack-${stage}`,
      // Essentials is required for Managed Login (free tier: 10,000 monthly active users).
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      // Keep the old email active until a changed email address is verified.
      keepOriginal: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: true, mutable: true },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },
      userVerification: {
        emailStyle: cognito.VerificationEmailStyle.CODE,
        emailSubject: "Your CredentialTrack verification code",
        emailBody: "Your CredentialTrack verification code is {####}",
      },
      deletionProtection: isProd,
      // Dev uses synthetic data only, so the pool is removed with `cdk destroy`.
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------- Managed Login domain
    // Domain prefixes are globally unique; a short hash of the account keeps ours unique
    // without exposing the account ID.
    const suffix = accountKnown
      ? createHash("sha256").update(this.account).digest("hex").slice(0, 8)
      : "unresolved";
    const domain = userPool.addDomain("Domain", {
      cognitoDomain: { domainPrefix: `credentialtrack-${stage}-${suffix}` },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    // --------------------------------------------------------------- App client
    const client = userPool.addClient("WebClient", {
      userPoolClientName: `credentialtrack-web-${stage}`,
      // Confidential client: the secret is only ever used by the Next.js server.
      generateSecret: true,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
          // Lets a signed-in user read/update their own profile attributes.
          cognito.OAuthScope.COGNITO_ADMIN,
        ],
        // Local development always works; a deployed app URL (-c appUrl=https://...) is added.
        callbackUrls: [...new Set([LOCAL_URL, appUrl])].map((url) => `${url}/auth/callback`),
        logoutUrls: [...new Set([LOCAL_URL, appUrl])],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      // Explicit allowlists: users may only write email + name (needed for sign-up and the
      // profile page). Any attribute added later (e.g. custom:role, custom:organizationId)
      // is NOT user-writable unless deliberately added here.
      readAttributes: new cognito.ClientAttributes().withStandardAttributes({
        email: true,
        emailVerified: true,
        fullname: true,
      }),
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({
        email: true,
        fullname: true,
      }),
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(7),
    });

    // Default Cognito look for the hosted pages (can be customised later).
    new cognito.CfnManagedLoginBranding(this, "ManagedLoginBranding", {
      userPoolId: userPool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    // ---------------------------------------------------------- Secrets Manager
    // { clientSecret, sessionSecret } - sessionSecret is generated randomly by AWS.
    const authSecret = new secretsmanager.Secret(this, "AuthSecret", {
      secretName: `credentialtrack/${stage}/auth`,
      description: "CredentialTrack auth secrets: Cognito client secret and session encryption key",
      generateSecretString: {
        secretStringTemplate: Stack.of(this).toJsonString({
          clientSecret: client.userPoolClientSecret.unsafeUnwrap(),
        }),
        generateStringKey: "sessionSecret",
        passwordLength: 64,
        excludePunctuation: true,
      },
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    // ------------------------------------------------------------ Log retention
    // CDK creates a log group for the helper Lambda that copies the client secret into
    // Secrets Manager (default: kept 2 years, and NOT deleted by `cdk destroy`).
    // Dev: keep logs 7 days and delete them with the stack.
    // Prod: keep CDK's defaults (2 years, retained) for audit history.
    if (!isProd) {
      for (const child of this.node.findAll()) {
        if (child instanceof logs.CfnLogGroup) {
          child.retentionInDays = logs.RetentionDays.ONE_WEEK;
          child.applyRemovalPolicy(RemovalPolicy.DESTROY);
        }
      }
    }

    // ------------------------------------------------------------------ Outputs
    new CfnOutput(this, "Region", { value: this.region });
    new CfnOutput(this, "UserPoolId", { value: userPool.userPoolId });
    new CfnOutput(this, "UserPoolClientId", { value: client.userPoolClientId });
    new CfnOutput(this, "IssuerUrl", {
      value: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
    });
    new CfnOutput(this, "CognitoDomainUrl", { value: domain.baseUrl() });
    new CfnOutput(this, "AuthSecretName", { value: authSecret.secretName });

    this.issuerUrl = `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`;
    this.domainUrl = domain.baseUrl();
    this.clientId = client.userPoolClientId;
    this.authSecret = authSecret;
  }
}
