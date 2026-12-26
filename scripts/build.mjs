// Build one road file per county for a US state, from a Geofabrik OpenStreetMap extract.
//
//   node scripts/build.mjs <state.osm.pbf> <out-dir> <State Name>
//
// Needs osmium-tool. Each file (<county relation id>.json) holds the county's roads in the same compact
// form the Roads Less Traveled app uses, plus the county's outline. Road data © OpenStreetMap contributors
// (ODbL).
import { execFileSync } from 'node:child_process';
import { appendFileSync, createReadStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// Same road rules as the app (src/lib/coverage.ts).
const HIGHWAYS = new Set(
  'motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street'.split('|'),
);
const SERVICE_SKIP = new Set('driveway|parking_aisle|drive-through|emergency_access'.split('|'));
const UNPAVED = new Set('unpaved|gravel|fine_gravel|dirt|earth|ground|compacted|sand|mud|grass|pebblestone|rock|woodchips'.split('|'));
const MAJOR = new Set(['motorway', 'trunk', 'primary']);

const osmium = (...args) => execFileSync('osmium', args, { stdio: ['ignore', 'inherit', 'inherit'] });

/** Read a GeoJSON-sequence file one feature at a time. */
async function* features(file) {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.replace(/^\x1e/, '').trim();
    if (line) yield JSON.parse(line);
  }
}

/** OSM id from osmium's unique id: "r123" / "w123", or an area id "a<2*id+1>" for relations. */
function osmId(fid, want) {
  const m = /^([a-z])(\d+)$/.exec(String(fid ?? ''));
  if (!m) return null;
  const n = Number(m[2]);
  if (m[1] === want) return n;
  if (m[1] === 'a') return want === 'r' ? (n % 2 ? (n - 1) / 2 : null) : n % 2 ? null : n / 2;
  return null;
}

// Exported for the tests.
export function wantRoad(t) {
  if (!t.highway || t.access === 'private' || t.access === 'no' || t.area === 'yes') return null;
  const main = HIGHWAYS.has(t.highway);
  const service = t.highway === 'service' && !!t.name && !SERVICE_SKIP.has(t.service);
  if (!main && !service) return null;
  return (UNPAVED.has(t.surface) ? 1 : 0) | (MAJOR.has(t.highway) ? 2 : 0) | (service ? 4 : 0);
}

export function encodeWay(flags, coords, enc) {
  enc.push(flags, coords.length);
  let pLat = 0;
  let pLon = 0;
  for (const [lon, lat] of coords) {
    const a = Math.round(lat * 1e6);
    const o = Math.round(lon * 1e6);
    enc.push(a - pLat, o - pLon);
    pLat = a;
    pLon = o;
  }
}

/** County outline in the app's format: per ring [count, lat, lon, ...] (millionths), thinned to ~50 m. */
export function encodeOutline(rings) {
  const out = [];
  for (const ring of rings) {
    const kept = [];
    let pLat = NaN;
    let pLon = NaN;
    ring.forEach(([lon, lat], k) => {
      const a = Math.round(lat * 1e6);
      const o = Math.round(lon * 1e6);
      if (k > 0 && k < ring.length - 1 && Math.abs(a - pLat) < 450 && Math.abs(o - pLon) < 550) return;
      kept.push(a, o);
      pLat = a;
      pLon = o;
    });
    if (kept.length >= 4) out.push(kept.length / 2, ...kept);
  }
  return out;
}

// ---------- Which county is a point in? (fast lookup over a ~1 km grid) ----------

const CELL = 0.01; // degrees

/** Is [lon, lat] inside these rings (outer rings and holes; odd crossings = inside)? */
export function insideRings(rings, lon, lat) {
  let inside = false;
  for (const ring of rings)
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < xi + ((lat - yi) * (xj - xi)) / (yj - yi)) inside = !inside;
    }
  return inside;
}

/** Thin a ring to points ~50 m apart (exact enough for county lines, much faster to test). */
function thinRing(ring) {
  const out = [];
  let p = null;
  ring.forEach((pt, k) => {
    if (p && k < ring.length - 1 && Math.abs(pt[0] - p[0]) < 0.0005 && Math.abs(pt[1] - p[1]) < 0.0004) return;
    out.push(pt);
    p = pt;
  });
  return out;
}

/**
 * Grid over the state: each cell lists the counties it's fully inside of (sure) and the counties whose
 * border passes through it (check exactly).
 */
