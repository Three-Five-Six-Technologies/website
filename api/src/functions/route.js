// Delivery route planner backend (threefivesixtech.com/route).
//   POST /api/route-check  { code }                      -> is the access code good, is the planner running
//   POST /api/route-read   { code, images: [base64 jpeg] } -> tickets Claude read from up to 3 photos
//   POST /api/route-plan   { code, start, back, leave, stops: [{id, address}] }
//                                                         -> fastest stop order from Google, with live traffic
//
// Access needs a code from ROUTE_ACCESS_CODES. Every call adds its cost to a monthly
// total in Azure Table storage, and the planner pauses itself once that total reaches
// ROUTE_MONTHLY_CAP_USD. App settings (set by setup/route-setup.sh):
//   ANTHROPIC_API_KEY, GOOGLE_MAPS_KEY, ROUTE_ACCESS_CODES, ROUTE_STORAGE, ROUTE_MONTHLY_CAP_USD
const { app } = require('@azure/functions');
const { TableClient, odata } = require('@azure/data-tables');
const { BlobServiceClient } = require('@azure/storage-blob');
const crypto = require('node:crypto');

const DOMAIN = 'threefivesixtech.com';
const ALLOWED_ORIGINS = [`https://${DOMAIN}`, `https://www.${DOMAIN}`];
const MODEL = process.env.ROUTE_MODEL || 'claude-sonnet-5-5';
// Claude Sonnet 5.5 list price per million tokens; override in app settings if it changes.
const PRICE_IN = Number(process.env.ROUTE_PRICE_IN_PER_MTOK || 2);
const PRICE_OUT = Number(process.env.ROUTE_PRICE_OUT_PER_MTOK || 10);
// Counted per route even though Google's monthly free allowance usually covers it, so the cap errs on the safe side.
const PLAN_COST = Number(process.env.ROUTE_PLAN_COST_USD || 0.015);
const CAP = Number(process.env.ROUTE_MONTHLY_CAP_USD || 10);
const MAX_STOPS = 25;
const PLACES_COST = Number(process.env.ROUTE_PLACES_COST_USD || 0.003);

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function codeOk(c) {
  const given = Buffer.from(clean(c, 64));
  if (given.length < 4) return false;
  return (process.env.ROUTE_ACCESS_CODES || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .some((x) => { const b = Buffer.from(x); return b.length === given.length && crypto.timingSafeEqual(b, given); });
}

// ---- monthly spend, kept in Azure Table storage ----
let table, tableReady = false;
const month = () => new Date().toISOString().slice(0, 7);
function usageTable() {
  if (!table) {
    if (!process.env.ROUTE_STORAGE) throw new Error('ROUTE_STORAGE is not set');
    table = TableClient.fromConnectionString(process.env.ROUTE_STORAGE, 'routeusage');
  }
  return table;
}
async function spent() {
  const t = usageTable();
  if (!tableReady) {
    try { await t.createTable(); } catch (e) { if (e.statusCode !== 409) throw e; }
    tableReady = true;
  }
  try {
    const e = await t.getEntity('spend', month());
    return { usd: Number(e.usd) || 0, runs: Number(e.runs) || 0, etag: e.etag };
  } catch (e) {
    if (e.statusCode === 404) return { usd: 0, runs: 0, etag: null };
    throw e;
  }
}
async function addSpend(usd, run) {
  for (let i = 0; i < 5; i++) {
    const s = await spent();
    const row = { partitionKey: 'spend', rowKey: month(), usd: s.usd + usd, runs: s.runs + (run ? 1 : 0) };
    try {
      if (s.etag) await usageTable().updateEntity(row, 'Replace', { etag: s.etag });
      else await usageTable().createEntity(row);
      return;
    } catch (e) {
      if (e.statusCode !== 412 && e.statusCode !== 409) throw e; // someone else wrote first: read again
    }
  }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return null;
}

function endpoint(name, handler, opts = {}) {
  app.http(name, {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
      const reply = (status, body) => ({ status, jsonBody: body });
      const origin = request.headers.get('origin') || '';
      if (process.env.ALLOW_ANY_ORIGIN !== 'true' && !ALLOWED_ORIGINS.includes(origin)) {
        return reply(403, { ok: false, error: 'Forbidden' });
      }
      let data;
      try { data = await request.json(); } catch { return reply(400, { ok: false, error: 'Bad request' }); }
      if (!(process.env.ROUTE_ACCESS_CODES || '').trim()) return reply(503, { ok: false, code: 'not_setup', error: "The planner isn't set up yet." });
      if (!codeOk(data && data.code)) return reply(401, { ok: false, code: 'bad_code', error: "That access code isn't valid." });

      let s;
      try { s = await spent(); } catch (e) {
        context.error(e);
        return reply(503, { ok: false, code: 'not_setup', error: "The planner isn't set up yet." });
      }
      if (s.usd >= CAP && !opts.ignoreCap) {
        return reply(429, { ok: false, code: 'paused', error: 'The planner reached its monthly limit and is paused until the 1st.' });
      }
      try {
        return await handler(data, reply, context, s);
      } catch (e) {
        context.error(e);
        const why = String((e && (e.code || e.name)) || '') + (e && e.message ? ': ' + String(e.message).replace(/AIza[0-9A-Za-z_-]{20,}|sk-ant-[\w-]+|AccountKey=[^;]+/g, '[secret]').slice(0, 200) : '');
        return reply(502, { ok: false, code: 'upstream', error: 'Something went wrong. Try again.' + (why ? ' (' + why + ')' : '') });
      }
    },
  });
}

