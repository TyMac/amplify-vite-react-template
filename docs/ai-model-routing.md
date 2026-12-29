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

Current AI query entry points:

- `gemmaChat`
  - normal chat
  - recipe generation
  - anonymous daily quota enforcement
  - RAG retrieval/injection
  - authenticated callers use Proton Lumo `apertus-15` first when `AUTHENTICATED_CHAT_PROVIDER=lumo`
  - guest callers skip Lumo and use the OpenAI-compatible route first if `CHAT_MODEL_PROVIDER=gemma4`, `openai-compatible`, `ollama`, or `custom-openai`
  - authenticated Lumo failures fall back to Vertex Gemma 4, then Gemini Flash Lite
  - Gemini Flash Lite fallback
- `geminiVision`
  - image analysis
  - OpenAI-compatible route first if `VISION_MODEL_PROVIDER=gemma4`, `openai-compatible`, `ollama`, or `custom-openai`
  - Gemini Flash fallback
- `extractJournalFields`
  - structured extraction from chat/journal context
  - Gemini Flash Lite by default, or OpenAI-compatible route when `EXTRACTION_MODEL_PROVIDER` is set to an OpenAI-compatible provider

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
- **Timeouts:** the enabled timeouts on a route must add up to under 30 s (AppSync's limit); a save that exceeds it is refused. Each endpoint's deadline is the running sum of the timeouts so far, so time an earlier endpoint didn't use carries forward (a fast Lumo failure still leaves Gemma 4 most of the budget).
- **Keys:** SSM `SecureString` parameters (standard tier) under `/barizta/model-endpoints/<settings table name>/<endpoint id>/<api-key | cf-access-client-id | cf-access-client-secret>`. The admin Lambda can write and delete them but not read them; the chat Lambda can read them but not write them. The portal shows only "set" and the last four characters. The seeded `lumo` endpoint falls back to the Amplify secret `LUMO_API_KEY` until an admin sets a key.
- **Routing:** `amplify/function/gemini-api/modelRouter.ts` caches settings and keys for about a minute, skips disabled endpoints, and fails over on timeout, error, empty answer or missing key (`<id>_missing_key`; the request is never sent). `providerUsed` is the endpoint id; `fallbackReason` lists each failure, for example `lumo_error:503`. Redirects are not followed.
- **Endpoint types:** `openai-compatible` (URL and key: Proton Lumo, OpenRouter, a self-hosted model behind Cloudflare Access), `vertex-openai` (Gemma 4 MaaS through Vertex, workload identity) and `vertex-gemini`. Until story A2 (endpoint safety) is done, an `openai-compatible` URL can only be one already in the seed, and the test button stays off.
- **Audit:** every save, key change and key removal is written to the `ModelRoutingAudit` table (who, when, route, old and new order; never key material). Only admins can read it, through the portal.
- **Access:** the AppSync operations use `allow.groups(["admin"])`, and `amplify/function/model-admin/handler.ts` checks the `cognito:groups` claim and the user pool again.
- **Tests:** `scripts/test-model-routing.ts` (also run in the Amplify backend build before deploy).

The `CHAT_MODEL_PROVIDER`, `AUTHENTICATED_CHAT_PROVIDER`, `LUMO_*`, `GEMMA4_*` and `GEMINI_*_MODEL` values below now only seed the defaults. The old `OPENAI_COMPAT_*` settings were dormant and are no longer read: add such an endpoint in the portal instead.

## Important environment variables

Configured in `amplify/function/gemini-api/resource.ts` and deployed into the Lambda environment.

| Variable | Purpose |
| --- | --- |
| `CHAT_MODEL_PROVIDER` | Guest chat route selector. Set to `gemma4` to call Vertex AI Gemma 4 MaaS first. Set to `openai-compatible`, `ollama`, or `custom-openai` to use the OpenAI-compatible route first for chat. Otherwise uses Gemini directly. Authenticated chat uses Lumo first when `AUTHENTICATED_CHAT_PROVIDER=lumo`. |
| `AUTHENTICATED_CHAT_PROVIDER` | Set to `lumo` to send signed-in chat to Proton Lumo first. Guest callers ignore this and stay on `CHAT_MODEL_PROVIDER`. |
| `LUMO_CHAT_URL` | Proton Lumo OpenAI-compatible chat URL, currently `https://lumo-api.proton.me/v1/chat/completions`. |
| `LUMO_CHAT_MODEL` | Authenticated Lumo chat model, currently `apertus-15` (Apertus 1.5). |
| `LUMO_CHAT_TIMEOUT_MS` | Max time to wait for Lumo chat before falling back. Currently 24000 ms so `apertus-15` can finish a full explanation while remaining under the AppSync 30s resolver timeout. |
| `LUMO_API_KEY` | Amplify secret used as the Lumo bearer token. The handler resolves the Amplify SSM value at runtime and never sends the placeholder `<value will be resolved during runtime>`. Never commit or log this value. |
| `VISION_MODEL_PROVIDER` | Set to `gemma4`, `openai-compatible`, `ollama`, or `custom-openai` to use the OpenAI-compatible route first for image analysis. Otherwise uses Gemini directly. |
| `EXTRACTION_MODEL_PROVIDER` | Provider for `extractJournalFields`; defaults to `gemini` to preserve the existing structured-extraction behavior. |
| `OPENAI_COMPAT_CHAT_URL` | Optional full `/chat/completions` URL for an external OpenAI-compatible endpoint. Unused for current `gemma4` chat, which forces Vertex AI. |
| `OPENAI_COMPAT_MODEL` | Default model name for external OpenAI-compatible chat/vision/extraction requests. |
| `OPENAI_COMPAT_CHAT_MODEL` | Optional chat/extraction-specific model override. Defaults to `OPENAI_COMPAT_MODEL`, then `GEMMA4_MAAS_MODEL`. |
| `OPENAI_COMPAT_VISION_MODEL` | Optional vision-specific model override. Defaults to `OPENAI_COMPAT_MODEL`, then chat model. |
| `OPENAI_COMPAT_PROVIDER_LABEL` | Metadata label returned to the UI for custom OpenAI-compatible endpoints; defaults to `openai-compatible`. |
| `OPENAI_COMPAT_API_KEY` / `OPENAI_API_KEY` | Optional bearer token for external OpenAI-compatible endpoints. Current Vertex Gemma 4 chat does not use this secret. |
| `GEMMA4_MAAS_MODEL` | Gemma 4 MaaS model, currently `google/gemma-4-26b-a4b-it-maas`. |
| `GEMMA4_CHAT_TIMEOUT_MS` | Max time to wait for Gemma 4 / OpenAI-compatible chat before fallback. Currently 20000 ms. |
| `GEMMA4_VISION_TIMEOUT_MS` | Max time to wait for OpenAI-compatible vision before fallback. Currently 20000 ms. |
| `VERTEX_LOCATION` | Gemini/RAG location, currently `us-south1`. Do not change casually because the RAG corpus lives there. |
| `VERTEX_OPENAI_LOCATION` | Vertex OpenAI-compatible endpoint location for Gemma MaaS, currently `global`; only used when `OPENAI_COMPAT_CHAT_URL` is blank. |
| `RAG_ENABLED` | Set to `false` to skip Vertex RAG retrieval, useful when routing fully away from GCP. |
| `RAG_LOCATION` | RAG retrieval location, currently `us-south1`. |
| `RAG_CORPUS` | Full Vertex RAG corpus resource path. |

## Authenticated Lumo chat route

Signed-in callers are detected with `isAuthenticatedAppSyncRequest()`. When that check is true and `AUTHENTICATED_CHAT_PROVIDER=lumo`, `gemmaChat()` sends the same system prompt, RAG context, and conversation messages to Lumo:

```ts
POST https://lumo-api.proton.me/v1/chat/completions
Authorization: Bearer ${LUMO_API_KEY}
Content-Type: application/json

{
  model: LUMO_CHAT_MODEL, // apertus-15
  messages: [...],
  max_tokens: maxOutputTokens
}
```

The Lumo body omits Gemma-only fields `chat_template_kwargs` and `reasoning`. The request uses `AbortController` with `LUMO_CHAT_TIMEOUT_MS`.

If Lumo returns non-empty assistant content, response metadata is:

```json
{
  "providerUsed": "lumo",
  "modelUsed": "apertus-15",
  "requestedProvider": "lumo",
  "fallbackUsed": false,
  "fallbackReason": null
}
```

If `LUMO_API_KEY` is missing, still set to the Amplify runtime placeholder `<value will be resolved during runtime>`, Lumo times out, Lumo returns an HTTP or network error, or Lumo returns empty content, the Lambda logs the failure without the API key and falls through to the existing Vertex Gemma 4 then Gemini Flash Lite path. Fallback metadata keeps `requestedProvider: "lumo"` and `fallbackUsed: true`. Example fallback reasons:

- `lumo_missing_key`
- `lumo_timeout`
- `lumo_error:503`
- `lumo_empty_response`

Guest and unauthenticated callers skip Lumo entirely and keep the existing Vertex Gemma 4 then Gemini Flash Lite path.

AppSync still enforces a 30s resolver timeout, and the Lambda timeout is 60s. `LUMO_CHAT_TIMEOUT_MS=24000` is sized for observed `apertus-15` latency of about 19s. If Lumo hangs until that timeout, little AppSync time remains for fallback, so a late timeout can still surface as an AppSync error.

## OpenAI-compatible chat route

`gemmaChat()` builds the prompt, optionally retrieves RAG context, then logs model selection:

```ts
console.info('Chat model selection started', {
  requestedProvider,
  openAiModel: OPENAI_COMPAT_CHAT_MODEL,
  openAiEndpoint: openAICompatibleUrl() || `vertex:${VERTEX_OPENAI_LOCATION}`,
  messageCount: messages.length,
  latestUserMessageLength: latestUserMessage.length,
  ragContextLength: ragContext.length,
  maxOutputTokens,
});
```

If `CHAT_MODEL_PROVIDER` is `gemma4`, the Lambda sends an OpenAI-compatible `/chat/completions` payload to Vertex AI Gemma 4 MaaS and ignores any custom chat URL. If `CHAT_MODEL_PROVIDER` is `openai-compatible`, `ollama`, or `custom-openai`, the Lambda uses the OpenAI-compatible route.

Default Vertex AI Gemma MaaS endpoint:

```ts
https://aiplatform.googleapis.com/v1/projects/${GCP_PROJECT_ID}/locations/${VERTEX_OPENAI_LOCATION}/endpoints/openapi/chat/completions
```

To route elsewhere, set `OPENAI_COMPAT_CHAT_URL` to the target endpoint, for example:

```bash
OPENAI_COMPAT_CHAT_URL=https://your-gateway.example.com/v1/chat/completions
OPENAI_COMPAT_MODEL=llama3.1:8b
OPENAI_COMPAT_PROVIDER_LABEL=ollama
RAG_ENABLED=false  # optional, skips Vertex RAG when moving fully off GCP
```

Payload essentials:

```ts
{
  model: OPENAI_COMPAT_CHAT_MODEL,
  stream: false,
  max_tokens: maxOutputTokens,
  messages: [...],
  temperature: 0.7,
  top_p: 0.95,
  chat_template_kwargs: {
    enable_thinking: false,
  },
}
```

`enable_thinking: false` is intentional for the current Gemma 4 route. OpenAI-compatible servers that ignore unknown fields should work unchanged; if a target rejects unknown fields, remove or gate this field for that provider.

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

OpenAI-compatible chat is wrapped in:

```ts
withTimeout(callOpenAICompatibleChat(), GEMMA4_CHAT_TIMEOUT_MS, `${requestedProvider}_chat`)
```

If the OpenAI-compatible call succeeds and returns non-empty text, the response metadata is:

```json
{
  "providerUsed": "gemma4",
  "modelUsed": "google/gemma-4-26b-a4b-it-maas",
  "requestedProvider": "gemma4",
  "fallbackUsed": false,
  "fallbackReason": null
}
```

If the OpenAI-compatible call times out, returns empty text, or throws, the Lambda falls back to Gemini Flash Lite:

- fallback model: `gemini-2.5-flash-lite`
- fallback reason examples:
  - `gemma4_error:gemma4_chat_timeout_20000ms`
  - `gemma4_empty_response`
  - `gemma4_error:429`
  - `gemma4_error:403`

Fallback response metadata example:

```json
{
  "providerUsed": "gemini",
  "modelUsed": "gemini-2.5-flash-lite",
  "requestedProvider": "gemma4",
  "fallbackUsed": true,
  "fallbackReason": "gemma4_error:gemma4_chat_timeout_20000ms"
}
```

## Vision fallback behavior

`geminiVision()` uses the same general pattern:

- request Gemma 4 first when `VISION_MODEL_PROVIDER=gemma4`
- wrap Gemma in `GEMMA4_VISION_TIMEOUT_MS`
- fall back to `gemini-2.5-flash-lite`

Common fallback reasons:

- `gemma_error:gemma4_vision_timeout_20000ms`
- `gemma_error:429`
- `gemma_empty_response`

Vision response metadata includes:

```json
{
  "analysis": "...",
  "requestedProvider": "gemma4",
  "providerUsed": "gemini",
  "modelUsed": "gemini-2.5-flash-lite",
  "fallbackUsed": true,
  "fallbackReason": "gemma_error:gemma4_vision_timeout_20000ms",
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
- For external Ollama/Cloudflare/on-prem endpoints, set `OPENAI_COMPAT_CHAT_URL` to the full `/chat/completions` URL and keep API keys out of committed code.
- Store `LUMO_API_KEY` only as an Amplify branch secret. Do not put the key in source, client env, or logs.
- The Gemini API handler must resolve `LUMO_API_KEY` from Amplify SSM when Lambda still has the placeholder `<value will be resolved during runtime>`. That placeholder is treated as `lumo_missing_key` and is never sent as a Bearer token.
- If logs show `lumo_timeout`, Lumo was selected for a signed-in caller and the failure was latency, not model selection.
- If logs show `gemma4_chat_timeout_20000ms`, Gemma was selected and called. The failure was latency, not model selection.
