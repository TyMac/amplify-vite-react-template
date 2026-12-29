/**
 * Runtime model routing for the chat Lambda.
 *
 * - Reads each route's ordered endpoint list from the settings table
 *   (MODEL_ROUTING_TABLE_NAME), cached for about a minute. An empty,
 *   unreadable or invalid row falls back to the seeded order.
 * - Reads endpoint keys from SSM SecureString parameters itself
 *   (MODEL_ENDPOINT_SECRET_PREFIX), cached for about a minute. It never uses
 *   an Amplify-resolved environment value for them.
 * - Tries enabled endpoints in order. Each endpoint gets a deadline at the
 *   running sum of the timeouts so far, so time an earlier endpoint didn't use
 *   carries forward, and the whole route stays under the sum of its timeouts.
 */
import {
  allowedEndpointUrls,
  buildSeedRoutes,
  type ModelEndpoint,
  type RouteConfig,
  type RouteName,
  type SecretKind,
  secretParameterName,
  validateRouteEndpoints,
} from '../shared/modelRouting';
import { normalizeLumoApiKey, resolveLumoApiKey } from './lumoApiKey';

declare const process: { env: Record<string, string | undefined> };

const ROUTE_CACHE_TTL_MS = 60_000;
const ROUTE_ERROR_CACHE_TTL_MS = 10_000;
const SECRET_CACHE_TTL_MS = 60_000;
const MIN_ATTEMPT_MS = 250;
/**
 * The whole request (quota check, RAG and every model call) must finish inside
 * AppSync's 30 s. Leave a second for Lambda and AppSync overhead.
 */
export const REQUEST_BUDGET_MS = 29_000;

export type RouteItem = {
  endpoints?: string;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
};

type RouterDeps = {
  getRouteItem?: (tableName: string, route: RouteName) => Promise<RouteItem | null>;
  getSecrets?: (names: string[]) => Promise<Record<string, string>>;
  now?: () => number;
};

let deps: RouterDeps = {};
const routeCache = new Map<RouteName, { at: number; ttl: number; config: RouteConfig }>();
const secretCache = new Map<string, { at: number; value: string }>();

export function setModelRouterDepsForTests(next: RouterDeps): void {
  deps = next;
  routeCache.clear();
  secretCache.clear();
}

function now(): number {
  return deps.now ? deps.now() : Date.now();
}

let dynamoClient: unknown = null;
async function defaultGetRouteItem(tableName: string, route: RouteName): Promise<RouteItem | null> {
  const { DynamoDBClient, GetItemCommand } = await import('@aws-sdk/client-dynamodb');
  if (!dynamoClient) dynamoClient = new DynamoDBClient({});
  const response = await (dynamoClient as InstanceType<typeof DynamoDBClient>).send(new GetItemCommand({
    TableName: tableName,
    Key: { route: { S: route } },
  }));
  if (!response.Item) return null;
  return {
    endpoints: response.Item.endpoints?.S,
    version: Number(response.Item.version?.N || 0),
    updatedAt: response.Item.updatedAt?.S,
    updatedBy: response.Item.updatedBy?.S,
  };
}

let ssmClient: unknown = null;
async function defaultGetSecrets(names: string[]): Promise<Record<string, string>> {
  const { SSMClient, GetParametersCommand } = await import('@aws-sdk/client-ssm');
  if (!ssmClient) ssmClient = new SSMClient({});
  const response = await (ssmClient as InstanceType<typeof SSMClient>).send(new GetParametersCommand({
    Names: names,
    WithDecryption: true,
  }));
  const values: Record<string, string> = {};
  for (const parameter of response.Parameters || []) {
    if (parameter.Name && typeof parameter.Value === 'string') values[parameter.Name] = parameter.Value;
  }
  return values;
}

function customUrlsEnabled(): boolean {
  // Stays off until story A2 (endpoint safety) adds SSRF checks.
  return false;
}

function seedConfig(route: RouteName): RouteConfig {
  return { route, endpoints: buildSeedRoutes(process.env)[route], version: 0, source: 'seed' };
}

