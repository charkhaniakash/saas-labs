# AI Notes

## Tools Used

- **Kilo AI:** Used as the primary coding assistant for backend implementation, webhook handling, database integration, dashboard development, testing and deployment configuration.
- **ChatGPT:** Used for technical discussions, architecture decisions, debugging, reviewing implementation and deployment troubleshooting.

## Where AI Helped

1. **Webhook implementation:** Assisted with HMAC signature verification, payload validation, duplicate event handling and out-of-order event processing.
2. **Dashboard and APIs:** Assisted with implementing call statistics, agent statuses, waiting calls, recent calls and live dashboard updates.
3. **Database and deployment:** Assisted with migrating from local SQLite to Turso using `@libsql/client` and configuring the Vercel serverless entry point.

## Where AI Was Wrong and What Was Corrected

1. **Vercel entry-point configuration:** The initial configuration caused Vercel to detect `src/server.js` as a serverless function, resulting in an invalid export error. The configuration was corrected to use `api/index.js` as the entry point.
2. **Production database storage:** The initial local SQLite implementation was unsuitable for persistent storage across Vercel serverless instances. Turso was introduced for production while retaining local SQLite-compatible development.

During production testing, webhook requests also returned `401` due to a signature secret mismatch. This was identified through Vercel request logs and corrected by aligning the environment configuration.

## My Contributions

- Reviewed the overall architecture and implementation decisions.
- Ran simulator checks and verified clean and messy event scenarios.
- Reviewed test results and identified edge cases requiring fixes.
- Configured the Turso database and Vercel environment variables.
- Investigated deployment issues using Vercel logs.
- Verified the deployed dashboard and webhook integration.