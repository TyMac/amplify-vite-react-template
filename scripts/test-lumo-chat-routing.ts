import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { installFetchTransport } from "./helpers/fetch-transport.ts";
import { applyTestGoogleEnvironment } from "./helpers/test-google-env.ts";

applyTestGoogleEnvironment();

process.env.CHAT_MODEL_PROVIDER = "gemma4";
process.env.VISION_MODEL_PROVIDER = "gemma4";
process.env.RAG_ENABLED = "false";
process.env.AUTHENTICATED_CHAT_PROVIDER = "lumo";
process.env.LUMO_CHAT_URL = "https://lumo-api.proton.me/v1/chat/completions";
process.env.LUMO_CHAT_MODEL = "apertus-15";
process.env.LUMO_CHAT_TIMEOUT_MS = "24000";
process.env.LUMO_API_KEY = "test-lumo-key";
process.env.GEMMA4_MAAS_MODEL = "google/gemma-4-26b-a4b-it-maas";
process.env.GEMMA4_CHAT_TIMEOUT_MS = "20000";
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;
delete process.env.OPENAI_COMPAT_CHAT_URL;

const LUMO_URL = "https://lumo-api.proton.me/v1/chat/completions";
const VERTEX_CHAT_MARKER = "/endpoints/openapi/chat/completions";
const GEMINI_CHAT_MARKER = ":generateContent";

type FetchCall = {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

const fetchCalls: FetchCall[] = [];
const vertexCalls: Array<{ url: string; data: Record<string, unknown> }> = [];
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = async () => {
  throw new Error("fetch mock was not configured");
};

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const headers = Object.fromEntries(
    Object.entries((init?.headers || {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), String(value)])
  );
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
  fetchCalls.push({ url, method: init?.method, headers, body });
  return fetchImpl(url, init);
}) as typeof fetch;
installFetchTransport();

const fakeGcpClient = {
  async request({ url, data }: { url: string; data: Record<string, unknown> }) {
    vertexCalls.push({ url, data });
    if (url.includes(VERTEX_CHAT_MARKER)) {
      return {
        data: {
          choices: [{ message: { content: "Gemma fallback reply" } }],
          usage: { total_tokens: 21 },
        },
      };
    }
    if (url.includes(GEMINI_CHAT_MARKER)) {
      return {
        data: {
          candidates: [{ content: { parts: [{ text: "Gemini fallback reply" }] } }],
          usageMetadata: { totalTokenCount: 13 },
        },
      };
    }
    throw new Error(`Unexpected Vertex URL: ${url}`);
  },
};

GoogleAuth.prototype.getClient = (async () => fakeGcpClient) as typeof GoogleAuth.prototype.getClient;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function authenticatedEvent() {
  return {
    info: { fieldName: "gemmaChat" },
    identity: {
      sub: "user-pool-sub",
      issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
      username: "barista-user",
      claims: { sub: "user-pool-sub" },
    },
    arguments: {
      messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })],
      systemPrompt: "You are Barista.",
      maxOutputTokens: 512,
    },
  };
}

function guestEvent() {
  return {
    info: { fieldName: "gemmaChat" },
    identity: {
      accountId: "123456789012",
      cognitoIdentityPoolId: "us-east-1:pool",
      cognitoIdentityId: "us-east-1:guest-id",
      username: "AROAJGUESTROLE:CognitoIdentityCredentials",
      userArn: "arn:aws:sts::123456789012:assumed-role/guest/CognitoIdentityCredentials",
      cognitoIdentityAuthType: "unauthenticated",
    },
    arguments: {
      messages: [JSON.stringify({ role: "user", content: "How should I brew a washed Ethiopia on V60?" })],
      systemPrompt: "You are Barista.",
      deviceId: "web-guest-device",
      maxOutputTokens: 512,
    },
  };
}

function resetCalls() {
  fetchCalls.length = 0;
  vertexCalls.length = 0;
}

function lumoCalls() {
  return fetchCalls.filter((call) => call.url === LUMO_URL);
}

function vertexChatCalls() {
  return vertexCalls.filter((call) => call.url.includes(VERTEX_CHAT_MARKER));
}

