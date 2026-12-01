# Installing the flayr MCP server

flayr is a **remote** MCP server. There is nothing to clone, build or run locally.

- Server URL: `https://flayr.social/api/mcp`
- Transport: Streamable HTTP (`type: "streamable-http"` or `"http"`)
- Auth: a flayr API key sent as `Authorization: Bearer flayr_sk_…`, or OAuth sign-in (the client opens a browser and the person signs in to flayr and picks a brand). An agent with no account can create one with the `account_signup_*` tools (see below)
- Plan: the person's flayr account needs the Pro plan or higher

## Steps

1. Add the server to the MCP settings file (for Cline: `cline_mcp_settings.json`):

   ```json
   {
     "mcpServers": {
       "flayr": {
         "type": "streamableHttp",
         "url": "https://flayr.social/api/mcp"
       }
     }
   }
   ```

2. If the client supports MCP OAuth, it will open flayr's sign-in page on first use. The person signs in, picks the brand the agent may use, and approves.

3. If the client does not support OAuth, ask the person for a flayr API key (created at https://flayr.social/developers) and add it as a header:

   ```json
   {
     "mcpServers": {
       "flayr": {
         "type": "streamableHttp",
         "url": "https://flayr.social/api/mcp",
         "headers": { "Authorization": "Bearer flayr_sk_YOUR_KEY" }
       }
     }
   }
   ```

   Never print or commit the key.

4. Check the connection by calling the `account_get` tool. It returns the account, plan and brand the connection can reach.

## No account yet? Create one with no browser

1. Connect to `https://flayr.social/api/mcp` with no `Authorization` header. `initialize` and `tools/list` work without a key.
2. Call `account_signup_start` with `{ email, agentName, intendedUse }` (`ownerEmail` optional). Use an inbox the agent can read: flayr emails it a 6-digit code.
3. Read the code and call `account_signup_verify` with `{ email, code }`. The result holds `key.apiKey` exactly once: store it in your secret store right away. flayr cannot show it again.
4. Reconnect with `Authorization: Bearer <apiKey>`, then call `account_get` and `account_subscription_get`. The account starts on the free plan.
5. To upgrade: `account_plans_list`, then `account_checkout_start` with `{ plan, interval }`. It returns a checkout link for a human to open and pay; the call never charges.

Sign-up calls are rate-limited per network and per email domain, with a daily cap; disposable email domains are refused. The Claude (`/api/mcp/claude`) and ChatGPT (`/api/mcp/chatgpt`) endpoints offer `account_signup_start` and `account_signup_verify` too, but not the plan and checkout tools: upgrade at https://flayr.social/pricing.

## Notes for the agent

- `publish_post_create` posts to real social accounts. Confirm with the person first and pass an `idempotencyKey`.
- Full reference for every tool: https://flayr.social/llms.txt
