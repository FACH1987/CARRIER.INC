const trackingStatus = document.querySelector('#tracking-status');
const trackingButton = document.querySelector('#tracking-share');
const livePanel = document.querySelector('#tracking-live');
const itineraryStatus = document.querySelector('#itinerary-status');
const retryButton = document.querySelector('#itinerary-retry');
const tripEndpoints = document.querySelector('#trip-endpoints');
const trackingTitle = document.querySelector('#tracking-title');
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
let itinerary = null;
let liveRefresh = null;
let lastSend = 0;
let mapVisible = false;
let mapChoiceMade = false;
let interactiveMap = null;
let routeLayer = null;
let liveMarker = null;
let updating = false;
let locationError = '';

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
    const start = L.circleMarker([startLatitude, startLongitude], { radius: 7, color: '#fff', fillColor: '#1d4ed8', fillOpacity: 1 }).bindTooltip('Recogida');
    const end = L.circleMarker([endLatitude, endLongitude], { radius: 7, color: '#fff', fillColor: '#152d52', fillOpacity: 1 }).bindTooltip('Entrega');
    routeLayer = L.layerGroup([path, start, end]).addTo(interactiveMap);
    interactiveMap.attributionControl.addAttribution('Ruta: <a href="https://openrouteservice.org/">openrouteservice</a>');
    interactiveMap.fitBounds(path.getBounds(), { padding: [24, 24], maxZoom: 17 });
  }
  if (!position) return;

  const point = [position.latitude, position.longitude];
  if (liveMarker) {
    liveMarker.setLatLng(point);
  } else {
    liveMarker = L.circleMarker(point, { radius: 8, color: '#fff', weight: 3, fillColor: '#15803d', fillOpacity: 1 })
      .bindTooltip('Última ubicación del transportista').addTo(interactiveMap);
    if (!routeLayer) interactiveMap.setView(point, 14);
  }
  liveMarker.bringToFront();
}

function refreshMap() {
  if (!position && liveMarker) {
    liveMarker.remove();
    liveMarker = null;
  }
  const hasMapData = Boolean(itinerary || position);
  const visible = hasMapData && mapVisible;
  const wasHidden = mapPanel.hidden;
  mapButton.hidden = !hasMapData;
  mapButton.setAttribute('aria-expanded', String(visible));
  mapButton.textContent = visible ? 'Ocultar mapa' : 'Mostrar mapa';
  mapPanel.hidden = !visible;
  mapElement.hidden = !visible || !window.L;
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
  const distance = new Intl.NumberFormat('es-NI', { maximumFractionDigits: 1 }).format(route.distanceMeters / 1000);
  const minutes = Math.max(1, Math.round(route.durationSeconds / 60));
  const hours = Math.floor(minutes / 60);
  const duration = hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
  const approximate = route.approximatePickup ? 'Recogida y entrega aproximadas por municipio.' : 'Entrega aproximada por municipio.';
  return `Ruta más corta para camión · ${distance} km · ${duration} estimados. ${approximate}`;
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
  itineraryStatus.textContent = 'Calculando la ruta más corta…';
  try {
    const response = await fetch(loadEndpoint + '/itinerary');
    const trip = await response.json();
    if (response.status === 403 && trip.liveTracking === true) {
      openGpsView();
      return;
    }
    if (!response.ok) throw new Error(trip.error || 'No pudimos consultar el viaje.');

    tripEndpoints.textContent = `${trip.origin} → ${trip.destination}`;
    tripEndpoints.hidden = false;
    itinerary = trip.route ?? null;
    itineraryStatus.textContent = itinerary ? itineraryDescription(itinerary) : trip.message;
    retryButton.hidden = !trip.retry;
    if (itinerary && !mapChoiceMade) mapVisible = true;
    refreshMap();

    if (trip.liveTracking) startLiveTracking();
  } catch (error) {
    itineraryStatus.textContent = error instanceof TypeError ? 'No pudimos consultar la ruta. Revisa la conexión.' : error.message;
    retryButton.hidden = false;
  }
}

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
retryButton.addEventListener('click', loadItinerary);

window.addEventListener('pagehide', () => {
  if (watcher === null) return;
  clearWatch();
  send({ action: 'stop' }, true).catch(() => {});
});
if (id) {
  if (params.get('view') === 'gps') openGpsView();
  else loadItinerary();
} else {
  itineraryStatus.textContent = 'Abre la ruta desde un viaje en Mis cargas.';
}
