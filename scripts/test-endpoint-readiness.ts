/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
/**
 * Story A3 checks: the readiness step skips an endpoint whose settings aren't
 * set, logs one names-only warning, and never calls it. Also covers RAG's own
 * check, the retired-model replacement and the number of SSM reads.
 *
 * Runs without AWS or Google: DynamoDB, SSM, Vertex AI and fetch are faked.
 * Run with: npx tsx scripts/test-endpoint-readiness.ts
 */
import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { modelRoutingSeedEnvironment } from "../amplify/function/shared/seedEnvironment.ts";
import { installFetchTransport } from "./helpers/fetch-transport.ts";
import { applyTestGoogleEnvironment } from "./helpers/test-google-env.ts";

applyTestGoogleEnvironment();

for (const [key, value] of Object.entries(modelRoutingSeedEnvironment)) process.env[key] = value;
process.env.RAG_ENABLED = "false";
process.env.MODEL_ROUTING_TABLE_NAME = "test-model-routing";
process.env.MODEL_ENDPOINT_SECRET_PREFIX = "/barizta/model-endpoints/test";
process.env.USER_POOL_ID = "us-east-1_TestPool";
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;
delete process.env.LUMO_API_KEY;

/* Values that must never reach a log line. */
const VALUES = {
  GCP_PROJECT_ID: "value-project-id-7f3a",
  GCP_PROJECT_NUMBER: "99887766554433",
  WORKLOAD_POOL_ID: "value-pool-9c1d",
  WORKLOAD_PROVIDER_ID: "value-provider-2b8e",
  SERVICE_ACCOUNT_EMAIL: "value-sa@value-project-id-7f3a.iam.gserviceaccount.com",
  VERTEX_OPENAI_LOCATION: "value-location-openai",
  RAG_LOCATION: "value-rag-location",
  RAG_CORPUS: "projects/value-project-id-7f3a/locations/value-rag-location/ragCorpora/123",
};
const KEY = "fake-readiness-key-not-real-0123456789-QRST";

const logLines: string[] = [];
/** Every line of the whole run, never cleared: checked for values at the end. */
const allLogLines: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    logLines.push(line);
    allLogLines.push(line);
    if (process.env.TEST_VERBOSE) original(...args);
  };
}

/* Nothing may reach Google or an endpoint in the all-skipped checks. */
let googleCalls = 0;
GoogleAuth.prototype.getClient = (async () => {
  googleCalls += 1;
  throw new Error("Google must not be called");
}) as any;
const fetched: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetched.push(String(input));
  return new Response(JSON.stringify({ choices: [{ message: { content: "Custom reply" } }] }), { status: 200 });
}) as typeof fetch;
installFetchTransport();

function google(overrides: Record<string, unknown> = {}) {
  return {
    ...VALUES,
    GEMINI_CHAT_FALLBACK_LOCATIONS: ["global"],
    GEMINI_VISION_FALLBACK_LOCATIONS: ["global"],
    ...overrides,
  } as any;
}
const gemma = { id: "gemma4", name: "Gemma 4", type: "vertex-openai", modelId: "google/gemma-4-26b-a4b-it-maas", timeoutMs: 10000, enabled: true } as any;
const gemini = { id: "gemini", name: "Gemini", type: "vertex-gemini", modelId: "gemini-3.5-flash-lite", timeoutMs: 10000, enabled: true } as any;
const custom = (id: string, baseUrl: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, type: "openai-compatible", baseUrl, modelId: "some-model", timeoutMs: 5000, enabled: true, ...extra }) as any;