endpoint('route-check', async (_d, reply) => reply(200, { ok: true }));

const READ_PROMPT = `These photos show paper delivery tickets. Read every ticket you can see. Tickets often overlap, and the same ticket can show up in more than one photo: list each order number once, and skip a ticket whose recipient address is mostly hidden.
For each ticket give:
- order: the order number as printed
- recipient: the recipient's name as printed
- company: a business name or "C/O" line, else ""
- address: the street line only
- city, state, zip
- phone: the recipient's phone (not the "Sold To" phone)
- date: the delivery date as YYYY-MM-DD
- product: the item ordered, in a few words
- notes: delivery instructions on the ticket, such as "Please knock loudly", "Saturday okay", or a number to call if it can't be delivered. Leave out substitution wording like "similar" or "same color harmony".
- isBusiness: true if it goes to a business, office, hospital or "C/O" a company
- unsure: names of any fields you could not read clearly, else []
Ignore other handwriting such as times, initials or check marks, unless it is a delivery instruction.
Answer with JSON only: {"tickets":[...]}`;

endpoint('route-read', async (d, reply, context) => {
  if (!process.env.ANTHROPIC_API_KEY) return reply(503, { ok: false, code: 'not_setup', error: "The planner isn't set up yet." });
  const imgs = Array.isArray(d.images) ? d.images.slice(0, 3) : [];
  if (!imgs.length) return reply(400, { ok: false, error: 'No photos were sent.' });
  const content = [];
  for (const b64 of imgs) {
    if (typeof b64 !== 'string' || b64.length > 2_500_000 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
      return reply(400, { ok: false, code: 'image_rejected', error: 'A photo was too large or not a picture.' });
    }
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } });
  }
  content.push({ type: 'text', text: READ_PROMPT });

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, messages: [{ role: 'user', content }] }),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) {
    context.error(`Anthropic ${res.status}: ${JSON.stringify(j).slice(0, 500)}`);
    return reply(502, { ok: false, code: 'upstream', error: "Couldn't read the photos right now. Try again." });
  }
  const u = (j && j.usage) || {};
  await addSpend(((u.input_tokens || 0) * PRICE_IN + (u.output_tokens || 0) * PRICE_OUT) / 1e6, false).catch((e) => context.error(e));
  const text = ((j && j.content) || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const parsed = parseJson(text);
  return reply(200, { ok: true, tickets: Array.isArray(parsed && parsed.tickets) ? parsed.tickets : [] });
});

const secs = (v) => (typeof v === 'string' ? Number(v.replace(/s$/, '')) || 0 : 0);

