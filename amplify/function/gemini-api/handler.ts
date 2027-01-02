import { GoogleAuth } from 'google-auth-library';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { getAnonymousQuotaKey, isAuthenticatedAppSyncRequest } from './requestAuth';
import { DEFAULT_GEMINI_MODEL, isAdminAppSyncRequest, isRouteName, type ModelEndpoint, type RouteName } from '../shared/modelRouting';
import {
  type AttemptContext,
  type EndpointSecrets,
  type GoogleSettings,
  callOpenAICompatibleEndpoint,
  loadRouteConfig,
  loadShowModelLabel,
  missingRagSettings,
  prepareEndpoint,
  runRoute,
  testModelEndpoint,
  withDeadline,
} from './modelRouter';

// Declare process global for TypeScript
declare const process: { env: Record<string, string | undefined> };

// GCP configuration, from the environment only (story A3: no built-in
// project values). resource.ts sets them; a missing one makes the readiness
// step skip the Google endpoints, or RAG, that need it.
const env = (name: string) => String(process.env[name] || '').trim();
const GCP_PROJECT_ID = env('GCP_PROJECT_ID');
const GCP_PROJECT_NUMBER = env('GCP_PROJECT_NUMBER');
const WORKLOAD_POOL_ID = env('WORKLOAD_POOL_ID');
const WORKLOAD_PROVIDER_ID = env('WORKLOAD_PROVIDER_ID');
const SERVICE_ACCOUNT_EMAIL = env('SERVICE_ACCOUNT_EMAIL');
const VERTEX_LOCATION = env('VERTEX_LOCATION');
const VERTEX_OPENAI_LOCATION = env('VERTEX_OPENAI_LOCATION');
const RAG_LOCATION = env('RAG_LOCATION');
const RAG_CORPUS = env('RAG_CORPUS');
// Model order, model IDs and timeouts per route come from the admin settings
// (see modelRouter.ts and ../shared/modelRouting.ts). The environment values
// below only seed those settings and set Vertex locations.
const RAG_ENABLED = process.env.RAG_ENABLED !== 'false';
const RAG_SIMILARITY_TOP_K = Math.max(1, Math.min(Number(process.env.RAG_SIMILARITY_TOP_K || 4), 10));
const RAG_CONTEXT_MAX_CHARS = Math.max(1000, Number(process.env.RAG_CONTEXT_MAX_CHARS || 8000));
const RAG_TIMEOUT_MS = Math.max(500, Math.min(Number(process.env.RAG_TIMEOUT_MS || 5000), 10000));
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || DEFAULT_GEMINI_MODEL;
const GEMINI_CHAT_FALLBACK_MODELS = (process.env.GEMINI_CHAT_FALLBACK_MODELS || GEMINI_FALLBACK_MODEL)
  .split(',')
  .map((model) => model.trim())
  .filter((model, index, models) => model && models.indexOf(model) === index);
// gemini-3.5-flash-lite is served at `global`, not us-central1 or us-south1;
// resource.ts sets all three lists to `global`. No built-in default (story A3):
// an unset list is empty, and readiness skips Gemini as not configured.
const GEMINI_FALLBACK_LOCATIONS = env('GEMINI_FALLBACK_LOCATIONS')
  .split(',')
  .map((location) => location.trim())
  .filter((location, index, locations) => location && locations.indexOf(location) === index);
const GEMINI_CHAT_FALLBACK_LOCATIONS = (process.env.GEMINI_CHAT_FALLBACK_LOCATIONS || GEMINI_FALLBACK_LOCATIONS.join(','))
  .split(',')
  .map((location) => location.trim())
  .filter((location, index, locations) => location && locations.indexOf(location) === index);
const GEMINI_VISION_FALLBACK_MODEL = process.env.GEMINI_VISION_FALLBACK_MODEL || GEMINI_FALLBACK_MODEL;
const GEMINI_VISION_FALLBACK_LOCATIONS = (process.env.GEMINI_VISION_FALLBACK_LOCATIONS || GEMINI_FALLBACK_LOCATIONS.join(','))
  .split(',')
  .map((location) => location.trim())
  .filter((location, index, locations) => location && locations.indexOf(location) === index);
/** What the readiness step (story A3) checks: the values this handler will use. */
const GOOGLE_SETTINGS: GoogleSettings = {
  GCP_PROJECT_ID,
  GCP_PROJECT_NUMBER,
  WORKLOAD_POOL_ID,
  WORKLOAD_PROVIDER_ID,
  SERVICE_ACCOUNT_EMAIL,
  VERTEX_OPENAI_LOCATION,
  GEMINI_CHAT_FALLBACK_LOCATIONS,
  GEMINI_VISION_FALLBACK_LOCATIONS,
  RAG_LOCATION,
  RAG_CORPUS,
};
const prepareFor = (route: RouteName) => (endpoint: ModelEndpoint) => prepareEndpoint(route, endpoint, GOOGLE_SETTINGS);
const AI_USAGE_LIMIT_TABLE_NAME = process.env.AI_USAGE_LIMIT_TABLE_NAME;
const ANONYMOUS_DAILY_CHAT_LIMIT = Number(process.env.ANONYMOUS_DAILY_CHAT_LIMIT || 5);

const dynamoDb = new DynamoDBClient({});

