import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadCoffeeShopsSsmSdk(): typeof import("@aws-sdk/client-ssm") {
  try {
    return require("../amplify/function/coffee-shops/node_modules/@aws-sdk/client-ssm") as typeof import("@aws-sdk/client-ssm");
  } catch {
    return require("@aws-sdk/client-ssm") as typeof import("@aws-sdk/client-ssm");
  }
}

const { GetParametersCommand, SSMClient } = loadCoffeeShopsSsmSdk();
import {
  AMPLIFY_RUNTIME_SECRET_PLACEHOLDER,
  isMissingGooglePlacesApiKey,
  normalizeGooglePlacesApiKey,
  resolveGooglePlacesApiKey,
  setGooglePlacesSsmSecretReaderForTests,
} from "../amplify/function/coffee-shops/googlePlacesApiKey.ts";
import {
  PLACES_FIELD_MASK,
  PLACES_SEARCH_URL,
  mapPlacesToCoffeeShops,
  parseCoordinate,
} from "../amplify/function/coffee-shops/searchCoffeeShops.ts";
import { parseSearchCoffeeShopsPayload } from "../src/utils/coffeeShops.ts";

const BRANCH_SSM_PATH = "/amplify/d1dfxp3jics5eo/dev-branch-bfd6d5a8b3/GOOGLE_PLACES_API_KEY";
const SHARED_SSM_PATH = "/amplify/shared/d1dfxp3jics5eo/GOOGLE_PLACES_API_KEY";

