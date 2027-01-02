/**
 * Environment values that seed the model routing (today's order, model IDs
 * and timeouts). Both the chat Lambda and the admin Lambda get them, so the
 * portal shows the same defaults the chat Lambda falls back to.
 *
 * No secrets here: the Lumo key stays an Amplify secret on the chat Lambda.
 */
export const modelRoutingSeedEnvironment = {
  CHAT_MODEL_PROVIDER: "gemma4",
  VISION_MODEL_PROVIDER: "gemma4",
  EXTRACTION_MODEL_PROVIDER: "gemini",
  GEMMA4_MAAS_MODEL: "google/gemma-4-26b-a4b-it-maas",
  LUMO_CHAT_URL: "https://lumo-api.proton.me/v1/chat/completions",
  LUMO_CHAT_MODEL: "apertus-15",
  AUTHENTICATED_CHAT_PROVIDER: "lumo",
  // AppSync resolver timeout is 30s. 24000ms covers apertus-15 latency (~19s);
  // the router carries unused time forward to the Gemma 4 / Gemini fallbacks.
  LUMO_CHAT_TIMEOUT_MS: "24000",
  // Vertex AI Gemma 4 MaaS chat with RAG can exceed 8s; match the vision budget.
  GEMMA4_CHAT_TIMEOUT_MS: "20000",
  GEMMA4_VISION_TIMEOUT_MS: "20000",
  // gemini-2.5-flash-lite was retired on 2026-10-20 (story A3).
  GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
  GEMINI_CHAT_FALLBACK_MODELS: "gemini-3.5-flash-lite",
  GEMINI_VISION_FALLBACK_MODEL: "gemini-3.5-flash-lite",
} as const;
