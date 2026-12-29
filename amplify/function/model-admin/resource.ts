import { defineFunction } from "@aws-amplify/backend";
import { modelRoutingSeedEnvironment } from "../shared/seedEnvironment";

/**
 * Admin-only resolver for the AI model endpoint settings (story A1).
 * Table names, the SSM key prefix and the user pool ID are added in backend.ts.
 */
export const modelAdmin = defineFunction({
  name: "model-admin",
  entry: "./handler.ts",
  resourceGroupName: "data",
  runtime: 20,
  timeoutSeconds: 15,
  memoryMB: 256,
  environment: {
    ...modelRoutingSeedEnvironment,
  },
});