export async function loadRouteConfig(route: RouteName): Promise<RouteConfig> {
  const tableName = String(process.env.MODEL_ROUTING_TABLE_NAME || '').trim();
  if (!tableName) return seedConfig(route);

  const cached = routeCache.get(route);
  if (cached && now() - cached.at < cached.ttl) return cached.config;

  let config: RouteConfig;
  let ttl = ROUTE_CACHE_TTL_MS;
  try {
    const item = await (deps.getRouteItem || defaultGetRouteItem)(tableName, route);
    if (!item || !item.endpoints) {
      config = seedConfig(route);
    } else {
      const seed = buildSeedRoutes(process.env)[route];
      const validation = validateRouteEndpoints(route, JSON.parse(item.endpoints), {
        allowedUrls: allowedEndpointUrls(process.env),
        customUrlsEnabled: customUrlsEnabled(),
        seedEndpoints: seed,
      });
      if (validation.ok) {
        config = {
          route,
          endpoints: validation.endpoints,
          version: Number(item.version || 0),
          source: 'table',
          updatedAt: item.updatedAt,
          updatedBy: item.updatedBy,
        };
      } else {
        console.error('Model routing settings are invalid; using the seeded order', { route, errors: validation.errors });
        config = seedConfig(route);
        ttl = ROUTE_ERROR_CACHE_TTL_MS;
      }
    }
  } catch (error) {
    console.error('Model routing settings could not be read; using the seeded order', {
      route,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    config = seedConfig(route);
    ttl = ROUTE_ERROR_CACHE_TTL_MS;
  }

  routeCache.set(route, { at: now(), ttl, config });
  return config;
}

export type EndpointSecrets = {
  apiKey: string;
  cfAccessClientId: string;
  cfAccessClientSecret: string;
};

async function readSecrets(names: string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const cached = secretCache.get(name);
    if (cached && now() - cached.at < SECRET_CACHE_TTL_MS) {
      result[name] = cached.value;
    } else {
      missing.push(name);
    }
  }
  if (missing.length === 0) return result;

  try {
    const values = await (deps.getSecrets || defaultGetSecrets)(missing);
    for (const name of missing) {
      const value = normalizeLumoApiKey(values[name]);
      secretCache.set(name, { at: now(), value });
      result[name] = value;
    }
  } catch (error) {
    // Treat as missing so the router fails over. Never log values or names' contents.
    console.error('Model endpoint keys could not be read from SSM', {
      errorName: error instanceof Error ? error.name : 'unknown',
      count: missing.length,
    });
  }
  return result;
}

export async function resolveEndpointSecrets(endpoint: ModelEndpoint): Promise<EndpointSecrets> {
  const prefix = String(process.env.MODEL_ENDPOINT_SECRET_PREFIX || '').trim();
  const kinds: SecretKind[] = ['api-key'];
  if (endpoint.useCloudflareAccess) kinds.push('cf-access-client-id', 'cf-access-client-secret');

  const names = prefix ? kinds.map((kind) => secretParameterName(prefix, endpoint.id, kind)) : [];
  const values = names.length ? await readSecrets(names) : {};
  const valueOf = (kind: SecretKind) => (prefix ? values[secretParameterName(prefix, endpoint.id, kind)] || '' : '');

  let apiKey = valueOf('api-key');
  if (!apiKey && endpoint.legacySecret === 'LUMO_API_KEY') {
    apiKey = normalizeLumoApiKey(await resolveLumoApiKey());
  }
  return {
    apiKey,
    cfAccessClientId: valueOf('cf-access-client-id'),
    cfAccessClientSecret: valueOf('cf-access-client-secret'),
  };
}

export class MissingKeyError extends Error {
  constructor() {
    super('missing_key');
    this.name = 'MissingKeyError';
  }
}

export class EndpointTimeoutError extends Error {
  constructor(label: string) {
    super(`${label}_timeout`);
    this.name = 'EndpointTimeoutError';
  }
}

export class EndpointHttpError extends Error {
  constructor(public readonly status: number) {
    super(`endpoint returned HTTP ${status}`);
    this.name = 'EndpointHttpError';
  }
}

function sanitizeReasonDetail(value: unknown): string {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9_.:-]+/g, '_').slice(0, 60) || 'unknown';
}

export function classifyEndpointFailure(endpointId: string, error: unknown): string {
  const failure = (error && typeof error === 'object' ? error : { message: String(error ?? '') }) as {
    name?: string;
    code?: string;
    message?: string;
    status?: number;
    response?: { status?: number };
  };
  if (failure.name === 'MissingKeyError') return `${endpointId}_missing_key`;
  const message = String(failure.message || '');
  if (
    failure.name === 'EndpointTimeoutError' ||
    failure.name === 'AbortError' ||
    failure.name === 'TimeoutError' ||
    failure.code === 'ABORT_ERR' ||
    failure.code === 'ECONNABORTED' ||
    /timeout|timed out|aborted/i.test(message)
  ) {
    return `${endpointId}_timeout`;
  }
  const status = failure.status || failure.response?.status;
  if (status) return `${endpointId}_error:${sanitizeReasonDetail(status)}`;
  return `${endpointId}_error:${sanitizeReasonDetail(failure.code || failure.name || 'unknown')}`;
}

