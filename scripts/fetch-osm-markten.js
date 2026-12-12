/*
 * Haalt alle vaste marktlocaties (OpenStreetMap: amenity=marketplace) voor Nederland en
 * omgeving op en schrijft ze weg als data/osm-markten.json.
 *
 * Waarom vooraf i.p.v. live op de telefoon: de publieke Overpass-server is traag bij een
 * grote zoekstraal (15-20 s bij 100 km) en blokkeert clients die te vaak vragen. Vaste
 * markten veranderen nauwelijks, dus 1x per dag voor heel NL ophalen is ruim voldoende en
 * houdt de belasting op Overpass minimaal (1 verzoek per dag).
 *
 * De bounding box dekt Nederland plus een rand België/Duitsland. De app gebruikt dit
 * bestand alleen als de hele zoekcirkel binnen deze box valt; daarbuiten (bv. op vakantie)
 * vraagt de app Overpass live.
 */

const fs = require("fs/promises");
const path = require("path");

const BBOX = { south: 50.7, west: 3.3, north: 53.7, east: 7.3 }; // moet gelijk zijn aan OSM_STATIC_BBOX in js/datasources.js
const OUTPUT_PATH = path.join(__dirname, "..", "data", "osm-markten.json");
const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const USER_AGENT = "JankasAppieDataBot/1.0 (+https://alcoschuttenhelm-a11y.github.io/Janka/)";
const MIN_EXPECTED = 200; // veiligheidsgrens: minder dan dit duidt op een foutieve/lege respons

const bbox = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;
const QUERY = `[out:json][timeout:120];(node["amenity"="marketplace"](${bbox});way["amenity"="marketplace"](${bbox}););out center tags;`;

async function queryOverpass() {
  const errors = [];
  for (const endpoint of ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(QUERY),
        signal: AbortSignal.timeout(150000)
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}, geen JSON`); }
      if (!Array.isArray(data.elements) || data.elements.length < MIN_EXPECTED) {
        throw new Error(`te weinig elementen (${data.elements?.length ?? 0})`);
      }
      console.log(`[${endpoint}] ${data.elements.length} elementen`);
      return data.elements;
    } catch (e) {
      console.warn(`[${endpoint}] mislukt: ${e.message}`);
      errors.push(`${endpoint}: ${e.message}`);
    }
  }
  throw new Error("Alle Overpass-servers mislukt:\n" + errors.join("\n"));
}

async function main() {
  const elements = await queryOverpass();

  const markets = elements.map(el => {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) return null;
    return {
      id: `osm-${el.type}-${el.id}`,
      title: el.tags?.name || "Weekmarkt",
      lat,
      lon,
      openingHours: el.tags?.opening_hours || null
    };
  }).filter(Boolean);

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), bbox: BBOX, markets }));
  console.log(`Klaar: ${markets.length} markten weggeschreven naar ${OUTPUT_PATH}`);
}

main().catch(err => { console.error(err); process.exit(1); });
