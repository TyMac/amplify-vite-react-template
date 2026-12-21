/**
 * Nearby specialty coffee shops via AppSync searchCoffeeShops.
 * Uses the same auth-mode fallback as gemmaChat: userPool when signed in,
 * identityPool for guests, then apiKey if guest IAM auth fails.
 */

import { generateClient } from "aws-amplify/data";
import { getCurrentUser } from "aws-amplify/auth";
import type { Schema } from "../../amplify/data/resource";

export type CoffeeShop = {
  id: string;
  name: string;
  rating?: number;
  reviews?: number;
  address: string;
  phone?: string;
  website?: string;
  latitude?: number;
  longitude?: number;
  placeId?: string;
};

type AuthMode = "apiKey" | "userPool" | "identityPool";

type GraphqlResult<T> = {
  data?: T | null;
  errors?: { message?: string; errorType?: string }[];
};

const clients: Partial<Record<AuthMode, ReturnType<typeof generateClient<Schema>>>> = {};

function getClient(authMode: AuthMode = "identityPool") {
  if (!clients[authMode]) clients[authMode] = generateClient<Schema>({ authMode });
  return clients[authMode]!;
}

function collectErrorText(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object") {
    const maybeError = error as {
      message?: string;
      errorType?: string;
      errors?: { message?: string; errorType?: string }[];
    };
    return [
      maybeError.message,
      maybeError.errorType,
      ...(maybeError.errors ?? []).flatMap((entry) => [entry.message, entry.errorType]),
    ]
      .filter(Boolean)
      .join(" ");
  }
  return String(error);
}

function isAuthFailure(error: unknown): boolean {
  const text = collectErrorText(error).toLowerCase();
  return (
    text.includes("401") ||
    text.includes("403") ||
    text.includes("unauthorizedexception") ||
    text.includes("unauthorized") ||
    text.includes("not authorized") ||
    text.includes("no credentials") ||
    text.includes("federated")
  );
}

async function getCoffeeShopRequestAuth(): Promise<AuthMode> {
  try {
    await getCurrentUser();
    return "userPool";
  } catch {
    return "identityPool";
  }
}

async function runWithAuthFallback<T>(
  authMode: AuthMode,
  run: (mode: AuthMode) => Promise<GraphqlResult<T>>
): Promise<GraphqlResult<T>> {
  try {
    const result = await run(authMode);
    if (authMode === "identityPool" && result.errors?.length && isAuthFailure(result)) {
      console.warn("Guest identityPool AppSync auth failed; retrying with apiKey fallback");
      return await run("apiKey");
    }
    return result;
  } catch (error) {
    if (authMode === "identityPool" && isAuthFailure(error)) {
      console.warn("Guest identityPool AppSync auth failed; retrying with apiKey fallback");
      return await run("apiKey");
    }
    throw error;
  }
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeCoffeeShop(raw: unknown, index: number): CoffeeShop {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid coffee shop entry in searchCoffeeShops response");
  }

  const shop = raw as Record<string, unknown>;
  const name = asOptionalString(shop.name);
  if (!name) {
    throw new Error("Coffee shop entry is missing a name");
  }

  const placeId = asOptionalString(shop.placeId);
  const id = asOptionalString(shop.id) || placeId || `shop-${index}`;

  return {
    id,
    name,
    rating: asOptionalNumber(shop.rating),
    reviews: asOptionalNumber(shop.reviews),
    address: asOptionalString(shop.address) || "Address not available",
    phone: asOptionalString(shop.phone),
    website: asOptionalString(shop.website),
    latitude: asOptionalNumber(shop.latitude),
    longitude: asOptionalNumber(shop.longitude),
    placeId,
  };
}

export function parseSearchCoffeeShopsPayload(raw: unknown): CoffeeShop[] {
  let parsed = raw;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error("Empty searchCoffeeShops response");
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON in searchCoffeeShops response");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid searchCoffeeShops response");
  }

  const payload = parsed as { shops?: unknown; error?: unknown };

  if (typeof payload.error === "string" && payload.error.trim()) {
    throw new Error(payload.error.trim());
  }

  if (payload.error) {
    throw new Error("searchCoffeeShops returned an error");
  }

  if (payload.shops == null) {
    throw new Error("searchCoffeeShops response is missing shops");
  }

  if (!Array.isArray(payload.shops)) {
    throw new Error("searchCoffeeShops shops field must be an array");
  }

  return payload.shops.map((shop, index) => normalizeCoffeeShop(shop, index));
}

export async function fetchCoffeeShops(
  latitude: number,
  longitude: number
): Promise<CoffeeShop[]> {
  const authMode = await getCoffeeShopRequestAuth();
  const result = await runWithAuthFallback(authMode, (mode) =>
    getClient(mode).queries.searchCoffeeShops({
      latitude,
      longitude,
    })
  );

  if (result.errors?.length) {
    const graphQLMessage = result.errors
      .map((err) => err.message || err.errorType || "GraphQL error")
      .join("; ");
    throw new Error(graphQLMessage);
  }

  if (result.data == null) {
    throw new Error("No response from searchCoffeeShops");
  }

  return parseSearchCoffeeShopsPayload(result.data);
}

export function openInGoogleMaps(shop: CoffeeShop) {
  let url: string;

  if (shop.placeId) {
    url = `https://www.google.com/maps/search/?api=1&query=Google&query_place_id=${shop.placeId}`;
  } else if (shop.latitude && shop.longitude) {
    url = `https://www.google.com/maps/search/?api=1&query=${shop.latitude},${shop.longitude}`;
  } else {
    url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${shop.name} ${shop.address}`)}`;
  }

  window.open(url, "_blank", "noopener,noreferrer");
}

export async function getCurrentLocation(): Promise<{ latitude: number; longitude: number }> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("Geolocation is not supported by your browser"));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        });
      },
      (error) => {
        reject(error);
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 300000,
      }
    );
  });
}