endpoint('route-plan', async (d, reply, context) => {
  if (!process.env.GOOGLE_MAPS_KEY) return reply(503, { ok: false, code: 'not_setup', error: "The planner isn't set up yet." });
  const start = clean(d.start, 300);
  const stops = (Array.isArray(d.stops) ? d.stops : []).slice(0, MAX_STOPS)
    .map((s) => ({ id: clean(s && s.id, 60), address: clean(s && s.address, 300) }))
    .filter((s) => s.id && s.address);
  if (!start || !stops.length) return reply(400, { ok: false, error: 'Add a start address and at least one stop.' });

  // Always plan the loop back to the start; when the driver isn't going back, the last leg is dropped.
  const ll = start.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/);
  const startWp = ll ? { location: { latLng: { latitude: Number(ll[1]), longitude: Number(ll[2]) } } } : { address: start };
  const body = {
    origin: startWp,
    destination: startWp,
    intermediates: stops.map((s) => ({ address: s.address })),
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
    optimizeWaypointOrder: true,
    languageCode: 'en-US',
    units: 'IMPERIAL',
  };
  const leave = Date.parse(d.leave);
  if (Number.isFinite(leave) && leave > Date.now() + 60_000) body.departureTime = new Date(leave).toISOString();

  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': process.env.GOOGLE_MAPS_KEY,
      'X-Goog-FieldMask': 'routes.optimizedIntermediateWaypointIndex,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters,routes.legs.startLocation,routes.legs.endLocation,routes.legs.polyline.encodedPolyline',
    },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || !Array.isArray(j.routes) || !j.routes.length) {
    context.error(`Google ${res.status}: ${JSON.stringify(j).slice(0, 500)}`);
    const g = (j && j.error) || {};
    let why = [g.status, String(g.message || '').replace(/AIza[0-9A-Za-z_-]{20,}/g, '[key]').slice(0, 300)].filter(Boolean).join(': ');
    if (!why) why = res.ok ? `no route came back (HTTP 200, reply: ${JSON.stringify(j).slice(0, 160)})` : `HTTP ${res.status}${j ? '' : ', reply was not JSON'}`;
    const msg = res.status === 400 && /address|waypoint|geocod|location/i.test(why)
      ? "Google couldn't find one of the addresses. Check the street, city and ZIP on each stop."
      : "Couldn't plan the route right now.";
    return reply(502, { ok: false, code: 'upstream', error: why ? `${msg} Google said: ${why}` : `${msg} Try again.` });
  }
  await addSpend(PLAN_COST, true).catch((e) => context.error(e));

  const r = j.routes[0];
  const idx = Array.isArray(r.optimizedIntermediateWaypointIndex) && r.optimizedIntermediateWaypointIndex.length === stops.length
    ? r.optimizedIntermediateWaypointIndex : stops.map((_, i) => i);
  const legs = (r.legs || []).map((l) => ({
    minutes: Math.round(secs(l.duration) / 60),
    usualMinutes: Math.round(secs(l.staticDuration || l.duration) / 60),
    miles: Math.round(((l.distanceMeters || 0) / 1609.344) * 10) / 10,
    end: l.endLocation && l.endLocation.latLng ? { lat: l.endLocation.latLng.latitude, lng: l.endLocation.latLng.longitude } : null,
    polyline: (l.polyline && l.polyline.encodedPolyline) || '',
  }));
  const s0 = r.legs && r.legs[0] && r.legs[0].startLocation && r.legs[0].startLocation.latLng;
  return reply(200, {
    ok: true,
    order: idx.map((i) => stops[i].id),
    legs: legs.slice(0, stops.length),
    returnLeg: legs[stops.length] || null,
    start: s0 ? { lat: s0.latitude, lng: s0.longitude } : null,
    departure: body.departureTime || new Date().toISOString(),
  });
});

// ---- delivery records: proof photos and signatures, searchable by the shop ----
// Records live in table "deliveries" and images in private blob container "deliveryproof".
// Nothing is public: every read needs the access code. A daily timer deletes records,
// photos and signatures older than ROUTE_KEEP_DAYS (default 365).
const KEEP_DAYS = Number(process.env.ROUTE_KEEP_DAYS || 365);
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
let dtable, dReady = false, container, cReady = false;
async function deliveries() {
  if (!dtable) dtable = TableClient.fromConnectionString(process.env.ROUTE_STORAGE, 'deliveries');
  if (!dReady) { try { await dtable.createTable(); } catch (e) { if (e.statusCode !== 409) throw e; } dReady = true; }
  return dtable;
}
async function proofs() {
  if (!container) container = BlobServiceClient.fromConnectionString(process.env.ROUTE_STORAGE).getContainerClient('deliveryproof');
  if (!cReady) { await container.createIfNotExists(); cReady = true; } // private by default
  return container;
}
const FIELDS = ['order', 'recipient', 'company', 'address', 'city', 'state', 'zip', 'phone', 'product', 'notes', 'date', 'signedBy', 'deliveredAt'];

endpoint('route-proof-save', async (d, reply) => {
  const id = clean(d.id, 100);
  if (!ID_RE.test(id)) return reply(400, { ok: false, error: 'Bad record id.' });
  const r = d.record || {};
  const row = { partitionKey: 'd', rowKey: id };
  for (const f of FIELDS) if (typeof r[f] === 'string') row[f] = clean(r[f], f === 'notes' ? 500 : 200);
  const ms = Date.parse(row.deliveredAt || '');
  row.deliveredMs = Number.isFinite(ms) ? ms : Date.now();
  if (Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lng))) { row.lat = Number(r.lat); row.lng = Number(r.lng); }
  const c = await proofs();
  for (const [key, name, type] of [['photo', 'photo.jpg', 'image/jpeg'], ['sig', 'signature.png', 'image/png']]) {
    const b64 = d[key];
    if (typeof b64 !== 'string' || !b64) continue;
    if (b64.length > 4_000_000 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return reply(400, { ok: false, error: 'That image is too large.' });
    const buf = Buffer.from(b64, 'base64');
    await c.getBlockBlobClient(`${id}/${name}`).uploadData(buf, { blobHTTPHeaders: { blobContentType: type } });
    row[key === 'photo' ? 'hasPhoto' : 'hasSig'] = true;
  }
  await (await deliveries()).upsertEntity(row, 'Merge');
  return reply(200, { ok: true });
}, { ignoreCap: true });

