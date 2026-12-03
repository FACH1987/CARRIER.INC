const trackingStatus = document.querySelector('#tracking-status');
const trackingButton = document.querySelector('#tracking-share');
const livePanel = document.querySelector('#tracking-live');
const itineraryStatus = document.querySelector('#itinerary-status');
const retryButton = document.querySelector('#itinerary-retry');
const tripEndpoints = document.querySelector('#trip-endpoints');
const trackingTitle = document.querySelector('#tracking-title');
const navigationPrivacy = document.querySelector('#navigation-privacy');
const pickupAction = document.querySelector('#pickup-action');
const startDeliveryButton = document.querySelector('#start-delivery');
const startDeliveryError = document.querySelector('#start-delivery-error');
const directions = document.querySelector('#route-directions');
const steps = document.querySelector('#route-steps');
const mapButton = document.querySelector('#tracking-map-toggle');
const mapPanel = document.querySelector('#tracking-map-panel');
const mapElement = document.querySelector('#tracking-map');
const mapFrame = document.querySelector('#tracking-map-fallback');
const mapNotice = document.querySelector('#tracking-map-notice');
const params = new URLSearchParams(location.search);
const id = params.get('load');
const loadEndpoint = '/api/loads/' + encodeURIComponent(id || '');
const endpoint = loadEndpoint + '/position';
let watcher = null;
let heartbeat = null;
let pendingSend = null;
let position = null;
let driverPosition = null;
let navigationWatcher = null;
let navigationActive = true;
let itinerary = null;
let phase = null;
let startsAtDriver = false;
let routeRequest = 0;
let liveRefresh = null;
let lastSend = 0;
let mapVisible = false;
let mapChoiceMade = false;
let interactiveMap = null;
let routeLayer = null;
let liveMarker = null;
let updating = false;
let locationError = '';
const navigationOptions = { enableHighAccuracy: true, maximumAge: 5_000, timeout: 8_000 };
const distanceNumber = new Intl.NumberFormat('es-NI', { maximumFractionDigits: 1 });

function showInteractiveMap() {
  const L = window.L;
  if (!interactiveMap) {
    interactiveMap = L.map(mapElement, { scrollWheelZoom: false });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(interactiveMap);
  }
  if (itinerary && !routeLayer) {
    const path = L.geoJSON(itinerary.geometry, { style: { color: '#1d4ed8', weight: 5, opacity: 0.9 } });
    const points = itinerary.geometry.coordinates;
    const [startLongitude, startLatitude] = points[0];
    const [endLongitude, endLatitude] = points.at(-1);
    const start = L.circleMarker([startLatitude, startLongitude], { radius: 7, color: '#fff', fillColor: '#1d4ed8', fillOpacity: 1 }).bindTooltip(startsAtDriver ? 'Tu punto de partida' : 'Recogida');
    const end = L.circleMarker([endLatitude, endLongitude], { radius: 7, color: '#fff', fillColor: '#152d52', fillOpacity: 1 }).bindTooltip(phase === 'pickup' ? 'Recogida' : 'Entrega');
    routeLayer = L.layerGroup([path, start, end]).addTo(interactiveMap);
    interactiveMap.attributionControl.addAttribution('Ruta: <a href="https://openrouteservice.org/">openrouteservice</a>');
    interactiveMap.fitBounds(path.getBounds(), { padding: [24, 24], maxZoom: 17 });
  }
  const current = driverPosition ?? position;
  if (!current) return;

  const point = [current.latitude, current.longitude];
  const markerLabel = driverPosition ? 'Tu ubicación' : 'Última ubicación del transportista';
  if (liveMarker) {
    liveMarker.setLatLng(point);
    liveMarker.setTooltipContent(markerLabel);
  } else {
    liveMarker = L.circleMarker(point, { radius: 8, color: '#fff', weight: 3, fillColor: '#15803d', fillOpacity: 1 })
      .bindTooltip(markerLabel).addTo(interactiveMap);
    if (!routeLayer) interactiveMap.setView(point, 14);
  }
  liveMarker.bringToFront();
}

