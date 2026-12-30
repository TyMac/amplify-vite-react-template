Last updated: 2026-12-21

## Amplify Backend Development Workflow (Required)

When making changes to the Amplify backend (Lambda handlers, AppSync schema, environment variables, etc.):

1. Make your code changes locally
2. **Commit** the changes with a clear message
3. **Push** to the `dev` branch
4. Monitor the Amplify build for the `dev` branch until it reaches **SUCCEED**
5. Verify the deployed dev web app renders and the changed functionality works correctly

Never consider a backend change complete until the dev build succeeds and has been smoke-tested.

---
# Barista AI model routing, fallback, and attribution

Last updated: 2026-12-28

This document explains how Barista routes chat/vision requests across Proton Lumo, OpenAI-compatible endpoints, Gemma 4 on Vertex AI, and Gemini, how fallback works, and how the UI shows which model produced each assistant response.

For the broader secret and environment variable inventory, including Cognito Google/Apple auth setup, see [environment-and-secrets.md](environment-and-secrets.md).

## Backend entry points

The AppSync custom queries are defined in:

- `amplify/data/resource.ts`

The Lambda handler is defined in:

- `amplify/function/gemini-api/handler.ts`

Current AI query entry points. Each uses a route from the admin settings (see the next section); the order below is the seeded default:

- `gemmaChat`
  - normal chat and recipe generation
  - anonymous daily quota enforcement
  - RAG retrieval/injection (capped at `RAG_TIMEOUT_MS`)
  - signed-in callers use route `signedInChat` (seed: Proton Lumo `apertus-15`, then Vertex Gemma 4, then Gemini Flash Lite)
  - guests and API-key callers use route `guestChat` (seed: Vertex Gemma 4, then Gemini Flash Lite)
- `geminiVision`
  - image analysis, route `vision` (seed: Vertex Gemma 4, then Gemini Flash Lite)
- `extractJournalFields`
  - structured extraction from chat/journal context, route `extraction` (seed: Gemini Flash Lite)

## Admin model endpoint settings (story A1)

Admins (Cognito group `admin`) set the model order per route on the web page `/admin/models`. The mobile app has no settings screen.

