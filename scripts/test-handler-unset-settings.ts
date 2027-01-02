/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
/**
 * Story A3, after the handler's built-in Google values were removed: with a
 * setting unset, the chat Lambda skips what needs it, says so once with the
 * setting's name only, and still answers. Mirrors the story's dev check
 * (VERTEX_OPENAI_LOCATION unset) and the RAG skip (RAG_CORPUS unset).
 *
 * Runs without AWS or Google. Run with: npx tsx scripts/test-handler-unset-settings.ts
 */
import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { modelRoutingSeedEnvironment } from "../amplify/function/shared/seedEnvironment.ts";
import { applyTestGoogleEnvironment, testGoogleEnvironment } from "./helpers/test-google-env.ts";

for (const [key, value] of Object.entries(modelRoutingSeedEnvironment)) process.env[key] = value;
applyTestGoogleEnvironment();
delete process.env.VERTEX_OPENAI_LOCATION;
delete process.env.RAG_CORPUS;
process.env.RAG_ENABLED = "true";
delete process.env.MODEL_ROUTING_TABLE_NAME; // seeded routes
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

const googleUrls: string[] = [];
GoogleAuth.prototype.getClient = (async () => ({
  async request({ url }: { url: string }) {
    googleUrls.push(url);
    if (url.includes(":generateContent")) {
      return { data: { candidates: [{ content: { parts: [{ text: "Gemini reply" }] } }], usageMetadata: { totalTokenCount: 3 } } };
    }
    throw new Error(`unexpected Google URL ${url}`);
  },
})) as any;

async function main() {
  const { handler } = await import("../amplify/function/gemini-api/handler.ts");
  const guest = { accountId: "123456789012", cognitoIdentityPoolId: "us-east-1:pool", cognitoIdentityId: "us-east-1:guest", cognitoIdentityAuthType: "unauthenticated" };
  const result = JSON.parse(await handler({
    info: { fieldName: "gemmaChat" },
    identity: guest,
    arguments: { messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })], systemPrompt: "x", deviceId: "d" },
  }));

  assert.equal(result.providerUsed, "gemini", "Gemini answers");
  assert.equal(result.response, "Gemini reply");
  assert.equal(result.fallbackReason, "gemma4_not_configured");
  assert.ok(!googleUrls.some((u) => u.includes("/endpoints/openapi/chat/completions")), "Gemma was never called");
  assert.ok(!googleUrls.some((u) => u.includes(":retrieveContexts")), "RAG was never called");

  const skips = logLines.filter((l) => l.startsWith("Model endpoint not configured; skipping"));
  assert.equal(skips.length, 1, "one skip line");
  assert.match(skips[0], /"route":"guestChat","endpointId":"gemma4","endpointType":"vertex-openai","missing":\["VERTEX_OPENAI_LOCATION"\]/);
  const ragSkips = logLines.filter((l) => l.startsWith("RAG not configured; skipping"));
  assert.equal(ragSkips.length, 1, "one RAG skip line");
  assert.match(ragSkips[0], /"route":"guestChat","missing":\["RAG_CORPUS"\]/);

  const all = logLines.join("\n");
  for (const value of Object.values(testGoogleEnvironment)) {
    if (value === "global" || value === "us-south1") continue; // also in ordinary model logs
    assert.ok(!all.includes(value), `a log line holds a setting value: ${value.slice(0, 12)}...`);
  }

  process.stdout.write("handler unset-settings checks passed\n");
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
