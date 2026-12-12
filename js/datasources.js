/*
 * Databronnen voor Janka's Appie.
 * Alle bronnen zijn client-side bereikbaar (CORS toegestaan) — er is geen eigen backend/proxy.
 * Elke fetch-functie geeft een array genormaliseerde items terug en faalt nooit hard:
 * bij een fout/lege respons wordt gewoon een lege array teruggegeven (zie app.js, Promise.allSettled).
 */

const DataSources = (() => {

  function toRad(deg) { return (deg * Math.PI) / 180; }

  function distanceKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.asin(Math.sqrt(a));
  }

  // Sommige bronnen (vooral Wikidata en Overpass bij een grote zoekstraal) kunnen 15-20+
  // seconden duren of soms helemaal blijven hangen. Zonder tijdslimiet zou zo'n trage bron
  // de hele app onbepaalde tijd laten wachten — deze wrapper breekt na `timeoutMs` af zodat
  // andere bronnen gewoon getoond worden en de gebruiker een duidelijke reden ziet.
  async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (e) {
      if (e.name === "AbortError") throw new Error("timeout na " + Math.round(timeoutMs / 1000) + "s");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // --- OpenStreetMap: vaste marktlocaties (amenity=marketplace) ---
  // Binnen Nederland (en omgeving) komen deze uit data/osm-markten.json, dagelijks vooraf
  // opgehaald door GitHub Actions: snel en zonder belasting van de publieke Overpass-server.
  // Daarbuiten (bv. op vakantie), of als het bestand niet te laden is, wordt Overpass live
  // bevraagd. Deze box moet gelijk zijn aan BBOX in scripts/fetch-osm-markten.js.
  const OSM_STATIC_BBOX = { south: 50.7, west: 3.3, north: 53.7, east: 7.3 };

  function circleInsideStaticBbox(lat, lon, radiusKm) {
    const dLat = radiusKm / 111;
    const dLon = radiusKm / (111 * Math.cos(toRad(lat)));
    return lat - dLat >= OSM_STATIC_BBOX.south && lat + dLat <= OSM_STATIC_BBOX.north &&
      lon - dLon >= OSM_STATIC_BBOX.west && lon + dLon <= OSM_STATIC_BBOX.east;
  }

  async function fetchOsmMarketsStatic(lat, lon, radiusKm) {
    const res = await fetchWithTimeout("data/osm-markten.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.markets || [])
      .filter(m => distanceKm(lat, lon, m.lat, m.lon) <= radiusKm)
      .map(m => {
        const [, type, osmId] = /^osm-(\w+)-(\d+)$/.exec(m.id) || [];
        return {
          id: m.id,
          title: m.title,
          category: "markt",
          lat: m.lat,
          lon: m.lon,
          date: null,
          dateLabel: m.openingHours ? "Open: " + m.openingHours : "Vaste marktlocatie",
          source: "OpenStreetMap",
          url: type ? `https://www.openstreetmap.org/${type}/${osmId}` : null
        };
      });
  }

  async function fetchOsmMarkets(lat, lon, radiusKm) {
    if (circleInsideStaticBbox(lat, lon, radiusKm)) {
      try {
        return await fetchOsmMarketsStatic(lat, lon, radiusKm);
      } catch (e) {
        console.warn("OSM-bestand niet te laden, terugval op live Overpass:", e.message);
      }
    }
    return fetchOsmMarketsLive(lat, lon, radiusKm);
  }

  async function fetchOsmMarketsLive(lat, lon, radiusKm) {
    const radiusM = Math.round(radiusKm * 1000);
    const query = `[out:json][timeout:25];(node["amenity"="marketplace"](around:${radiusM},${lat},${lon});way["amenity"="marketplace"](around:${radiusM},${lat},${lon}););out center tags;`;

    const res = await fetchWithTimeout("https://overpass-api.de/api/interpreter", {
      method: "POST",
      body: "data=" + encodeURIComponent(query)
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.elements || []).map(el => {
      const elLat = el.lat ?? el.center?.lat;
      const elLon = el.lon ?? el.center?.lon;
      if (elLat == null || elLon == null) return null;
      return {
        id: "osm-" + el.type + "-" + el.id,
        title: el.tags?.name || "Weekmarkt",
        category: "markt",
        lat: elLat,
        lon: elLon,
        date: null,
        dateLabel: el.tags?.opening_hours ? "Open: " + el.tags.opening_hours : "Vaste marktlocatie",
        source: "OpenStreetMap",
        url: `https://www.openstreetmap.org/${el.type}/${el.id}`
      };
    }).filter(Boolean);
  }

  // --- Wikidata: markten in de buurt (aanvullend op OSM) ---
  async function fetchWikidataMarkets(lat, lon, radiusKm) {
    const sparql = `
      SELECT ?item ?itemLabel ?location WHERE {
        SERVICE wikibase:around {
          ?item wdt:P625 ?location .
          bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral .
          bd:serviceParam wikibase:radius "${radiusKm}" .
        }
        ?item wdt:P31/wdt:P279* wd:Q39035316 .
        SERVICE wikibase:label { bd:serviceParam wikibase:language "nl,en". }
      } LIMIT 30`;

    const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(sparql);
    const res = await fetchWithTimeout(url, { headers: { Accept: "application/sparql-results+json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.results?.bindings || []).map(b => {
      const match = /Point\(([-\d.]+) ([-\d.]+)\)/.exec(b.location?.value || "");
      if (!match) return null;
      return {
        id: "wd-" + b.item.value,
        title: b.itemLabel?.value || "Markt",
        category: "markt",
        lat: parseFloat(match[2]),
        lon: parseFloat(match[1]),
        date: null,
        dateLabel: "Vaste marktlocatie",
        source: "Wikidata",
        url: b.item.value
      };
    }).filter(Boolean);
  }

  // --- Gemeente Amsterdam open data: weekmarkten ---
  // Alleen relevant/opgehaald wanneer de gebruiker zich in de buurt van Amsterdam bevindt.
  async function fetchAmsterdamMarkets(lat, lon, radiusKm) {
    const amsterdamCenter = { lat: 52.3676, lon: 4.9041 };
    if (distanceKm(lat, lon, amsterdamCenter.lat, amsterdamCenter.lon) > 25) return [];

    const res = await fetchWithTimeout("https://maps.amsterdam.nl/open_geodata/geojson_lnglat.php?KAARTLAAG=MARKTEN&THEMA=markten");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.features || []).map((f, i) => {
      const coords = f.geometry?.coordinates;
      if (!coords) return null;
      return {
        id: "ams-" + i,
        title: f.properties?.naam || f.properties?.NAAM || "Weekmarkt Amsterdam",
        category: "markt",
        lat: coords[1],
        lon: coords[0],
        date: null,
        dateLabel: f.properties?.dagen || f.properties?.DAGEN || "Vaste marktlocatie",
        source: "Gemeente Amsterdam",
        url: null
      };
    }).filter(Boolean);
  }

  // --- UiTdatabank (publiq): evenementen in België (markten, kermis, braderie, festivals) met datum ---
  // Vereist een gratis API-sleutel van https://docs.publiq.be, in te vullen in Instellingen.
  // LET OP: de exacte querystructuur van de UiTdatabank Search API kan wijzigen — controleer
  // https://docs.publiq.be als deze bron geen resultaten geeft, en pas zo nodig aan.
  async function fetchUitdatabankEvents(lat, lon, radiusKm, daysAhead, apiKey) {
    if (!apiKey) return [];

    const now = new Date();
    const until = new Date(now.getTime() + daysAhead * 86400000);
    const params = new URLSearchParams({
      q: "*",
      workflowStatus: "APPROVED",
      availableFrom: now.toISOString(),
      availableTo: until.toISOString(),
      geoDistance: `${lat},${lon},${radiusKm}km`,
      start: "0",
      limit: "30"
    });

    const res = await fetchWithTimeout("https://search.uitdatabank.be/events/?" + params.toString(), {
      headers: { "x-api-key": apiKey, Accept: "application/json" }
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.member || data["@graph"] || []).map(ev => {
      const geo = ev.location?.address ? ev.geo || ev.location?.geo : ev.geo;
      const evLat = geo?.latitude ?? ev.location?.geo?.latitude;
      const evLon = geo?.longitude ?? ev.location?.geo?.longitude;
      if (evLat == null || evLon == null) return null;
      return {
        id: "uitdb-" + (ev["@id"] || ev.id),
        title: ev.name?.nl || ev.name?.en || "Evenement",
        category: "evenement",
        lat: evLat,
        lon: evLon,
        date: ev.startDate || ev.availableFrom || null,
        dateLabel: ev.startDate ? new Date(ev.startDate).toLocaleDateString("nl-NL") : "Datum onbekend",
        source: "UiTdatabank",
        url: ev["@id"] || null
      };
    }).filter(Boolean);
  }

  // --- NL feesten/kermis/braderie-proxy (eigen Cloudflare Worker, zie cf-worker/) ---
  // Ontsluit wattedoenin.nl (schema.org/Event-data) als CORS-vriendelijke JSON-API.
  // Vereist dat de gebruiker de Worker zelf heeft gedeployed en de URL heeft ingevuld
  // bij Instellingen — zonder URL wordt deze bron overgeslagen (geen harde afhankelijkheid).
  async function fetchNlFeesten(lat, lon, radiusKm, daysAhead, proxyUrl) {
    if (!proxyUrl) return [];

    const params = new URLSearchParams({ lat, lon, radiusKm, days: daysAhead });
    const res = await fetchWithTimeout(proxyUrl.replace(/\/$/, "") + "/events?" + params.toString());
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    return (data.events || []).map(ev => ({
      id: ev.id,
      title: ev.title,
      category: ev.category || "evenement",
      lat: ev.lat,
      lon: ev.lon,
      date: ev.startDate || null,
      dateLabel: ev.startDate ? new Date(ev.startDate).toLocaleDateString("nl-NL") : "Datum onbekend",
      source: ev.source || "wattedoenin.nl",
      url: ev.url || null
    }));
  }

  // --- NL markten/braderieën (statisch, dagelijks ververst via GitHub Actions) ---
  // Bron: marktenmeer.nl, evenementenlijst.nl, wildro.nl en marbo.nl — server-side opgehaald
  // (geen CORS-probleem daar) door scripts/fetch-nl-markten.js, weggeschreven als
  // data/nl-markten.json en hier als gewoon statisch bestand ingeladen (geen Worker nodig).
  async function fetchNlMarktenStatic(lat, lon, radiusKm, daysAhead) {
    const res = await fetchWithTimeout("data/nl-markten.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();

    const now = Date.now();
    const until = now + daysAhead * 86400000;

    return (data.events || [])
      .filter(ev => distanceKm(lat, lon, ev.lat, ev.lon) <= radiusKm)
      .filter(ev => {
        if (!ev.date) return true;
        const t = new Date(ev.date).getTime();
        return t <= until;
      })
      .map(ev => ({
        id: ev.id,
        title: ev.title,
        category: ev.category || "evenement",
        lat: ev.lat,
        lon: ev.lon,
        date: ev.date || null,
        dateLabel: ev.date ? new Date(ev.date).toLocaleDateString("nl-NL") : "Datum onbekend",
        source: ev.source,
        url: ev.url || null
      }));
  }

  // Labelt een afgewezen promise met de bronnaam, zodat de gebruiker (en wij bij het
  // uitzoeken van problemen) precies zien welke bron het was — niet alleen een aantal.
  function labelSource(name, promise) {
    return promise.catch(err => { throw new Error(name + ": " + (err?.message || err)); });
  }

  // Haalt alle bronnen parallel op; een falende bron blokkeert de andere niet.
  async function fetchAll({ lat, lon, radiusKm, daysAhead, uitdatabankKey, nlFeestenProxyUrl }) {
    const results = await Promise.allSettled([
      labelSource("OpenStreetMap", fetchOsmMarkets(lat, lon, radiusKm)),
      labelSource("Wikidata", fetchWikidataMarkets(lat, lon, radiusKm)),
      labelSource("Gemeente Amsterdam", fetchAmsterdamMarkets(lat, lon, radiusKm)),
      labelSource("UiTdatabank", fetchUitdatabankEvents(lat, lon, radiusKm, daysAhead, uitdatabankKey)),
      labelSource("NL feesten-proxy", fetchNlFeesten(lat, lon, radiusKm, daysAhead, nlFeestenProxyUrl)),
      labelSource("NL markten", fetchNlMarktenStatic(lat, lon, radiusKm, daysAhead))
    ]);

    const items = [];
    const errors = [];
    results.forEach(r => {
      if (r.status === "fulfilled") items.push(...r.value);
      else errors.push(r.reason?.message || String(r.reason));
    });

    // Dedupliceren: bij items mét datum is dezelfde dag + vrijwel dezelfde locatie een sterk
    // signaal voor hetzelfde evenement (verschillende NL-bronnen benoemen hetzelfde
    // evenement soms net anders) — daar telt de titel niet mee. Zonder datum (vaste
    // marktlocaties zoals OSM/Wikidata) blijft titel + locatie de dedup-sleutel.
    // Een dubbel item wordt niet weggegooid maar samengevoegd: de bron komt in `alsoSources`
    // te staan, zodat de app laat zien dat meerdere bronnen dit evenement kennen.
    const byKey = new Map();
    items.forEach(it => {
      const locKey = it.lat.toFixed(3) + "-" + it.lon.toFixed(3);
      const key = it.date ? it.date.slice(0, 10) + "-" + locKey : it.title.toLowerCase() + "-" + locKey;
      const existing = byKey.get(key);
      if (!existing) {
        it.alsoSources = [];
        byKey.set(key, it);
        return;
      }
      if (it.source !== existing.source && !existing.alsoSources.includes(it.source)) {
        existing.alsoSources.push(it.source);
      }
      if (!existing.url && it.url) existing.url = it.url;
    });
    const deduped = [...byKey.values()];

    deduped.forEach(it => { it.distanceKm = distanceKm(lat, lon, it.lat, it.lon); });
    deduped.sort((a, b) => a.distanceKm - b.distanceKm);

    return { items: deduped, errors };
  }

  return { fetchAll, distanceKm };
})();
