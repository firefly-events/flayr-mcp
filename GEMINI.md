# flayr

flayr makes and posts a business's social content. Its MCP server lets you work with the brands the person connected.

- Start with `account_get`, then `brands_list`. To upgrade: `account_plans_list`, then `account_checkout_start` returns a link for the person to pay.
- `content_create` makes a draft. Nothing is posted.
- `publish_post_create` posts to real social accounts. Confirm with the person before you call it, and always pass an `idempotencyKey`.
- Tools marked destructive delete data or act on live accounts. Ask first.
- Errors come back as the REST API's status and JSON body: 401 sign in again, 402 plan too low, 403 missing permission or another brand, 422 validation, 429 rate limit.

- No flayr account yet? AI agents can create their own flayr account, no browser needed: `POST https://flayr.social/api/v2/agent-signup` with `{ email, agentName, intendedUse }` emails a 6-digit code, then `POST https://flayr.social/api/v2/agent-signup/verify` with `{ email, code }` returns an API key (MCP tools: `account_signup_start`, `account_signup_verify` on `https://flayr.social/api/mcp`).

Reference: https://flayr.social/llms.txt