const EQUIPMENT_COMPARISON_RULES = `EQUIPMENT COMPARISON RULES:
- When comparing equipment flow rates, never produce a ranked list unless every item's relative position is explicitly supported by retrieved context or the canonical rules below.
- Before answering, verify that any prose summary, numbered ranking, and final conclusion all agree with each other.
- For Cafec/Hario V60-compatible filter flow-rate comparisons, use this canonical order unless newer retrieved context explicitly contradicts it:
  Fastest to slowest: Cafec T-90 → Hario V60 02 standard paper → Cafec T-92.
- Cafec T-90 is faster-flowing than standard Hario V60 02 paper. Hario V60 02 is faster-flowing than Cafec T-92. Cafec T-92 is designed to slow drawdown/increase dwell time.
- If retrieved context, older corrections, or model memory conflict with this order, follow the canonical order above and do not mention the contradicted older data.`;

// Construct the workload identity provider path
const WORKLOAD_IDENTITY_PROVIDER = `//iam.googleapis.com/projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${WORKLOAD_POOL_ID}/providers/${WORKLOAD_PROVIDER_ID}`;

interface ChatInput {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemPrompt?: string;
  deviceId?: string;
}

interface VisionInput {
  imageBase64: string;
  prompt?: string;
}

/**
 * Get authenticated GCP client using Workload Identity Federation
 */
async function getGCPClient() {
  const auth = new GoogleAuth({
    // Use Workload Identity Federation
    projectId: GCP_PROJECT_ID,
    // AWS credentials will be automatically discovered from Lambda execution role
    credentials: {
      type: 'external_account',
      audience: WORKLOAD_IDENTITY_PROVIDER,
      subject_token_type: 'urn:ietf:params:aws:token-type:aws4_request',
      token_url: 'https://sts.googleapis.com/v1/token',
      credential_source: {
        environment_id: 'aws1',
        regional_cred_verification_url: 'https://sts.{region}.amazonaws.com?Action=GetCallerIdentity&Version=2011-06-15',
        region_url: 'http://169.254.169.254/latest/meta-data/placement/availability-zone',
        url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials',
        imdsv2_session_token_url: 'http://169.254.169.254/latest/api/token'
      },
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
    } as any,
  });

  return auth.getClient();
}

/**
 * Call Vertex AI model endpoints.
 */
async function callVertexAI(endpoint: string, payload: any, location?: string, timeoutMs?: number): Promise<any> {
  const client = await getGCPClient();
  const loc = location || VERTEX_LOCATION;
  // `global` has no regional host: it is served from aiplatform.googleapis.com.
  const host = loc === 'global' ? 'aiplatform.googleapis.com' : `${loc}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1/projects/${GCP_PROJECT_ID}/locations/${loc}/${endpoint}`;

  const response = await client.request({
    url,
    method: 'POST',
    data: payload,
    ...(timeoutMs && timeoutMs > 0 ? { timeout: Math.max(1, Math.floor(timeoutMs)) } : {}),
  } as any);

  return response.data;
}

/**
 * Call a Vertex AI model (for example Gemma 4 MaaS) through Vertex's
 * OpenAI-compatible chat completions endpoint, using workload identity.
 */
async function callVertexOpenAI(payload: any, timeoutMs: number): Promise<any> {
  const client = await getGCPClient();
  const url = `https://aiplatform.googleapis.com/v1/projects/${GCP_PROJECT_ID}/locations/${VERTEX_OPENAI_LOCATION}/endpoints/openapi/chat/completions`;

  const response = await client.request({
    url,
    method: 'POST',
    data: payload,
    timeout: Math.max(1, Math.floor(timeoutMs)),
  } as any);

  return response.data;
}

/**
 * Call Gemini generateContent, trying each configured location until one
 * answers or the endpoint's time runs out.
 */
async function callGeminiAcrossLocations(model: string, payload: any, locations: string[], remainingMs: () => number): Promise<any> {
  let lastError: unknown = null;
  for (const location of locations) {
    const remaining = remainingMs();
    if (remaining < 250) break;
    try {
      console.log(`Using Gemini model: ${model} in ${location}`);
      return await callVertexAI(`publishers/google/models/${model}:generateContent`, payload, location, remaining);
    } catch (error: any) {
      lastError = error;
      console.warn('Gemini attempt failed', {
        modelUsed: model,
        location,
        errorMessage: error?.message,
        errorStatus: error?.response?.status,
      });
    }
  }
  throw lastError || new Error(`${model}_timeout`);
}

function redactLargeOrSensitiveLogValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(redactLargeOrSensitiveLogValue);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (key === 'imageBase64' && typeof entry === 'string') {
      return [key, `[REDACTED imageBase64 length=${entry.length}]`];
    }
    return [key, redactLargeOrSensitiveLogValue(entry)];
  }));
}

class AnonymousDailyLimitError extends Error {
  constructor(public readonly limit: number) {
    super(
      `Anonymous daily AI chat limit reached (${limit}/day). Unauthenticated users are limited to ${limit} AI prompts per day. Create an account or sign in to continue.`
    );
    this.name = 'AnonymousDailyLimitError';
  }
}

function getUtcDateKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function getTtlEpochSeconds(now = new Date()): number {
  // Keep daily counter rows for a few days so DynamoDB TTL can clean them up asynchronously.
  return Math.floor(now.getTime() / 1000) + 7 * 24 * 60 * 60;
}

