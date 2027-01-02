/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
/**
 * Story A3: the handler has no built-in Gemini location. With every Gemini
 * location list unset, extraction (Gemini only) skips Gemini as not
 * configured, names the missing list, and never calls Google.
 * Run with: npx tsx scripts/test-handler-unset-locations.ts
 */
import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { modelRoutingSeedEnvironment } from "../amplify/function/shared/seedEnvironment.ts";
import { applyTestGoogleEnvironment } from "./helpers/test-google-env.ts";

for (const [key, value] of Object.entries(modelRoutingSeedEnvironment)) process.env[key] = value;
applyTestGoogleEnvironment();
delete process.env.GEMINI_FALLBACK_LOCATIONS;
delete process.env.GEMINI_CHAT_FALLBACK_LOCATIONS;
delete process.env.GEMINI_VISION_FALLBACK_LOCATIONS;
process.env.RAG_ENABLED = "false";
delete process.env.MODEL_ROUTING_TABLE_NAME;
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;

const logLines: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    if (process.env.TEST_VERBOSE) original(...args);
  };
}
let googleCalls = 0;
GoogleAuth.prototype.getClient = (async () => ({
  async request() {
    googleCalls += 1;
    throw new Error("Google must not be called");
  },
})) as any;

async function main() {
  const { handler } = await import("../amplify/function/gemini-api/handler.ts");
  const guest = { accountId: "123456789012", cognitoIdentityPoolId: "us-east-1:pool", cognitoIdentityId: "us-east-1:guest", cognitoIdentityAuthType: "unauthenticated" };
  const out = await handler({
    info: { fieldName: "extractJournalFields" },
    identity: guest,
    arguments: { messages: [JSON.stringify({ role: "user", content: "Onyx Ethiopia, light roast, V60." })] },
  }).then((r: string) => JSON.parse(r), (e: Error) => ({ error: e.message }));

  assert.equal(googleCalls, 0, "Google was never called");
  assert.ok(!out.success, "extraction did not succeed");
  const skips = logLines.filter((l) => l.startsWith("Model endpoint not configured; skipping"));
  assert.ok(skips.length >= 1, "a skip line");
  assert.ok(skips.every((l) => l.includes('"missing":["GEMINI_CHAT_FALLBACK_LOCATIONS"]')), "names the chat list");
  process.stdout.write("handler unset-locations checks passed\n");
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