export function buildLocator(counties) {
  // Numeric cell keys (lighter than strings for millions of cells).
  const key = (x, y) => (x + 20000) * 40000 + (y + 10000);
  const cellOf = (v) => Math.floor(v / CELL);
  const sure = new Map(); // cell -> county index (cell fully inside that county)
  const edge = new Map(); // cell -> county indexes whose border passes through it
  counties.forEach((c, ci) => {
    c.thin = c.rings.map(thinRing);
    const border = new Set();
    const crossings = new Map(); // cell row -> x positions where the border crosses the row's middle
    for (const ring of c.thin)
      for (let i = 1; i < ring.length; i++) {
        const [x0, y0] = ring[i - 1];
        const [x1, y1] = ring[i];
        if (Math.abs(x1 - x0) > 180) continue; // jump across the 180° line (Aleutians): skip
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / (CELL / 3)));
        for (let k = 0; k <= steps; k++) {
          const cx = cellOf(x0 + ((x1 - x0) * k) / steps);
          const cy = cellOf(y0 + ((y1 - y0) * k) / steps);
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) border.add(key(cx + dx, cy + dy));
        }
        // Where this edge crosses the middle line of each cell row (for filling the inside row by row).
        const r0 = Math.ceil(Math.min(y0, y1) / CELL - 0.5);
        const r1 = Math.floor(Math.max(y0, y1) / CELL - 0.5);
        for (let r = r0; r <= r1; r++) {
          const y = (r + 0.5) * CELL;
          if (y0 > y === y1 > y) continue;
          const x = x0 + ((y - y0) * (x1 - x0)) / (y1 - y0);
          let list = crossings.get(r);
          if (!list) crossings.set(r, (list = []));
          list.push(x);
        }
      }
    for (const k of border) {
      let list = edge.get(k);
      if (!list) edge.set(k, (list = []));
      list.push(ci);
    }
    // Fill: between each pair of crossings the row is inside the county.
    for (const [r, xs] of crossings) {
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const from = Math.ceil(xs[i] / CELL - 0.5);
        const to = Math.floor(xs[i + 1] / CELL - 0.5);
        for (let cx = from; cx <= to; cx++) {
          const k = key(cx, r);
          if (!border.has(k)) sure.set(k, ci);
        }
      }
    }
  });
  /** Indexes of the counties this point is in (normally one). */
  return (lon, lat) => {
    const k = key(cellOf(lon), cellOf(lat));
    const s = sure.get(k);
    const out = s !== undefined ? [s] : [];
    const list = edge.get(k);
    if (list) for (const ci of list) if (insideRings(counties[ci].thin, lon, lat)) out.push(ci);
    return out;
  };
}

// ---------- Counties whose outline the state extract cuts off ----------
// Geofabrik's state extracts stop a little past the state line, so a county whose boundary runs outside it
// (Cook County out into Lake Michigan, counties along a border river or the coast) comes out with pieces
// missing and can't be made into a shape: those counties used to be skipped silently (~60 nationwide).
// Their complete outlines are fetched from the OpenStreetMap API instead. And counties of the next state
// over (or Canada) that happen to lie inside the extract are dropped: their roads would be cut off.

/** Decode OPL's %xxxx% escapes. */
const oplText = (s) => s.replace(/%([0-9a-fA-F]+)%/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));

/** Every administrative boundary relation in a file: id, name, admin_level (complete or not). */
export function boundaryRelations(oplLines) {
  const out = [];
  for (const line of oplLines) {
    if (!line.startsWith('r')) continue;
    const id = Number(line.slice(1, line.indexOf(' ')));
    const t = / T([^ ]*)/.exec(line);
    const tags = {};
    for (const kv of t?.[1] ? t[1].split(',') : []) {
      const eq = kv.indexOf('=');
      if (eq > 0) tags[oplText(kv.slice(0, eq))] = oplText(kv.slice(eq + 1));
    }
    if (tags.boundary === 'administrative' && tags.name) out.push({ id, name: tags.name, level: tags.admin_level });
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A relation's complete outline from the OpenStreetMap API, as rings ([lon, lat] points), or null. */
async function fetchOutline(id, work, must = false) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`https://api.openstreetmap.org/api/0.6/relation/${id}/full`, {
        headers: { 'User-Agent': 'roadslesstraveled-roads build (github.com/ohioperformancesolutions/roadslesstraveled-roads)' },
      });
      if (res.status === 404 || res.status === 410) return null; // deleted
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = join(work, `r${id}.osm`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      const gj = join(work, `r${id}.geojsonseq`);
      osmium('export', file, '-f', 'geojsonseq', '--geometry-types=polygon', '--add-unique-id=type_id', '-o', gj, '--overwrite');
      for await (const f of features(gj)) {
        if (osmId(f.id, 'r') !== id) continue;
        return f.geometry.type === "Polygon" ? f.geometry.coordinates : f.geometry.coordinates.flat();
      }
      return null; // the outline is broken in the map data itself
    } catch (e) {
      console.log(`  relation ${id}: ${e.message}, retrying`);
      await sleep(5000 * (attempt + 1));
    }
  }
  // A county that can't be fetched must stop the build (last month's files stay up) rather than go missing.
  if (must) throw new Error(`could not fetch the outline of relation ${id}`);
  return null;
}

