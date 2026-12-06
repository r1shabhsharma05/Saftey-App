import { getBackendUrl } from './backendUrl';

export interface SafeMapPlace {
  id: string | number;
  lat: number;
  lng: number;
  name?: string;
  category?: string;
  distanceKm?: number;
  walkMinutes?: number;
}

export type SafeMapPlacesSource = 'google-places' | 'overpass';

export interface SafeMapPlacesResult {
  places: SafeMapPlace[];
  source: SafeMapPlacesSource;
}

const MAX_PLACES = 50;

function validCoords(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lng === 'number' &&
    Number.isFinite(lng) &&
    lng >= -180 &&
    lng <= 180
  );
}

function normalizePlaces(value: unknown): SafeMapPlace[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((place) => {
      if (!place || typeof place !== 'object') return false;
      const item = place as { lat?: unknown; lng?: unknown };
      return validCoords(item.lat, item.lng);
    })
    .slice(0, MAX_PLACES)
    .map((place) => {
      const item = place as {
        id?: unknown;
        lat: number;
        lng: number;
        name?: unknown;
        category?: unknown;
        distanceKm?: unknown;
        walkMinutes?: unknown;
      };
      return {
        id:
          typeof item.id === 'string' || typeof item.id === 'number'
            ? item.id
            : `${item.lat},${item.lng}`,
        lat: item.lat,
        lng: item.lng,
        name: typeof item.name === 'string' ? item.name : undefined,
        category: typeof item.category === 'string' ? item.category : undefined,
        distanceKm:
          typeof item.distanceKm === 'number' && Number.isFinite(item.distanceKm)
            ? item.distanceKm
            : undefined,
        walkMinutes:
          typeof item.walkMinutes === 'number' && Number.isFinite(item.walkMinutes)
            ? item.walkMinutes
            : undefined,
      };
    });
}

function parseOverpassPlaces(value: unknown): SafeMapPlace[] {
  if (!value || typeof value !== 'object') return [];
  const elements = (value as { elements?: unknown }).elements;
  if (!Array.isArray(elements)) return [];

  return elements
    .map((element) => {
      if (!element || typeof element !== 'object') return null;
      const item = element as {
        id?: unknown;
        lat?: unknown;
        lon?: unknown;
        center?: { lat?: unknown; lon?: unknown };
        tags?: { amenity?: unknown; tourism?: unknown; shop?: unknown; name?: unknown };
        distanceKm?: unknown;
      };
      const lat = typeof item.lat === 'number' ? item.lat : item.center?.lat;
      const lng = typeof item.lon === 'number' ? item.lon : item.center?.lon;
      if (typeof lat !== 'number' || typeof lng !== 'number' || !validCoords(lat, lng)) return null;

      const amenity = typeof item.tags?.amenity === 'string' ? item.tags.amenity : '';
      const tourism = typeof item.tags?.tourism === 'string' ? item.tags.tourism : '';
      const shop = typeof item.tags?.shop === 'string' ? item.tags.shop : '';
      const name = typeof item.tags?.name === 'string' ? item.tags.name.trim() : '';
      const lowerName = name.toLowerCase();
      let category = 'other';
      if (amenity.includes('police')) category = 'police';
      else if (amenity.includes('hospital') || amenity.includes('clinic')) category = 'hospital';
      else if (amenity.includes('university') || amenity.includes('college')) category = 'university';
      else if (tourism.includes('hostel') || lowerName.includes('hostel')) category = 'hostel';
      else if (
        amenity.includes('mall') ||
        amenity.includes('cafe') ||
        amenity.includes('bank') ||
        amenity.includes('pharmacy') ||
        shop.length > 0
      ) {
        category = 'crowd';
      }

      const distanceKm =
        typeof item.distanceKm === 'number' && Number.isFinite(item.distanceKm)
          ? item.distanceKm
          : undefined;
      return {
        id:
          typeof item.id === 'string' || typeof item.id === 'number'
            ? item.id
            : `${lat},${lng}`,
        lat,
        lng,
        name: name || category.toUpperCase(),
        category,
        distanceKm,
      };
    })
    .filter((place): place is SafeMapPlace => place !== null)
    .slice(0, MAX_PLACES);
}

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Safe places request returned ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Fetches live Places first, then the app's cached OpenStreetMap proxy. */
export async function fetchSafeMapPlaces(
  lat: number,
  lng: number,
  predictTimeoutMs = 15_000,
  overpassTimeoutMs = 29_000
): Promise<SafeMapPlacesResult> {
  if (!validCoords(lat, lng)) throw new Error('Invalid map coordinates');
  const base = getBackendUrl();
  const query = `lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`;

  try {
    const result = await getJson(`${base}/safe-places/predict?${query}`, predictTimeoutMs);
    const places = normalizePlaces((result as { places?: unknown })?.places);
    if (places.length > 0) return { places, source: 'google-places' };
  } catch {
    // Daily Places budget and upstream failures fall through to OSM.
  }

  const result = await getJson(`${base}/safe-places?${query}`, overpassTimeoutMs);
  const places = parseOverpassPlaces(result);
  if (places.length === 0) throw new Error('No nearby safe places were returned');
  const provider = (result as { provider?: unknown })?.provider;
  return { places, source: provider === 'google-places' ? 'google-places' : 'overpass' };
}

