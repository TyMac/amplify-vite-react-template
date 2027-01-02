import { defineFunction, secret } from "@aws-amplify/backend";
import { modelRoutingSeedEnvironment } from "../shared/seedEnvironment";

export const geminiApi = defineFunction({
  name: "gemini-api",
  entry: "./handler.ts",
  resourceGroupName: "data",
  runtime: 20,
  timeoutSeconds: 60,
  memoryMB: 512,
  environment: {
    ...modelRoutingSeedEnvironment,
    GCP_PROJECT_ID: "deductive-jet-464913-p8",
    GCP_PROJECT_NUMBER: "720226322251",
    WORKLOAD_POOL_ID: "aws-barista",
    WORKLOAD_PROVIDER_ID: "aws-lambda",
    SERVICE_ACCOUNT_EMAIL:
      "barista-vertex-ai@deductive-jet-464913-p8.iam.gserviceaccount.com",
    VERTEX_LOCATION: "us-south1",
    VERTEX_OPENAI_LOCATION: "global",
    LUMO_API_KEY: secret("LUMO_API_KEY"),
    RAG_ENABLED: "true",
    RAG_SIMILARITY_TOP_K: "4",
    RAG_CONTEXT_MAX_CHARS: "8000",
    // Gemini fallback (story A3): gemini-3.5-flash-lite is served only at
    // `global` and the `us`/`eu` multi-regions, not us-central1 or us-south1.
    // callVertexAI uses the aiplatform.googleapis.com host for `global`.
    GEMINI_FALLBACK_LOCATIONS: "global",
    GEMINI_CHAT_FALLBACK_LOCATIONS: "global",
    GEMINI_VISION_FALLBACK_LOCATIONS: "global",
    // RAG stays in us-south1. Set here (story A3) with the same values the
    // handler's fall-backs hold, so those fall-backs can be removed later.
    RAG_LOCATION: "us-south1",
    RAG_CORPUS:
      "projects/deductive-jet-464913-p8/locations/us-south1/ragCorpora/4611686018427387904",
  },
});
