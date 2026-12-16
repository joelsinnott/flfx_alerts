// Checks Flatfox for new flats in the city of Zürich and pushes each one to ntfy.
import { readFile, writeFile } from 'node:fs/promises';

const CFG = { maxPrice: 2250, minRooms: 2 };
const ZIPS = {8001:'Altstadt',8002:'Enge',8003:'Wiedikon',8004:'Aussersihl',8005:'Industriequartier',8006:'Ober-/Unterstrass',8008:'Riesbach',8032:'Hottingen/Hirslanden',8037:'Wipkingen',8038:'Wollishofen',8041:'Leimbach',8044:'Fluntern',8045:'Friesenberg/Binz',8046:'Affoltern',8047:'Albisrieden',8048:'Altstetten',8049:'Höngg',8050:'Oerlikon',8051:'Schwamendingen',8052:'Seebach',8053:'Witikon',8055:'Friesenberg',8057:'Unterstrass/Milchbuck',8064:'Altstetten/Grünau'};
const NOT_CITY = /gockhausen|dübendorf|dubendorf/i;
const SUSPECT = /befristet|temporär|temporaer|möbliert|moebliert|untermiete|zwischenmiete|furnished|temporary|sublet|fixed[- ]term|\bWG\b/i;
const API = 'https://flatfox.ch/api/v1/public-listing/';
const FF = 'https://flatfox.ch';
const SEEN_FILE = 'seen.json';
const MAX_PUSHES = 15;

const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error('NTFY_TOPIC secret is not set'); process.exit(1); }

const abs = u => /^https?:\/\//.test(u || '') ? u : FF + u;
const chf = n => "CHF " + Math.round(n).toLocaleString('de-CH');

async function getJson(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (r.ok) return await r.json();
      console.warn(`HTTP ${r.status} for ${url}`);
    } catch (e) { console.warn(`${e.message} for ${url}`); }
    await new Promise(res => setTimeout(res, 2000));
  }
  return null;
}

async function fetchZip(zip) {
  const out = [];
  let url = API + '?' + new URLSearchParams({ object_category: 'APARTMENT', offer_type: 'RENT', zipcode: zip, max_price: CFG.maxPrice, min_rooms: CFG.minRooms, is_furnished: 'false', is_temporary: 'false', expand: 'images', limit: 100 });
  while (url) {
    const j = await getJson(url);
    if (!j) return { ok: false, out };
    out.push(...(j.results || []));
    url = j.next;
  }
  return { ok: true, out };
}

function keep(d) {
  if (d.object_category !== 'APARTMENT' || d.offer_type !== 'RENT') return false;
  if (d.is_furnished || d.is_temporary || d.object_type === 'FURNISHED_FLAT') return false;
  if (NOT_CITY.test(d.city || '') || !(d.zipcode in ZIPS)) return false;
  const p = d.rent_gross || d.price_display;
  if (p == null || p > CFG.maxPrice || +d.number_of_rooms < CFG.minRooms) return false;
  if (SUSPECT.test(`${d.description_title || ''} ${d.description || ''} ${d.short_title || ''}`)) return false;
  return true;
}

function moveIn(d) {
  if (d.moving_date_type === 'imm') return 'Available now';
  if (d.moving_date) { const [y, m, dd] = d.moving_date.split('-'); return `From ${dd}.${m}.${y}`; }
  return 'By arrangement';
}

async function push(msg) {
  const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic, ...msg }) });
  if (!r.ok) console.warn(`ntfy HTTP ${r.status}: ${await r.text()}`);
}

function toMessage(d) {
  const size = d.surface_living || d.space_display;
  const street = d.street || (d.public_address || '').split(',')[0];
  const img = (d.images || []).find(i => typeof i === 'object');
  return {
    title: [chf(d.rent_gross || d.price_display), `${+d.number_of_rooms} rooms`, size ? `${size} m²` : null].filter(Boolean).join(' · '),
    message: `${ZIPS[d.zipcode]} · ${street}\n${moveIn(d)}`,
    click: abs(d.url),
    ...(img ? { attach: abs(img.url_listing_search || img.url_thumb_m || img.url) } : {}),
  };
}

const results = await Promise.all(Object.keys(ZIPS).map(fetchZip));
const failed = results.filter(r => !r.ok).length;
if (failed === results.length) { console.error('Flatfox unreachable, skipping this run'); process.exit(0); }
if (failed) console.warn(`${failed} postcode(s) failed this run`);

const current = new Map();
for (const d of results.flatMap(r => r.out)) if (keep(d)) current.set(d.pk, d);

let seen = null;
try { seen = JSON.parse(await readFile(SEEN_FILE, 'utf8')); } catch { /* first run */ }

if (!Array.isArray(seen)) {
  await writeFile(SEEN_FILE, JSON.stringify([...current.keys()]) + '\n');
  await push({ title: 'Flatfox alerts on', message: `Watching ${current.size} current listings` });
  console.log(`First run: stored ${current.size} listings`);
  process.exit(0);
}

const seenSet = new Set(seen);
const fresh = [...current.values()]
  .filter(d => !seenSet.has(d.pk))
  .sort((a, b) => new Date(a.published || a.created) - new Date(b.published || b.created));

for (const d of fresh.slice(0, MAX_PUSHES)) await push(toMessage(d));
if (fresh.length > MAX_PUSHES) await push({ title: `${fresh.length - MAX_PUSHES} more new listings`, message: 'Open your Zürich flats page', click: FF });

if (fresh.length) {
  const next = [...seen, ...fresh.map(d => d.pk)].slice(-5000);
  await writeFile(SEEN_FILE, JSON.stringify(next) + '\n');
}
console.log(`${current.size} matching, ${fresh.length} new`);