/**
 * Is this county in the state? Points spread over the inside of the county (not its edge, which a border
 * county shares with the state line) are tested against the state's outline: in if most are inside.
 */
export function inState(countyRings, stateRings) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const r of countyRings)
    for (const [x, y] of r) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  let inCounty = 0;
  let inBoth = 0;
  const G = 24;
  for (let i = 0; i < G; i++)
    for (let j = 0; j < G; j++) {
      const x = w + ((e - w) * (i + 0.5)) / G;
      const y = s + ((n - s) * (j + 0.5)) / G;
      if (!insideRings(countyRings, x, y)) continue;
      inCounty++;
      if (insideRings(stateRings, x, y)) inBoth++;
    }
  if (!inCounty) return insideRings(stateRings, (w + e) / 2, (s + n) / 2); // tiny or odd shape: its middle
  return inBoth / inCounty > 0.5;
}

/** Fill in cut-off counties (and the state outline if needed), then keep only the state's own counties. */
async function repairCounties(work, stateName, counties, stateItself) {
  osmium('cat', join(work, 'bnd.pbf'), '-t', 'relation', '-f', 'opl', '-o', join(work, 'bnd.opl'), '--overwrite');
  const rels = boundaryRelations(readFileSync(join(work, 'bnd.opl'), 'utf8').split('\n'));
  const have = new Set(counties.map((c) => c.id));
  if (!stateItself.length) {
    const st = rels.find((r) => r.level === '4' && r.name.toLowerCase() === stateName.toLowerCase());
    const rings = st && (await fetchOutline(st.id, work));
    if (rings) stateItself.push({ id: st.id, name: st.name, rings });
  }
  const missing = rels.filter((r) => r.level === '6' && !have.has(r.id));
  console.log(`${missing.length} county outlines cut off by the extract: fetching them`);
  let added = 0;
  for (const r of missing) {
    const rings = await fetchOutline(r.id, work, true);
    await sleep(1000); // be gentle with the OpenStreetMap API
    if (!rings) continue;
    if (stateItself.length && !inState(rings, stateItself[0].rings)) continue; // the next state over
    counties.push({ id: r.id, name: r.name, rings });
    added++;
    console.log(`  + ${r.name}`);
  }
  if (!stateItself.length) {
    console.log("  (no state outline: can't check which counties belong to the state)");
    return;
  }
  const stateRings = stateItself[0].rings;
  for (let i = counties.length - 1; i >= 0; i--) {
    if (have.has(counties[i].id) && !inState(counties[i].rings, stateRings)) {
      console.log(`  - ${counties[i].name} (outside ${stateName})`);
      counties.splice(i, 1);
    }
  }
  console.log(`${added} cut-off counties added`);
}

/**
 * A quick "is this point inside" test for one set of rings: edges sorted into latitude bands, so each point is
 * checked against the few edges at its own latitude.
 */
export function insideTester(rings) {
  let s = Infinity, n = -Infinity, w = Infinity, e = -Infinity, edges = 0;
  for (const r of rings)
    for (const [x, y] of r) {
      if (y < s) s = y;
      if (y > n) n = y;
      if (x < w) w = x;
      if (x > e) e = x;
      edges++;
    }
  const count = Math.max(1, Math.min(2000, edges));
  const step = (n - s) / count || 1;
  const rows = Array.from({ length: count + 1 }, () => []);
  for (const r of rings)
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i];
      const [xj, yj] = r[j];
      if (yi === yj) continue;
      for (let k = Math.floor((Math.min(yi, yj) - s) / step), to = Math.floor((Math.max(yi, yj) - s) / step); k <= to; k++)
        rows[Math.min(k, count)].push([xi, yi, xj, yj]);
    }
  return (lon, lat) => {
    if (lat < s || lat > n || lon < w || lon > e) return false;
    let inside = false;
    for (const [xi, yi, xj, yj] of rows[Math.min(Math.floor((lat - s) / step), count)])
      if (yi > lat !== yj > lat && lon < xi + ((lat - yi) * (xj - xi)) / (yj - yi)) inside = !inside;
    return inside;
  };
}