function refreshMap() {
  const current = driverPosition ?? position;
  if (!current && liveMarker) {
    liveMarker.remove();
    liveMarker = null;
  }
  const hasMapData = Boolean(itinerary || current);
  const visible = hasMapData && mapVisible;
  const wasHidden = mapPanel.hidden;
  mapButton.hidden = !hasMapData;
  mapButton.setAttribute('aria-expanded', String(visible));
  mapButton.textContent = visible ? 'Ocultar mapa' : 'Mostrar mapa';
  mapPanel.hidden = !visible;
  mapElement.hidden = !visible || !window.L;
  // Keep the driver's private navigation location out of the fallback iframe.
  mapFrame.hidden = !visible || Boolean(window.L) || !position;
  mapNotice.hidden = !visible || Boolean(window.L) || !itinerary;
  if (!mapNotice.hidden) mapNotice.textContent = 'No se pudo cargar el mapa de la ruta. La distancia y el tiempo estimado siguen disponibles.';
  if (!mapElement.hidden) {
    showInteractiveMap();
    if (wasHidden) interactiveMap.invalidateSize();
  }
  if (mapFrame.hidden) {
    if (mapFrame.hasAttribute('src')) mapFrame.removeAttribute('src');
    return;
  }
  const url = freightMapUrl(position.latitude, position.longitude);
  if (mapFrame.getAttribute('src') !== url) mapFrame.src = url;
}

function itineraryDescription(route) {
  const distance = distanceNumber.format(route.distanceMeters / 1000);
  const minutes = Math.max(1, Math.round(route.durationSeconds / 60));
  const hours = Math.floor(minutes / 60);
  const duration = hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
  const approximate = route.approximateStart && route.approximateEnd ? 'Recogida y entrega aproximadas por municipio.'
    : route.approximateStart ? 'Recogida aproximada por municipio.'
    : route.approximateEnd ? `${phase === 'pickup' ? 'Recogida' : 'Entrega'} aproximada por municipio.` : '';
  return `Ruta más corta para camión · ${distance} km · ${duration} estimados. ${approximate}`.trim();
}

function replaceRoute(route, fromDriver = false) {
  if (routeLayer) {
    routeLayer.remove();
    interactiveMap.attributionControl.removeAttribution('Ruta: <a href="https://openrouteservice.org/">openrouteservice</a>');
  }
  routeLayer = null;
  itinerary = route;
  startsAtDriver = fromDriver;
  steps.replaceChildren();
  for (const step of route?.steps ?? []) {
    const item = document.createElement('li');
    const distance = step.distance >= 1000 ? `${distanceNumber.format(step.distance / 1000)} km` : `${Math.round(step.distance)} m`;
    item.textContent = step.distance ? `${step.instruction} · ${distance}` : step.instruction;
    steps.append(item);
  }
  directions.hidden = !steps.childElementCount;
  if (itinerary && !mapChoiceMade) mapVisible = true;
  refreshMap();
}

function updateDriverPosition({ coords }) {
  driverPosition = { latitude: coords.latitude, longitude: coords.longitude };
  if (!mapChoiceMade) mapVisible = true;
  refreshMap();
}

function locateDriver() {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise(resolve => {
    navigator.geolocation.getCurrentPosition(fix => {
      if (!navigationActive) {
        resolve(null);
        return;
      }
      updateDriverPosition(fix);
      if (navigationWatcher === null) {
        navigationWatcher = navigator.geolocation.watchPosition(updateDriverPosition, () => {
          driverPosition = null;
          refreshMap();
        }, navigationOptions);
      }
      resolve(driverPosition);
    }, () => resolve(null), navigationOptions);
  });
}

