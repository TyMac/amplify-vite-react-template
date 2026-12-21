import { defineFunction, secret } from "@aws-amplify/backend";

export const coffeeShops = defineFunction({
  name: "coffee-shops",
  entry: "./handler.ts",
  resourceGroupName: "data",
  runtime: 20,
  timeoutSeconds: 20,
  memoryMB: 256,
  environment: {
    GOOGLE_PLACES_API_KEY: secret("GOOGLE_PLACES_API_KEY"),
    GOOGLE_PLACES_TIMEOUT_MS: "12000",
  },
});