/** New York City is the one city mapped a level up (its five boroughs are counties inside it). */
const isNYC = (stateName, level, name) => stateName === 'New York' && level === '5' && /^(City of )?New York( City)?$/.test(name);

/** Towns whose outline the extract cut off (like repairCounties): fetch the complete ones. */
async function repairCities(work, stateName, cities) {
  const rels = boundaryRelations(readFileSync(join(work, 'bnd.opl'), 'utf8').split('\n'));
  const have = new Set(cities.map((c) => c.id));
  const missing = rels.filter((r) => (r.level === '8' || isNYC(stateName, r.level, r.name)) && !have.has(r.id));
  missing.sort((a, b) => Number(b.level === '5') - Number(a.level === '5'));
  console.log(`${missing.length} town outlines cut off by the extract: fetching them`);
  for (const r of missing.slice(0, 200)) {
    const rings = await fetchOutline(r.id, work);
    await sleep(1000);
    if (rings) cities.push({ id: r.id, name: r.level === '5' ? 'New York City' : r.name, rings });
  }
}

async function main() {
  const [pbf, outDir, stateName] = process.argv.slice(2);
  if (!pbf || !outDir || !stateName) {
    console.error('usage: node scripts/build.mjs <state.osm.pbf> <out-dir> <State Name>');
    process.exit(2);
  }
  const work = resolve(outDir, '.work');
  mkdirSync(work, { recursive: true });
  const built = new Date().toISOString().slice(0, 10);

  // 1. County outlines (admin_level 6 boundaries).
  osmium('tags-filter', pbf, 'r/boundary=administrative', '-o', join(work, 'bnd.pbf'), '--overwrite');
  osmium('export', join(work, 'bnd.pbf'), '-f', 'geojsonseq', '--geometry-types=polygon', '--add-unique-id=type_id', '-o', join(work, 'bnd.geojsonseq'), '--overwrite');
  const counties = [];
  const stateItself = [];
  const cities = []; // incorporated cities and towns (admin_level 8)
  for await (const f of features(join(work, 'bnd.geojsonseq'))) {
    const p = f.properties ?? {};
    const nyc = p.name && isNYC(stateName, p.admin_level, p.name);
    if (!p.name || !(nyc || ['4', '6', '8'].includes(p.admin_level))) continue;
    const id = osmId(f.id, 'r');
    if (id == null) continue;
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const c = { id, name: p.name, rings: polys.flat() };
    if (p.admin_level === '6') counties.push(c);
    else if (nyc) cities.push({ ...c, name: 'New York City' });
    else if (p.admin_level === '8') cities.push(c);
    else if (p.name.toLowerCase() === stateName.toLowerCase()) stateItself.push(c);
  }
  await repairCounties(work, stateName, counties, stateItself);
  await repairCities(work, stateName, cities);
  // Washington, DC has no counties: it counts as its own county (as the Census treats it), like the app.
  if (!counties.length && stateItself.length) counties.push(stateItself[0]);
  console.log(`${stateName}: ${counties.length} counties`);
  if (!counties.length) {
    // e.g. Washington, DC has no counties in the map data: nothing to build.
    console.log(`${stateName}: no counties in the map data, skipping`);
    rmSync(work, { recursive: true, force: true });
    return;
  }
  const locate = buildLocator(counties);
  console.log('county grid ready');
  // Each city goes in the file of every county where it has streets. (Not every county its border touches:
  // the app would download those counties' roads for nothing.) Found while sorting the roads, below.
  const cityMiles = cities.map(() => new Map()); // county -> length of the city's streets there (degrees)
  const cityGrid = new Map(); // ~1 km cell -> cities whose box touches it
  const cellKey = (x, y) => (x + 20000) * 40000 + (y + 10000);
  const inCity = cities.map((c) => insideTester(c.rings));
  cities.forEach((c, k) => {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const r of c.rings)
      for (const [x, y] of r) {
        if (x < w) w = x;
        if (x > e) e = x;
        if (y < s) s = y;
        if (y > n) n = y;
      }
    if (e - w > 180) return; // wraps around the 180° line
    for (let x = Math.floor(w / CELL); x <= Math.floor(e / CELL); x++)
      for (let y = Math.floor(s / CELL); y <= Math.floor(n / CELL); y++) {
        const key = cellKey(x, y);
        if (!cityGrid.has(key)) cityGrid.set(key, []);
        cityGrid.get(key).push(k);
      }
  });
  /** Add a stretch of road to its city's length in that county. */
  const noteCity = (lon, lat, len) => {
    const near = cityGrid.get(cellKey(Math.floor(lon / CELL), Math.floor(lat / CELL)));
    if (!near) return;
    let cs = null;
    for (const k of near) {
      if (!inCity[k](lon, lat)) continue;
      cs ??= locate(lon, lat);
      for (const ci of cs) cityMiles[k].set(ci, (cityMiles[k].get(ci) ?? 0) + len);
    }
  };
  console.log(`${cities.length} cities and towns`);

  // 2. One pass over the state's roads: each road goes to every county it has a point in (like the app's
  //    "roads in this county" query, whole roads kept). Written out in chunks to keep memory low.
  osmium('tags-filter', pbf, 'w/highway', '-o', join(work, 'hw.pbf'), '--overwrite');
  osmium('export', join(work, 'hw.pbf'), '-f', 'geojsonseq', '--geometry-types=linestring', '--add-unique-id=type_id', '-o', join(work, 'hw.geojsonseq'), '--overwrite');
  const bufs = counties.map(() => []);
  const sizes = counties.map(() => 0);
  const roads = counties.map(() => 0);
  const flush = (ci) => {
    if (!bufs[ci].length) return;
    appendFileSync(join(work, `${counties[ci].id}.part`), (sizes[ci] ? ',' : '') + bufs[ci].join(','));
    sizes[ci] += bufs[ci].length;
    bufs[ci] = [];
  };
  let n = 0;
  for await (const f of features(join(work, 'hw.geojsonseq'))) {
    if (osmId(f.id, 'w') == null || f.geometry?.type !== 'LineString') continue;
    const flags = wantRoad(f.properties ?? {});
    const coords = f.geometry.coordinates;
    if (flags == null || coords.length < 2) continue;
    const hit = new Set();
    for (const [lon, lat] of coords) for (const ci of locate(lon, lat)) hit.add(ci);
    if (!hit.size) continue;
    for (let k = 1; k < coords.length; k++) noteCity((coords[k - 1][0] + coords[k][0]) / 2, (coords[k - 1][1] + coords[k][1]) / 2, Math.hypot((coords[k][0] - coords[k - 1][0]) * 0.77, coords[k][1] - coords[k - 1][1]));
    const enc = [];
    encodeWay(flags, coords, enc);
    const text = enc.join(',');
    for (const ci of hit) {
      bufs[ci].push(text);
      roads[ci]++;
      if (bufs[ci].length >= 2000) flush(ci);
    }
    if (++n % 200000 === 0) console.log(`${n} roads sorted`);
  }
  counties.forEach((_, ci) => flush(ci));

  // Under 0.5% of its streets is just a road running along the county line, not really part of the city there.
  const cityCounties = cityMiles.map((m) => {
    const all = [...m.values()].reduce((a, b) => a + b, 0);
    return new Set([...m].filter(([, len]) => len >= all * 0.005).map(([ci]) => ci));
  });
  const citiesByCounty = counties.map(() => []);
  cities.forEach((city, k) => {
    const outline = encodeOutline(city.rings);
    if (!outline.length || !cityCounties[k].size) return;
    const entry = { id: city.id, name: city.name, counties: [...cityCounties[k]].map((ci) => counties[ci].id), outline };
    for (const ci of cityCounties[k]) citiesByCounty[ci].push(entry);
  });
  console.log(`${citiesByCounty.reduce((a, l) => a + l.length, 0)} city entries; ${cityCounties.filter((x) => x.size > 1).length} cities span counties`);

  // 3. Write each county's file.
  const index = [];
  counties.forEach((c, ci) => {
    const part = join(work, `${c.id}.part`);
    const body = sizes[ci] ? readFileSync(part, 'utf8') : '';
    const head = JSON.stringify({ v: 1, built, state: stateName, county: c.name, id: c.id, outline: encodeOutline(c.rings), cities: citiesByCounty[ci] });
    writeFileSync(join(outDir, `${c.id}.json`), `${head.slice(0, -1)},"enc":[${body}]}`);
    index.push({ id: c.id, county: c.name, roads: roads[ci] });
  });
  index.sort((a, b) => a.county.localeCompare(b.county));
  writeFileSync(join(outDir, 'counties.json'), JSON.stringify({ v: 1, built, state: stateName, counties: index }));
  rmSync(work, { recursive: true, force: true });
  console.log(`${stateName}: wrote ${index.length} county files, ${n} roads`);
}

if (process.argv[1]?.endsWith('build.mjs')) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
