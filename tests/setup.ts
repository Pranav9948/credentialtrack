// Synthetic test configuration. No real AWS resources or secrets are used in tests.
process.env.NEXT_PUBLIC_APP_NAME = "CredentialTrack";
process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
process.env.COGNITO_ISSUER_URL =
  "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TEST";
process.env.COGNITO_DOMAIN_URL =
  "https://credentialtrack-test.auth.ap-southeast-2.amazoncognito.com";
process.env.COGNITO_CLIENT_ID = "test-client-id";
process.env.COGNITO_CLIENT_SECRET = "test-client-secret";
process.env.SESSION_SECRET = "test-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