async function calculateRoute() {
  const sequence = ++routeRequest;
  const requestedPhase = phase;
  retryButton.hidden = true;
  itineraryStatus.textContent = 'Calculando la ruta más corta…';
  try {
    const current = await locateDriver();
    if (sequence !== routeRequest) return;
    if (!current && requestedPhase === 'pickup') {
      itineraryStatus.textContent = 'Permite el acceso a tu ubicación para calcular la ruta hasta la recogida.';
      retryButton.textContent = 'Usar mi ubicación';
      retryButton.hidden = false;
      return;
    }

    const response = await fetch(loadEndpoint + '/itinerary', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phase: requestedPhase, ...(current ? { position: current } : {}) }),
    });
    const result = await response.json();
    if (sequence !== routeRequest) return;
    if (response.status === 409 && result.phase && result.phase !== requestedPhase) {
      await loadItinerary();
      return;
    }
    if (!response.ok) throw new Error(result.error || 'No pudimos calcular la ruta.');
    replaceRoute(result.route ?? null, result.startsAtDriver);
    itineraryStatus.textContent = itinerary ? itineraryDescription(itinerary) : result.message;
    retryButton.textContent = itinerary ? 'Actualizar desde mi ubicación' : 'Reintentar ruta';
    retryButton.hidden = !(itinerary || result.retry);
  } catch (error) {
    if (sequence !== routeRequest) return;
    itineraryStatus.textContent = error instanceof TypeError ? 'No pudimos consultar la ruta. Revisa la conexión.' : error.message;
    retryButton.textContent = 'Reintentar ruta';
    retryButton.hidden = false;
  }
}

function startLiveTracking() {
  if (liveRefresh !== null) return;
  livePanel.hidden = false;
  trackingStatus.textContent = 'Consultando la ubicación…';
  refreshTracking();
  liveRefresh = window.setInterval(refreshTracking, 10_000);
}

function openGpsView() {
  document.title = 'Seguimiento del viaje · Carrier.INC';
  trackingTitle.textContent = 'Seguimiento del viaje';
  itineraryStatus.hidden = true;
  retryButton.hidden = true;
  startLiveTracking();
}

async function loadItinerary() {
  retryButton.hidden = true;
  itineraryStatus.textContent = 'Consultando el viaje…';
  try {
    const response = await fetch(loadEndpoint + '/itinerary');
    const trip = await response.json();
    if (response.status === 403 && trip.liveTracking === true) {
      openGpsView();
      return;
    }
    if (!response.ok) throw new Error(trip.error || 'No pudimos consultar el viaje.');

    if (phase !== trip.phase) replaceRoute(null);
    phase = trip.phase;
    const toPickup = phase === 'pickup';
    const heading = toPickup ? 'Ruta a la recogida' : 'Ruta al destino';
    document.title = `${heading} · Carrier.INC`;
    trackingTitle.textContent = heading;
    tripEndpoints.textContent = toPickup ? `${trip.company} · ${trip.origin}` : trip.destination;
    tripEndpoints.hidden = false;
    pickupAction.hidden = !toPickup;
    navigationPrivacy.hidden = !trip.routingAvailable;
    if (!trip.liveTracking) navigationPrivacy.textContent = 'Tu ubicación se usa para calcular la ruta y mostrar tu posición en el mapa.';
    if (trip.liveTracking) startLiveTracking();
    if (trip.routingAvailable) await calculateRoute();
    else itineraryStatus.textContent = 'El servicio de rutas aún no está configurado.';
  } catch (error) {
    itineraryStatus.textContent = error instanceof TypeError ? 'No pudimos consultar la ruta. Revisa la conexión.' : error.message;
    retryButton.textContent = 'Reintentar';
    retryButton.hidden = false;
  }
}

startDeliveryButton.addEventListener('click', async () => {
  if (startDeliveryButton.disabled || !window.confirm('¿Ya terminaste de cargar y puedes salir hacia el destino?')) return;
  startDeliveryButton.disabled = true;
  startDeliveryError.hidden = true;
  try {
    const response = await fetch(loadEndpoint + '/workflow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start_delivery' }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'No se pudo iniciar el traslado.');
    routeRequest++;
    phase = null;
    replaceRoute(null);
    pickupAction.hidden = true;
    await loadItinerary();
  } catch (error) {
    startDeliveryError.textContent = error.message || 'Revisa tu conexión e inténtalo de nuevo.';
    startDeliveryError.hidden = false;
  } finally {
    startDeliveryButton.disabled = false;
  }
});

