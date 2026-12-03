import { env } from 'cloudflare:workers';
import { z } from 'zod';
import { AuthError, authFailure, readAuthJson, responseJson } from '../../../../../lib/account-auth';
import { chatPublicName } from '../../../../../lib/load-chat';
import { shortestTruckItinerary } from '../../../../../lib/load-itinerary';
import { loadMapAccess, type LoadMapContext } from '../../../../../lib/load-map-access';

export const dynamic = 'force-dynamic';
const routeInput = z.object({
  phase: z.enum(['pickup', 'delivery']),
  position: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).optional(),
});

async function itinerary(request: Request, context: LoadMapContext, calculate: boolean) {
  try {
    const { load, account } = await loadMapAccess(request, context);
    if (account.role !== 'transportista' || load.carrierId !== account.id) {
      return responseJson({ error: 'Solo el transportista asignado puede ver la ruta.', liveTracking: load.corporateExtras }, 403);
    }
    if (load.status !== 'en_transito') throw new AuthError('La ruta está disponible durante el viaje.', 409);

    // Existing in-progress trips have no pickup phase and continue toward delivery.
    const phase = load.travelPhase === 'pickup' ? 'pickup' : 'delivery';
    const origin = chatPublicName(load.origin, '');
    const destination = chatPublicName(load.destination, '');
    const company = chatPublicName(load.company, 'Empresa');
    const apiKey = env.OPENROUTESERVICE_API_KEY?.trim();
    const trip = { phase, origin: origin || 'Recogida', destination: destination || 'Entrega', company, liveTracking: load.corporateExtras, routingAvailable: Boolean(apiKey) };
    if (!calculate) return responseJson(trip);

    const parsed = routeInput.safeParse(await readAuthJson(request));
    if (!parsed.success) throw new AuthError('No se pudo leer la ubicación para calcular la ruta.');
    if (parsed.data.phase !== phase) return responseJson({ error: 'La etapa del viaje cambió.', phase }, 409);
    if (!apiKey) return responseJson({ message: 'El servicio de rutas aún no está configurado.' });

    const current = parsed.data.position;
    if (phase === 'pickup' && !current) return responseJson({ message: 'Activa tu ubicación para calcular la ruta hasta la recogida.', retry: true });
    const pickup = { name: origin, point: [load.pickupLongitude, load.pickupLatitude] as [number | null, number | null] };
    const delivery = { name: destination, point: [load.deliveryLongitude, load.deliveryLatitude] as [number | null, number | null] };
    const from = current ? { name: '', point: [current.longitude, current.latitude] as [number, number] } : pickup;
    const to = phase === 'pickup' ? pickup : delivery;

    try {
      const route = await shortestTruckItinerary(from, to, apiKey);
      switch (route.kind) {
        case 'unresolved':
          return responseJson({ message: 'No pudimos ubicar uno de los puntos. Confirma la dirección por chat.' });
        case 'same-point':
          return responseJson({ message: current ? 'Tu ubicación coincide con el punto indicado.' : 'La recogida y la entrega coinciden en el mapa. Confirma la dirección por chat.' });
        case 'no-route':
          return responseJson({ message: 'No encontramos una ruta para camión entre esos puntos.', retry: true });
        default:
          return responseJson({ route, startsAtDriver: Boolean(current) });
      }
    } catch {
      return responseJson({ message: 'No pudimos calcular la ruta en este momento.', retry: true });
    }
  } catch (error) {
    return authFailure(error);
  }
}

export async function GET(request: Request, context: LoadMapContext) {
  return itinerary(request, context, false);
}

export async function POST(request: Request, context: LoadMapContext) {
  return itinerary(request, context, true);
}
