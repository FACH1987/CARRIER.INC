import { env } from 'cloudflare:workers';
import { AuthError, authFailure, responseJson } from '../../../../../lib/account-auth';
import { chatPublicName } from '../../../../../lib/load-chat';
import { shortestTruckItinerary } from '../../../../../lib/load-itinerary';
import { loadMapAccess, type LoadMapContext } from '../../../../../lib/load-map-access';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: LoadMapContext) {
  try {
    const { load, account } = await loadMapAccess(request, context);
    if (account.role !== 'transportista' || load.carrierId !== account.id) {
      return responseJson({ error: 'Solo el transportista asignado puede ver la ruta.', liveTracking: load.corporateExtras }, 403);
    }
    if (load.status !== 'en_transito') throw new AuthError('La ruta está disponible durante el viaje.', 409);

    const origin = chatPublicName(load.origin, '');
    const destination = chatPublicName(load.destination, '');
    const trip = { origin: origin || 'Origen', destination: destination || 'Destino', liveTracking: load.corporateExtras };
    const apiKey = env.OPENROUTESERVICE_API_KEY?.trim();
    if (!apiKey) return responseJson({ ...trip, message: 'El servicio de rutas aún no está configurado.' });
    if (!origin || !destination) return responseJson({ ...trip, message: 'Falta un municipio válido para calcular la ruta.' });

    try {
      const route = await shortestTruckItinerary({
        origin, destination, pickupLatitude: load.pickupLatitude, pickupLongitude: load.pickupLongitude,
      }, apiKey);
      switch (route.kind) {
        case 'unresolved':
          return responseJson({ ...trip, message: 'No pudimos ubicar el origen o el destino en Nicaragua.' });
        case 'same-point':
          return responseJson({ ...trip, message: 'La recogida y la entrega coinciden en el mapa. Coordina el punto de entrega por chat.' });
        case 'no-route':
          return responseJson({ ...trip, message: 'No encontramos una ruta para camión entre esos puntos.' });
        default:
          return responseJson({ ...trip, route });
      }
    } catch {
      return responseJson({ ...trip, message: 'No pudimos calcular la ruta en este momento.', retry: true });
    }
  } catch (error) {
    return authFailure(error);
  }
}
