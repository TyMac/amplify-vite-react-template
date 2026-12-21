import {
  isMissingGooglePlacesApiKey,
  resolveGooglePlacesApiKey,
} from './googlePlacesApiKey';

declare const process: { env: Record<string, string | undefined> };

export const PLACES_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
export const PLACES_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.nationalPhoneNumber,places.websiteUri,places.location';
export const PLACES_TEXT_QUERY = 'specialty coffee shop';
export const PLACES_SEARCH_RADIUS_METERS = 15000;
export const PLACES_MAX_RESULT_COUNT = 20;
export const DEFAULT_PLACES_TIMEOUT_MS = 12000;
export const MIN_SHOP_RATING = 4.0;
export const MIN_SHOP_REVIEWS = 20;

export const CHAIN_KEYWORDS = [
  'starbucks',
  'dunkin',
  'mcdonald',
  'subway',
  'tim hortons',
  'panera',
  'costa coffee',
  'caribou',
  "peet's",
  'peets',
];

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

type GooglePlace = {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  rating?: number;
  userRatingCount?: number;
  nationalPhoneNumber?: string;
  websiteUri?: string;
  location?: { latitude?: number; longitude?: number };
};

type PlacesSearchResponse = {
  places?: GooglePlace[];
};

function getPlacesTimeoutMs(): number {
  const configured = Number(process.env.GOOGLE_PLACES_TIMEOUT_MS || DEFAULT_PLACES_TIMEOUT_MS);
  if (!Number.isFinite(configured) || configured <= 0) {
    return DEFAULT_PLACES_TIMEOUT_MS;
  }
  return configured;
}

export function parseCoordinate(value: unknown, label: 'latitude' | 'longitude'): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    throw new Error(`Invalid ${label}: a finite number is required`);
  }

  if (label === 'latitude' && (numeric < -90 || numeric > 90)) {
    throw new Error('Invalid latitude: must be between -90 and 90');
  }

  if (label === 'longitude' && (numeric < -180 || numeric > 180)) {
    throw new Error('Invalid longitude: must be between -180 and 180');
  }

  return numeric;
}

export function isChainShop(name: string): boolean {
  const nameLower = name.toLowerCase();
  return CHAIN_KEYWORDS.some((chain) => nameLower.includes(chain));
}

function normalizePlaceId(value: string | undefined): string | undefined {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.startsWith('places/') ? trimmed.slice('places/'.length) : trimmed;
}

export function mapPlacesToCoffeeShops(places: GooglePlace[] | undefined): CoffeeShop[] {
  if (!Array.isArray(places)) {
    return [];
  }

  return places
    .map((place) => {
      const name = String(place.displayName?.text || '').trim();
      const placeId = normalizePlaceId(place.id);
      const rating = typeof place.rating === 'number' ? place.rating : undefined;
      const reviews = typeof place.userRatingCount === 'number' ? place.userRatingCount : undefined;

      return {
        name,
        rating,
        reviews,
        address: String(place.formattedAddress || '').trim() || 'Address not available',
        phone: String(place.nationalPhoneNumber || '').trim() || undefined,
        website: String(place.websiteUri || '').trim() || undefined,
        latitude: typeof place.location?.latitude === 'number' ? place.location.latitude : undefined,
        longitude: typeof place.location?.longitude === 'number' ? place.location.longitude : undefined,
        placeId,
        id: placeId || '',
      } satisfies CoffeeShop;
    })
    .filter((shop) => {
      if (!shop.name || !shop.id) {
        return false;
      }
      if (isChainShop(shop.name)) {
        return false;
      }
      if (typeof shop.rating !== 'number' || shop.rating < MIN_SHOP_RATING) {
        return false;
      }
      if (typeof shop.reviews !== 'number' || shop.reviews < MIN_SHOP_REVIEWS) {
        return false;
      }
      return true;
    })
    .sort((left, right) => (right.rating || 0) - (left.rating || 0));
}

async function readErrorSnippet(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text.slice(0, 300);
  } catch {
    return '';
  }
}

export async function searchNearbyCoffeeShops(
  latitudeInput: unknown,
  longitudeInput: unknown,
): Promise<{ shops: CoffeeShop[] }> {
  const latitude = parseCoordinate(latitudeInput, 'latitude');
  const longitude = parseCoordinate(longitudeInput, 'longitude');
  const apiKey = await resolveGooglePlacesApiKey();

  if (isMissingGooglePlacesApiKey(apiKey)) {
    throw new Error('GOOGLE_PLACES_API_KEY is missing or unresolved');
  }

  const timeoutMs = getPlacesTimeoutMs();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(PLACES_SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': PLACES_FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery: PLACES_TEXT_QUERY,
        locationBias: {
          circle: {
            center: { latitude, longitude },
            radius: PLACES_SEARCH_RADIUS_METERS,
          },
        },
        maxResultCount: PLACES_MAX_RESULT_COUNT,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    if (aborted) {
      throw new Error(`Google Places request timed out after ${timeoutMs}ms`);
    }
    throw new Error(
      `Google Places request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const snippet = await readErrorSnippet(response);
    throw new Error(
      snippet
        ? `Google Places API error (${response.status}): ${snippet}`
        : `Google Places API error (${response.status})`,
    );
  }

  let payload: PlacesSearchResponse;
  try {
    payload = (await response.json()) as PlacesSearchResponse;
  } catch {
    throw new Error('Google Places API returned invalid JSON');
  }

  return { shops: mapPlacesToCoffeeShops(payload.places) };
}