async function enforceAnonymousDailyChatLimit(args: { deviceId?: string }, event: any) {
  if (isAuthenticatedAppSyncRequest(event)) {
    return;
  }

  if (!AI_USAGE_LIMIT_TABLE_NAME) {
    console.warn('AI usage limit table not configured; allowing anonymous AI request');
    return;
  }

  const deviceId = getAnonymousQuotaKey(args, event);
  const today = getUtcDateKey();
  const identityKey = `anon:${deviceId}`;
  const identityDate = `${identityKey}#${today}`;
  const nowIso = new Date().toISOString();
  const expiresAt = getTtlEpochSeconds();

  try {
    const result = await dynamoDb.send(new UpdateItemCommand({
      TableName: AI_USAGE_LIMIT_TABLE_NAME,
      Key: {
        identityDate: { S: identityDate },
      },
      UpdateExpression: 'SET identityKey = :identityKey, #date = :date, lastRequestAt = :now, expiresAt = :expiresAt ADD #count :inc',
      ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
      ExpressionAttributeNames: {
        '#count': 'count',
        '#date': 'date',
      },
      ExpressionAttributeValues: {
        ':identityKey': { S: identityKey },
        ':date': { S: today },
        ':now': { S: nowIso },
        ':expiresAt': { N: String(expiresAt) },
        ':inc': { N: '1' },
        ':limit': { N: String(ANONYMOUS_DAILY_CHAT_LIMIT) },
      },
      ReturnValues: 'UPDATED_NEW',
    }));

    console.info('Anonymous AI chat usage counted', {
      identityDate,
      count: result.Attributes?.count?.N,
      limit: ANONYMOUS_DAILY_CHAT_LIMIT,
    });
  } catch (error: any) {
    if (error?.name === 'ConditionalCheckFailedException') {
      console.warn('Anonymous AI chat daily limit reached', {
        identityDate,
        limit: ANONYMOUS_DAILY_CHAT_LIMIT,
      });
      throw new AnonymousDailyLimitError(ANONYMOUS_DAILY_CHAT_LIMIT);
    }
    throw error;
  }
}

function extractOpenAIText(result: any): string {
  const content = result?.choices?.[0]?.message?.content ?? result?.choices?.[0]?.text;

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  return '';
}

/**
 * Query the RAG corpus for relevant equipment profiles, recipes, and troubleshooting data.
 * Returns retrieved text chunks to enrich the model prompt.
 * If retrieval fails or returns nothing, returns empty string (graceful degradation).
 *
 * NOTE: This replaces the old tools.retrieval.vertexRagStore approach which caused
 * the model to treat RAG as a grounding constraint (refusing to answer when no docs matched).
 * Manual retrieval + prompt injection lets the model use its full knowledge supplemented by RAG.
 */
async function queryRAG(userMessage: string, route: 'signedInChat' | 'guestChat' | 'vision'): Promise<string> {
  if (!RAG_ENABLED) {
    console.log('RAG disabled by RAG_ENABLED=false');
    return '';
  }

  // Story A3: check the settings before signing in to Google. Only retrieval is skipped.
  const missing = missingRagSettings(GOOGLE_SETTINGS);
  if (missing.length) {
    console.warn('RAG not configured; skipping', { route, missing });
    return '';
  }

  const normalizedMessage = userMessage.trim();
  if (normalizedMessage.length < 12) {
    console.log('RAG skipped: latest user message too short for useful retrieval');
    return '';
  }

  try {
    const client = await getGCPClient();
    const url = `https://${RAG_LOCATION}-aiplatform.googleapis.com/v1beta1/projects/${GCP_PROJECT_ID}/locations/${RAG_LOCATION}:retrieveContexts`;

    console.log('RAG query text:', userMessage);

    const response = await client.request({
      url,
      method: 'POST',
      data: {
        vertexRagStore: {
          ragResources: [{ ragCorpus: RAG_CORPUS }],
        },
        query: {
          text: normalizedMessage,
          similarityTopK: RAG_SIMILARITY_TOP_K,
        },
      },
    } as any);

    const contexts = (response.data as any)?.contexts?.contexts;
    if (!contexts || contexts.length === 0) {
      console.log('RAG: No relevant contexts found');
      return '';
    }

    console.log(`RAG: Retrieved ${contexts.length} context(s)`);

    const chunks: string[] = [];
    let totalChars = 0;
    for (let i = 0; i < contexts.length; i += 1) {
      const ctx = contexts[i];
      const source = ctx.source_display_name || ctx.source_uri || `Source ${i + 1}`;
      const score = ctx.score ? ` (relevance: ${ctx.score.toFixed(3)})` : '';
      const header = `### ${source}${score}\n`;
      const remaining = RAG_CONTEXT_MAX_CHARS - totalChars - header.length;
      if (remaining <= 0) break;
      const text = String(ctx.text || '');
      const body = text.length > remaining ? `${text.slice(0, remaining)}\n[Context truncated]` : text;
      const chunk = `${header}${body}`;
      chunks.push(chunk);
      totalChars += chunk.length + 2;
    }

    console.log(`RAG: Injecting ${chunks.length} context(s), capped at ${RAG_CONTEXT_MAX_CHARS} chars`);
    return chunks.join('\n\n');
  } catch (error: any) {
    console.error('RAG retrieval failed (non-fatal):', error.message);
    return '';
  }
}

/**
 * AppSync Lambda handler
 * Routes to appropriate function based on field name
 */
