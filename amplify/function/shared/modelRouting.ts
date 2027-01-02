/**
 * Shared model-routing rules for the chat Lambda (gemini-api) and the admin
 * Lambda (model-admin). Pure logic only: no AWS SDK imports, so both Lambdas
 * and the test scripts can use it.
 *
 * Settings never hold key material. API keys and Cloudflare Access header
 * values live in SSM SecureString parameters under MODEL_ENDPOINT_SECRET_PREFIX.
 */

import { checkEndpointUrl } from './endpointSafety';

export const ROUTES = ['signedInChat', 'guestChat', 'vision', 'extraction'] as const;
export type RouteName = (typeof ROUTES)[number];

export const ROUTE_LABELS: Record<RouteName, string> = {
  signedInChat: 'Signed-in chat',
  guestChat: 'Guest chat',
  vision: 'Image analysis',
  extraction: 'Extraction',
};

/**
 * - openai-compatible: an OpenAI-style /chat/completions URL that needs an API
 *   key (Proton Lumo, OpenRouter, a self-hosted model behind a Cloudflare tunnel).
 * - vertex-openai: a Vertex AI model served through Vertex's OpenAI-compatible
 *   endpoint (Gemma 4 MaaS). Uses workload identity, no key.
 * - vertex-gemini: a Gemini model through Vertex generateContent. No key.
 */
export const ENDPOINT_TYPES = ['openai-compatible', 'vertex-openai', 'vertex-gemini'] as const;
export type EndpointType = (typeof ENDPOINT_TYPES)[number];

export const SECRET_KINDS = ['api-key', 'cf-access-client-id', 'cf-access-client-secret'] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

/** AppSync stops waiting for a Lambda resolver after 30 seconds. */
export const APPSYNC_RESOLVER_TIMEOUT_MS = 30000;
export const MIN_ENDPOINT_TIMEOUT_MS = 1000;
export const MAX_ENDPOINT_TIMEOUT_MS = APPSYNC_RESOLVER_TIMEOUT_MS - 1000;
export const MAX_ENDPOINTS_PER_ROUTE = 6;

/** Legacy Amplify secrets a seeded endpoint may fall back to. Not settable by admins. */
export const LEGACY_SECRETS = ['LUMO_API_KEY'] as const;
export type LegacySecret = (typeof LEGACY_SECRETS)[number];

export interface ModelEndpoint {
  /** Stable id. Also the providerUsed value and the SSM secret folder. */
  id: string;
  name: string;
  type: EndpointType;
  /** Full /chat/completions URL. Only for openai-compatible. */
  baseUrl?: string;
  modelId: string;
  timeoutMs: number;
  enabled: boolean;
  /** Send CF-Access-Client-Id / CF-Access-Client-Secret from SSM. openai-compatible only. */
  useCloudflareAccess?: boolean;
  /** Seed-only: fall back to this Amplify secret when no admin key is stored. */
  legacySecret?: LegacySecret;
}

export interface RouteConfig {
  route: RouteName;
  endpoints: ModelEndpoint[];
  version: number;
  source: 'seed' | 'table';
  updatedAt?: string;
  updatedBy?: string;
}

export type Env = Record<string, string | undefined>;

export const DEFAULT_LUMO_CHAT_URL = 'https://lumo-api.proton.me/v1/chat/completions';