endpoint('route-orders', async (d, reply) => {
  const words = clean(d.q, 120).toLowerCase().split(/\s+/).filter(Boolean);
  const t = await deliveries();
  const rows = [];
  for await (const e of t.listEntities({ queryOptions: { filter: odata`PartitionKey eq 'd'` } })) {
    const hay = FIELDS.map((f) => e[f] || '').join(' ').toLowerCase().replace(/[^a-z0-9#@. ]/g, ' ') + ' ' + String(e.phone || '').replace(/\D/g, '');
    if (words.every((w) => hay.includes(w.replace(/[^a-z0-9#@.]/g, '')))) {
      const o = { id: e.rowKey, deliveredMs: e.deliveredMs, hasPhoto: !!e.hasPhoto, hasSig: !!e.hasSig, lat: e.lat, lng: e.lng };
      for (const f of FIELDS) o[f] = e[f] || '';
      rows.push(o);
    }
    if (rows.length > 5000) break;
  }
  rows.sort((a, b) => (b.deliveredMs || 0) - (a.deliveredMs || 0));
  return reply(200, { ok: true, total: rows.length, orders: rows.slice(0, 100), keepDays: KEEP_DAYS });
}, { ignoreCap: true });

endpoint('route-proof-get', async (d, reply) => {
  const id = clean(d.id, 100);
  const kind = d.kind === 'sig' ? 'signature.png' : 'photo.jpg';
  if (!ID_RE.test(id)) return reply(400, { ok: false, error: 'Bad record id.' });
  const blob = (await proofs()).getBlockBlobClient(`${id}/${kind}`);
  try {
    const buf = await blob.downloadToBuffer();
    return reply(200, { ok: true, type: kind.endsWith('png') ? 'image/png' : 'image/jpeg', data: buf.toString('base64') });
  } catch (e) {
    if (e.statusCode === 404) return reply(404, { ok: false, error: 'No image saved for this delivery.' });
    throw e;
  }
}, { ignoreCap: true });

app.timer('route-cleanup', {
  schedule: '0 15 9 * * *', // daily, 09:15 UTC
  handler: async (_t, context) => {
    if (!process.env.ROUTE_STORAGE) return;
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    const t = await deliveries(), c = await proofs();
    let n = 0;
    for await (const e of t.listEntities({ queryOptions: { filter: odata`PartitionKey eq 'd'` } })) {
      if (!(Number(e.deliveredMs) < cutoff)) continue;
      await c.getBlockBlobClient(`${e.rowKey}/photo.jpg`).deleteIfExists();
      await c.getBlockBlobClient(`${e.rowKey}/signature.png`).deleteIfExists();
      await t.deleteEntity('d', e.rowKey);
      n++;
    }
    context.log(`route-cleanup removed ${n} deliveries older than ${KEEP_DAYS} days`);
  },
});

// Address suggestions for the start field (Places API (New) autocomplete).
endpoint('route-places', async (d, reply, context) => {
  if (!process.env.GOOGLE_MAPS_KEY) return reply(503, { ok: false, code: 'not_setup', error: "The planner isn't set up yet." });
  const q = clean(d.q, 200);
  if (q.length < 4) return reply(200, { ok: true, suggestions: [] });
  const body = { input: q, includedRegionCodes: ['us'] };
  const session = clean(d.session, 64);
  if (/^[A-Za-z0-9-]{8,64}$/.test(session)) body.sessionToken = session;
  const lat = Number(d.lat), lng = Number(d.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: 50000 } };
  const res = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': process.env.GOOGLE_MAPS_KEY, 'X-Goog-FieldMask': 'suggestions.placePrediction.text.text' },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) {
    context.error(`Places ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
    return reply(502, { ok: false, code: 'upstream', error: 'Address suggestions are not available right now.' });
  }
  await addSpend(PLACES_COST, false).catch((e) => context.error(e));
  const suggestions = ((j && j.suggestions) || []).map((x) => x.placePrediction && x.placePrediction.text && x.placePrediction.text.text).filter(Boolean).slice(0, 5)
    .map((t) => t.replace(/, USA$/, ''));
  return reply(200, { ok: true, suggestions });
});