| Route | Used by | Seeded order (today's behaviour) |
| --- | --- | --- |
| `signedInChat` | `gemmaChat`, signed-in callers | `lumo` (24 s), `gemma4` (3.3 s), `gemini` (2.2 s) |
| `guestChat` | `gemmaChat`, guests and API-key callers | `gemma4` (20 s), `gemini` (9 s) |
| `vision` | `geminiVision` | `gemma4` (20 s), `gemini` (9 s) |
| `extraction` | `extractJournalFields` | `gemini` (25 s) |

How it works:

- **Settings:** one row per route in the `ModelRoutingSettings` DynamoDB table: an ordered endpoint list (id, name, type, URL, model ID, timeout, enabled). No key or header value is stored there. An empty, unreadable or invalid row means the seeded order above, built from `amplify/function/shared/seedEnvironment.ts`.
- **Timeouts:** the enabled timeouts on a route must add up to under 30 s (AppSync's limit); a save that exceeds it is refused. Each endpoint's deadline is the running sum of the timeouts so far, so time an earlier endpoint didn't use carries forward (a fast Lumo failure still leaves Gemma 4 most of the budget). Time already spent on the request (quota check, RAG, capped at 5 s) comes off the end, so the whole request stays within 29 s.
- **Keys:** SSM `SecureString` parameters (standard tier) under `/barizta/model-endpoints/<settings table name>/<endpoint id>/<api-key | cf-access-client-id | cf-access-client-secret>`. The admin Lambda can write and delete them but not read them; the chat Lambda can read them but not write them. The portal shows only "set" and the last four characters. The seeded `lumo` endpoint falls back to the Amplify secret `LUMO_API_KEY` until an admin sets a key.
- **Routing:** `amplify/function/gemini-api/modelRouter.ts` caches settings and keys for about a minute, skips disabled endpoints, and fails over on timeout, error, empty answer or missing key (`<id>_missing_key`; the request is never sent). `providerUsed` is the endpoint id; `fallbackReason` lists each failure, for example `lumo_error:503`. Redirects are not followed.
- **Endpoint types:** `openai-compatible` (URL and key: Proton Lumo, OpenRouter, a self-hosted model behind Cloudflare Access), `vertex-openai` (Gemma 4 MaaS through Vertex, workload identity) and `vertex-gemini`. Admins may enter any public HTTPS URL for an `openai-compatible` endpoint; see "Endpoint safety (story A2)" below. Its test button sends one small request.
- **Audit:** every save is written in the same transaction as the settings (which also checks that no other route changed since the save read them); key changes and removals are recorded before SSM is touched, with a `*_failed` record if SSM then fails. All of it is written to the `ModelRoutingAudit` table (who, when, route, old and new order; never key material). Only admins can read it, through the portal.
- **Access:** the AppSync operations use `allow.groups(["admin"])`, and `amplify/function/model-admin/handler.ts` checks the `cognito:groups` claim and the user pool again.
- **Tests:** `scripts/test-model-routing.ts` (also run in the Amplify backend build before deploy).

The `CHAT_MODEL_PROVIDER`, `AUTHENTICATED_CHAT_PROVIDER`, `LUMO_*`, `GEMMA4_*` and `GEMINI_*_MODEL` values below now only seed the defaults. The old `OPENAI_COMPAT_*` settings were dormant and are no longer read: add such an endpoint in the portal instead.


## Endpoint safety (story A2)

Admin-entered URLs must not reach the backend's network or the cloud metadata service. `amplify/function/shared/endpointSafety.ts` holds the rules; `scripts/test-endpoint-safety.ts` tests them with real sockets.

- **URL rules (save and request):** HTTPS on port 443, no user info, no fragment, at most 500 characters. The host can't be a private, loopback, link-local, CGNAT, multicast, documentation or other reserved address, including IPv6 forms (`::1`, `fc00::/7` with the `fd00:ec2::254` metadata address, `fe80::/10`, IPv4-mapped forms of blocked IPv4 addresses, NAT64, 6to4, Teredo), nor a local-only name (`localhost`, `*.local`, `*.internal`, single labels). Odd IPv4 spellings such as `2852039166` or `0251.0376.0251.0376` are normalised by the URL parser first and refused.
- **Save-time DNS:** every OpenAI-compatible URL on the route being saved, new or already in use, must resolve to public addresses only, querying A and AAAA separately.
- **Request-time DNS:** every OpenAI-compatible call (chat, vision, extraction, and the test button) goes through `node:https` with a lookup that fails if any answer is non-public. The socket connects only to an address that lookup returned, so a DNS rebind after saving fails with `<id>_error:blocked_address` and no connection is made.
- **Redirects and size:** a 3xx response is a failure (`<id>_error:redirect`); `Location` is never followed. Chat responses are capped at 2 MB (`<id>_error:response_too_large`).
- **Keys stay with their URL:** a key is stored in SSM together with the URL it was set for, in one value (`{"v":1,"url":...,"value":...}`). On every call the chat Lambda sends a key only if that URL equals the endpoint's URL; otherwise the endpoint fails over as `<id>_key_url_mismatch`. This holds whatever the order of saves, key changes and cache expiry. Plain values written before A2 are never sent; set those keys again. As a courtesy, a save that gives a keyed id a different URL is also refused. The legacy Lumo Amplify secret is sent only to the seeded Lumo URL.
- **On-prem models:** use their public Cloudflare tunnel hostname (with Cloudflare Access headers if the tunnel is protected), never a private IP.
- **Vertex AI and Gemini** use workload identity and fixed Google URLs; they don't go through this path and can't be given a URL.

### Test button

`adminTestModelEndpoint(route, endpointId)` (admin group only; the chat Lambda checks the group claim again) sends one request with `max_tokens: 1` to a **saved** OpenAI-compatible endpoint, reading the saved settings with a strongly consistent read and the keys from SSM directly, past the one-minute cache (no fallback to the seed). The keys it reads then refresh that cache, so chat moves to a rotated key at once. It runs in the chat Lambda because only that role can read keys. It returns only `statusClass` (`2xx`, `4xx`, ... or null) and `errorType` (`ok`, `http_error`, `invalid_json`, `missing_key`, `key_url_mismatch`, `key_read_error`, `settings_read_error`, `settings_invalid`, `blocked_address`, `dns_error`, `timeout`, `redirect`, `response_too_large`, `tls_error`, `connection_error`, `not_applicable`, `not_on_route`): never the body, headers, URL or key. Its timeout is the endpoint's timeout capped at 10 s, and its response cap is 64 KB.

## Important environment variables

Configured in `amplify/function/gemini-api/resource.ts` and `amplify/function/shared/seedEnvironment.ts`. The routing values only **seed** the defaults used when an admin hasn't saved a route; to change the live order, use `/admin/models`.

| Variable | Purpose |
| --- | --- |
| `CHAT_MODEL_PROVIDER` | Seed only. `gemma4` seeds guest chat as Gemma 4 then Gemini; anything else seeds Gemini only. |
| `AUTHENTICATED_CHAT_PROVIDER` | Seed only. `lumo` puts Proton Lumo first on signed-in chat. |
| `LUMO_CHAT_URL` | Seed only. Proton Lumo chat URL. |
| `LUMO_CHAT_MODEL` | Seed only. Currently `apertus-15` (Apertus 1.5). |
| `LUMO_CHAT_TIMEOUT_MS` | Seed only. Lumo's timeout on signed-in chat, currently 24000 ms (clamped to 1000 to 24000). |
| `LUMO_API_KEY` | Amplify secret. The seeded `lumo` endpoint uses it until an admin sets a key in the portal. The handler resolves it from Amplify's SSM path at runtime and never sends the placeholder `<value will be resolved during runtime>`. Never commit or log this value. |
| `VISION_MODEL_PROVIDER` | Seed only. `gemma4` seeds vision as Gemma 4 then Gemini. |
| `EXTRACTION_MODEL_PROVIDER` | Seed only. `gemini` (default) seeds extraction as Gemini only. |
| `GEMMA4_MAAS_MODEL` | Seed only. Gemma 4 MaaS model, currently `google/gemma-4-26b-a4b-it-maas`. |
| `GEMMA4_CHAT_TIMEOUT_MS` / `GEMMA4_VISION_TIMEOUT_MS` | Seed only. Gemma 4's timeout on guest chat and vision, currently 20000 ms. |
| `GEMINI_FALLBACK_MODEL`, `GEMINI_CHAT_FALLBACK_MODELS`, `GEMINI_VISION_FALLBACK_MODEL` | Seed only. Gemini model IDs, currently `gemini-2.5-flash-lite`. |
| `GEMINI_*_FALLBACK_LOCATIONS` | Vertex locations tried in order for a Gemini endpoint, currently `us-central1,us-south1`. |
| `MODEL_ROUTING_TABLE_NAME`, `MODEL_ENDPOINT_SECRET_PREFIX` | Set by `amplify/backend.ts`: the settings table and the SSM prefix for endpoint keys. |
| `VERTEX_LOCATION` | Gemini/RAG location, currently `us-south1`. Do not change casually because the RAG corpus lives there. |
| `VERTEX_OPENAI_LOCATION` | Vertex OpenAI-compatible endpoint location for Gemma MaaS (`vertex-openai` endpoints), currently `global`. |
| `RAG_ENABLED` | Set to `false` to skip Vertex RAG retrieval. |
| `RAG_TIMEOUT_MS` | Chat RAG retrieval cap, default 5000 ms; on timeout chat continues without RAG context. |
| `RAG_LOCATION` | RAG retrieval location, currently `us-south1`. |
| `RAG_CORPUS` | Full Vertex RAG corpus resource path. |

The old `OPENAI_COMPAT_*` variables are no longer read.

## Proton Lumo endpoint (seeded on signed-in chat)

Signed-in callers (detected with `isAuthenticatedAppSyncRequest()`) use the `signedInChat` route. Its seed puts the `lumo` endpoint first: an `openai-compatible` endpoint with URL `LUMO_CHAT_URL`, model `apertus-15` and a 24 s timeout. Guests and API-key callers use `guestChat`, which has no Lumo endpoint unless an admin adds one.

```ts
POST https://lumo-api.proton.me/v1/chat/completions
Authorization: Bearer <key: admin-set SSM parameter, else the Amplify secret LUMO_API_KEY>
Content-Type: application/json

{ model: "apertus-15", messages: [...], max_tokens: maxOutputTokens }
```

The body omits Gemma-only fields (`chat_template_kwargs`, `reasoning`). On success the metadata is `providerUsed: "lumo"`, `requestedProvider: "lumo"`, `fallbackUsed: false`.

If the key is missing (or still the Amplify placeholder `<value will be resolved during runtime>`), Lumo times out, returns an HTTP or network error, or returns empty content, the router logs the reason without the key and tries the next endpoint (seed: Gemma 4, then Gemini), for example `lumo_missing_key`, `lumo_timeout`, `lumo_error:503`, `lumo_empty_response`.

Timing: AppSync stops at 30 s and the Lambda timeout is 60 s. The 24 s Lumo timeout covers observed `apertus-15` latency of about 19 s. Unused time carries forward, so a fast Lumo failure leaves Gemma 4 most of the budget; if Lumo uses its full 24 s, the fallbacks get the remaining few seconds, all within the 29 s request budget.

## Endpoint payloads

- **`vertex-openai`** (Gemma 4 MaaS): POST to `https://aiplatform.googleapis.com/v1/projects/${GCP_PROJECT_ID}/locations/${VERTEX_OPENAI_LOCATION}/endpoints/openapi/chat/completions` with workload identity. Chat sends `model`, `stream: false`, `max_tokens`, `messages`, `temperature: 0.7`, `top_p: 0.95`, `chat_template_kwargs: { enable_thinking: false }` and `reasoning: { effort: "none" }`.
- **`openai-compatible`** (Proton Lumo, OpenRouter, an on-prem model by its Cloudflare tunnel hostname): POST through the endpoint safety transport to the endpoint's URL with `Authorization: Bearer <key from SSM>` (plus `CF-Access-Client-Id` / `CF-Access-Client-Secret` when the endpoint is behind Cloudflare Access). The body is only `model`, `messages` and `max_tokens`, because third-party endpoints may reject Gemma-only fields. Redirects are not followed.
- **`vertex-gemini`**: `generateContent` on `publishers/google/models/<model>`, trying each `GEMINI_*_FALLBACK_LOCATIONS` location within the endpoint's time.

The chat log line `Chat model selection started` records the route, whether the settings came from the table or the seed, the settings version and the enabled order.

## Chat max output tokens

Normal chat defaults to a lower output budget:

```ts
const maxOutputTokens = Math.min(Math.max(Number(args.maxOutputTokens || 1536), 256), 4096);
```

Reason:

- Gemma 4 MaaS can be latency-sensitive.
- Normal coffee chat rarely needs 4096 output tokens.
- Smaller output caps reduce the chance that Gemma exceeds `GEMMA4_CHAT_TIMEOUT_MS` and falls back.

Recipe generation explicitly opts back into 4096 tokens:

- `src/services/recipeGeneration.ts`

```ts
chatWithGemini(messages, RECIPE_SYSTEM_PROMPT, { maxOutputTokens: 4096 })
```

Reason:

- Recipe generation expects structured JSON.
- Earlier 1024-token limits caused truncated/malformed recipe JSON.
- Do not lower recipe generation without validating JSON completeness.

## Chat fallback behavior

`modelRouter.ts` tries the route's enabled endpoints in order. Endpoint *n*'s deadline is the sum of the first *n* timeouts, capped so the whole request (quota check, RAG and model calls) ends within 29 s. It moves to the next endpoint on a timeout, an HTTP or network error, an empty answer, or a missing key.

Successful primary:

```json
{
  "providerUsed": "gemma4",
  "modelUsed": "google/gemma-4-26b-a4b-it-maas",
  "requestedProvider": "gemma4",
  "fallbackUsed": false,
  "fallbackReason": null
}
```

`providerUsed` and `requestedProvider` are endpoint ids. `fallbackReason` lists each failure in order, joined by `;`:

- `<id>_timeout`, for example `lumo_timeout`
- `<id>_error:<status or error name>`, for example `lumo_error:503`, `gemma4_error:429`
- `<id>_empty_response`
- `<id>_missing_key` (the request was not sent)
- `<id>_skipped_no_time`

```json
{
  "providerUsed": "gemini",
  "modelUsed": "gemini-2.5-flash-lite",
  "requestedProvider": "lumo",
  "fallbackUsed": true,
  "fallbackReason": "lumo_error:503;gemma4_timeout"
}
```

If every endpoint fails, `gemmaChat` returns a GraphQL error.

## Vision fallback behavior

`geminiVision()` uses the `vision` route the same way. Within one OpenAI-style endpoint it still uses the compact prompt for long mobile prompts, retries once with the compact prompt after an empty answer (noted as `<id>_empty_response_compact_retry`, not a fallback), and adds a RAG pass when time allows (`ragFallbackReason: "rag_skipped_no_time"` when it doesn't). If every endpoint fails it returns `"analysis": "Could not analyze image"` with the reasons instead of an error.

```json
{
  "analysis": "...",
  "requestedProvider": "gemma4",
  "providerUsed": "gemini",
  "modelUsed": "gemini-2.5-flash-lite",
  "fallbackUsed": true,
  "fallbackReason": "gemma4_timeout",
  "tokensUsed": 298,
  "latencyMs": 21111,
  "providerLatencyMs": 1095
}
```

## RAG interaction and latency

`gemmaChat()` retrieves RAG context from the latest user message and injects it before the base system prompt unless `RAG_ENABLED=false`.

Important latency implication:

- A very short follow-up like `roast date is 5/5/2026` can still retrieve and inject a large context block.
- Large RAG context can still push Gemma 4 chat toward the timeout and fall back.

If Gemma 4 keeps timing out even after the 1536-token chat cap, next candidates are:

1. skip RAG for short/low-information follow-ups
2. cap total injected RAG chars
3. lower `similarityTopK`
4. raise `GEMMA4_CHAT_TIMEOUT_MS` further if Vertex latency stays high

## Frontend model attribution

The backend response includes metadata, but the UI needs to preserve it.

Web implementation:

- `src/services/gemini.ts`
  - `AiTextResult`
  - `chatWithGeminiResult()`
  - `analyzeImageWithGeminiResult()`
  - `getModelDisplayLabel()`
  - legacy string helpers still exist for compatibility
- `src/services/chatStorage.ts`
  - `ChatMessage.modelLabel?: string`
- `src/pages/ChatPage.tsx`
  - stores `modelLabel` on assistant messages
  - renders a small label inside assistant bubbles
- `src/components/LiveBrewCoachDock.tsx`
  - stores `modelLabel` for vision/photo coaching responses

The display label intentionally stays simple:

```ts
if (combined.includes("gemini")) return "Gemini";
if (combined.includes("lumo") || combined.includes("apertus")) return "Apertus 1.5";
if (modelUsed) return modelUsed;
```

Fallback responses identify the model that actually answered. A Lumo failure that falls back to Gemma 4 or Gemini therefore shows the fallback model, not Lumo.

## Debugging commands

Tail recent Lambda logs:

```bash
/snap/bin/aws logs tail /aws/lambda/amplify-d1dfxp3jics5eo-dev-geminiapilambda02F67C34-uudH072jtxrS \
  --since 30m --format short 2>&1 | tail -100
```

Find routing/fallback messages:

```bash
/snap/bin/aws logs tail /aws/lambda/amplify-d1dfxp3jics5eo-dev-geminiapilambda02F67C34-uudH072jtxrS \
  --since 30m --format short 2>&1 \
  | grep -E 'Chat model|Vision model|Gemma 4|fallback|providerUsed|modelUsed|maxOutputTokens'
```

Check Lambda environment:

```bash
/snap/bin/aws lambda get-function-configuration \
  --function-name amplify-d1dfxp3jics5eo-dev-geminiapilambda02F67C34-uudH072jtxrS \
  --query 'Environment.Variables' --output json
```

Check current Amplify dev deployment:

```bash
/snap/bin/aws amplify list-jobs --app-id d1dfxp3jics5eo --branch-name dev \
  --max-results 3 --query 'jobSummaries[*].{jobId:jobId,status:status,commitId:commitId,commitMessage:commitMessage}' --output table
```

## Verification checklist after changes

1. Run web build:

```bash
cd ~/amplify-vite-react-template
npm run build
```

2. Push to `dev`.

3. Wait for Amplify dev build to finish.

4. Send a signed-in chat message and check CloudWatch logs for:

- `requestedProvider: 'lumo'`
- `maxOutputTokens: 1536`
- `providerUsed: 'lumo'` and `modelUsed: 'apertus-15'`, or Gemma 4 / Gemini fallback metadata with `fallbackUsed: true`

5. Send a guest chat message and confirm logs still show `requestedProvider: 'gemma4'` with no Lumo call.

6. Generate a recipe and check logs for:

- `maxOutputTokens: 4096`

7. In the web UI, assistant bubbles should show a tiny `Apertus 1.5`, Gemma model id, or `Gemini` label when model metadata is present.

## Common pitfalls

- Do not remove the legacy `chatWithGemini()` and `analyzeImageWithGemini()` string-returning wrappers; older call sites may still use them.
- Do not lower recipe generation tokens without testing full JSON parsing.
- Do not move `VERTEX_LOCATION` away from `us-south1` unless the RAG corpus also moves.
- Do not call Gemma MaaS through the normal Gemini publisher endpoint; Gemma MaaS uses the OpenAI-compatible endpoint.
- To change the model order, add an endpoint or set a key, use the admin page `/admin/models`, not environment variables. External OpenAI-compatible URLs (OpenRouter, a Cloudflare tunnel hostname) are added there too. Keys go only into the portal, never into code or env.
- Store `LUMO_API_KEY` only as an Amplify branch secret. Do not put the key in source, client env, or logs.
- The Gemini API handler must resolve `LUMO_API_KEY` from Amplify SSM when Lambda still has the placeholder `<value will be resolved during runtime>`. That placeholder is treated as `lumo_missing_key` and is never sent as a Bearer token.
- If logs show `lumo_timeout`, Lumo was selected for a signed-in caller and the failure was latency, not model selection.
- If logs show `gemma4_timeout`, Gemma was selected and called. The failure was latency, not model selection.
