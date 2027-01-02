/**
 * Test helper: fake Google settings for the chat Lambda. Since story A3 the
 * handler has no built-in project values, so a test that calls a Vertex
 * endpoint or RAG sets these first. None of them is real.
 */
export const testGoogleEnvironment = {
  GCP_PROJECT_ID: "test-project",
  GCP_PROJECT_NUMBER: "100000000001",
  WORKLOAD_POOL_ID: "test-pool",
  WORKLOAD_PROVIDER_ID: "test-provider",
  SERVICE_ACCOUNT_EMAIL: "test-sa@test-project.iam.gserviceaccount.com",
  VERTEX_LOCATION: "us-south1",
  VERTEX_OPENAI_LOCATION: "global",
  GEMINI_FALLBACK_LOCATIONS: "global",
  GEMINI_CHAT_FALLBACK_LOCATIONS: "global",
  GEMINI_VISION_FALLBACK_LOCATIONS: "global",
  RAG_LOCATION: "us-south1",
  RAG_CORPUS: "projects/test-project/locations/us-south1/ragCorpora/1",
} as const;

export function applyTestGoogleEnvironment(): void {
  for (const [key, value] of Object.entries(testGoogleEnvironment)) process.env[key] = value;
}
