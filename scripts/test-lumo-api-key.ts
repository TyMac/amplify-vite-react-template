import assert from "node:assert/strict";
import { GoogleAuth } from "google-auth-library";
import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  AMPLIFY_RUNTIME_SECRET_PLACEHOLDER,
  isMissingLumoApiKey,
  normalizeLumoApiKey,
  resolveLumoApiKey,
  setLumoSsmSecretReaderForTests,
} from "../amplify/function/gemini-api/lumoApiKey.ts";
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
process.env.GEMMA4_MAAS_MODEL = "google/gemma-4-26b-a4b-it-maas";
process.env.GEMMA4_CHAT_TIMEOUT_MS = "20000";
delete process.env.AI_USAGE_LIMIT_TABLE_NAME;
delete process.env.OPENAI_COMPAT_CHAT_URL;

const LUMO_URL = "https://lumo-api.proton.me/v1/chat/completions";
const VERTEX_CHAT_MARKER = "/endpoints/openapi/chat/completions";
const BRANCH_SSM_PATH = "/amplify/d1dfxp3jics5eo/dev-branch-bfd6d5a8b3/LUMO_API_KEY";
const SHARED_SSM_PATH = "/amplify/shared/d1dfxp3jics5eo/LUMO_API_KEY";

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

function setAmplifySsmConfig() {
  process.env.AMPLIFY_SSM_ENV_CONFIG = JSON.stringify({
    LUMO_API_KEY: {
      path: BRANCH_SSM_PATH,
      sharedPath: SHARED_SSM_PATH,
    },
  });
}