async function send(body, keepalive = false) {
  const response = await fetch(endpoint, { method: 'POST', keepalive,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.json()).error || 'No se pudo actualizar la ubicación.');
}

function clearWatch() {
  if (watcher === null) return;
  navigator.geolocation.clearWatch(watcher);
  window.clearInterval(heartbeat);
  heartbeat = null;
  watcher = null;
  trackingButton.textContent = 'Compartir mi ubicación';
}

async function refreshTracking() {
  if (!id || updating) return;
  updating = true;
  try {
    const response = await fetch(endpoint);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (!result.canShare) clearWatch();
    trackingButton.hidden = !result.canShare;
    document.querySelector('#tracking-permission').hidden = !result.canShare;
    position = result.position;
    trackingStatus.textContent = locationError || (position
      ? 'Última ubicación recibida a las ' + new Date(position.updatedAt).toLocaleTimeString('es-NI')
      : result.inTransit ? 'Esperando una ubicación reciente del transportista.' : 'El viaje no está en tránsito.');
    refreshMap();
  } catch (error) {
    clearWatch();
    trackingButton.hidden = true;
    position = null;
    refreshMap();
    trackingStatus.textContent = error.message;
  } finally {
    updating = false;
  }
}

trackingButton.addEventListener('click', async () => {
  locationError = '';
  if (watcher !== null) {
    clearWatch();
    trackingButton.disabled = true;
    try {
      await pendingSend;
      await send({ action: 'stop' });
      await refreshTracking();
    } catch (error) { trackingStatus.textContent = error.message; }
    finally { trackingButton.disabled = false; }
    return;
  }
  if (!navigator.geolocation) { trackingStatus.textContent = 'Este navegador no ofrece ubicación.'; return; }
  lastSend = 0;
  const update = ({ coords }) => {
    if (watcher === null || pendingSend || Date.now() - lastSend < 10_000) return;
    lastSend = Date.now();
    pendingSend = send({ action: 'position', latitude: coords.latitude, longitude: coords.longitude })
      .then(() => { locationError = ''; return refreshTracking(); })
      .catch(error => { locationError = error.message; trackingStatus.textContent = locationError; })
      .finally(() => { pendingSend = null; });
  };
  const locationFailure = error => {
    clearWatch();
    locationError = error.code === 1 ? 'Permiso de ubicación denegado.' : 'No pudimos obtener tu ubicación.';
    trackingStatus.textContent = locationError;
    const stopSharing = () => send({ action: 'stop' }, true).catch(() => {});
    if (pendingSend) pendingSend.finally(stopSharing);
    else stopSharing();
  };
  const options = { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 };
  watcher = navigator.geolocation.watchPosition(update, locationFailure, options);
  heartbeat = window.setInterval(() => {
    if (Date.now() - lastSend >= 12_000) navigator.geolocation.getCurrentPosition(update, locationFailure, options);
  }, 15_000);
  trackingButton.textContent = 'Dejar de compartir';
});

mapButton.addEventListener('click', () => {
  mapChoiceMade = true;
  mapVisible = !mapVisible;
  refreshMap();
});
retryButton.addEventListener('click', () => phase ? calculateRoute() : loadItinerary());

window.addEventListener('pagehide', () => {
  navigationActive = false;
  routeRequest++;
  if (navigationWatcher !== null) {
    navigator.geolocation.clearWatch(navigationWatcher);
    navigationWatcher = null;
  }
  if (watcher === null) return;
  clearWatch();
  send({ action: 'stop' }, true).catch(() => {});
});
window.addEventListener('pageshow', event => {
  navigationActive = true;
  if (event.persisted && id && params.get('view') !== 'gps') loadItinerary();
});
if (id) {
  if (params.get('view') === 'gps') openGpsView();
  else loadItinerary();
} else {
  itineraryStatus.textContent = 'Abre la ruta desde un viaje en Mis cargas.';
}
