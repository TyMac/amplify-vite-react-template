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
    // Stable Gemini fallback. Keep RAG in us-south1, but call Gemini fallback
    // through us-central1 first because older 2.0 Flash in us-south1 returned
    // 404, and the Vertex regional API style does not support `global` here.
    GEMINI_FALLBACK_LOCATIONS: "us-central1,us-south1",
    GEMINI_CHAT_FALLBACK_LOCATIONS: "us-central1,us-south1",
    GEMINI_VISION_FALLBACK_LOCATIONS: "us-central1,us-south1",
    // RAG_CORPUS_ID: 'projects/deductive-jet-464913-p8/locations/us-south1/ragCorpora/4611686018427387904',
  },
});
