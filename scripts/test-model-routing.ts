/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
/**
 * Story A1 and A2 checks: admin-only access, settings validation (including the
 * 30-second timeout sum), routing order, fallback on timeout and error,
 * missing-key failover, key redaction, the seeded order and the audit log.
 *
 * Runs without AWS: DynamoDB, SSM, Vertex AI and fetch are all faked.
 * Run with: npx tsx scripts/test-model-routing.ts
 */
import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { modelRoutingSeedEnvironment } from "../amplify/function/shared/seedEnvironment.ts";
import { installFetchTransport } from "./helpers/fetch-transport.ts";
import { applyTestGoogleEnvironment } from "./helpers/test-google-env.ts";

applyTestGoogleEnvironment();

for (const [key, value] of Object.entries(modelRoutingSeedEnvironment)) process.env[key] = value;
process.env.RAG_ENABLED = "false";
process.env.LUMO_API_KEY = "legacy-lumo-key-0000";
process.env.MODEL_ROUTING_TABLE_NAME = "test-model-routing";
process.env.MODEL_ROUTING_AUDIT_TABLE_NAME = "test-model-routing-audit";
process.env.MODEL_ENDPOINT_SECRET_PREFIX = "/barizta/model-endpoints/test";
process.env.USER_POOL_ID = "us-east-1_TestPool";
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;

const SECRET = "fake-test-endpoint-key-not-real-abcdefghijklmnop-WXYZ";
const LUMO_URL = modelRoutingSeedEnvironment.LUMO_CHAT_URL;
const VERTEX_CHAT_MARKER = "/endpoints/openapi/chat/completions";
const GEMINI_MARKER = ":generateContent";

/* ---------------- console capture (for key redaction checks) ---------------- */
const logLines: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    if (process.env.TEST_VERBOSE) original(...args);
  };
}

/* ---------------- fetch and Vertex fakes ---------------- */
type FetchCall = { url: string; headers: Record<string, string>; body: any; redirect?: string };
const fetchCalls: FetchCall[] = [];
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = async () => {
  throw new Error("fetch not configured");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const headers = Object.fromEntries(
    Object.entries((init?.headers || {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  fetchCalls.push({ url: String(input), headers, body: init?.body ? JSON.parse(String(init.body)) : null, redirect: init?.redirect });
  return fetchImpl(String(input), init);
}) as typeof fetch;

// The router posts through endpointSafety's transport; here it goes to the fetch fake.
const transportCalls: string[] = [];
installFetchTransport((url) => transportCalls.push(url));

/* Fake DNS for save-time checks: no real lookups in tests. */
const dnsRecords: Record<string, { v4?: string[]; v6?: string[] }> = {
  "openrouter.ai": { v4: ["104.18.2.115"], v6: ["2606:4700::6812:273"] },
  "lumo-api.proton.me": { v4: ["185.70.42.37"] },
  "llm.example.org": { v4: ["104.21.40.1"] },
  "internal.example.org": { v4: ["10.0.12.7"] },
  "rebind.example.org": { v4: ["104.21.40.2"] },
  "sneaky6.example.org": { v4: ["104.21.40.3"], v6: ["fd00:ec2::254"] },
};
const notFound = () => Object.assign(new Error("not found"), { code: "ENOTFOUND" });
const fakeResolver = {
  resolve4: async (host: string) => {
    const r = dnsRecords[host];
    if (!r) throw notFound();
    return r.v4 ?? [];
  },
  resolve6: async (host: string) => {
    const r = dnsRecords[host];
    if (!r) throw notFound();
    return r.v6 ?? [];
  },
};

const vertexCalls: Array<{ url: string; data: any; timeout?: number }> = [];
let vertexImpl: (url: string, data: any) => Promise<any> = async (url) => {
  if (url.includes(VERTEX_CHAT_MARKER)) {
    return { data: { choices: [{ message: { content: "Gemma reply" } }], usage: { total_tokens: 5 } } };
  }
  if (url.includes(GEMINI_MARKER)) {
    return { data: { candidates: [{ content: { parts: [{ text: "Gemini reply" }] } }], usageMetadata: { totalTokenCount: 3 } } };
  }
  throw new Error(`unexpected Vertex URL ${url}`);
};
GoogleAuth.prototype.getClient = (async () => ({
  async request({ url, data, timeout }: { url: string; data: any; timeout?: number }) {
    vertexCalls.push({ url, data, timeout });
    return vertexImpl(url, data);
  },
})) as any;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/* ---------------- in-memory DynamoDB + SSM shared by both Lambdas ---------------- */
const table = new Map<string, { endpoints: string; version: number; updatedAt?: string; updatedBy?: string }>();
const audit: any[] = [];
const ssm = new Map<string, { value: string; description: string }>();
let tableReadError: Error | null = null;
let beforeSave: (() => void) | null = null;
let putSecretError: Error | null = null;
let tableReads = 0;
let showModelLabelItem: any = null;

const store = {
  async getRoutes() {
    return Object.fromEntries([...table.entries()].map(([k, v]) => [k, { ...v }]));
  },
  async saveRoute(route: string, item: any, expectedVersion: number, entry: any, others: Array<{ route: string; version: number; exists: boolean }>) {
    if (beforeSave) {
      const hook = beforeSave;
      beforeSave = null;
      hook();
    }
    const current = table.get(route);
    const othersChanged = others.some((o) => (o.exists ? table.get(o.route)?.version !== o.version : table.has(o.route)));
    if ((current?.version ?? 0) !== expectedVersion || othersChanged) {
      const { VersionConflictError } = await import("../amplify/function/model-admin/handler.ts");
      throw new VersionConflictError();
    }
    table.set(route, { ...item });
    audit.push(entry);
  },
  async getShowModelLabel() {
    return showModelLabelItem ? { ...showModelLabelItem } : null;
  },
  async saveShowModelLabel(item: any, expectedVersion: number, entry: any) {
    if ((showModelLabelItem?.version ?? 0) !== expectedVersion) {
      const { VersionConflictError } = await import("../amplify/function/model-admin/handler.ts");
      throw new VersionConflictError();
    }
    showModelLabelItem = { ...item };
    audit.push(entry);
  },
  async appendAudit(entry: any) {
    audit.push(entry);
  },
  async listAudit(limit: number) {
    return { items: [...audit].reverse().slice(0, limit) };
  },
  async putSecret(name: string, value: string, description: string) {
    if (putSecretError) throw putSecretError;
    ssm.set(name, { value, description });
  },
  async deleteSecret(name: string) {
    ssm.delete(name);
  },
  async describeSecrets(prefix: string) {
    return [...ssm.entries()]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, entry]) => ({ name, description: entry.description }));
  },
};

