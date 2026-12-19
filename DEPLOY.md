# Deploying Clicksender

How to run Clicksender as a SaaS: open sign-up, Stripe billing, the platform's own Amazon SES account for customers who don't bring their keys, and customers' own SES keys for those who do. This is the same app as the README's self-hosting guide, run with `MAILCHEAP_CLOUD=true`.

Sized for about 2,000 customers sending millions of emails a month. Start smaller where the table says so, and grow without changing code.

## The stack

| Piece | For | At launch | At 2,000 customers / ~20M emails a month |
| --- | --- | --- | --- |
| [Vercel](https://vercel.com) | The app, its API, its jobs and crons | Pro ($20/month per member) | Pro. Functions run each 50-email batch, so usage grows with volume |
| [MongoDB Atlas](https://www.mongodb.com/atlas) | Every account's data | M10 | M30 or larger. About 9 database operations per email sent. Same AWS region as your Vercel functions |
| [Upstash QStash](https://upstash.com/docs/qstash) | Background sending, scheduling, automations | Pay as you go | Pay as you go: one message per 50 emails (20M emails ≈ 400k messages) |
| [Upstash Redis](https://upstash.com/docs/redis) | Rate limits and send pacing shared by every function | Pay as you go | Required: without it each function counts on its own |
| [Amazon SES](https://aws.amazon.com/ses/) | Emails of customers without their own keys | Production access | A raised quota near your peak rate, and SES managed dedicated IPs once you send a few million a month |
| [Resend](https://resend.com) | Sign-in codes and alerts | Free plan | Paid plan as sign-ups grow |
| [OpenAI](https://platform.openai.com) | The content check of each issue and of new senders | Moderation key | Same |
| [Stripe](https://stripe.com) | Plans and payments | Live keys | Same |
| S3 + CloudFront, or Vercel Blob | Images in emails | Vercel Blob | S3 + CloudFront on `cdn.<your domain>` |

Why serverless and not a VPS: the app is already built around a queue. QStash calls `/api/jobs/send-batch` for every 50 emails, and every send waits for a slot at the provider's rate (`SEND_RATE_PER_SECOND`, counted in Redis). What limits throughput is your SES quota and your database, not the number of servers. Vercel adds functions as batches arrive, and you have no servers to patch.

Customers who connect their own SES keys send at their own AWS account's rate and pay AWS themselves. Their volume adds database load but not to your SES bill or quota.

## Before you start

- Your domain, for example `clicksender.com`, with the app on `app.clicksender.com` (`APP_URL`). The marketing site stays where it is.
- A public Git repository with your copy of this code. The AGPL-3.0 requires offering the source of the version you run to everyone who uses it. The dashboard footer links to `SOURCE_CODE_URL`.
- Generate the secrets once and keep them in a password manager:

```bash
openssl rand -base64 48   # BETTER_AUTH_SECRET
openssl rand -base64 48   # SUPPRESSION_HASH_KEY (another value)
openssl rand -base64 32   # CREDENTIALS_ENCRYPTION_KEY
openssl rand -hex 32      # CRON_SECRET
```

`CREDENTIALS_ENCRYPTION_KEY` encrypts customers' AWS keys. If you lose or change it, every connected customer has to connect their keys again.

## 1. Database

1. Create an Atlas project and a dedicated cluster (M10 to start) in the AWS region closest to your Vercel functions, like `us-east-1` for Vercel's `iad1`.
2. **Database Access**: a user with "Read and write to any database".
3. **Network Access**: `0.0.0.0/0` (Vercel has no fixed IPs), or Atlas's Vercel integration.
4. Copy the connection string and add the database name before the `?`: `...mongodb.net/clicksender?retryWrites=true`. That's `MONGODB_URI`.
5. Turn on continuous backups.

## 2. Amazon SES (the platform's own sending)

Use a new AWS account just for sending: SES reputation and quotas are per AWS account. Pick one region (the examples use `us-east-1`).

1. **Production access**: SES > Account dashboard > Request production access. Pick Marketing. Explain that readers opt in (confirmed opt-in by default), bounces and complaints are suppressed automatically, every email has one-click unsubscribe, and each customer's account is paused automatically past 5% bounces or 0.3% complaints. Ask for the daily quota and rate you expect within 3 months.
2. **Events topic**: SNS > Create topic `clicksender-ses-events` (Standard), then:

   ```bash
   aws sns set-topic-attributes --topic-arn <topic-arn> --attribute-name SignatureVersion --attribute-value 2
   ```

   Add a subscription: HTTPS, endpoint `https://app.clicksender.com/api/webhooks/ses`, raw message delivery off. It confirms itself once the app is deployed.
3. **Tenant events (recommended)**: a second topic, `clicksender-ses-tenants`, the same way, subscribed to `https://app.clicksender.com/api/webhooks/ses-tenants`. In EventBridge, add a rule for source `aws.ses` with the tenant status and reputation finding events, targeting that topic.
4. **IAM user** with the SES policy from the README (section "Amazon SES", step 3), and an access key.
5. **Your own emails' domain**: verify the domain of `EMAIL_FROM` in Resend (next step), not in SES.

Variables: `SES_REGION`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_AWS_ACCOUNT_ID`, `SES_SNS_TOPIC_ARN`, `SES_TENANT_SNS_TOPIC_ARN`, `EMAIL_PROVIDER=ses`, and `SEND_RATE_PER_SECOND` set to the max send rate SES gives you.

## 3. Stripe

1. Create a product for each plan in `lib/plans.js`, each with a monthly and a yearly recurring USD price at exactly the amounts there (yearly = 10 months). Give each price its **lookup key** `clicksender_<plan id>_monthly` or `clicksender_<plan id>_yearly`:
   - Regular plans: `starter`, `growth`, `pro`, `scale`, `max`, `ultra`.
   - Own-SES plans (for customers who bring their keys): `own-starter`, `own-growth`, `own-pro`.

   A plan only shows once both of its prices exist at those amounts. Change prices in `lib/plans.js` first, then create them in Stripe.
2. Webhook endpoint `https://app.clicksender.com/api/webhooks/stripe`, API version `2026-09-30.endive`, events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `radar.early_fraud_warning.created`.
3. Variables: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`. Use test keys on a staging project first.

## 4. Resend

Verify a sending subdomain like `r.clicksender.com` in Resend and create an API key.

Variables: `RESEND_API_KEY`, `EMAIL_FROM="Clicksender <hello@r.clicksender.com>"`.

## 5. Upstash, images and OpenAI

- **QStash**: `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` (and `QSTASH_URL` outside the default region).
- **Redis**: a database in the same region: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
- **Images**: Vercel Blob to start (Storage > Blob, connect it to the project). For your own CDN, follow the README's S3 + CloudFront steps.
- **OpenAI**: `OPENAI_MODERATION_API_KEY`.

## 6. Vercel

1. Import the repository. Framework: Next.js. Node.js 22 or 24.
2. Add every variable above, plus:

| Variable | Value |
| --- | --- |
| `MAILCHEAP_CLOUD` | `true` (internal name: turns on open sign-up and billing). Set it for builds too |
| `APP_URL` | `https://app.clicksender.com` |
| `ADMIN_EMAILS` | Your own address, for `/admin` |
| `ADMIN_ALERT_EMAILS` | An inbox you read for alerts that need you |
| `BETTER_AUTH_SECRET`, `SUPPRESSION_HASH_KEY`, `CREDENTIALS_ENCRYPTION_KEY`, `CRON_SECRET` | The values generated above |
| `SUPPORT_EMAIL` | Where replies to Clicksender's own emails go, like `support@clicksender.com` |
| `DPA_URL` | Optional: your data processing agreement, shown on the account page |
| `OWN_SES_OFFERED` | Optional: `true` offers customers sending with their own Amazon SES (its card on Domains, its plans, its help article). Off by default |
| `SEND_LIMIT_START` | The campaign emails a day a new account can send, like `500`, doubled after each send that goes out well. Empty: no daily limit |
| `SOURCE_CODE_URL` | Your public repository, linked from the footer |
| `MARKETING_URL`, `TERMS_URL`, `PRIVACY_URL` | Your marketing site and its legal pages, linked from the footer and the sign-in page |
| `SENDING_ENABLED` | `false` for now |

3. `vercel.json` in this repository schedules the crons. Vercel sends `CRON_SECRET` with each one.
4. Deploy, add `app.clicksender.com` under Domains, and open `https://app.clicksender.com/api/health`. It answers 200, or 503 with what's missing.

Optional: Google sign-in (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, redirect `https://app.clicksender.com/api/auth/callback/google`), Telegram alerts, and Google Postmaster Tools, as in the README.

## 7. Go live

1. Sign up with your `ADMIN_EMAILS` address and check `/admin`.
2. Buy a plan with a Stripe test card (on staging), add a domain you own on **Domains**, add its records, and send yourself a test.
3. Connect a second AWS account's SES keys on **Domains** > Your own Amazon SES, add the extra records, wait for it to turn active, and send a test. It shows in that account's SES console. Disconnect it and send again: it goes through the platform.
4. Set `SENDING_ENABLED=true` and redeploy.

## Running it

- **Alerts**: everything is on `/admin`. Only what needs you is emailed (and sent to Telegram if set up).
- **Reputation**: each account is its own SES tenant. Pauses and blocks are automatic, and blocked accounts wait for you on `/admin`.
- **Scaling up**: raise the Atlas tier when its CPU or operations stay high during sends, raise `SEND_RATE_PER_SECOND` when AWS raises your quota, and add SES dedicated IPs for steadier inbox placement at high volume.
- **Backups**: Atlas backups, and keep a copy of every secret. Changing `BETTER_AUTH_SECRET` breaks every link in emails already sent.