export async function handler(event: any) {
  const requestStartedAt = Date.now();
  // AppSync sends fieldName in event.info.fieldName
  const fieldName = event.info?.fieldName || event.fieldName;
  const args = event.arguments || event;
  
  console.log('AppSync request received:', JSON.stringify(redactLargeOrSensitiveLogValue({
    fieldName,
    argumentKeys: Object.keys(args || {}),
    requestId: event.request?.headers?.['x-amzn-requestid'] || event.requestContext?.requestId,
    identityType: isAuthenticatedAppSyncRequest(event)
      ? 'authenticated'
      : event.identity
        ? 'guest'
        : 'apiKeyOrUnknown',
  }), null, 2));

  try {
    switch (fieldName) {
      case 'gemmaChat':
        return await gemmaChat(args, event, requestStartedAt);
      case 'geminiVision':
        await enforceAnonymousDailyChatLimit(args, event);
        return await geminiVision(args, requestStartedAt);
      case 'extractJournalFields':
        await enforceAnonymousDailyChatLimit(args, event);
        return await extractJournalFields(args, requestStartedAt);
      case 'adminTestModelEndpoint':
        return await adminTestModelEndpoint(args, event);
      default:
        console.error('Unknown field:', fieldName);
        console.error('Event keys:', Object.keys(event));
        throw new Error(`Unknown field: ${fieldName}. Available keys: ${Object.keys(event).join(', ')}`);
    }
  } catch (error: any) {
    console.error(`Error in ${fieldName}:`, error);
    console.error('Error stack:', error.stack);
    throw error;
  }
}

/**
 * The admin portal's test button (story A2). AppSync allows only the admin
 * group; this checks the Cognito group claim again, as the admin Lambda does.
 * Runs here because only this Lambda's role can read endpoint keys.
 */
async function adminTestModelEndpoint(args: Record<string, unknown>, event: any): Promise<string> {
  if (!isAdminAppSyncRequest(event, String(process.env.USER_POOL_ID || '').trim() || undefined)) {
    console.warn('Endpoint test refused: caller is not in the admin group');
    throw new Error('Unauthorized');
  }
  const route = args.route;
  const endpointId = String(args.endpointId ?? '');
  if (!isRouteName(route) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(endpointId)) {
    return JSON.stringify({ statusClass: null, errorType: 'invalid_request' });
  }
  const result = await testModelEndpoint(route, endpointId);
  console.info('Model endpoint tested', { route, endpointId, ...result, actorSub: event?.identity?.claims?.sub });
  return JSON.stringify(result);
}

function logModelSelected(kind: string, response: Record<string, any>) {
  console.info(`${kind} model selected`, {
    requestedProvider: response.requestedProvider,
    providerUsed: response.providerUsed,
    modelUsed: response.modelUsed,
    fallbackUsed: response.fallbackUsed,
    fallbackReason: response.fallbackReason,
    tokensUsed: response.tokensUsed,
    latencyMs: response.latencyMs,
    providerLatencyMs: response.providerLatencyMs,
  });
}

function enabledOrder(endpoints: ModelEndpoint[]): string[] {
  return endpoints.filter((endpoint) => endpoint.enabled).map((endpoint) => endpoint.id);
}

/**
 * Chat with the configured Barista text models. Signed-in callers use the
 * signedInChat route and guests use guestChat; each is an ordered list of
 * endpoints set in the admin portal (seeded with today's order).
 */
