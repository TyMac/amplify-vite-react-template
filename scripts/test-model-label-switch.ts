/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
/**
 * Story A5 checks: the "show the model name in chat" switch. Admin-only
 * access, its own settings item and audit entry, the version check, the chat
 * Lambda's cached read with its default, the flag on chat and image
 * responses for every caller, and the apps' draw rule.
 *
 * Runs without AWS: DynamoDB, SSM, Vertex AI and fetch are faked.
 * Run with: npx tsx scripts/test-model-label-switch.ts
 */
import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { modelRoutingSeedEnvironment } from "../amplify/function/shared/seedEnvironment.ts";
import { applyTestGoogleEnvironment } from "./helpers/test-google-env.ts";

applyTestGoogleEnvironment();

for (const [key, value] of Object.entries(modelRoutingSeedEnvironment)) process.env[key] = value;
process.env.RAG_ENABLED = "false";
process.env.MODEL_ROUTING_TABLE_NAME = "test-model-routing";
process.env.MODEL_ROUTING_AUDIT_TABLE_NAME = "test-model-routing-audit";
process.env.MODEL_ENDPOINT_SECRET_PREFIX = "/barizta/model-endpoints/test";
process.env.USER_POOL_ID = "us-east-1_TestPool";
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;
delete process.env.LUMO_API_KEY;

const logLines: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    if (process.env.TEST_VERBOSE) original(...args);
  };
}

GoogleAuth.prototype.getClient = (async () => ({
  async request({ url }: { url: string }) {
    if (url.includes("/endpoints/openapi/chat/completions")) {
      return { data: { choices: [{ message: { content: "Gemma reply" } }], usage: { total_tokens: 5 } } };
    }
    return { data: { candidates: [{ content: { parts: [{ text: "Gemini reply" }] } }], usageMetadata: { totalTokenCount: 3 } } };
  },
})) as any;

/* ---------------- in-memory admin store ---------------- */
const routes = new Map<string, any>();
const audit: any[] = [];
let flagItem: any = null;
const store = {
  async getRoutes() {
    return Object.fromEntries([...routes.entries()].map(([k, v]) => [k, { ...v }]));
  },
  async saveRoute(route: string, item: any, expectedVersion: number, entry: any) {
    if ((routes.get(route)?.version ?? 0) !== expectedVersion) {
      const { VersionConflictError } = await import("../amplify/function/model-admin/handler.ts");
      throw new VersionConflictError();
    }
    routes.set(route, { ...item });
    audit.push(entry);
  },
  async getShowModelLabel() {
    return flagItem ? { ...flagItem } : null;
  },
  async saveShowModelLabel(item: any, expectedVersion: number, entry: any) {
    if ((flagItem?.version ?? 0) !== expectedVersion) {
      const { VersionConflictError } = await import("../amplify/function/model-admin/handler.ts");
      throw new VersionConflictError();
    }
    flagItem = { ...item };
    audit.push(entry);
  },
  async appendAudit(entry: any) {
    audit.push(entry);
  },
  async listAudit(limit: number) {
    return { items: [...audit].reverse().slice(0, limit) };
  },
  async putSecret() {},
  async deleteSecret() {},
  async describeSecrets() {
    return [];
  },
};

const POOL_ISS = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TestPool";
function adminEvent(fieldName: string, args: Record<string, unknown> = {}, claims?: Record<string, unknown>) {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "admin-sub",
      issuer: POOL_ISS,
      username: "admin-user",
      claims: claims ?? { sub: "admin-sub", iss: POOL_ISS, email: "admin@example.com", "cognito:groups": ["admin"] },
    },
  };
}
const guestIdentity = {
  accountId: "123456789012",
  cognitoIdentityPoolId: "us-east-1:pool",
  cognitoIdentityId: "us-east-1:guest",
  cognitoIdentityAuthType: "unauthenticated",
  userArn: "arn:aws:sts::123456789012:assumed-role/guest/CognitoIdentityCredentials",
};
const chatArgs = { messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })], systemPrompt: "x", deviceId: "d" };
const visionArgs = { imageBase64: "aGVsbG8=", prompt: "What is this?" };