async function main() {
  const routing = await import("../amplify/function/shared/modelRouting.ts");
  const router = await import("../amplify/function/gemini-api/modelRouter.ts");

  let clock = 5_000_000;
  let ssmReads = 0;
  const ssm = new Map<string, string>();
  const routes = new Map<string, string>();
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route) => (routes.has(route) ? { endpoints: routes.get(route), version: 1 } : null),
    getSecrets: async (names) => {
      ssmReads += 1;
      return Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!]));
    },
  });

  /* ===== 1. Vertex endpoints: every missing setting, by name ===== */
  const identity = ["GCP_PROJECT_ID", "GCP_PROJECT_NUMBER", "WORKLOAD_POOL_ID", "WORKLOAD_PROVIDER_ID", "SERVICE_ACCOUNT_EMAIL"];
  for (const route of ["signedInChat", "guestChat", "vision", "extraction"] as const) {
    assert.deepEqual(await router.prepareEndpoint(route, gemma, google()), { ready: true });
    assert.deepEqual(await router.prepareEndpoint(route, gemini, google()), { ready: true });
    for (const name of identity) {
      for (const unset of ["", "   ", "<value will be resolved during runtime>"]) {
        for (const endpoint of [gemma, gemini]) {
          const r: any = await router.prepareEndpoint(route, endpoint, google({ [name]: unset }));
          assert.equal(r.ready, false, `${route} ${endpoint.id} without ${name}`);
          assert.deepEqual(r.missing, [name]);
        }
      }
    }
    for (const endpoint of [gemma, gemini]) {
      const r: any = await router.prepareEndpoint(route, { ...endpoint, modelId: " " }, google());
      assert.deepEqual(r.missing, ["modelId"]);
    }
    const noOpenAiLocation: any = await router.prepareEndpoint(route, gemma, google({ VERTEX_OPENAI_LOCATION: "" }));
    assert.deepEqual(noOpenAiLocation.missing, ["VERTEX_OPENAI_LOCATION"]);
    assert.equal((await router.prepareEndpoint(route, gemini, google({ VERTEX_OPENAI_LOCATION: "" }))).ready, true, "Gemini doesn't need the OpenAI location");
  }
  // Each route checks the Gemini locations it uses; extraction uses the chat list.
  for (const route of ["signedInChat", "guestChat", "extraction"] as const) {
    const r: any = await router.prepareEndpoint(route, gemini, google({ GEMINI_CHAT_FALLBACK_LOCATIONS: [] }));
    assert.deepEqual(r.missing, ["GEMINI_CHAT_FALLBACK_LOCATIONS"]);
    assert.equal((await router.prepareEndpoint(route, gemini, google({ GEMINI_VISION_FALLBACK_LOCATIONS: [] }))).ready, true);
  }
  const visionNoLocations: any = await router.prepareEndpoint("vision", gemini, google({ GEMINI_VISION_FALLBACK_LOCATIONS: ["", " "] }));
  assert.deepEqual(visionNoLocations.missing, ["GEMINI_VISION_FALLBACK_LOCATIONS"]);
  assert.equal((await router.prepareEndpoint("vision", gemini, google({ GEMINI_CHAT_FALLBACK_LOCATIONS: [] }))).ready, true);
  assert.equal((await router.prepareEndpoint("vision", gemma, google({ GEMINI_VISION_FALLBACK_LOCATIONS: [] }))).ready, true, "Gemma doesn't need the Gemini locations");
  assert.equal(ssmReads, 0, "Vertex readiness reads no SSM");

  /* ===== 2. openai-compatible: model, URL, keys and bindings ===== */
  const prefix = process.env.MODEL_ENDPOINT_SECRET_PREFIX!;
  const url = "https://llm.example.org/v1/chat/completions";
  const name = (id: string, kind: string) => routing.secretParameterName(prefix, id, kind as any);
  let r: any = await router.prepareEndpoint("vision", custom("c1", url, { modelId: "" }), google());
  assert.deepEqual(r.missing, ["modelId"]);
  r = await router.prepareEndpoint("vision", custom("c1", "", {}), google());
  assert.deepEqual(r.missing, ["baseUrl"]);
  assert.equal(ssmReads, 0, "no SSM read when the model or URL is missing");

  r = await router.prepareEndpoint("vision", custom("c1", url), google());
  assert.deepEqual(r.missing, ["api-key"]);
  assert.equal(r.keyBoundToAnotherUrl, undefined);

  ssm.set(name("c2", "api-key"), KEY); // a plain value from before A2: unbound
  r = await router.prepareEndpoint("vision", custom("c2", url), google());
  assert.deepEqual(r.missing, ["api-key"]);
  assert.equal(r.keyBoundToAnotherUrl, true, "an unbound key counts as absent");

  ssm.set(name("c3", "api-key"), routing.wrapBoundSecret("https://other.example.org/v1/chat/completions", KEY));
  r = await router.prepareEndpoint("vision", custom("c3", url), google());
  assert.deepEqual(r.missing, ["api-key"]);
  assert.equal(r.keyBoundToAnotherUrl, true, "a key bound to another URL counts as absent");

  ssm.set(name("c4", "api-key"), routing.wrapBoundSecret(url, KEY));
  r = await router.prepareEndpoint("vision", custom("c4", url), google());
  assert.equal(r.ready, true);
  assert.equal(r.secrets.apiKey, KEY);

  ssm.set(name("c5", "api-key"), routing.wrapBoundSecret(url, KEY));
  ssm.set(name("c5", "cf-access-client-id"), routing.wrapBoundSecret(url, "cf-id-value"));
  r = await router.prepareEndpoint("vision", custom("c5", url, { useCloudflareAccess: true }), google());
  assert.deepEqual(r.missing, ["cf-access-client-secret"], "both Cloudflare Access values are needed");
  ssm.set(name("c5", "cf-access-client-secret"), routing.wrapBoundSecret(url, "cf-secret-value"));
  clock += 61_000; // past the key cache
  r = await router.prepareEndpoint("vision", custom("c5", url, { useCloudflareAccess: true }), google());
  assert.equal(r.ready, true);

  // The legacy Lumo key counts, but only at its exact seeded URL.
  const { setLumoSsmSecretReaderForTests } = await import("../amplify/function/gemini-api/lumoApiKey.ts");
  setLumoSsmSecretReaderForTests(null);
  process.env.LUMO_API_KEY = "legacy-lumo-key-0000";
  const lumo = routing.buildSeedRoutes(process.env).signedInChat[0];
  r = await router.prepareEndpoint("signedInChat", lumo, google());
  assert.equal(r.ready, true, "legacy key at the seeded Lumo URL");
  r = await router.prepareEndpoint("signedInChat", { ...lumo, baseUrl: url }, google());
  assert.deepEqual(r.missing, ["api-key"], "the legacy key never follows Lumo to another URL");
  process.env.LUMO_API_KEY = "<value will be resolved during runtime>";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  r = await router.prepareEndpoint("signedInChat", lumo, google());
  assert.deepEqual(r.missing, ["api-key"], "an unresolved placeholder is not a key");
  delete process.env.LUMO_API_KEY;

  /* ===== 3. runRoute: skip, carry time forward, one log line, keys read once ===== */
  clock += 61_000;
  ssmReads = 0;
  logLines.length = 0;
  const attempted: string[] = [];
  const budgets: number[] = [];
  const endpoints = [custom("nokey", url, { timeoutMs: 8000 }), gemma, custom("c4", url, { timeoutMs: 5000 })];
  const outcome: any = await router.runRoute(
    "guestChat",
    endpoints,
    async (endpoint, context) => {
      attempted.push(endpoint.id);
      budgets.push(context.remainingMs());
      if (endpoint.id === "c4") {
        const result: any = await router.callOpenAICompatibleEndpoint(endpoint, { model: endpoint.modelId, messages: [] }, context.remainingMs(), context.secrets);
        return result?.choices?.[0]?.message?.content ?? null;
      }
      return null;
    },
    { prepare: (endpoint) => router.prepareEndpoint("guestChat", endpoint, google({ GCP_PROJECT_ID: "" })) },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.result, "Custom reply");
  assert.deepEqual(attempted, ["c4"], "skipped endpoints are never called");
  assert.equal(outcome.fallbackReason, "nokey_not_configured;gemma4_not_configured");
  assert.ok(budgets[0] > 22_000, `skipped endpoints' time carries forward, got ${budgets[0]}`);
  assert.equal(ssmReads, 2, "one SSM read per openai-compatible endpoint, none again for the call");
  const skips = logLines.filter((l) => l.startsWith("Model endpoint not configured; skipping"));
  assert.equal(skips.length, 2, "one log line per skip");
  assert.match(skips[0], /"route":"guestChat","endpointId":"nokey","endpointType":"openai-compatible","missing":\["api-key"\]/);
  assert.match(skips[1], /"route":"guestChat","endpointId":"gemma4","endpointType":"vertex-openai","missing":\["GCP_PROJECT_ID"\]/);

  // A second request inside the cache window reads SSM no more.
  ssmReads = 0;
  await router.runRoute("guestChat", endpoints, async () => "x", { prepare: (e) => router.prepareEndpoint("guestChat", e, google()) });
  assert.equal(ssmReads, 0, "cached keys are reused");

  // All skipped: a failure with every reason, and nothing called.
  attempted.length = 0;
  const none: any = await router.runRoute("vision", [custom("nokey", url), gemini], async (e) => {
    attempted.push(e.id);
    return "x";
  }, { prepare: (e) => router.prepareEndpoint("vision", e, google({ GEMINI_VISION_FALLBACK_LOCATIONS: [] })) });
  assert.equal(none.ok, false);
  assert.deepEqual(none.reasons, ["nokey_not_configured", "gemini_not_configured"]);
  assert.deepEqual(attempted, []);

  // The readiness step shares the endpoint's deadline: a hung step times out.
  const realNow = Date.now;
  router.setModelRouterDepsForTests({ getRouteItem: async () => null, getSecrets: async () => ({}) });
  const started = realNow();
  const hung: any = await router.runRoute(
    "guestChat",
    [{ ...gemma, timeoutMs: 1000 }, { ...gemini, timeoutMs: 1000 }],
    async () => "answer",
    { prepare: (e) => (e.id === "gemma4" ? new Promise(() => {}) : Promise.resolve({ ready: true as const })) },
  );
  assert.equal(hung.ok, true);
  assert.equal(hung.fallbackReason, "gemma4_timeout");
  assert.ok(realNow() - started < 2500, "the hung step stopped at its deadline");
  router.setModelRouterDepsForTests({
    now: () => clock,
    getRouteItem: async (_t, route) => (routes.has(route) ? { endpoints: routes.get(route), version: 1 } : null),
    getSecrets: async (names) => {
      ssmReads += 1;
      return Object.fromEntries(names.filter((n) => ssm.has(n)).map((n) => [n, ssm.get(n)!]));
    },
  });

  /* ===== 4. RAG: each setting checked before signing in ===== */
  assert.deepEqual(router.missingRagSettings(google()), []);
  for (const setting of [...identity, "RAG_CORPUS", "RAG_LOCATION"]) {
    assert.deepEqual(router.missingRagSettings(google({ [setting]: "" })), [setting], `RAG without ${setting}`);
  }
  assert.deepEqual(router.missingRagSettings(google({ VERTEX_OPENAI_LOCATION: "", GEMINI_CHAT_FALLBACK_LOCATIONS: [] })), [], "RAG doesn't need model locations");

  /* ===== 5. Retired model IDs are replaced in seeds, overrides and saved routes ===== */
  assert.equal(routing.replaceRetiredModel("gemini-2.5-flash-lite"), "gemini-3.5-flash-lite");
  assert.equal(routing.replaceRetiredModel("gemini-3.8-flash"), "gemini-3.8-flash", "other models are left alone");
  const retiredEnv = { ...modelRoutingSeedEnvironment, GEMINI_FALLBACK_MODEL: "gemini-2.5-flash-lite", GEMINI_CHAT_FALLBACK_MODELS: "gemini-2.5-flash-lite", GEMINI_VISION_FALLBACK_MODEL: "gemini-2.5-flash-lite" };
  const seeded = routing.buildSeedRoutes(retiredEnv);
  for (const route of ["signedInChat", "guestChat", "vision", "extraction"] as const) {
    assert.equal(seeded[route].find((e) => e.id === "gemini")!.modelId, "gemini-3.5-flash-lite", `${route} seed`);
  }
  assert.equal(routing.buildSeedRoutes({ ...retiredEnv, GEMINI_FALLBACK_MODEL: "gemini-3.8-flash", GEMINI_CHAT_FALLBACK_MODELS: "", GEMINI_VISION_FALLBACK_MODEL: "" }).extraction[0].modelId, "gemini-3.8-flash");
  const saved = routing.validateRouteEndpoints("guestChat", [
    { ...gemma },
    { ...gemini, modelId: "gemini-2.5-flash-lite", timeoutMs: 9000 },
  ], {});
  assert.equal(saved.ok, true);
  assert.equal(saved.endpoints[1].modelId, "gemini-3.5-flash-lite");
  assert.deepEqual(saved.replacedRetiredModels, ["gemini"]);
  const third = routing.validateRouteEndpoints("guestChat", [custom("c4", url, { modelId: "gemini-2.5-flash-lite" })], {});
  assert.equal(third.endpoints[0].modelId, "gemini-2.5-flash-lite", "a third-party endpoint's model name is its own");
  routes.set("guestChat", JSON.stringify([{ ...gemini, modelId: "gemini-2.5-flash-lite", timeoutMs: 20000 }]));
  logLines.length = 0;
  const loaded = await router.loadRouteConfig("guestChat");
  assert.equal(loaded.source, "table");
  assert.equal(loaded.endpoints[0].modelId, "gemini-3.5-flash-lite", "a saved route's retired model is replaced at load");
  assert.ok(logLines.some((l) => l.startsWith("Saved route uses a retired model; using its replacement") && l.includes('"endpointIds":["gemini"]')));
  routes.clear();
  clock += 61_000;

  /* ===== 6. Handlers: all skipped fails as before; nothing reaches Google ===== */
  const onlyUnready = JSON.stringify([custom("nokey", url, { timeoutMs: 20000 })]);
  for (const route of ["signedInChat", "guestChat", "vision", "extraction"]) routes.set(route, onlyUnready);
  const { handler } = await import("../amplify/function/gemini-api/handler.ts");
  const guest = { accountId: "123456789012", cognitoIdentityPoolId: "us-east-1:pool", cognitoIdentityId: "us-east-1:guest", cognitoIdentityAuthType: "unauthenticated" };
  const signedIn = { sub: "user-sub", issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TestPool", claims: { sub: "user-sub" } };
  const chat = (identity: unknown) => ({ info: { fieldName: "gemmaChat" }, identity, arguments: { messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })], systemPrompt: "x", deviceId: "d" } });
  fetched.length = 0;
  logLines.length = 0;
  await assert.rejects(() => handler(chat(guest)), /All chat model endpoints failed: nokey_not_configured$/);
  await assert.rejects(() => handler(chat(signedIn)), /All chat model endpoints failed: nokey_not_configured$/);
  const vision = JSON.parse(await handler({ info: { fieldName: "geminiVision" }, identity: guest, arguments: { imageBase64: "aGVsbG8=", prompt: "What is this?" } }));
  assert.equal(vision.analysis, "Could not analyze image", "vision still returns its result that doesn't throw");
  assert.equal(vision.fallbackReason, "nokey_not_configured");
  await assert.rejects(
    () => handler({ info: { fieldName: "extractJournalFields" }, identity: guest, arguments: { messages: [JSON.stringify({ role: "user", content: "Test coffee" })] } }),
    /All extraction model endpoints failed: nokey_not_configured$/,
  );
  assert.equal(fetched.length, 0, "no endpoint was called");
  assert.equal(googleCalls, 0, "Google was never signed in to");
  assert.equal(logLines.filter((l) => l.startsWith("Model endpoint not configured; skipping")).length, 4, "one skip line per request");

  /* ===== 7. No setting value, URL or key in any log line ===== */
  const everything = allLogLines.join("\n");
  assert.ok(allLogLines.some((l) => l.includes('"endpointId":"nokey","endpointType":"openai-compatible"')), "the whole run's lines are checked, including section 3");
  for (const value of [...Object.values(VALUES), KEY, "cf-id-value", "cf-secret-value", "legacy-lumo-key-0000", url]) {
    assert.ok(!everything.includes(value), `a log line holds a value: ${value.slice(0, 12)}...`);
  }

  process.stdout.write("endpoint readiness checks passed\n");
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