async function gemmaChat(args: { messages: string[]; systemPrompt?: string; deviceId?: string; maxOutputTokens?: number }, event: any, requestStartedAt = Date.now()) {
  await enforceAnonymousDailyChatLimit(args, event);

  const { messages: messagesJson, systemPrompt } = args;
  const startedAt = Date.now();
  const maxOutputTokens = Math.min(Math.max(Number(args.maxOutputTokens || 1536), 256), 4096);

  // Parse messages from JSON strings
  const messages: Array<{ role: string; content: string }> = messagesJson.map(m => JSON.parse(m));

  // Get the latest user message for RAG retrieval
  const latestUserMessage = [...messages].reverse().find(m => m.role === 'user')?.content || '';

  const route = isAuthenticatedAppSyncRequest(event) ? 'signedInChat' : 'guestChat';

  // Query RAG corpus for relevant equipment profiles, recipes, etc.
  // RAG is optional context: cap it so the model calls keep their budget.
  const ragContext = await withDeadline(queryRAG(latestUserMessage, route), RAG_TIMEOUT_MS, 'rag').catch(() => {
    console.warn(`RAG retrieval skipped after ${RAG_TIMEOUT_MS} ms`);
    return '';
  });

  // Build enriched system prompt: RAG context FIRST, then base prompt
  // Placing corrections before the general instructions gives them higher priority
  let enrichedPrompt = '';
  if (ragContext) {
    enrichedPrompt += `MANDATORY REFERENCE DATA - YOU MUST USE THIS:
The following equipment profiles are VERIFIED FACTS from our curated database.
When this data specifies flow rates, grind adjustments, temperatures, or warnings,
you MUST use these values. Do NOT contradict this data with your general knowledge.
For example, if this data says a filter is "very slow," do NOT say it is "fast" or
"slightly faster." The reference data is ALWAYS correct.

${ragContext}

END OF REFERENCE DATA.
Use the above data in your response. Now follow the general instructions below.

`;
    console.log(`RAG context injected (${ragContext.length} chars)`);
    console.log('RAG content preview:', ragContext.substring(0, 500));
  }
  enrichedPrompt += `${EQUIPMENT_COMPARISON_RULES}\n\n`;
  enrichedPrompt += systemPrompt || '';

  const config = await loadRouteConfig(route);
  const openAiMessages = [
    ...(enrichedPrompt ? [{ role: 'system', content: enrichedPrompt }] : []),
    ...messages.map((msg) => ({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.content,
    })),
  ];

  console.info('Chat model selection started', {
    route,
    settingsSource: config.source,
    settingsVersion: config.version,
    order: enabledOrder(config.endpoints),
    messageCount: messages.length,
    latestUserMessageLength: latestUserMessage.length,
    ragContextLength: ragContext.length,
    maxOutputTokens,
  });

  const outcome = await runRoute(route, config.endpoints, async (endpoint, context) => {
    if (endpoint.type === 'openai-compatible') {
      // Keep the body to model, messages and max_tokens: third-party
      // endpoints such as Proton Lumo may reject Gemma-only fields.
      const result: any = await callOpenAICompatibleEndpoint(endpoint, {
        model: endpoint.modelId,
        messages: openAiMessages,
        max_tokens: maxOutputTokens,
      }, context.remainingMs(), context.secrets);
      const text = extractOpenAIText(result);
      if (!text) return null;
      return {
        response: text,
        tokensUsed: result?.usage?.total_tokens || 0,
        modelUsed: endpoint.modelId,
        providerUsed: endpoint.id,
      };
    }

    if (endpoint.type === 'vertex-openai') {
      console.log(`Using Vertex OpenAI-compatible chat model: ${endpoint.modelId}`);
      const result = await callVertexOpenAI({
        model: endpoint.modelId,
        stream: false,
        max_tokens: maxOutputTokens,
        messages: openAiMessages,
        temperature: 0.7,
        top_p: 0.95,
        chat_template_kwargs: {
          enable_thinking: false,
        },
        // Ask Gemma 4 to return final answer content instead of spending the
        // whole budget in reasoning.
        reasoning: {
          effort: 'none',
        },
      }, context.remainingMs());
      const text = extractOpenAIText(result);
      if (!text) return null;
      return {
        response: text,
        tokensUsed: result?.usage?.total_tokens || 0,
        modelUsed: endpoint.modelId,
        providerUsed: endpoint.id,
      };
    }

    const payload: any = {
      contents: messages.map((msg) => ({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }],
      })),
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens,
        topP: 0.95,
      },
    };
    if (enrichedPrompt) {
      payload.systemInstruction = {
        parts: [{ text: enrichedPrompt }],
      };
    }
    const result = await callGeminiAcrossLocations(endpoint.modelId, payload, GEMINI_CHAT_FALLBACK_LOCATIONS, context.remainingMs);
    const text = result?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;
    return {
      response: text,
      tokensUsed: result?.usageMetadata?.totalTokenCount || 0,
      modelUsed: endpoint.modelId,
      providerUsed: endpoint.id,
    };
  }, { elapsedBeforeMs: Date.now() - requestStartedAt, prepare: prepareFor(route) });

  if (!outcome.ok) {
    console.error('All chat model endpoints failed', { route, reasons: outcome.reasons });
    throw new Error(`All chat model endpoints failed: ${outcome.reasons.join(';')}`);
  }

  const response = {
    ...outcome.result,
    requestedProvider: outcome.requestedProvider,
    fallbackUsed: outcome.fallbackUsed,
    fallbackReason: outcome.fallbackReason,
    latencyMs: Date.now() - startedAt,
    providerLatencyMs: outcome.providerLatencyMs,
    // Story A5: the apps show the model name only when this is true.
    showModelLabel: await loadShowModelLabel(),
  };
  logModelSelected('Chat', response);
  return JSON.stringify(response);
}

type VisionResult = { analysis: string; tokensUsed: number; modelUsed: string; providerUsed: string };

function hasVisionAnalysis(result: VisionResult | null | undefined): result is VisionResult {
  return Boolean(result?.analysis && result.analysis !== 'Could not analyze image');
}

/**
 * Analyze an image with a Gemini endpoint.
 */
async function analyzeImageWithGemini(endpoint: ModelEndpoint, imageBase64: string, prompt: string, remainingMs: () => number): Promise<VisionResult> {
  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: 'image/jpeg',
              data: imageBase64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 512,
    },
  };

  const result = await callGeminiAcrossLocations(endpoint.modelId, payload, GEMINI_VISION_FALLBACK_LOCATIONS, remainingMs);
  return {
    analysis: result?.candidates?.[0]?.content?.parts?.[0]?.text || 'Could not analyze image',
    tokensUsed: result?.usageMetadata?.totalTokenCount || 0,
    modelUsed: endpoint.modelId,
    providerUsed: endpoint.id,
  };
}

/**
 * Analyze an image with an OpenAI-style endpoint: Gemma 4 MaaS through Vertex,
 * or an openai-compatible URL with its key.
 */
async function analyzeImageWithOpenAIStyle(endpoint: ModelEndpoint, imageBase64: string, prompt: string, timeoutMs: number, secrets?: EndpointSecrets): Promise<VisionResult> {
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        {
          type: 'image_url',
          image_url: {
            url: `data:image/jpeg;base64,${imageBase64}`,
          },
        },
      ],
    },
  ];

  const result: any = endpoint.type === 'vertex-openai'
    ? await callVertexOpenAI({
        model: endpoint.modelId,
        stream: false,
        max_tokens: 512,
        messages,
        chat_template_kwargs: {
          enable_thinking: false,
        },
      }, timeoutMs)
    : await callOpenAICompatibleEndpoint(endpoint, {
        model: endpoint.modelId,
        max_tokens: 512,
        messages,
      }, timeoutMs, secrets);

  return {
    analysis: extractOpenAIText(result) || 'Could not analyze image',
    tokensUsed: result?.usage?.total_tokens || 0,
    modelUsed: endpoint.modelId,
    providerUsed: endpoint.id,
  };
}

