import { searchNearbyCoffeeShops } from './searchCoffeeShops';

export async function handler(event: {
  info?: { fieldName?: string };
  fieldName?: string;
  arguments?: { latitude?: unknown; longitude?: unknown };
  latitude?: unknown;
  longitude?: unknown;
}) {
  const fieldName = event.info?.fieldName || event.fieldName || 'searchCoffeeShops';
  const args = event.arguments || event;

  if (fieldName !== 'searchCoffeeShops') {
    throw new Error(`Unknown field: ${fieldName}`);
  }

  try {
    const result = await searchNearbyCoffeeShops(args.latitude, args.longitude);
    return JSON.stringify(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('searchCoffeeShops failed', { errorMessage: message });
    throw error instanceof Error ? error : new Error(message);
  }
}