export function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new EndpointTimeoutError(label)), Math.max(0, timeoutMs));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export type AttemptContext = {
  /** Absolute time (ms) by which this endpoint must finish. */
  deadline: number;
  remainingMs: () => number;
  /** Record a note (for example a compact retry) without counting it as a fallback. */
  note: (text: string) => void;
};

export type RouteSuccess<T> = {
  ok: true;
  result: T;
  endpoint: ModelEndpoint;
  requestedProvider: string;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  providerLatencyMs: number;
};

export type RouteFailure = {
  ok: false;
  requestedProvider: string;
  reasons: string[];
};

/**
 * Try a route's enabled endpoints in order. `attempt` returns null for an
 * empty response, which counts as a failure and moves to the next endpoint.
 */
export async function runRoute<T>(
  route: RouteName,
  endpoints: ModelEndpoint[],
  attempt: (endpoint: ModelEndpoint, context: AttemptContext) => Promise<T | null>,
  options: { elapsedBeforeMs?: number } = {},
): Promise<RouteSuccess<T> | RouteFailure> {
  const enabled = endpoints.filter((endpoint) => endpoint.enabled);
  const requestedProvider = enabled[0]?.id || 'none';
  const reasons: string[] = [];
  const start = now();
  // Time already spent on this request (quota check, RAG) comes off the end of
  // the route: the last endpoints lose time, never the AppSync limit.
  const requestLimitMs = REQUEST_BUDGET_MS - Math.max(0, options.elapsedBeforeMs ?? 0);
  let cumulativeMs = 0;

  for (let index = 0; index < enabled.length; index += 1) {
    const endpoint = enabled[index];
    cumulativeMs += endpoint.timeoutMs;
    const deadline = start + Math.min(cumulativeMs, requestLimitMs);
    const remaining = deadline - now();
    if (remaining < MIN_ATTEMPT_MS) {
      reasons.push(`${endpoint.id}_skipped_no_time`);
      continue;
    }

    const notes: string[] = [];
    const attemptStart = now();
    try {
      const result = await withDeadline(
        attempt(endpoint, {
          deadline,
          remainingMs: () => deadline - now(),
          note: (text) => notes.push(text),
        }),
        remaining,
        endpoint.id,
      );
      if (result === null || result === undefined) {
        reasons.push(`${endpoint.id}_empty_response`);
        console.warn('Model endpoint returned an empty response', { route, endpointId: endpoint.id });
        continue;
      }
      const allReasons = [...reasons, ...notes];
      return {
        ok: true,
        result,
        endpoint,
        requestedProvider,
        fallbackUsed: index > 0,
        fallbackReason: allReasons.length ? allReasons.join(';') : null,
        providerLatencyMs: now() - attemptStart,
      };
    } catch (error) {
      const reason = classifyEndpointFailure(endpoint.id, error);
      reasons.push(reason);
      console.warn('Model endpoint failed; trying the next one', {
        route,
        endpointId: endpoint.id,
        reason,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  return { ok: false, requestedProvider, reasons };
}

/**
 * POST an OpenAI-style payload to an openai-compatible endpoint with its key.
 * Redirects are not followed. Errors carry only the HTTP status, never the
 * response body, request headers or the key.
 */
export async function callOpenAICompatibleEndpoint(
  endpoint: ModelEndpoint,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  if (endpoint.type !== 'openai-compatible' || !endpoint.baseUrl) {
    throw new Error('not an openai-compatible endpoint');
  }
  const secrets = await resolveEndpointSecrets(endpoint);
  if (!secrets.apiKey) throw new MissingKeyError();
  if (endpoint.useCloudflareAccess && (!secrets.cfAccessClientId || !secrets.cfAccessClientSecret)) {
    throw new MissingKeyError();
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secrets.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (endpoint.useCloudflareAccess) {
    headers['CF-Access-Client-Id'] = secrets.cfAccessClientId;
    headers['CF-Access-Client-Secret'] = secrets.cfAccessClientSecret;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new EndpointTimeoutError(endpoint.id)), Math.max(0, timeoutMs));
  let response: Response;
  try {
    response = await fetch(endpoint.baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
    });
  } catch (error) {
    if (controller.signal.aborted) throw new EndpointTimeoutError(endpoint.id);
    const name = error instanceof Error ? error.name : 'unknown';
    const safe = new Error(`network_${sanitizeReasonDetail(name)}`);
    safe.name = 'EndpointNetworkError';
    throw safe;
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  if (!response.ok) throw new EndpointHttpError(response.status);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