async function main() {
  const { handler } = await import("../amplify/function/gemini-api/handler.ts");

  resetCalls();
  fetchImpl = async (url) => {
    assert.equal(url, LUMO_URL);
    return jsonResponse(200, {
      choices: [{ message: { content: "Use a medium-fine grind and 94C water." } }],
      usage: { total_tokens: 44 },
    });
  };

  const lumoSuccess = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(lumoSuccess.providerUsed, "lumo");
  assert.equal(lumoSuccess.modelUsed, "apertus-15");
  assert.equal(lumoSuccess.requestedProvider, "lumo");
  assert.equal(lumoSuccess.fallbackUsed, false);
  assert.equal(lumoSuccess.response, "Use a medium-fine grind and 94C water.");
  assert.equal(lumoCalls().length, 1);
  assert.equal(vertexChatCalls().length, 0);
  assert.equal(lumoCalls()[0].method, "POST");
  assert.equal(lumoCalls()[0].headers.authorization, "Bearer test-lumo-key");
  assert.equal(lumoCalls()[0].headers["content-type"], "application/json");
  assert.equal(lumoCalls()[0].body.model, "apertus-15");
  assert.equal(lumoCalls()[0].body.max_tokens, 512);
  assert.equal(Array.isArray(lumoCalls()[0].body.messages), true);
  assert.equal(lumoCalls()[0].body.messages[0].role, "system");
  assert.equal("chat_template_kwargs" in lumoCalls()[0].body, false);
  assert.equal("reasoning" in lumoCalls()[0].body, false);

  resetCalls();
  fetchImpl = async (url) => {
    assert.equal(url, LUMO_URL);
    return jsonResponse(503, { error: { message: "unavailable" } });
  };

  const lumoHttpFallback = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(lumoHttpFallback.requestedProvider, "lumo");
  assert.equal(lumoHttpFallback.fallbackUsed, true);
  assert.equal(lumoHttpFallback.fallbackReason, "lumo_error:503");
  assert.equal(lumoHttpFallback.providerUsed, "gemma4");
  assert.equal(lumoHttpFallback.modelUsed, "google/gemma-4-26b-a4b-it-maas");
  assert.equal(lumoHttpFallback.response, "Gemma fallback reply");
  assert.equal(lumoCalls().length, 1);
  assert.equal(vertexChatCalls().length, 1);
  assert.equal("chat_template_kwargs" in vertexChatCalls()[0].data, true);

  resetCalls();
  process.env.LUMO_CHAT_TIMEOUT_MS = "40";
  fetchImpl = async (_url, init) => {
    await new Promise((_, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("missing abort signal"));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason || new Error("lumo_timeout"));
        return;
      }
      signal.addEventListener("abort", () => {
        reject(signal.reason || new Error("lumo_timeout"));
      });
    });
    return jsonResponse(200, { choices: [{ message: { content: "should not succeed" } }] });
  };

  const lumoTimeoutFallback = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(lumoTimeoutFallback.requestedProvider, "lumo");
  assert.equal(lumoTimeoutFallback.fallbackUsed, true);
  assert.equal(lumoTimeoutFallback.fallbackReason, "lumo_timeout");
  assert.equal(lumoTimeoutFallback.providerUsed, "gemma4");
  process.env.LUMO_CHAT_TIMEOUT_MS = "24000";

  resetCalls();
  fetchImpl = async () => {
    throw new Error("Guest chat must not call Lumo");
  };

  const guestResult = JSON.parse(await handler(guestEvent()));
  assert.equal(guestResult.requestedProvider, "gemma4");
  assert.equal(guestResult.providerUsed, "gemma4");
  assert.equal(guestResult.modelUsed, "google/gemma-4-26b-a4b-it-maas");
  assert.equal(guestResult.fallbackUsed, false);
  assert.equal(guestResult.response, "Gemma fallback reply");
  assert.equal(lumoCalls().length, 0);
  assert.equal(vertexChatCalls().length, 1);
  assert.equal(vertexChatCalls()[0].data.model, "google/gemma-4-26b-a4b-it-maas");
  assert.equal(vertexChatCalls()[0].data.chat_template_kwargs.enable_thinking, false);
  assert.equal(vertexChatCalls()[0].data.reasoning.effort, "none");

  console.log("lumo chat routing checks passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
  });
