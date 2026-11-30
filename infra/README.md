# infra

AWS infrastructure for CredentialTrack, written with the AWS CDK (TypeScript).

All commands run from this folder and use the `credentialtrack` AWS CLI profile.
Region is fixed to `ap-southeast-2`.

| Command                                               | What it does                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `npm install`                                         | Install CDK packages (first time only)                                  |
| `npm run typecheck`                                   | Check the TypeScript                                                    |
| `npm run synth -- --profile credentialtrack`          | Generate the CloudFormation template (no AWS changes)                   |
| `npm run bootstrap -- --profile credentialtrack`      | One-time CDK setup for the account/region                               |
| `npm run diff -- --profile credentialtrack`           | Show what a deploy would change                                         |
| `npm run deploy -- --profile credentialtrack`         | Create / update the resources                                           |
| `npm run destroy -- --profile credentialtrack`        | Delete the dev resources                                                |
| `node scripts/sync-env.mjs --profile credentialtrack` | Copy stack outputs + secret into `../.env.local` (never prints secrets) |

## Stacks

- `CredentialTrack-Auth-dev`: Cognito User Pool, Managed Login domain, app client,
  and the `credentialtrack/dev/auth` secret in Secrets Manager.
- `CredentialTrack-App-dev` (Stage 7.7): VPC, RDS PostgreSQL 17, ECR, ECS Fargate web service
  and one-off migration task, Application Load Balancer, CloudFront (HTTPS). **Costs money**
  while it exists (~US$75–80/month). Step-by-step first deployment: [../docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md).
  Context: `-c imageTag=v1` (which images to run), `-c appUrl=https://...` (added to Cognito's
  allowed callback/logout URLs; localhost always stays), `-c desiredCount=0|1`.