let clock = 1_000_000;

/* ---------------- events ---------------- */
const POOL_ISS = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TestPool";
function adminEvent(fieldName: string, args: Record<string, unknown> = {}, claimsOverride?: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "admin-sub",
      issuer: POOL_ISS,
      username: "admin-user",
      claims: claimsOverride ?? { sub: "admin-sub", iss: POOL_ISS, email: "admin@example.com", "cognito:groups": ["admin"] },
    },
  };
}
const nonAdminClaims = { sub: "user-sub", iss: POOL_ISS, email: "user@example.com", "cognito:groups": ["beta"] };
const adminWithoutClaim = { sub: "admin-sub", iss: POOL_ISS, email: "admin@example.com" };
const otherPoolAdmin = { sub: "x", iss: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_OtherPool", "cognito:groups": ["admin"] };
const guestIdentity = {
  accountId: "123456789012",
  cognitoIdentityPoolId: "us-east-1:pool",
  cognitoIdentityId: "us-east-1:guest",
  cognitoIdentityAuthType: "unauthenticated",
  userArn: "arn:aws:sts::123456789012:assumed-role/guest/CognitoIdentityCredentials",
};

function chatEvent(signedIn: boolean) {
  return {
    info: { fieldName: "gemmaChat" },
    identity: signedIn
      ? { sub: "user-sub", issuer: POOL_ISS, claims: { sub: "user-sub" } }
      : guestIdentity,
    arguments: {
      messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })],
      systemPrompt: "You are Barista.",
      deviceId: "test-device",
      maxOutputTokens: 512,
    },
  };
}

