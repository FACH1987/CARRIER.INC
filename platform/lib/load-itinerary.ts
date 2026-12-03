import { z } from 'zod';

const service = 'https://api.heigit.org';
const coordinates = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const geocodingResponse = z.object({
  features: z.array(z.object({
    geometry: z.object({ type: z.literal('Point'), coordinates }),
    properties: z.object({ country_a: z.literal('NIC'), confidence: z.number().min(0.7) }),
  }).nullish().catch(null)),
});
const directionsResponse = z.object({
  features: z.array(z.object({
    geometry: z.object({ type: z.literal('LineString'), coordinates: z.array(coordinates).min(2) }),
    properties: z.object({ summary: z.object({ distance: z.number().positive(), duration: z.number().nonnegative() }) }),
  })).max(1),
});

type Point = z.infer<typeof coordinates>;
type Places = { origin: string; destination: string; pickupLatitude: number | null; pickupLongitude: number | null };

function requestRouteService(url: URL | string, apiKey: string, signal: AbortSignal, body?: object) {
  return fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    signal,
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function findMunicipality(name: string, apiKey: string, signal: AbortSignal): Promise<Point | null> {
  const url = new URL('/pelias/v1/search', service);
  url.search = new URLSearchParams({ text: name, 'boundary.country': 'NI', layers: 'locality,localadmin', size: '3' }).toString();
  const response = await requestRouteService(url, apiKey, signal);
  if (!response.ok) throw new Error('El servicio de ubicación no respondió correctamente.');
  const result = geocodingResponse.parse(await response.json());
  return result.features.find(Boolean)?.geometry.coordinates ?? null;
}

export async function shortestTruckItinerary(places: Places, apiKey: string) {
  const savedPickup = coordinates.safeParse([places.pickupLongitude, places.pickupLatitude]);
  const signal = AbortSignal.timeout(9_000);
  const [start, end] = await Promise.all([
    savedPickup.success ? savedPickup.data : findMunicipality(places.origin, apiKey, signal),
    findMunicipality(places.destination, apiKey, signal),
  ]);

  if (!start || !end) return { kind: 'unresolved' } as const;
  if (start[0] === end[0] && start[1] === end[1]) return { kind: 'same-point' } as const;

  const response = await requestRouteService(`${service}/openrouteservice/v2/directions/driving-hgv/geojson`, apiKey, signal, {
    coordinates: [start, end],
    preference: 'shortest',
    instructions: false,
    options: { vehicle_type: 'hgv' },
  });
  const data = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.object({ code: z.number() }) }).safeParse(data);
    if (error.success && [2009, 2010, 2016].includes(error.data.error.code)) return { kind: 'no-route' } as const;
    throw new Error('El servicio de rutas no respondió correctamente.');
  }
  const [feature] = directionsResponse.parse(data).features;
  if (!feature) return { kind: 'no-route' } as const;
  return {
    kind: 'route',
    geometry: feature.geometry,
    distanceMeters: feature.properties.summary.distance,
    durationSeconds: feature.properties.summary.duration,
    approximatePickup: !savedPickup.success,
  } as const;
}
