import { useEffect, useState } from "react";
import {
  fetchCoffeeShops,
  getCurrentLocation,
  openInGoogleMaps,
  type CoffeeShop,
} from "../utils/coffeeShops";

function ShopCard({ shop }: { shop: CoffeeShop }) {
  return (
    <div className="card bg-base-100 border border-base-200 shadow-sm">
      <div className="card-body gap-3">
        <div className="flex items-start justify-between gap-3">
          <h2 className="card-title text-lg text-coffee">{shop.name}</h2>
          {typeof shop.rating === "number" && (
            <div className="text-sm whitespace-nowrap">
              <span className="text-warning">★</span>{" "}
              <span className="font-medium">{shop.rating.toFixed(1)}</span>
              {typeof shop.reviews === "number" && (
                <span className="text-base-content/50"> ({shop.reviews})</span>
              )}
            </div>
          )}
        </div>
        <p className="text-sm text-base-content/60">{shop.address}</p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-sm bg-coffee text-white hover:bg-coffee/90"
            onClick={() => openInGoogleMaps(shop)}
          >
            Directions
          </button>
          {shop.phone && (
            <a className="btn btn-sm btn-ghost" href={`tel:${shop.phone}`}>
              Call
            </a>
          )}
          {shop.website && (
            <a
              className="btn btn-sm btn-ghost"
              href={shop.website}
              target="_blank"
              rel="noopener noreferrer"
            >
              Website
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CoffeeShopsPage() {
  const [shops, setShops] = useState<CoffeeShop[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  const loadNearbyShops = async () => {
    setLoading(true);
    setError(null);

    try {
      const location = await getCurrentLocation();
      const results = await fetchCoffeeShops(location.latitude, location.longitude);
      setShops(results);
      setHasSearched(true);
    } catch (err) {
      console.error("Error loading coffee shops:", err);
      setShops([]);
      setHasSearched(true);

      const message = err instanceof Error ? err.message : String(err);
      if (message.toLowerCase().includes("denied") || (err as GeolocationPositionError)?.code === 1) {
        setError("Location access denied. Please enable location to find nearby coffee shops.");
      } else if (message.toLowerCase().includes("geolocation") || message.toLowerCase().includes("location")) {
        setError("Location services are not available on this device.");
      } else {
        setError("Failed to load coffee shops. Please try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadNearbyShops();
  }, []);

  return (
    <div className="max-w-2xl mx-auto px-4 py-8">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-light tracking-wide text-coffee">Coffee Shops</h1>
          <p className="text-sm text-base-content/60 mt-1">
            Specialty coffee shops near you. Chains are excluded, and shops need 4.0+ stars.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-sm bg-coffee text-white hover:bg-coffee/90"
          onClick={() => void loadNearbyShops()}
          disabled={loading}
        >
          {loading ? "Loading..." : "Refresh"}
        </button>
      </div>

      {loading && shops.length === 0 && (
        <div className="text-center py-12">
          <span className="loading loading-spinner loading-lg text-coffee"></span>
          <p className="text-base-content/60 mt-4">Finding specialty coffee shops nearby...</p>
        </div>
      )}

      {error && !loading && (
        <div className="alert alert-error mb-4">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void loadNearbyShops()}>
            Try Again
          </button>
        </div>
      )}

      {!loading && !error && shops.length > 0 && (
        <>
          <p className="text-sm text-base-content/60 mb-4">
            Found {shops.length} specialty coffee shop{shops.length !== 1 ? "s" : ""} nearby
          </p>
          <div className="flex flex-col gap-3">
            {shops.map((shop) => (
              <ShopCard key={shop.id} shop={shop} />
            ))}
          </div>
        </>
      )}

      {!loading && !error && hasSearched && shops.length === 0 && (
        <div className="text-center py-12">
          <p className="text-base-content/60 mb-4">No specialty coffee shops found nearby.</p>
          <button
            type="button"
            className="btn bg-coffee text-white hover:bg-coffee/90"
            onClick={() => void loadNearbyShops()}
          >
            Search Again
          </button>
        </div>
      )}
    </div>
  );
}