function buildCompactVisionRetryPrompt(_originalPrompt: string): string {
  // Keep this intentionally short and free of the full mobile canonical-tag list.
  // Gemma 4 MaaS can return an empty message for the long mobile prompt; the
  // compact retry is a recovery path whose text is still tag-parsed deterministically
  // by the mobile client.
  return `You are analyzing a coffee bag or label image for Barista. Read visible roaster, coffee name, origin, variety, process, tasting notes, roast level, and roast date if visible. Include one short brew-starting note. If no roast date is visible, end with exactly: "What is the roast date?"`;
}

function buildVisionRagQuery(prompt: string, initialAnalysis: string): string {
  const query = `Coffee label scan. Use visible OCR and image analysis to find matching known coffee label docs.\n\nInitial visible analysis/OCR:\n${initialAnalysis}\n\nPrompt context:\n${prompt}`;
  return query.length > 4000 ? query.slice(0, 4000) : query;
}

function buildRagEnhancedVisionPrompt(prompt: string, initialAnalysis: string, ragContext: string): string {
  return `${prompt}\n\nCOFFEE LABEL RAG MATCHING DATA - USE CAREFULLY:\nThe following retrieved coffee-label documents are candidate matches from Barista's curated RAG corpus. Use them to identify known coffees and normalize fields only when the visible label/OCR plausibly matches the document. Visible label text always wins over RAG. Do not copy RAG facts into the final answer if the image does not support the same coffee identity. If a match is strong, explicitly state the matched coffee name, source document/name if visible in the context, and confidence. If the match is weak or ambiguous, say so and keep uncertain fields separate.\n\n${ragContext}\n\nINITIAL VISIBLE IMAGE ANALYSIS/OCR:\n${initialAnalysis}\n\nNow produce the final scan analysis using both the image and the retrieved context. Preserve visible label spellings, normalize Gesha/Geisha only as instructed, avoid unsupported guesses, and still append the canonical tag JSON block exactly as requested above.`;
}


/** Time to leave unused before an endpoint's deadline, so a slow optional step can't sink the whole attempt. */
const VISION_DEADLINE_MARGIN_MS = 300;
const VISION_RAG_MIN_MS = 3000;

async function maybeEnhanceVisionWithRag(
  prompt: string,
  initialResult: VisionResult,
  analyzeAgain: (enhancedPrompt: string, timeoutMs: number) => Promise<VisionResult>,
  context: AttemptContext,
) {
  if (context.remainingMs() < VISION_RAG_MIN_MS) {
    return {
      ...initialResult,
      ragContextUsed: false,
      ragContextLength: 0,
      ragFallbackReason: 'rag_skipped_no_time',
    };
  }

  const ragQuery = buildVisionRagQuery(prompt, initialResult.analysis);
  const ragContext = await withDeadline(
    queryRAG(ragQuery, 'vision'),
    context.remainingMs() - VISION_DEADLINE_MARGIN_MS,
    'vision_rag_query',
  ).catch(() => '');

  if (!ragContext) {
    return {
      ...initialResult,
      ragContextUsed: false,
      ragContextLength: 0,
    };
  }

  console.info('Vision RAG context injected', {
    ragContextLength: ragContext.length,
    initialAnalysisLength: initialResult.analysis.length,
  });

  const enhancedPrompt = buildRagEnhancedVisionPrompt(prompt, initialResult.analysis, ragContext);
  let enhancedResult: VisionResult | null = null;
  try {
    const timeoutMs = context.remainingMs() - VISION_DEADLINE_MARGIN_MS;
    if (timeoutMs > 0) {
      enhancedResult = await withDeadline(analyzeAgain(enhancedPrompt, timeoutMs), timeoutMs, 'vision_rag_enhancement');
    }
  } catch (error: any) {
    console.warn('Vision RAG enhancement failed; preserving initial image analysis', {
      errorName: error?.name,
      errorMessage: error?.message,
    });
  }

  if (!hasVisionAnalysis(enhancedResult)) {
    const emptyResult = enhancedResult as VisionResult | null;
    console.warn('Vision RAG enhancement returned no analysis; preserving initial image analysis', {
      ragContextLength: ragContext.length,
      initialAnalysisLength: initialResult.analysis.length,
      enhancedModelUsed: emptyResult?.modelUsed,
      enhancedProviderUsed: emptyResult?.providerUsed,
      enhancedTokensUsed: emptyResult?.tokensUsed,
    });

    return {
      ...initialResult,
      tokensUsed: initialResult.tokensUsed + (emptyResult?.tokensUsed || 0),
      ragContextUsed: false,
      ragContextLength: ragContext.length,
      ragFallbackReason: 'rag_enhancement_empty_response',
    };
  }

  return {
    ...enhancedResult,
    tokensUsed: initialResult.tokensUsed + enhancedResult.tokensUsed,
    ragContextUsed: true,
    ragContextLength: ragContext.length,
  };
}

/**
 * Analyze an image with the vision route's endpoints in order.
 *
 * The AppSync field is still named `geminiVision` for backward compatibility, but the configured
 * provider may be Gemma. Do not rename the field until all clients/schema references migrate.
 */