async function main() {
  const routing = await import("../amplify/function/shared/modelRouting.ts");
  const router = await import("../amplify/function/gemini-api/modelRouter.ts");
  const admin = await import("../amplify/function/model-admin/handler.ts");
  const { handler: chatHandler } = await import("../amplify/function/gemini-api/handler.ts");

  admin.setModelAdminDepsForTests({ store, now: () => new Date(clock), resolver: fakeResolver });
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_table, route) => {
      tableReads += 1;
      if (tableReadError) throw tableReadError;
      return table.get(route) ?? null;
    },
    getSecrets: async (names) => Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value])),
  });
  const resetRouterCache = () =>
    router.setModelRouterDepsForTests({
      now: () => clock,
      getRouteItem: async (_table, route) => {
        tableReads += 1;
        if (tableReadError) throw tableReadError;
        return table.get(route) ?? null;
      },
      getSecrets: async (names) => Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value])),
    });

  /* ===== 1. Admin-only access ===== */
  const refusedCallers: Array<[string, any]> = [
    ["guest (identity pool)", { info: { fieldName: "adminGetModelRouting" }, arguments: {}, identity: guestIdentity }],
    ["API-key caller", { info: { fieldName: "adminGetModelRouting" }, arguments: {}, identity: null }],
    ["signed-in non-admin", adminEvent("adminGetModelRouting", {}, nonAdminClaims)],
    ["admin whose token lacks the group claim", adminEvent("adminGetModelRouting", {}, adminWithoutClaim)],
    ["admin of another user pool", adminEvent("adminGetModelRouting", {}, otherPoolAdmin)],
    ["IAM principal", { info: { fieldName: "adminSaveModelRoute" }, arguments: {}, identity: { accountId: "123", userArn: "arn:aws:iam::123:role/x" } }],
  ];
  for (const [label, event] of refusedCallers) {
    await assert.rejects(() => admin.handler(event), /Unauthorized/, `${label} must be refused`);
  }
  for (const [label, event] of refusedCallers) {
    await assert.rejects(
      () => admin.handler({ ...event, info: { fieldName: "adminSetEndpointSecret" }, arguments: { endpointId: "lumo", kind: "api-key", value: SECRET } }),
      /Unauthorized/,
      `${label} must not set a key`,
    );
  }
  assert.equal(ssm.size, 0, "refused callers wrote nothing to SSM");
  assert.equal(table.size, 0, "refused callers wrote nothing to the table");
  assert.equal(routing.isAdminAppSyncRequest(adminEvent("x"), "us-east-1_TestPool"), true);

  /* ===== 2. Seeded order matches today's routing and passes validation ===== */
  const seed = routing.buildSeedRoutes(process.env);
  assert.deepEqual(seed.signedInChat.map((e) => e.id), ["lumo", "gemma4", "gemini"]);
  assert.deepEqual(seed.guestChat.map((e) => e.id), ["gemma4", "gemini"]);
  assert.deepEqual(seed.vision.map((e) => e.id), ["gemma4", "gemini"]);
  assert.deepEqual(seed.extraction.map((e) => e.id), ["gemini"]);
  assert.equal(seed.signedInChat[0].modelId, "apertus-15");
  assert.equal(seed.signedInChat[0].timeoutMs, 24000);
  assert.equal(seed.signedInChat[1].modelId, "google/gemma-4-26b-a4b-it-maas");
  assert.equal(seed.signedInChat[2].modelId, "gemini-3.5-flash-lite");
  for (const route of routing.ROUTES) {
    const result = routing.validateRouteEndpoints(route, seed[route], { seedEndpoints: seed[route] });
    assert.equal(result.ok, true, `seed for ${route} must validate: ${result.errors.join("; ")}`);
    const total = seed[route].reduce((sum, e) => sum + e.timeoutMs, 0);
    assert.ok(total < 30000, `seed timeouts for ${route} add up to ${total}`);
  }

  /* ===== 3. Validation ===== */
  const opts = {};
  const gem = (id: string, timeoutMs: number, extra: Record<string, unknown> = {}) => ({
    id, name: id, type: "vertex-gemini", modelId: "gemini-3.5-flash-lite", timeoutMs, enabled: true, ...extra,
  });
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 15000), gem("b", 14999)], opts).ok, true);
  const tooLong = routing.validateRouteEndpoints("guestChat", [gem("a", 15000), gem("b", 15000)], opts);
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.errors.join(), /add up to 30000 ms/);
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 20000), gem("b", 20000, { enabled: false })], opts).ok, true, "disabled endpoints don't count");
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 1000, { enabled: false })], opts).ok, false, "one endpoint must be enabled");
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 1000), gem("a", 1000)], opts).ok, false, "duplicate ids");
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 500)], opts).ok, false, "timeout below minimum");
  assert.equal(routing.validateRouteEndpoints("guestChat", [gem("a", 1000, { baseUrl: "https://x.example" })], opts).ok, false, "Vertex takes no URL");
  const customUrl = routing.validateRouteEndpoints("guestChat", [{ id: "openrouter", name: "OpenRouter", type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1/chat/completions", modelId: "x/y", timeoutMs: 5000, enabled: true }], opts);
  assert.equal(customUrl.ok, true, "a public HTTPS URL validates (DNS is checked on save)");
  const oai = (baseUrl: string) => [{ id: "x", name: "X", type: "openai-compatible", baseUrl, modelId: "m", timeoutMs: 5000, enabled: true }];
  for (const [url, why] of [
    ["http://openrouter.ai/api/v1/chat/completions", "plain HTTP"],
    ["https://user:pw@openrouter.ai/v1/chat/completions", "user info"],
    ["https://openrouter.ai:8443/v1/chat/completions", "non-443 port"],
    ["https://10.1.2.3/v1/chat/completions", "RFC 1918 literal"],
    ["https://169.254.169.254/latest/meta-data", "metadata literal"],
    ["https://[fd00:ec2::254]/", "IPv6 metadata literal"],
    ["https://[::ffff:127.0.0.1]/", "IPv4-mapped loopback"],
    ["https://2130706433/", "decimal loopback"],
    ["https://0x7f.1/", "hex loopback"],
    ["https://localhost/v1", "localhost"],
    ["https://ollama.internal/v1", "internal name"],
    ["https://intranet/v1", "single-label name"],
  ] as const) {
    assert.equal(routing.validateRouteEndpoints("guestChat", oai(url), opts).ok, false, `refused: ${why}`);
  }
  assert.equal(routing.validateRouteEndpoints("guestChat", [{ id: "lumo", name: "Lumo", type: "openai-compatible", baseUrl: LUMO_URL, modelId: "apertus-15", timeoutMs: 5000, enabled: true }], opts).ok, true, "seeded Lumo URL is allowed");
  assert.equal(routing.validateRouteEndpoints("guestChat", [{ ...gem("a", 1000), legacySecret: "LUMO_API_KEY" }], opts).endpoints[0].legacySecret, undefined, "legacySecret can't be set by an admin");

  /* ===== 4. Admin read shows seed defaults and no keys ===== */
  const initial = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting")));
  assert.equal(initial.routes.length, 4);
  assert.equal(initial.routes[0].source, "seed");
  assert.equal(initial.secrets.lumo["api-key"].set, false);
  assert.equal(initial.secrets.lumo["api-key"].legacySecret, "LUMO_API_KEY");
  assert.equal(initial.limits.testButtonEnabled, true);
  assert.equal(initial.limits.customUrlsEnabled, true);

  /* ===== 5. Chat with an empty table uses the seeded order ===== */
  fetchCalls.length = 0;
  fetchImpl = async () => json(200, { choices: [{ message: { content: "Lumo reply" } }], usage: { total_tokens: 9 } });
  let result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(result.providerUsed, "lumo");
  assert.equal(fetchCalls[0].headers.authorization, "Bearer legacy-lumo-key-0000", "seeded Lumo falls back to the Amplify secret");
  assert.equal(transportCalls.at(-1), LUMO_URL, "OpenAI-compatible calls go through the safe transport");

  /* ===== 6. Unreadable table falls back to the seed ===== */
  resetRouterCache();
  tableReadError = new Error("AccessDeniedException");
  result = JSON.parse(await chatHandler(chatEvent(false)));
  assert.equal(result.providerUsed, "gemma4");
  assert.equal(result.requestedProvider, "gemma4");
  tableReadError = null;
  resetRouterCache();

  /* ===== 7. Save: swap primary and fallback on signed-in chat ===== */
  const swapped = [seed.signedInChat[1], seed.signedInChat[0], seed.signedInChat[2]];
  const saved = JSON.parse(await admin.handler(adminEvent("adminSaveModelRoute", {
    route: "signedInChat",
    endpoints: JSON.stringify(swapped),
    expectedVersion: 0,
  })));
  assert.equal(saved.version, 1);
  assert.equal(saved.endpoints[1].legacySecret, "LUMO_API_KEY", "saved Lumo keeps its legacy secret");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "save_route");
  assert.equal(audit[0].actorSub, "admin-sub");
  assert.equal(audit[0].route, "signedInChat");
  assert.deepEqual(JSON.parse(audit[0].oldOrder).map((e: any) => e.id), ["lumo", "gemma4", "gemini"]);
  assert.deepEqual(JSON.parse(audit[0].newOrder).map((e: any) => e.id), ["gemma4", "lumo", "gemini"]);

  // A stale version is refused.
  await assert.rejects(
    () => admin.handler(adminEvent("adminSaveModelRoute", { route: "signedInChat", endpoints: JSON.stringify(seed.signedInChat), expectedVersion: 0 })),
    /Someone else changed this route/,
  );
  // An over-budget save is refused and nothing is written.
  await assert.rejects(
    () => admin.handler(adminEvent("adminSaveModelRoute", {
      route: "guestChat",
      endpoints: JSON.stringify([gem("gemini", 20000), gem("gemini-two", 10000)]),
      expectedVersion: 0,
    })),
    /must add up to under 30000 ms/,
  );
  assert.equal(table.has("guestChat"), false);
  // Same id with a different type on another route is refused.
  await assert.rejects(
    () => admin.handler(adminEvent("adminSaveModelRoute", {
      route: "extraction",
      endpoints: JSON.stringify([{ ...gem("gemma4", 5000) }]),
      expectedVersion: 0,
    })),
    /already used on/,
  );

  // The next signed-in chat (after the cache expires) shows the swap.
  clock += 61_000;
  fetchCalls.length = 0;
  vertexCalls.length = 0;
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(result.providerUsed, "gemma4", "swap shows in providerUsed");
  assert.equal(result.requestedProvider, "gemma4");
  assert.equal(result.fallbackUsed, false);
  assert.equal(fetchCalls.length, 0, "Lumo not called once Gemma 4 is primary");

  /* ===== 8. Settings are cached for about a minute ===== */
  const readsBefore = tableReads;
  await chatHandler(chatEvent(true));
  assert.equal(tableReads, readsBefore, "second call within a minute uses the cache");
  clock += 61_000;
  await chatHandler(chatEvent(true));
  assert.equal(tableReads, readsBefore + 1, "re-read after the cache expires");

  /* ===== 9. Fallback on error and on timeout, disabled endpoints skipped ===== */
  const errorRoute = [
    { ...seed.signedInChat[0] }, // lumo
    { ...seed.signedInChat[1], enabled: false }, // gemma4 disabled
    { ...seed.signedInChat[2] }, // gemini
  ];
  await admin.handler(adminEvent("adminSaveModelRoute", { route: "signedInChat", endpoints: JSON.stringify(errorRoute), expectedVersion: 1 }));
  clock += 61_000;
  fetchImpl = async () => json(503, { error: "unavailable" });
  vertexCalls.length = 0;
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(result.providerUsed, "gemini");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.fallbackReason, "lumo_error:503");
  assert.equal(vertexCalls.filter((c) => c.url.includes(VERTEX_CHAT_MARKER)).length, 0, "disabled Gemma 4 skipped");

  // Timeout: route-level budget enforced with a short Lumo timeout.
  const timeoutRoute = [{ ...seed.signedInChat[0], timeoutMs: 1000 }, { ...seed.signedInChat[2], timeoutMs: 5000 }];
  await admin.handler(adminEvent("adminSaveModelRoute", { route: "signedInChat", endpoints: JSON.stringify(timeoutRoute), expectedVersion: 2 }));
  clock += 61_000;
  router.setModelRouterDepsForTests({
    getRouteItem: async (_t, route) => table.get(route) ?? null,
    getSecrets: async (names) => Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value])),
  });
  fetchImpl = (_url, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
  const started = Date.now();
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(result.providerUsed, "gemini");
  assert.equal(result.fallbackReason, "lumo_timeout");
  assert.ok(Date.now() - started < 3000, "timed out near the configured 1 s");
  const geminiCall = vertexCalls.filter((c) => c.url.includes(GEMINI_MARKER)).at(-1)!;
  assert.match(
    geminiCall.url,
    /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/[^/]+\/locations\/global\/publishers\/google\/models\/gemini-3\.5-flash-lite:generateContent$/,
    "story A3: Gemini goes to the global host, not a regional one",
  );
  assert.ok(geminiCall.timeout! <= 5000 && geminiCall.timeout! > 3000, `Gemini gets the carried-forward budget, got ${geminiCall.timeout}`);
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route) => table.get(route) ?? null,
    getSecrets: async (names) => Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value])),
  });

  /* ===== 10. Missing key fails over and is never sent ===== */
  const savedLegacy = process.env.LUMO_API_KEY;
  process.env.LUMO_API_KEY = "<value will be resolved during runtime>";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  await admin.handler(adminEvent("adminSaveModelRoute", { route: "signedInChat", endpoints: JSON.stringify(seed.signedInChat), expectedVersion: 3 }));
  clock += 61_000;
  fetchCalls.length = 0;
  logLines.length = 0;
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(result.fallbackReason, "lumo_not_configured", "story A3: a missing key is skipped, not tried");
  assert.equal(result.providerUsed, "gemma4");
  assert.equal(fetchCalls.length, 0, "no request sent without a key");
  const keySkip = logLines.filter((l) => l.startsWith("Model endpoint not configured; skipping"));
  assert.equal(keySkip.length, 1, "one skip log line");
  assert.match(keySkip[0], /"endpointId":"lumo".*"missing":\["api-key"\]/);

  /* ===== 11. Admin-set key: stored only in SSM, shown as set + last four ===== */
  logLines.length = 0;
  const setResult = await admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "lumo", kind: "api-key", value: SECRET }));
  assert.ok(!setResult.includes(SECRET.slice(0, -4)), "response has at most the last four characters");
  assert.equal(JSON.parse(setResult).last4, "WXYZ");
  const paramName = "/barizta/model-endpoints/test/lumo/api-key";
  assert.equal(JSON.parse(ssm.get(paramName)!.value).value, SECRET, "the key is stored in SSM, bound to Lumo's URL");
  assert.ok(!ssm.get(paramName)!.description.includes(SECRET.slice(0, -4)));
  assert.ok(!JSON.stringify([...table.values()]).includes(SECRET.slice(0, 8)), "no key in the settings table");
  assert.ok(!JSON.stringify(audit).includes(SECRET.slice(0, 8)), "no key in the audit log");
  assert.equal(audit.at(-1).action, "set_secret");
  const afterSet = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting")));
  assert.deepEqual({ set: afterSet.secrets.lumo["api-key"].set, last4: afterSet.secrets.lumo["api-key"].last4 }, { set: true, last4: "WXYZ" });
  assert.ok(!JSON.stringify(afterSet).includes(SECRET.slice(0, -4)), "settings read never returns the key");

  // Bad values are refused without echoing them.
  const badValue = "has spaces SECRETPART123";
  await assert.rejects(
    () => admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "lumo", kind: "api-key", value: badValue })),
    (error: Error) => !error.message.includes("SECRETPART") && /printable characters/.test(error.message),
  );
  await assert.rejects(
    () => admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "gemini", kind: "api-key", value: SECRET })),
    /only for an OpenAI-compatible endpoint/,
  );

  // The chat Lambda reads the key from SSM; an error response leaks nothing.
  process.env.LUMO_API_KEY = savedLegacy;
  clock += 61_000;
  fetchCalls.length = 0;
  fetchImpl = async () => json(401, { error: { message: `bad key ${SECRET}` } });
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.equal(fetchCalls[0].headers.authorization, `Bearer ${SECRET}`, "admin key takes priority over the Amplify secret");
  assert.equal(result.fallbackReason, "lumo_error:401");
  assert.ok(!JSON.stringify(result).includes(SECRET.slice(0, 8)), "chat response has no key");
  assert.ok(!logLines.join("\n").includes(SECRET.slice(0, 8)), "no log line has the key");

  // Network errors don't leak headers either.
  fetchImpl = async () => {
    throw new Error(`connect failed with Authorization: Bearer ${SECRET}`);
  };
  clock += 61_000;
  result = JSON.parse(await chatHandler(chatEvent(true)));
  assert.ok(!JSON.stringify(result).includes(SECRET.slice(0, 8)));
  assert.ok(!logLines.join("\n").includes(SECRET.slice(0, 8)));

  // Clearing the key.
  await admin.handler(adminEvent("adminClearEndpointSecret", { endpointId: "lumo", kind: "api-key" }));
  assert.equal(ssm.has(paramName), false);
  assert.equal(audit.at(-1).action, "clear_secret");

  /* ===== 12. Audit read (admins only) has who, when, route, old and new order ===== */
  const auditPage = JSON.parse(await admin.handler(adminEvent("adminListModelRoutingAudit", { limit: 50 })));
  const saves = auditPage.items.filter((i: any) => i.action === "save_route");
  assert.ok(saves.length >= 4);
  for (const item of saves) {
    assert.ok(item.changedAt && item.actorSub && item.route && Array.isArray(item.oldOrder) && Array.isArray(item.newOrder));
  }
  assert.ok(!JSON.stringify(auditPage).includes(SECRET.slice(0, 8)));
  await assert.rejects(() => admin.handler(adminEvent("adminListModelRoutingAudit", {}, nonAdminClaims)), /Unauthorized/);

  /* ===== 13. Vision and extraction follow their routes ===== */
  resetRouterCache();
  vertexCalls.length = 0;
  const vision = JSON.parse(await chatHandler({ info: { fieldName: "geminiVision" }, identity: guestIdentity, arguments: { imageBase64: "aGVsbG8=", prompt: "What is this?" } }));
  assert.equal(vision.providerUsed, "gemma4");
  assert.equal(vision.analysis, "Gemma reply");
  vertexImpl = async (url) => {
    if (url.includes(VERTEX_CHAT_MARKER)) throw Object.assign(new Error("boom"), { response: { status: 500 } });
    return { data: { candidates: [{ content: { parts: [{ text: '{"coffeeName":"Test"}' }] } }], usageMetadata: { totalTokenCount: 3 } } };
  };
  const visionFallback = JSON.parse(await chatHandler({ info: { fieldName: "geminiVision" }, identity: guestIdentity, arguments: { imageBase64: "aGVsbG8=", prompt: "What is this?" } }));
  assert.equal(visionFallback.providerUsed, "gemini");
  assert.equal(visionFallback.fallbackReason, "gemma4_error:500");
  const extraction = JSON.parse(await chatHandler({ info: { fieldName: "extractJournalFields" }, identity: guestIdentity, arguments: { messages: [JSON.stringify({ role: "user", content: "Test coffee" })] } }));
  assert.equal(extraction.success, true);
  assert.equal(extraction.fields.coffeeName, "Test");

  /* ===== 14. Extraction: an empty answer fails over; all empty parses as no fields ===== */
  vertexImpl = async (url) => {
    if (url.includes(VERTEX_CHAT_MARKER)) return { data: { choices: [{ message: { content: "" } }] } };
    return { data: { candidates: [{ content: { parts: [{ text: '{"coffeeName":"From Gemini"}' }] } }], usageMetadata: { totalTokenCount: 3 } } };
  };
  await admin.handler(adminEvent("adminSaveModelRoute", {
    route: "extraction",
    endpoints: JSON.stringify([{ ...seed.guestChat[0], timeoutMs: 10000 }, { ...seed.extraction[0], timeoutMs: 10000 }]),
    expectedVersion: 0,
  }));
  clock += 61_000;
  const extractionEvent = { info: { fieldName: "extractJournalFields" }, identity: guestIdentity, arguments: { messages: [JSON.stringify({ role: "user", content: "Test coffee" })] } };
  let extracted = JSON.parse(await chatHandler(extractionEvent));
  assert.equal(extracted.fields.coffeeName, "From Gemini", "empty Gemma 4 extraction falls over to Gemini");
  vertexImpl = async (url) => {
    if (url.includes(VERTEX_CHAT_MARKER)) return { data: { choices: [{ message: { content: "" } }] } };
    return { data: { candidates: [{ content: { parts: [{ text: "" }] } }] } };
  };
  extracted = JSON.parse(await chatHandler(extractionEvent));
  assert.equal(extracted.success, true, "all-empty extraction still parses as no fields, as before");

  /* ===== 15. Time spent before routing comes off the route's budget ===== */
  router.setModelRouterDepsForTests({});
  const budgets: number[] = [];
  const budgetOutcome = await router.runRoute(
    "guestChat",
    [gem("first", 24000) as any, gem("second", 5000) as any],
    async (_endpoint, context) => {
      budgets.push(context.remainingMs());
      throw new Error("fail");
    },
    { elapsedBeforeMs: 27_500 },
  );
  assert.equal(budgetOutcome.ok, false);
  assert.ok(budgets[0] <= 1500, `first endpoint capped by the request budget, got ${budgets[0]}`);
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] <= 1500, "second endpoint also inside the 29 s request budget");
  resetRouterCache();

  /* ===== 16. Key changes are audited before SSM; a failed change is recorded ===== */
  const auditBefore = audit.length;
  putSecretError = new Error("ThrottlingException");
  await assert.rejects(
    () => admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "lumo", kind: "api-key", value: SECRET })),
    (error: Error) => !error.message.includes(SECRET.slice(0, 8)),
  );
  putSecretError = null;
  assert.deepEqual(audit.slice(auditBefore).map((e) => e.action), ["set_secret", "set_secret_failed"]);
  assert.ok(!JSON.stringify(audit).includes(SECRET.slice(0, 8)));

  /* ===== 17a. The transaction checks only the other routes (never the item it writes) ===== */
  const seenOthers: Array<Array<{ route: string; exists: boolean }>> = [];
  const realSave = store.saveRoute.bind(store);
  store.saveRoute = async (route: string, item: any, expectedVersion: number, entry: any, others: any[]) => {
    seenOthers.push(others.map((o) => ({ route: o.route, exists: o.exists })));
    assert.ok(!others.some((o) => o.route === route), "the saved route is not also condition-checked");
    assert.equal(new Set(others.map((o) => o.route)).size, others.length, "each other route once");
    return realSave(route, item, expectedVersion, entry, others);
  };
  table.delete("vision");
  await admin.handler(adminEvent("adminSaveModelRoute", { route: "vision", endpoints: JSON.stringify(seed.vision), expectedVersion: 0 }));
  assert.deepEqual(seenOthers.at(-1)!.map((o) => o.route).sort(), ["extraction", "guestChat", "signedInChat"]);
  store.saveRoute = realSave;

  /* ===== 17b. The real DynamoDB transaction items are valid ===== */
  const auditEntry = { scope: "model-routing", sk: "t#1", changedAt: "t", actorSub: "a", actorEmail: "", action: "save_route" as const };
  for (const expected of [0, 3]) {
    const others = [
      { route: "guestChat" as const, version: 0, exists: false },
      { route: "vision" as const, version: 2, exists: true },
      { route: "extraction" as const, version: 0, exists: true },
      { route: "signedInChat" as const, version: 9, exists: true }, // self: must be dropped
    ];
    const items = admin.buildSaveTransactItems("cfg", "aud", "signedInChat", { endpoints: "[]", version: expected + 1 }, expected, auditEntry, others) as any[];
    const keys = items.map((it) => {
      const op = it.Put || it.ConditionCheck;
      return `${op.TableName}|${JSON.stringify(op.Key ?? (op.TableName === "cfg" ? { route: op.Item.route } : { sk: op.Item.sk }))}`;
    });
    assert.equal(new Set(keys).size, keys.length, "no two operations on one item");
    assert.equal(items.length, 5, "settings put, audit put, three other-route checks");
    for (const it of items) {
      const op = it.Put || it.ConditionCheck;
      const expr = String(op.ConditionExpression || "");
      for (const name of Object.keys(op.ExpressionAttributeNames || {})) assert.ok(expr.includes(name), `${name} used in "${expr}"`);
      for (const value of Object.keys(op.ExpressionAttributeValues || {})) assert.ok(expr.includes(value), `${value} used in "${expr}"`);
      for (const token of expr.match(/[#:][a-z]+/g) || []) {
        assert.ok(token in (token.startsWith("#") ? op.ExpressionAttributeNames : op.ExpressionAttributeValues), `${token} defined`);
      }
    }
  }

  /* ===== 17. A save fails if another route changed after the cross-route check ===== */
  const guestVersion = table.get("guestChat")?.version ?? 0;
  beforeSave = () => {
    table.set("vision", { endpoints: JSON.stringify(seed.vision), version: (table.get("vision")?.version ?? 0) + 1 });
  };
  await assert.rejects(
    () => admin.handler(adminEvent("adminSaveModelRoute", { route: "guestChat", endpoints: JSON.stringify(seed.guestChat), expectedVersion: guestVersion })),
    /Someone else changed this route/,
  );

  /* ===== A2-1. Saving checks every URL's A and AAAA records ===== */
  const routeReads: Array<{ route: string; consistent?: boolean }> = [];
  let ssmReadError: Error | null = null;
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route, options) => {
      routeReads.push({ route, consistent: options?.consistent });
      if (tableReadError) throw tableReadError;
      return table.get(route) ?? null;
    },
    getSecrets: async (names) => {
      if (ssmReadError) throw ssmReadError;
      return Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value]));
    },
  });
  // A URL already in use is re-resolved on every save: Lumo turning private is refused.
  dnsRecords["lumo-api.proton.me"] = { v4: ["10.9.9.9"] };
  const signedInNow = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting"))).routes.find((r: any) => r.route === "signedInChat");
  await assert.rejects(
    () => admin.handler(adminEvent("adminSaveModelRoute", { route: "signedInChat", endpoints: JSON.stringify(signedInNow.endpoints), expectedVersion: signedInNow.version })),
    /lumo-api\.proton\.me: .*private, local or reserved/,
    "an existing URL that now resolves privately is refused on save",
  );
  dnsRecords["lumo-api.proton.me"] = { v4: ["185.70.42.37"] };
  const routingNow = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting")));
  const visionNow = routingNow.routes.find((r: any) => r.route === "vision");
  let visionVersion = visionNow.version;
  const gemini = visionNow.endpoints.find((e: any) => e.id === "gemini");
  const custom = (id: string, url: string) => ({ id, name: id, type: "openai-compatible", baseUrl: url, modelId: "test/model", timeoutMs: 5000, enabled: true });
  const saveVision = (endpoints: any[]) =>
    admin.handler(adminEvent("adminSaveModelRoute", { route: "vision", endpoints: JSON.stringify(endpoints), expectedVersion: visionVersion }));
  for (const [host, why] of [
    ["internal.example.org", /private, local or reserved/],
    ["sneaky6.example.org", /private, local or reserved/],
    ["nowhere.example.org", /look up|no A or AAAA/],
  ] as const) {
    await assert.rejects(() => saveVision([custom("onprem", `https://${host}/v1/chat/completions`), { ...gemini, timeoutMs: 20000 }]), why, `save refused: ${host}`);
  }
  const savedOpenRouter = JSON.parse(await saveVision([custom("openrouter", "https://openrouter.ai/api/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]));
  visionVersion = savedOpenRouter.version;
  assert.equal(savedOpenRouter.endpoints[0].baseUrl, "https://openrouter.ai/api/v1/chat/completions", "a public URL saves");

  /* ===== A2-2. A key stays with the URL it was set for ===== */
  await admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "openrouter", kind: "api-key", value: SECRET }));
  const orParam = `${process.env.MODEL_ENDPOINT_SECRET_PREFIX}/openrouter/api-key`;
  assert.equal(JSON.parse(ssm.get(orParam)!.description).url, "https://openrouter.ai/api/v1/chat/completions", "key records its URL");
  assert.deepEqual(JSON.parse(ssm.get(orParam)!.value), { v: 1, url: "https://openrouter.ai/api/v1/chat/completions", value: SECRET }, "key and URL stored together");
  await assert.rejects(
    () => saveVision([custom("openrouter", "https://llm.example.org/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]),
    /has keys set for a different URL/,
    "a keyed endpoint can't move to a new URL",
  );
  // Removed and re-added with the same URL: allowed, the key still matches.
  visionVersion = JSON.parse(await saveVision([{ ...gemini, timeoutMs: 20000 }])).version;
  visionVersion = JSON.parse(await saveVision([custom("openrouter", "https://openrouter.ai/api/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }])).version;
  // Removed, then re-added under the same id with another URL: refused.
  visionVersion = JSON.parse(await saveVision([{ ...gemini, timeoutMs: 20000 }])).version;
  await assert.rejects(
    () => saveVision([custom("openrouter", "https://llm.example.org/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]),
    /has keys set for a different URL/,
  );
  visionVersion = JSON.parse(await saveVision([custom("openrouter", "https://openrouter.ai/api/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }])).version;

  /* ===== A2-3. The test button ===== */
  const testEvent = (endpointId: string, claimsOverride?: Record<string, unknown>) => ({
    ...adminEvent("adminTestModelEndpoint", { route: "vision", endpointId }, claimsOverride),
  });
  const runTest = async (endpointId: string) => JSON.parse(await chatHandler(testEvent(endpointId)));
  fetchCalls.length = 0;
  fetchImpl = async () => json(200, { choices: [{ message: { content: "O" } }] });
  let tested = await runTest("openrouter");
  assert.deepEqual([tested.statusClass, tested.errorType], ["2xx", "ok"]);
  assert.equal(fetchCalls.at(-1)!.body.max_tokens, 1, "one small request");
  assert.equal(fetchCalls.at(-1)!.headers.authorization, `Bearer ${SECRET}`, "uses the stored key");
  assert.deepEqual(Object.keys(tested).sort(), ["errorType", "statusClass"], "returns only a status class and an error type");
  assert.ok(routeReads.at(-1)!.consistent, "the test reads settings with a consistent read");

  fetchImpl = async () => json(401, { error: { message: `bad key ${SECRET}`, echo: "Authorization: Bearer x" } });
  tested = await runTest("openrouter");
  assert.deepEqual([tested.statusClass, tested.errorType], ["4xx", "http_error"]);
  assert.ok(!JSON.stringify(tested).includes(SECRET.slice(0, 8)), "the body is never returned");

  fetchImpl = async () => new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } });
  tested = await runTest("openrouter");
  assert.equal(tested.errorType, "redirect", "a redirect is a failure");
  assert.equal(fetchCalls.filter((c) => c.url.includes("169.254")).length, 0, "the redirect is not followed");

  fetchImpl = async () => new Response("x".repeat(70 * 1024), { status: 200 });
  tested = await runTest("openrouter");
  assert.equal(tested.errorType, "response_too_large");

  assert.equal((await runTest("gemini")).errorType, "not_applicable", "Vertex/Gemini aren't fetched by URL");
  assert.equal((await runTest("nope")).errorType, "not_on_route");
  await admin.handler(adminEvent("adminClearEndpointSecret", { endpointId: "openrouter", kind: "api-key" }));
  fetchCalls.length = 0;
  assert.equal((await runTest("openrouter")).errorType, "missing_key");
  assert.equal(fetchCalls.length, 0, "no request without a key");
  await assert.rejects(() => chatHandler(testEvent("openrouter", nonAdminClaims)), /Unauthorized/, "non-admin refused");
  await assert.rejects(() => chatHandler(testEvent("openrouter", adminWithoutClaim)), /Unauthorized/, "admin without the claim refused");
  await assert.rejects(() => chatHandler({ ...testEvent("openrouter"), identity: guestIdentity }), /Unauthorized/, "guest refused");
  assert.ok(!logLines.join("\n").includes(SECRET.slice(0, 8)), "no log line has the key");

  /* ===== A2-4. A key is sent only to the URL it was set for, on every call ===== */
  await admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "openrouter", kind: "api-key", value: SECRET }));
  fetchImpl = async () => json(200, { choices: [{ message: { content: "OpenRouter reply" } }] });
  // Warm both caches with the right URL.
  const imageEvent = { info: { fieldName: "geminiVision" }, identity: guestIdentity, arguments: { imageBase64: "aGVsbG8=", mimeType: "image/png", prompt: "What is this?" } };
  clock += 61_000;
  await chatHandler(imageEvent);
  // The route moves to another URL behind the admin's save check (a race, or
  // a row written another way), while the key stays cached for URL A.
  table.set("vision", {
    endpoints: JSON.stringify([custom("openrouter", "https://llm.example.org/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]),
    version: (table.get("vision")?.version ?? 0) + 1,
  });
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route) => table.get(route) ?? null,
    getSecrets: async (names) => Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value])),
  });
  fetchCalls.length = 0;
  const moved = JSON.parse(await chatHandler(imageEvent));
  assert.equal(fetchCalls.filter((c) => c.url.includes("llm.example.org")).length, 0, "no request with the key to the new URL");
  assert.match(String(moved.fallbackReason), /openrouter_not_configured/);
  assert.ok(logLines.some((l) => l.startsWith("Model endpoint not configured; skipping") && l.includes('"endpointId":"openrouter"') && l.includes('"keyBoundToAnotherUrl":true')), "a key bound to another URL counts as absent");
  assert.equal((await runTest("openrouter")).errorType, "key_url_mismatch");
  // Cache-level check: a cached envelope for URL A is not used for URL B.
  const cachedA = await router.resolveEndpointSecrets(custom("openrouter", "https://openrouter.ai/api/v1/chat/completions") as any);
  assert.equal(cachedA.apiKey, SECRET);
  const cachedB = await router.resolveEndpointSecrets(custom("openrouter", "https://llm.example.org/v1/chat/completions") as any);
  assert.deepEqual([cachedB.apiKey, cachedB.bindingMismatch], ["", true]);
  // A plain value (written before A2) is never sent.
  ssm.set(orParam, { value: SECRET, description: "{}" });
  const plain = await router.resolveEndpointSecrets(custom("openrouter", "https://openrouter.ai/api/v1/chat/completions") as any, { fresh: true });
  assert.deepEqual([plain.apiKey, plain.bindingMismatch], ["", true]);
  // The legacy Amplify secret goes only to the seeded Lumo URL.
  const legacyElsewhere = await router.resolveEndpointSecrets({ ...custom("lumo", "https://llm.example.org/v1/chat/completions"), legacySecret: "LUMO_API_KEY" } as any);
  assert.equal(legacyElsewhere.apiKey, "");
  const legacyHome = await router.resolveEndpointSecrets({ ...custom("lumo", LUMO_URL), legacySecret: "LUMO_API_KEY" } as any);
  assert.equal(legacyHome.apiKey, "legacy-lumo-key-0000");
  ssm.delete(orParam);

  /* ===== A2-4b. A test after a key rotation leaves chat on the new key ===== */
  table.set("vision", {
    endpoints: JSON.stringify([custom("openrouter", "https://openrouter.ai/api/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]),
    version: (table.get("vision")?.version ?? 0) + 1,
  });
  await admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "openrouter", kind: "api-key", value: SECRET }));
  clock += 61_000;
  fetchCalls.length = 0;
  await chatHandler(imageEvent); // warms both caches with the old key
  assert.equal(fetchCalls.at(-1)!.headers.authorization, `Bearer ${SECRET}`);
  const ROTATED = "rotated-fake-test-key-not-real-0123456789-ABCD";
  await admin.handler(adminEvent("adminSetEndpointSecret", { endpointId: "openrouter", kind: "api-key", value: ROTATED }));
  fetchCalls.length = 0;
  assert.equal((await runTest("openrouter")).errorType, "ok");
  assert.equal(fetchCalls.at(-1)!.headers.authorization, `Bearer ${ROTATED}`, "the test sends the new key");
  await chatHandler(imageEvent); // inside the same minute: no cache reset
  assert.equal(fetchCalls.at(-1)!.headers.authorization, `Bearer ${ROTATED}`, "chat after the test sends the new key, not the old one");
  await admin.handler(adminEvent("adminClearEndpointSecret", { endpointId: "openrouter", kind: "api-key" }));

  /* ===== A2-5. The test button reports read errors instead of guessing ===== */
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route) => {
      if (tableReadError) throw tableReadError;
      return table.get(route) ?? null;
    },
    getSecrets: async (names) => {
      if (ssmReadError) throw ssmReadError;
      return Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!.value]));
    },
  });
  tableReadError = new Error("ProvisionedThroughputExceededException");
  assert.equal((await runTest("openrouter")).errorType, "settings_read_error", "no silent fallback to the seed");
  tableReadError = null;
  table.set("vision", { endpoints: "not json", version: (table.get("vision")?.version ?? 0) + 1 });
  assert.equal((await runTest("openrouter")).errorType, "settings_invalid");
  table.set("vision", {
    endpoints: JSON.stringify([custom("openrouter", "https://openrouter.ai/api/v1/chat/completions"), { ...gemini, timeoutMs: 20000 }]),
    version: (table.get("vision")?.version ?? 0) + 1,
  });
  ssmReadError = new Error("ThrottlingException");
  assert.equal((await runTest("openrouter")).errorType, "key_read_error", "an SSM failure is not reported as a missing key");
  ssmReadError = null;

  console.info = console.log;
  process.stdout.write("model routing checks passed\n");
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