async function main() {
  assert.equal(normalizeLumoApiKey(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), "");
  assert.equal(isMissingLumoApiKey(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), true);
  assert.equal(isMissingLumoApiKey(""), true);
  assert.equal(isMissingLumoApiKey("  real-lumo-key  "), false);
  assert.equal(normalizeLumoApiKey("  real-lumo-key  "), "real-lumo-key");

  process.env.LUMO_API_KEY = "direct-env-lumo-key";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setLumoSsmSecretReaderForTests(async () => {
    throw new Error("SSM reader must not run when a direct LUMO_API_KEY is present");
  });
  assert.equal(await resolveLumoApiKey(), "direct-env-lumo-key");

  process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setLumoSsmSecretReaderForTests(async (secretName) => {
    assert.equal(secretName, "LUMO_API_KEY");
    return "ssm-resolved-lumo-key";
  });
  assert.equal(await resolveLumoApiKey(), "ssm-resolved-lumo-key");
  assert.equal(process.env.LUMO_API_KEY, "ssm-resolved-lumo-key");

  process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setLumoSsmSecretReaderForTests(async () => AMPLIFY_RUNTIME_SECRET_PLACEHOLDER);
  assert.equal(await resolveLumoApiKey(), "");

  const { handler } = await import("../amplify/function/gemini-api/handler.ts");

  resetCalls();
  process.env.LUMO_API_KEY = "direct-env-lumo-key";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setLumoSsmSecretReaderForTests(null);
  fetchImpl = async (url) => {
    assert.equal(url, LUMO_URL);
    return jsonResponse(200, {
      choices: [{ message: { content: "Direct env Lumo reply" } }],
      usage: { total_tokens: 11 },
    });
  };

  const directEnvResult = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(directEnvResult.providerUsed, "lumo");
  assert.equal(directEnvResult.fallbackUsed, false);
  assert.equal(directEnvResult.response, "Direct env Lumo reply");
  assert.equal(lumoCalls().length, 1);
  assert.equal(lumoCalls()[0].headers.authorization, "Bearer direct-env-lumo-key");
  assert.equal(vertexChatCalls().length, 0);

  resetCalls();
  process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setLumoSsmSecretReaderForTests(async (secretName) => {
    assert.equal(secretName, "LUMO_API_KEY");
    return "ssm-resolved-lumo-key";
  });
  fetchImpl = async (url) => {
    assert.equal(url, LUMO_URL);
    return jsonResponse(200, {
      choices: [{ message: { content: "SSM resolved Lumo reply" } }],
      usage: { total_tokens: 12 },
    });
  };

  const ssmResolvedResult = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(ssmResolvedResult.providerUsed, "lumo");
  assert.equal(ssmResolvedResult.fallbackUsed, false);
  assert.equal(ssmResolvedResult.response, "SSM resolved Lumo reply");
  assert.equal(lumoCalls().length, 1);
  assert.equal(lumoCalls()[0].headers.authorization, "Bearer ssm-resolved-lumo-key");
  assert.equal(lumoCalls()[0].headers.authorization.includes(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), false);
  assert.equal(vertexChatCalls().length, 0);

  resetCalls();
  process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setLumoSsmSecretReaderForTests(null);
  fetchImpl = async () => {
    throw new Error("Placeholder LUMO_API_KEY must not be sent to Lumo");
  };

  const placeholderResult = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(placeholderResult.requestedProvider, "lumo");
  assert.equal(placeholderResult.fallbackUsed, true);
  assert.equal(placeholderResult.fallbackReason, "lumo_not_configured");
  assert.equal(placeholderResult.providerUsed, "gemma4");
  assert.equal(placeholderResult.response, "Gemma fallback reply");
  assert.equal(lumoCalls().length, 0);
  assert.equal(vertexChatCalls().length, 1);

  resetCalls();
  process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setLumoSsmSecretReaderForTests(async () => "");
  fetchImpl = async () => {
    throw new Error("Unresolved Amplify SSM secret must not be sent to Lumo");
  };

  const unresolvedSsmResult = JSON.parse(await handler(authenticatedEvent()));
  assert.equal(unresolvedSsmResult.fallbackReason, "lumo_not_configured");
  assert.equal(unresolvedSsmResult.providerUsed, "gemma4");
  assert.equal(lumoCalls().length, 0);

  const originalSend = SSMClient.prototype.send;
  const ssmRequests: Array<{ names: string[]; withDecryption?: boolean }> = [];
  SSMClient.prototype.send = (async (command: unknown) => {
    assert.equal(command instanceof GetParametersCommand, true);
    const input = (command as GetParametersCommand).input;
    const names = input.Names || [];
    ssmRequests.push({ names, withDecryption: input.WithDecryption });
    if (names.includes(BRANCH_SSM_PATH)) {
      return { Parameters: [], InvalidParameters: [BRANCH_SSM_PATH] };
    }
    if (names.includes(SHARED_SSM_PATH)) {
      return {
        Parameters: [{ Name: SHARED_SSM_PATH, Value: "shared-ssm-lumo-key" }],
        InvalidParameters: [],
      };
    }
    throw new Error(`Unexpected SSM parameter request: ${names.join(",")}`);
  }) as typeof SSMClient.prototype.send;

  try {
    resetCalls();
    process.env.LUMO_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
    setAmplifySsmConfig();
    setLumoSsmSecretReaderForTests(null);
    fetchImpl = async (url) => {
      assert.equal(url, LUMO_URL);
      return jsonResponse(200, {
        choices: [{ message: { content: "Shared SSM Lumo reply" } }],
        usage: { total_tokens: 9 },
      });
    };

    const sharedSsmResult = JSON.parse(await handler(authenticatedEvent()));
    assert.equal(sharedSsmResult.providerUsed, "lumo");
    assert.equal(sharedSsmResult.fallbackUsed, false);
    assert.equal(sharedSsmResult.response, "Shared SSM Lumo reply");
    assert.equal(lumoCalls().length, 1);
    assert.equal(lumoCalls()[0].headers.authorization, "Bearer shared-ssm-lumo-key");
    assert.equal(ssmRequests.length, 2);
    assert.deepEqual(ssmRequests[0], { names: [BRANCH_SSM_PATH], withDecryption: true });
    assert.deepEqual(ssmRequests[1], { names: [SHARED_SSM_PATH], withDecryption: true });
  } finally {
    SSMClient.prototype.send = originalSend;
  }

  console.log("lumo api key resolution checks passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    setLumoSsmSecretReaderForTests(null);
    globalThis.fetch = originalFetch;
  });