async function main() {
  const admin = await import("../amplify/function/model-admin/handler.ts");
  const router = await import("../amplify/function/gemini-api/modelRouter.ts");
  const routing = await import("../amplify/function/shared/modelRouting.ts");
  const web = await import("../src/services/gemini.ts").catch(() => null);
  admin.setModelAdminDepsForTests({ store: store as any, now: () => new Date("2027-01-02T16:00:00Z") });

  let clock = 9_000_000;
  let flagReads = 0;
  let flagReadError: Error | null = null;
  const routerDeps = () => ({
    now: () => clock,
    getRouteItem: async () => null,
    getSecrets: async () => ({}),
    getShowModelLabel: async () => {
      flagReads += 1;
      if (flagReadError) throw flagReadError;
      return flagItem ? flagItem.showModelLabel : null;
    },
  });
  router.setModelRouterDepsForTests(routerDeps());

  /* ===== 1. Only admins can read or change the switch ===== */
  const refused: Array<[string, any]> = [
    ["guest", { identity: guestIdentity }],
    ["API-key caller", { identity: null }],
    ["signed-in non-admin", { identity: adminEvent("x", {}, { sub: "u", iss: POOL_ISS, email: "u@example.com", "cognito:groups": ["beta"] }).identity }],
    ["admin token without the group claim", { identity: adminEvent("x", {}, { sub: "admin-sub", iss: POOL_ISS, email: "admin@example.com" }).identity }],
  ];
  for (const [label, caller] of refused) {
    for (const [fieldName, args] of [["adminSetShowModelLabel", { show: false, expectedVersion: 0 }], ["adminGetModelRouting", {}]] as const) {
      await assert.rejects(() => admin.handler({ info: { fieldName }, arguments: args, ...caller }), /Unauthorized/, `${label}: ${fieldName}`);
    }
  }
  assert.equal(flagItem, null, "refused callers wrote nothing");
  assert.equal(audit.length, 0);

  /* ===== 2. Never saved: on, version 0 ===== */
  let got = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting")));
  assert.deepEqual(got.showModelLabel, { value: true, version: 0, saved: false });
  assert.equal(got.routes.length, 4, "the switch is not a fifth route");
  assert.ok(!got.routes.some((r: any) => r.route === routing.SHOW_MODEL_LABEL_KEY));
  assert.ok(!(routing.ROUTES as readonly string[]).includes(routing.SHOW_MODEL_LABEL_KEY));
  assert.equal(routing.isRouteName(routing.SHOW_MODEL_LABEL_KEY), false);

  /* ===== 3. Save: first save uses 0; audited with old and new ===== */
  await assert.rejects(() => admin.handler(adminEvent("adminSetShowModelLabel", { show: "false", expectedVersion: 0 })), /show must be true or false/);
  const saved = JSON.parse(await admin.handler(adminEvent("adminSetShowModelLabel", { show: false, expectedVersion: 0 })));
  assert.equal(saved.value, false);
  assert.equal(saved.version, 1);
  assert.equal(saved.updatedByEmail, "admin@example.com");
  assert.deepEqual(
    { action: audit.at(-1).action, oldValue: audit.at(-1).oldValue, newValue: audit.at(-1).newValue, actorEmail: audit.at(-1).actorEmail },
    { action: "set_show_model_label", oldValue: "true", newValue: "false", actorEmail: "admin@example.com" },
  );
  assert.equal(audit.at(-1).oldOrder, undefined, "the route order fields are not reused");

  // A stale version writes nothing.
  const auditBefore = audit.length;
  await assert.rejects(() => admin.handler(adminEvent("adminSetShowModelLabel", { show: true, expectedVersion: 0 })), /Someone else changed this switch/);
  assert.equal(flagItem.version, 1);
  assert.equal(flagItem.showModelLabel, false);
  assert.equal(audit.length, auditBefore);

  // The audit list shows it without throwing.
  const listed = JSON.parse(await admin.handler(adminEvent("adminListModelRoutingAudit", { limit: 10 })));
  assert.equal(listed.items[0].action, "set_show_model_label");
  assert.equal(listed.items[0].newValue, "false");
  assert.equal(listed.items[0].oldOrder, undefined);

  got = JSON.parse(await admin.handler(adminEvent("adminGetModelRouting")));
  assert.equal(got.showModelLabel.value, false);
  assert.equal(got.showModelLabel.version, 1);
  assert.equal(got.showModelLabel.saved, true);

  /* ===== 4. Route saves and the switch leave each other alone ===== */
  const seed = routing.buildSeedRoutes(process.env);
  await admin.handler(adminEvent("adminSaveModelRoute", { route: "guestChat", endpoints: JSON.stringify(seed.guestChat), expectedVersion: 0 }));
  assert.equal(audit.at(-1).action, "save_route");
  assert.deepEqual(flagItem, { ...flagItem, showModelLabel: false, version: 1 }, "a route save doesn't touch the switch");
  const guestRow = { ...routes.get("guestChat") };
  await admin.handler(adminEvent("adminSetShowModelLabel", { show: true, expectedVersion: 1 }));
  assert.deepEqual(routes.get("guestChat"), guestRow, "a switch save doesn't touch any route");
  assert.equal(flagItem.version, 2);

  // The transaction: the switch item and the audit entry, no route checks.
  const items = admin.buildShowModelLabelTransactItems("cfg", "aud", { showModelLabel: false, version: 3, updatedAt: "t", updatedBy: "s", updatedByEmail: "e" }, 2, audit.at(-1));
  assert.equal(items.length, 2);
  assert.ok(items.every((i: any) => !("ConditionCheck" in i)), "no ConditionCheck of the routes or of this key");
  assert.equal((items[0] as any).Put.Item.route.S, "showModelLabel");
  assert.equal((items[0] as any).Put.Item.endpoints, undefined, "no endpoints attribute");
  assert.equal((items[0] as any).Put.ConditionExpression, "#version = :expected");
  const first = admin.buildShowModelLabelTransactItems("cfg", "aud", { showModelLabel: true, version: 1 }, 0, audit.at(-1));
  assert.equal((first[0] as any).Put.ConditionExpression, "attribute_not_exists(#route) OR #version = :expected");
  // A route save's transaction never checks the switch item.
  const routeItems = admin.buildSaveTransactItems("cfg", "aud", "guestChat", { endpoints: "[]", version: 1 }, 0, audit.at(-1), [
    { route: "signedInChat", version: 0, exists: false },
    { route: "vision", version: 0, exists: false },
    { route: "extraction", version: 0, exists: false },
  ]);
  assert.ok(!JSON.stringify(routeItems).includes('"showModelLabel"'));

  /* ===== 5. Chat Lambda: cached read, default on ===== */
  flagItem = null;
  router.setModelRouterDepsForTests(routerDeps());
  flagReads = 0;
  logLines.length = 0;
  assert.equal(await router.loadShowModelLabel(), true, "missing item: on");
  assert.ok(logLines.some((l) => l.startsWith("Model label switch not saved; using the default")));
  assert.equal(await router.loadShowModelLabel(), true);
  assert.equal(flagReads, 1, "read on a cache refill, not on every request");

  flagItem = { showModelLabel: false, version: 1 };
  assert.equal(await router.loadShowModelLabel(), true, "still cached");
  clock += 61_000;
  assert.equal(await router.loadShowModelLabel(), false, "refreshed after about a minute");
  assert.equal(flagReads, 2);

  flagReadError = Object.assign(new Error("ProvisionedThroughputExceededException"), { name: "ProvisionedThroughputExceededException" });
  clock += 61_000;
  logLines.length = 0;
  assert.equal(await router.loadShowModelLabel(), true, "unreadable: on");
  assert.ok(logLines.some((l) => l.startsWith("Model label switch could not be read; using the default") && !l.includes("false")));
  flagReadError = null;
  clock += 11_000;
  assert.equal(await router.loadShowModelLabel(), false, "an error is cached only briefly");

  /* ===== 6. Every caller's chat and image responses carry the flag ===== */
  const { handler: chatHandler } = await import("../amplify/function/gemini-api/handler.ts");
  const callers: Array<[string, any]> = [
    ["guest", guestIdentity],
    ["API key", null],
    ["signed-in user", { sub: "user-sub", issuer: POOL_ISS, claims: { sub: "user-sub" } }],
  ];
  for (const [label, identity] of callers) {
    const chat = JSON.parse(await chatHandler({ info: { fieldName: "gemmaChat" }, identity, arguments: chatArgs }));
    assert.equal(chat.showModelLabel, false, `${label} chat`);
    assert.ok(chat.modelUsed && chat.providerUsed, `${label}: modelUsed and providerUsed stay`);
    const vision = JSON.parse(await chatHandler({ info: { fieldName: "geminiVision" }, identity, arguments: visionArgs }));
    assert.equal(vision.showModelLabel, false, `${label} vision`);
    assert.ok(vision.modelUsed && vision.providerUsed);
  }
  const extraction = JSON.parse(await chatHandler({ info: { fieldName: "extractJournalFields" }, identity: guestIdentity, arguments: { messages: chatArgs.messages } }));
  assert.equal(extraction.showModelLabel, undefined, "extraction is unchanged");

  /* ===== 7. The web app's rule ===== */
  assert.ok(web, "the web gemini service loads");
  assert.equal(web!.readShowModelLabel({ showModelLabel: false }), false);
  assert.equal(web!.readShowModelLabel({ showModelLabel: true }), true);
  assert.equal(web!.readShowModelLabel({ showModelLabel: "false" }), undefined, "only a boolean counts");
  assert.equal(web!.readShowModelLabel({}), undefined, "an older backend");
  assert.equal(web!.shouldShowModelLabel(false), false, "off hides stored and new labels");
  assert.equal(web!.shouldShowModelLabel(true), true);
  assert.equal(web!.shouldShowModelLabel(undefined), true, "no flag yet: stored labels show");

  process.stdout.write("model label switch checks passed\n");
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