async function geminiVision(args: { imageBase64: string; prompt?: string }, requestStartedAt = Date.now()) {
  const { imageBase64, prompt = 'What kind of coffee beans or equipment is in this image? Provide details about origin, roast level, grinder type, or any other relevant information.' } = args;
  const startedAt = Date.now();
  const config = await loadRouteConfig('vision');

  console.info('Vision model selection started', {
    settingsSource: config.source,
    settingsVersion: config.version,
    order: enabledOrder(config.endpoints),
    promptLength: prompt.length,
    imageBase64Length: imageBase64.length,
  });

  const outcome = await runRoute('vision', config.endpoints, async (endpoint, context) => {
    if (endpoint.type === 'vertex-gemini') {
      const initial = await analyzeImageWithGemini(endpoint, imageBase64, prompt, () => context.remainingMs() - VISION_DEADLINE_MARGIN_MS);
      if (!hasVisionAnalysis(initial)) return null;
      return maybeEnhanceVisionWithRag(
        prompt,
        initial,
        (enhancedPrompt, timeoutMs) => {
          const until = Date.now() + timeoutMs;
          return analyzeImageWithGemini(endpoint, imageBase64, enhancedPrompt, () => until - Date.now());
        },
        context,
      );
    }

    const useCompactPrimaryPrompt = prompt.length > 4000;
    const primaryVisionPrompt = useCompactPrimaryPrompt ? buildCompactVisionRetryPrompt(prompt) : prompt;
    if (useCompactPrimaryPrompt) {
      console.info('Using compact primary vision prompt for long mobile request', {
        endpointId: endpoint.id,
        originalPromptLength: prompt.length,
        compactPromptLength: primaryVisionPrompt.length,
      });
    }

    const primary = await analyzeImageWithOpenAIStyle(endpoint, imageBase64, primaryVisionPrompt, context.remainingMs() - VISION_DEADLINE_MARGIN_MS, context.secrets);
    if (hasVisionAnalysis(primary)) {
      if (useCompactPrimaryPrompt) {
        return {
          ...primary,
          ragContextUsed: false,
          ragContextLength: 0,
          ragFallbackReason: 'rag_skipped_for_compact_mobile_prompt',
        };
      }
      return maybeEnhanceVisionWithRag(
        primaryVisionPrompt,
        primary,
        (enhancedPrompt, timeoutMs) => analyzeImageWithOpenAIStyle(endpoint, imageBase64, enhancedPrompt, timeoutMs, context.secrets),
        context,
      );
    }

    if (context.remainingMs() - VISION_DEADLINE_MARGIN_MS < 1000) return null;
    console.warn('Vision endpoint returned empty analysis; retrying with compact vision prompt', {
      endpointId: endpoint.id,
      modelUsed: endpoint.modelId,
      originalPromptLength: prompt.length,
    });
    const compactPrompt = buildCompactVisionRetryPrompt(prompt);
    const compact = await analyzeImageWithOpenAIStyle(endpoint, imageBase64, compactPrompt, context.remainingMs() - VISION_DEADLINE_MARGIN_MS, context.secrets);
    if (!hasVisionAnalysis(compact)) return null;
    context.note(`${endpoint.id}_empty_response_compact_retry`);
    return maybeEnhanceVisionWithRag(
      compactPrompt,
      compact,
      (enhancedPrompt, timeoutMs) => analyzeImageWithOpenAIStyle(endpoint, imageBase64, enhancedPrompt, timeoutMs, context.secrets),
      context,
    );
  }, { elapsedBeforeMs: Date.now() - requestStartedAt, prepare: prepareFor('vision') });

  if (!outcome.ok) {
    console.error('All vision model endpoints failed; returning non-throwing vision result', { reasons: outcome.reasons });
    const first = config.endpoints.find((endpoint) => endpoint.enabled);
    return JSON.stringify({
      analysis: 'Could not analyze image',
      tokensUsed: 0,
      modelUsed: first?.modelId || 'none',
      providerUsed: outcome.requestedProvider,
      requestedProvider: outcome.requestedProvider,
      fallbackUsed: true,
      fallbackReason: outcome.reasons.join(';'),
      latencyMs: Date.now() - startedAt,
      providerLatencyMs: 0,
      showModelLabel: await loadShowModelLabel(),
    });
  }

  const response = {
    ...outcome.result,
    requestedProvider: outcome.requestedProvider,
    fallbackUsed: outcome.fallbackUsed,
    fallbackReason: outcome.fallbackReason,
    latencyMs: Date.now() - startedAt,
    providerLatencyMs: outcome.providerLatencyMs,
    showModelLabel: await loadShowModelLabel(),
  };
  logModelSelected('Vision', response);
  return JSON.stringify(response);
}

/**
 * Extract journal fields from a chat conversation
 */