type FetchCall = {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

const fetchCalls: FetchCall[] = [];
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function searchEvent(latitude: unknown = 36.06, longitude: unknown = -94.16) {
  return {
    info: { fieldName: "searchCoffeeShops" },
    arguments: { latitude, longitude },
  };
}

function setAmplifySsmConfig() {
  process.env.AMPLIFY_SSM_ENV_CONFIG = JSON.stringify({
    GOOGLE_PLACES_API_KEY: {
      path: BRANCH_SSM_PATH,
      sharedPath: SHARED_SSM_PATH,
    },
  });
}

function resetCalls() {
  fetchCalls.length = 0;
}

const samplePlaces = {
  places: [
    {
      id: "starbucks-1",
      displayName: { text: "Starbucks Reserve" },
      formattedAddress: "1 Chain St",
      rating: 4.8,
      userRatingCount: 400,
      location: { latitude: 36.06, longitude: -94.16 },
    },
    {
      id: "low-rated",
      displayName: { text: "Neighborhood Drip" },
      formattedAddress: "2 Side St",
      rating: 3.9,
      userRatingCount: 80,
      location: { latitude: 36.061, longitude: -94.161 },
    },
    {
      id: "few-reviews",
      displayName: { text: "Tiny Roaster" },
      formattedAddress: "3 Alley",
      rating: 4.9,
      userRatingCount: 12,
      location: { latitude: 36.062, longitude: -94.162 },
    },
    {
      id: "onyx",
      displayName: { text: "Onyx Coffee Lab" },
      formattedAddress: "101 E Walnut St",
      rating: 4.7,
      userRatingCount: 220,
      nationalPhoneNumber: "555-0100",
      websiteUri: "https://onyx.example",
      location: { latitude: 36.063, longitude: -94.163 },
    },
    {
      id: "places/airship",
      displayName: { text: "Airship Coffee" },
      formattedAddress: "201 NW 2nd St",
      rating: 4.9,
      userRatingCount: 90,
      location: { latitude: 36.064, longitude: -94.164 },
    },
    {
      id: "peets-1",
      displayName: { text: "Peet's Coffee" },
      formattedAddress: "4 Chain Ave",
      rating: 4.5,
      userRatingCount: 150,
      location: { latitude: 36.065, longitude: -94.165 },
    },
  ],
};

async function main() {
  assert.equal(normalizeGooglePlacesApiKey(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), "");
  assert.equal(isMissingGooglePlacesApiKey(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), true);
  assert.equal(isMissingGooglePlacesApiKey(""), true);
  assert.equal(isMissingGooglePlacesApiKey("  real-places-key  "), false);
  assert.equal(normalizeGooglePlacesApiKey("  real-places-key  "), "real-places-key");

  process.env.GOOGLE_PLACES_API_KEY = "direct-env-places-key";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setGooglePlacesSsmSecretReaderForTests(async () => {
    throw new Error("SSM reader must not run when a direct GOOGLE_PLACES_API_KEY is present");
  });
  assert.equal(await resolveGooglePlacesApiKey(), "direct-env-places-key");

  process.env.GOOGLE_PLACES_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setGooglePlacesSsmSecretReaderForTests(async (secretName) => {
    assert.equal(secretName, "GOOGLE_PLACES_API_KEY");
    return "ssm-resolved-places-key";
  });
  assert.equal(await resolveGooglePlacesApiKey(), "ssm-resolved-places-key");
  assert.equal(process.env.GOOGLE_PLACES_API_KEY, "ssm-resolved-places-key");

  process.env.GOOGLE_PLACES_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setGooglePlacesSsmSecretReaderForTests(async () => AMPLIFY_RUNTIME_SECRET_PLACEHOLDER);
  assert.equal(await resolveGooglePlacesApiKey(), "");

  assert.equal(parseCoordinate(36.06, "latitude"), 36.06);
  assert.throws(() => parseCoordinate(91, "latitude"), /Invalid latitude/);
  assert.throws(() => parseCoordinate(-181, "longitude"), /Invalid longitude/);
  assert.throws(() => parseCoordinate("nope", "latitude"), /finite number/);

  const mapped = mapPlacesToCoffeeShops(samplePlaces.places);
  assert.deepEqual(
    mapped.map((shop) => shop.name),
    ["Airship Coffee", "Onyx Coffee Lab"]
  );
  assert.equal(mapped[0].id, "airship");
  assert.equal(mapped[0].placeId, "airship");
  assert.equal(mapped[1].reviews, 220);
  assert.equal(mapped[1].phone, "555-0100");
  assert.equal(mapped[1].website, "https://onyx.example");
  assert.equal(mapped[1].address, "101 E Walnut St");

  const { handler } = await import("../amplify/function/coffee-shops/handler.ts");

  resetCalls();
  process.env.GOOGLE_PLACES_API_KEY = "direct-env-places-key";
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setGooglePlacesSsmSecretReaderForTests(null);
  fetchImpl = async (url) => {
    assert.equal(url, PLACES_SEARCH_URL);
    return jsonResponse(200, samplePlaces);
  };

  const successResult = JSON.parse(await handler(searchEvent()));
  assert.equal(successResult.shops.length, 2);
  assert.equal(successResult.shops[0].name, "Airship Coffee");
  assert.equal(successResult.shops[1].name, "Onyx Coffee Lab");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].method, "POST");
  assert.equal(fetchCalls[0].headers["content-type"], "application/json");
  assert.equal(fetchCalls[0].headers["x-goog-api-key"], "direct-env-places-key");
  assert.equal(fetchCalls[0].headers["x-goog-fieldmask"], PLACES_FIELD_MASK);
  assert.equal(fetchCalls[0].body.textQuery, "specialty coffee shop");
  assert.equal(fetchCalls[0].body.maxResultCount, 20);
  assert.deepEqual(fetchCalls[0].body.locationBias, {
    circle: {
      center: { latitude: 36.06, longitude: -94.16 },
      radius: 15000,
    },
  });

  resetCalls();
  process.env.GOOGLE_PLACES_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  setAmplifySsmConfig();
  setGooglePlacesSsmSecretReaderForTests(async (secretName) => {
    assert.equal(secretName, "GOOGLE_PLACES_API_KEY");
    return "ssm-resolved-places-key";
  });
  fetchImpl = async () => jsonResponse(200, { places: [] });

  const emptyResult = JSON.parse(await handler(searchEvent()));
  assert.deepEqual(emptyResult, { shops: [] });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].headers["x-goog-api-key"], "ssm-resolved-places-key");
  assert.equal(fetchCalls[0].headers["x-goog-api-key"].includes(AMPLIFY_RUNTIME_SECRET_PLACEHOLDER), false);

  resetCalls();
  process.env.GOOGLE_PLACES_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
  delete process.env.AMPLIFY_SSM_ENV_CONFIG;
  setGooglePlacesSsmSecretReaderForTests(null);
  fetchImpl = async () => {
    throw new Error("Placeholder GOOGLE_PLACES_API_KEY must not be sent to Google Places");
  };
  await assert.rejects(() => handler(searchEvent()), /GOOGLE_PLACES_API_KEY is missing or unresolved/);
  assert.equal(fetchCalls.length, 0);

  resetCalls();
  process.env.GOOGLE_PLACES_API_KEY = "direct-env-places-key";
  fetchImpl = async () => {
    throw new Error("Invalid coordinates must not call Google Places");
  };
  await assert.rejects(() => handler(searchEvent(120, -94.16)), /Invalid latitude/);
  await assert.rejects(() => handler(searchEvent(36.06, 200)), /Invalid longitude/);
  assert.equal(fetchCalls.length, 0);

  resetCalls();
  process.env.GOOGLE_PLACES_API_KEY = "direct-env-places-key";
  fetchImpl = async () => jsonResponse(403, { error: { message: "API key invalid" } });
  await assert.rejects(() => handler(searchEvent()), /Google Places API error \(403\)/);

  resetCalls();
  fetchImpl = async () => jsonResponse(500, { error: { message: "backend error" } });
  await assert.rejects(() => handler(searchEvent()), /Google Places API error \(500\)/);

  resetCalls();
  fetchImpl = async () => {
    throw new Error("network down");
  };
  await assert.rejects(() => handler(searchEvent()), /Google Places request failed: network down/);

  resetCalls();
  process.env.GOOGLE_PLACES_TIMEOUT_MS = "20";
  fetchImpl = async (_url, init) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 200);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        const abortError = new Error("Aborted");
        abortError.name = "AbortError";
        reject(abortError);
      });
    });
    return jsonResponse(200, { places: [] });
  };
  await assert.rejects(() => handler(searchEvent()), /Google Places request timed out after 20ms/);
  delete process.env.GOOGLE_PLACES_TIMEOUT_MS;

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
        Parameters: [{ Name: SHARED_SSM_PATH, Value: "shared-ssm-places-key" }],
        InvalidParameters: [],
      };
    }
    throw new Error(`Unexpected SSM parameter request: ${names.join(",")}`);
  }) as typeof SSMClient.prototype.send;

  try {
    resetCalls();
    process.env.GOOGLE_PLACES_API_KEY = AMPLIFY_RUNTIME_SECRET_PLACEHOLDER;
    setAmplifySsmConfig();
    setGooglePlacesSsmSecretReaderForTests(null);
    fetchImpl = async () => jsonResponse(200, { places: [] });

    const sharedSsmResult = JSON.parse(await handler(searchEvent()));
    assert.deepEqual(sharedSsmResult, { shops: [] });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].headers["x-goog-api-key"], "shared-ssm-places-key");
    assert.equal(ssmRequests.length, 2);
    assert.deepEqual(ssmRequests[0], { names: [BRANCH_SSM_PATH], withDecryption: true });
    assert.deepEqual(ssmRequests[1], { names: [SHARED_SSM_PATH], withDecryption: true });
  } finally {
    SSMClient.prototype.send = originalSend;
  }

  const parsedShops = parseSearchCoffeeShopsPayload(JSON.stringify({
    shops: [{ id: "onyx", name: "Onyx Coffee Lab", address: "101 E Walnut St", rating: 4.7 }],
  }));
  assert.equal(parsedShops[0].name, "Onyx Coffee Lab");
  assert.deepEqual(parseSearchCoffeeShopsPayload({ shops: [] }), []);
  assert.throws(
    () => parseSearchCoffeeShopsPayload({ error: "Places quota exceeded", shops: [] }),
    /Places quota exceeded/
  );

  console.log("coffee shop search checks passed");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    setGooglePlacesSsmSecretReaderForTests(null);
    globalThis.fetch = originalFetch;
  });