function envNumber(env: Env, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function isOpenAiStyleProvider(provider: string | undefined): boolean {
  return ['gemma4', 'openai-compatible', 'ollama', 'custom-openai'].includes(String(provider || ''));
}

/**
 * Today's routing, built from the same environment values the handler used
 * before A1. Used when the settings table has no row for a route, or the row
 * can't be read. Timeouts on each route add up to under 30 seconds.
 *
 * Signed-in chat keeps Lumo's 24 s. Gemma 4 and Gemini after it get short
 * configured timeouts, but the router carries unused time forward, so a fast
 * Lumo failure still leaves most of the budget for Gemma 4, as before.
 */
/**
 * Story A5: the settings-table key of the "show the model name in chat"
 * switch. It is not a route: it has no `endpoints`, and it is never in
 * ROUTES, so route saves and their cross-route checks never see it.
 */
export const SHOW_MODEL_LABEL_KEY = 'showModelLabel';
/** The switch's value when it has never been saved or can't be read. */
export const SHOW_MODEL_LABEL_DEFAULT = true;

/** The Gemini model used when no environment value names one (story A3). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/**
 * Models Google has retired, and what replaces each (story A3). Applied to the
 * seeds, the environment overrides and saved routes, so a retired ID is never
 * called. gemini-2.5-flash-lite was retired on 2026-10-20.
 */
export const RETIRED_MODEL_REPLACEMENTS: Readonly<Record<string, string>> = {
  'gemini-2.5-flash-lite': DEFAULT_GEMINI_MODEL,
};

export function replaceRetiredModel(modelId: string): string {
  return Object.prototype.hasOwnProperty.call(RETIRED_MODEL_REPLACEMENTS, modelId) ? RETIRED_MODEL_REPLACEMENTS[modelId] : modelId;
}

export function buildSeedRoutes(env: Env): Record<RouteName, ModelEndpoint[]> {
  const gemmaModel = String(env.GEMMA4_MAAS_MODEL || 'google/gemma-4-26b-a4b-it-maas');
  const geminiChatModel = replaceRetiredModel(String(env.GEMINI_CHAT_FALLBACK_MODELS || env.GEMINI_FALLBACK_MODEL || DEFAULT_GEMINI_MODEL)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)[0] || DEFAULT_GEMINI_MODEL);
  const geminiVisionModel = replaceRetiredModel(String(env.GEMINI_VISION_FALLBACK_MODEL || env.GEMINI_FALLBACK_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL);
  const geminiExtractionModel = replaceRetiredModel(String(env.GEMINI_FALLBACK_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL);
  const clamp = (value: number, max: number) => Math.max(MIN_ENDPOINT_TIMEOUT_MS, Math.min(Math.floor(value), max));
  const lumoTimeout = clamp(envNumber(env, 'LUMO_CHAT_TIMEOUT_MS', 24000), 24000);
  const gemmaChatTimeout = clamp(envNumber(env, 'GEMMA4_CHAT_TIMEOUT_MS', 20000), 20000);
  const gemmaVisionTimeout = clamp(envNumber(env, 'GEMMA4_VISION_TIMEOUT_MS', 20000), 20000);

  const gemma = (timeoutMs: number): ModelEndpoint => ({
    id: 'gemma4',
    name: 'Gemma 4 (Vertex AI)',
    type: 'vertex-openai',
    modelId: gemmaModel,
    timeoutMs,
    enabled: true,
  });
  const gemini = (modelId: string, timeoutMs: number): ModelEndpoint => ({
    id: 'gemini',
    name: 'Gemini (Vertex AI)',
    type: 'vertex-gemini',
    modelId,
    timeoutMs,
    enabled: true,
  });

  const guestChat = isOpenAiStyleProvider(env.CHAT_MODEL_PROVIDER)
    ? [gemma(gemmaChatTimeout), gemini(geminiChatModel, 29000 - gemmaChatTimeout)]
    : [gemini(geminiChatModel, 25000)];

  const signedInChat: ModelEndpoint[] = String(env.AUTHENTICATED_CHAT_PROVIDER || '').trim() === 'lumo'
    ? [
        {
          id: 'lumo',
          name: 'Proton Lumo',
          type: 'openai-compatible',
          baseUrl: String(env.LUMO_CHAT_URL || DEFAULT_LUMO_CHAT_URL).trim() || DEFAULT_LUMO_CHAT_URL,
          modelId: String(env.LUMO_CHAT_MODEL || 'apertus-15').trim() || 'apertus-15',
          timeoutMs: lumoTimeout,
          enabled: true,
          legacySecret: 'LUMO_API_KEY',
        },
        ...(isOpenAiStyleProvider(env.CHAT_MODEL_PROVIDER)
          ? [gemma(Math.floor((29500 - lumoTimeout) * 0.6)), gemini(geminiChatModel, 29500 - lumoTimeout - Math.floor((29500 - lumoTimeout) * 0.6))]
          : [gemini(geminiChatModel, 29500 - lumoTimeout)]),
      ]
    : guestChat.map((e) => ({ ...e }));

  const vision = isOpenAiStyleProvider(env.VISION_MODEL_PROVIDER)
    ? [gemma(gemmaVisionTimeout), gemini(geminiVisionModel, 29000 - gemmaVisionTimeout)]
    : [gemini(geminiVisionModel, 25000)];

  const extraction = isOpenAiStyleProvider(env.EXTRACTION_MODEL_PROVIDER)
    ? [gemma(15000), gemini(geminiExtractionModel, 14000)]
    : [gemini(geminiExtractionModel, 25000)];

  return { signedInChat, guestChat, vision, extraction };
}

export function isRouteName(value: unknown): value is RouteName {
  return typeof value === 'string' && (ROUTES as readonly string[]).includes(value);
}

export function isSecretKind(value: unknown): value is SecretKind {
  return typeof value === 'string' && (SECRET_KINDS as readonly string[]).includes(value);
}

export const ENDPOINT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;

export interface ValidationOptions {
  /** Seeded endpoints, so a saved seed endpoint keeps its legacy secret. */
  seedEndpoints?: ModelEndpoint[];
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  endpoints: ModelEndpoint[];
  /** Ids of endpoints whose retired model ID was replaced (story A3). */
  replacedRetiredModels: string[];
}

/**
 * Validate and normalise an admin's endpoint list for one route. Order in the
 * array is the routing order: primary first, then the fallbacks.
 */
export function validateRouteEndpoints(route: RouteName, input: unknown, options: ValidationOptions): ValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(input)) {
    return { ok: false, errors: ['endpoints must be a list'], endpoints: [], replacedRetiredModels: [] };
  }
  if (input.length < 1 || input.length > MAX_ENDPOINTS_PER_ROUTE) {
    errors.push(`a route needs 1 to ${MAX_ENDPOINTS_PER_ROUTE} endpoints`);
  }

  const seenIds = new Set<string>();
  const endpoints: ModelEndpoint[] = [];
  const replacedRetiredModels: string[] = [];
  input.slice(0, MAX_ENDPOINTS_PER_ROUTE).forEach((raw, index) => {
    const where = `endpoint ${index + 1}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    const value = raw as Record<string, unknown>;
    const id = String(value.id ?? '').trim();
    const name = String(value.name ?? '').trim();
    const type = String(value.type ?? '').trim();
    const enteredModelId = String(value.modelId ?? '').trim();
    const modelId = type === 'openai-compatible' ? enteredModelId : replaceRetiredModel(enteredModelId);
    if (modelId !== enteredModelId) replacedRetiredModels.push(id);
    const timeoutMs = Number(value.timeoutMs);
    const enabled = value.enabled === true;
    const useCloudflareAccess = value.useCloudflareAccess === true;
    const baseUrl = String(value.baseUrl ?? '').trim();

    if (!ENDPOINT_ID_PATTERN.test(id)) errors.push(`${where}: id must be 1-40 lowercase letters, digits or hyphens`);
    if (seenIds.has(id)) errors.push(`${where}: id "${id}" is used twice on this route`);
    seenIds.add(id);
    if (!name || name.length > 60 || /\p{Cc}/u.test(name)) errors.push(`${where}: name must be 1-60 characters`);
    if (!(ENDPOINT_TYPES as readonly string[]).includes(type)) errors.push(`${where}: unknown type`);
    if (!MODEL_ID_PATTERN.test(modelId)) errors.push(`${where}: model ID is missing or has unsupported characters`);
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_ENDPOINT_TIMEOUT_MS || timeoutMs > MAX_ENDPOINT_TIMEOUT_MS) {
      errors.push(`${where}: timeout must be a whole number of milliseconds from ${MIN_ENDPOINT_TIMEOUT_MS} to ${MAX_ENDPOINT_TIMEOUT_MS}`);
    }

    if (type === 'openai-compatible') {
      if (!baseUrl) {
        errors.push(`${where}: an OpenAI-compatible endpoint needs a URL`);
      } else if (baseUrl.length > 500) {
        errors.push(`${where}: URL is too long`);
      } else {
        // DNS is checked separately when saving, and again on every request.
        const check = checkEndpointUrl(baseUrl);
        if (!check.ok) errors.push(`${where}: ${check.message}`);
      }
    } else {
      if (baseUrl) errors.push(`${where}: Vertex AI endpoints take no URL`);
      if (useCloudflareAccess) errors.push(`${where}: Cloudflare Access applies only to OpenAI-compatible endpoints`);
    }

    const seed = options.seedEndpoints?.find((e) => e.id === id && e.type === type && e.baseUrl === (baseUrl || undefined));
    const endpoint: ModelEndpoint = {
      id,
      name,
      type: type as EndpointType,
      modelId,
      timeoutMs,
      enabled,
    };
    if (type === 'openai-compatible') {
      endpoint.baseUrl = baseUrl;
      if (useCloudflareAccess) endpoint.useCloudflareAccess = true;
      if (seed?.legacySecret) endpoint.legacySecret = seed.legacySecret;
    }
    endpoints.push(endpoint);
  });

  const enabled = endpoints.filter((e) => e.enabled);
  if (endpoints.length > 0 && enabled.length === 0) {
    errors.push('at least one endpoint must be enabled');
  }
  const totalMs = enabled.reduce((sum, e) => sum + (Number.isFinite(e.timeoutMs) ? e.timeoutMs : 0), 0);
  if (totalMs >= APPSYNC_RESOLVER_TIMEOUT_MS) {
    errors.push(`the enabled endpoints' timeouts add up to ${totalMs} ms; they must add up to under ${APPSYNC_RESOLVER_TIMEOUT_MS} ms (the AppSync limit)`);
  }
  void route;

  return { ok: errors.length === 0, errors, endpoints, replacedRetiredModels };
}

/**
 * An endpoint id names one endpoint everywhere: its secrets are stored under
 * that id, so two routes may not use the same id for different URLs or types.
 */
export function findCrossRouteConflicts(
  route: RouteName,
  endpoints: ModelEndpoint[],
  otherRoutes: Partial<Record<RouteName, ModelEndpoint[]>>,
): string[] {
  const errors: string[] = [];
  for (const endpoint of endpoints) {
    for (const [otherRoute, otherEndpoints] of Object.entries(otherRoutes)) {
      if (otherRoute === route || !otherEndpoints) continue;
      const other = otherEndpoints.find((e) => e.id === endpoint.id);
      if (other && (other.type !== endpoint.type || (other.baseUrl || '') !== (endpoint.baseUrl || ''))) {
        errors.push(`id "${endpoint.id}" is already used on ${ROUTE_LABELS[otherRoute as RouteName]} with a different type or URL`);
      }
    }
  }
  return errors;
}

/** A summary of a route's order for the audit log. No URLs' secrets, no keys. */
export function summarizeOrder(endpoints: ModelEndpoint[]): Array<Record<string, unknown>> {
  return endpoints.map((e, index) => ({
    position: index + 1,
    id: e.id,
    name: e.name,
    type: e.type,
    modelId: e.modelId,
    baseUrl: e.baseUrl,
    timeoutMs: e.timeoutMs,
    enabled: e.enabled,
    useCloudflareAccess: e.useCloudflareAccess === true,
  }));
}

export function secretParameterName(prefix: string, endpointId: string, kind: SecretKind): string {
  if (!ENDPOINT_ID_PATTERN.test(endpointId)) throw new Error('invalid endpoint id');
  return `${prefix.replace(/\/+$/, '')}/${endpointId}/${kind}`;
}

/**
 * Admin check for AppSync Lambda resolvers. AppSync already applies
 * allow.groups(["admin"]); this checks again inside the Lambda.
 *
 * Only Cognito user pool requests carry the group claim. Guest (identity pool),
 * IAM and API-key callers have no claims and are refused. When expectedUserPoolId
 * is given, the token must come from that pool.
 */
export function isAdminAppSyncRequest(
  event: { identity?: Record<string, unknown> | null } | null | undefined,
  expectedUserPoolId?: string,
): boolean {
  const identity = event?.identity;
  if (!identity || typeof identity !== 'object') return false;
  if (identity.cognitoIdentityId || identity.cognitoIdentityPoolId || identity.userArn || identity.accountId) return false;
  const claims = identity.claims as Record<string, unknown> | undefined;
  if (!claims || typeof claims !== 'object') return false;
  if (!claims.sub || typeof claims.sub !== 'string') return false;

  const issuer = String(claims.iss ?? identity.issuer ?? '');
  if (!/^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/[A-Za-z0-9_-]+$/.test(issuer)) return false;
  if (expectedUserPoolId && !issuer.endsWith(`/${expectedUserPoolId}`)) return false;

  const rawGroups = claims['cognito:groups'];
  const groups = Array.isArray(rawGroups)
    ? rawGroups.map(String)
    : typeof rawGroups === 'string'
      ? rawGroups.split(/[\s,]+/)
      : [];
  return groups.includes('admin');
}

/* ------------------------------------------------------------------ */
/* Keys bound to a URL (story A2)                                      */
/* ------------------------------------------------------------------ */

/**
 * An endpoint key is stored together with the URL it was set for, in the same
 * SSM value, so the binding and the key change together. The chat Lambda
 * sends a key only to that exact URL: a key never follows its endpoint id to
 * another URL, whatever the order of saves, key changes or cache expiry.
 */
export function wrapBoundSecret(url: string, value: string): string {
  return JSON.stringify({ v: 1, url, value });
}

export type BoundSecretState = 'ok' | 'missing' | 'unbound' | 'url_mismatch';

export function unwrapBoundSecret(raw: string | undefined, url: string | undefined): { value: string; state: BoundSecretState } {
  if (!raw) return { value: '', state: 'missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { value: '', state: 'unbound' }; // a plain value from before A2: never sent
  }
  const envelope = parsed as { v?: unknown; url?: unknown; value?: unknown } | null;
  if (!envelope || envelope.v !== 1 || typeof envelope.url !== 'string' || typeof envelope.value !== 'string' || !envelope.value) {
    return { value: '', state: 'unbound' };
  }
  if (!url || envelope.url !== url) return { value: '', state: 'url_mismatch' };
  return { value: envelope.value, state: 'ok' };
}

/** The seeded Lumo URL: the legacy Amplify secret is sent only there. */
export function legacyLumoUrl(env: Env): string {
  return String(env.LUMO_CHAT_URL || DEFAULT_LUMO_CHAT_URL).trim() || DEFAULT_LUMO_CHAT_URL;
}