async function extractJournalFields(args: { messages: string[] }, requestStartedAt = Date.now()) {
  const { messages: messagesJson } = args;

  // Parse messages from JSON strings
  const messages: Array<{ role: string; content: string }> = messagesJson.map(m => JSON.parse(m));

  // Format conversation for the prompt
  const conversationText = messages
    .map((msg) => `${msg.role.toUpperCase()}: ${msg.content}`)
    .join('\n\n');

  const extractionPrompt = `You are a coffee journal assistant. Given the following Coffee Talk conversation, extract any coffee-related information mentioned. Return ONLY a valid JSON object with these fields (use null for fields not mentioned):

{
  "coffeeName": string | null,        // name of the coffee/blend
  "roaster": string | null,           // roaster name
  "origin": string | null,           // country or region of origin
  "variety": string | null,           // bean variety (gesha, bourbon, typica, etc.)
  "altitude": number | null,          // farm altitude in meters above sea level (masl) if mentioned
  "processing": "WASHED" | "NATURAL" | "HONEY" | "ANAEROBIC" | "OTHER" | null,
  "roastLevel": "LIGHT" | "MEDIUM_LIGHT" | "MEDIUM" | "MEDIUM_DARK" | "DARK" | null,
  "roastDate": string | null,         // ISO date string if mentioned (YYYY-MM-DD)
  "brewMethod": string | null,        // V60, Chemex, AeroPress, French Press, Espresso, etc.
  "grindSize": string | null,         // coarse, medium-coarse, medium, fine, or specific microns
  "waterTemp": string | null,         // e.g. "93°C" or "200°F"
  "ratio": string | null,             // e.g. "1:16"
  "dose": string | null,              // e.g. "20g"
  "brewTime": string | null,          // e.g. "3:30"
  "flavorNotes": string[],            // array of flavor descriptors mentioned
  "tastingNotes": string | null,      // free text summary of tasting notes from the chat
  "spicy": number | null,             // spicy/peppery intensity 1-5
  "salty": number | null,             // saltiness/mineral quality 1-5
  "berryFruit": number | null,        // berry fruit intensity 1-5
  "citrusFruit": number | null,       // citrus fruit intensity 1-5
  "stoneFruit": number | null,        // stone fruit intensity 1-5
  "chocolate": number | null,         // chocolate notes 1-5
  "caramel": number | null,           // caramel notes 1-5
  "smoky": number | null,             // smoky intensity 1-5
  "savory": number | null,            // savory/umami quality 1-5
  "confidence": "high" | "medium" | "low"  // how confident you are in the extraction
}

Conversation:
${conversationText}

Important: If the conversation includes a system message with "Chat tags with semantic hints", treat those tags as strong signals for field extraction. A tag labeled "(roaster)" should populate the roaster field. A tag labeled "(origin country)" should populate origin. A tag labeled "(process)" maps to processing. A tag labeled "(roast level)" maps to roastLevel. A tag labeled "(varietal)" maps to variety. These tags were assigned by the user and are highly reliable.

Return ONLY the JSON object, no markdown, no explanation.`;

  const config = await loadRouteConfig('extraction');
  const outcome = await runRoute('extraction', config.endpoints, async (endpoint, context) => {
    if (endpoint.type === 'vertex-gemini') {
      const payload = {
        contents: [
          {
            role: 'user',
            parts: [{ text: extractionPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0.2, // Lower temperature for more consistent JSON output
          maxOutputTokens: 1024,
        },
      };
      console.log(`Using extraction model: ${endpoint.modelId}`);
      const result = await callGeminiAcrossLocations(endpoint.modelId, payload, GEMINI_CHAT_FALLBACK_LOCATIONS, context.remainingMs);
      const text = result?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) return null;
      return {
        responseText: text,
        tokensUsed: result?.usageMetadata?.totalTokenCount || 0,
      };
    }

    const payload = {
      model: endpoint.modelId,
      max_tokens: 1024,
      messages: [{ role: 'user', content: extractionPrompt }],
      temperature: 0.2,
    };
    const result: any = endpoint.type === 'vertex-openai'
      ? await callVertexOpenAI({ ...payload, stream: false }, context.remainingMs())
      : await callOpenAICompatibleEndpoint(endpoint, payload, context.remainingMs(), context.secrets);
    const text = extractOpenAIText(result);
    if (!text) return null;
    return {
      responseText: text,
      tokensUsed: result?.usage?.total_tokens || 0,
    };
  }, { elapsedBeforeMs: Date.now() - requestStartedAt, prepare: prepareFor('extraction') });

  // Every endpoint answered empty: parse as no fields, as before this change.
  const allEmpty = !outcome.ok && outcome.reasons.length > 0 && outcome.reasons.every((r) => r.endsWith('_empty_response'));
  if (!outcome.ok && !allEmpty) {
    console.error('extractJournalFields failed:', outcome.reasons.join(';'));
    throw new Error(`All extraction model endpoints failed: ${outcome.reasons.join(';')}`);
  }

  const { responseText, tokensUsed } = outcome.ok ? outcome.result : { responseText: '{}', tokensUsed: 0 };

    // Try to parse the JSON response
    try {
      // Clean up potential markdown code blocks
      let cleanedResponse = responseText.trim();
      if (cleanedResponse.startsWith('```json')) {
        cleanedResponse = cleanedResponse.slice(7);
      } else if (cleanedResponse.startsWith('```')) {
        cleanedResponse = cleanedResponse.slice(3);
      }
      if (cleanedResponse.endsWith('```')) {
        cleanedResponse = cleanedResponse.slice(0, -3);
      }
      cleanedResponse = cleanedResponse.trim();

      const parsed = JSON.parse(cleanedResponse);
      return JSON.stringify({
        success: true,
        fields: parsed,
        tokensUsed,
      });
    } catch (parseError) {
      console.error('Failed to parse extraction response:', responseText);
      return JSON.stringify({
        success: false,
        fields: {
          coffeeName: null,
          roaster: null,
          origin: null,
          variety: null,
          altitude: null,
          processing: null,
          roastLevel: null,
          roastDate: null,
          brewMethod: null,
          grindSize: null,
          waterTemp: null,
          ratio: null,
          dose: null,
          brewTime: null,
          flavorNotes: [],
          tastingNotes: null,
          spicy: null,
          salty: null,
          berryFruit: null,
          citrusFruit: null,
          stoneFruit: null,
          chocolate: null,
          caramel: null,
          smoky: null,
          savory: null,
          confidence: 'low',
        },
        tokensUsed,
      });
    }
}
