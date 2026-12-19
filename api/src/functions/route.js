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
- deliverBy: the latest delivery time if the ticket gives one ("by noon", "before 3pm", "9-12"), as 24-hour HH:MM, else ""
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
  const leaveAsked = Date.parse(d.leave);
  const leaveMs = Number.isFinite(leaveAsked) && leaveAsked > Date.now() ? leaveAsked : Date.now();
  const deadline = new Map();
  for (const x of (Array.isArray(d.stops) ? d.stops : [])) { const t = Date.parse(x && x.deadline); if (Number.isFinite(t)) deadline.set(clean(x.id, 60), t); }

  async function google(order, optimize) {
    const body = {
      origin: startWp, destination: startWp,
      intermediates: order.map((i) => ({ address: stops[i].address })),
      travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', optimizeWaypointOrder: optimize,
      languageCode: 'en-US', units: 'IMPERIAL',
    };
    if (leaveMs > Date.now() + 60_000) body.departureTime = new Date(leaveMs).toISOString();
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': process.env.GOOGLE_MAPS_KEY,
        'X-Goog-FieldMask': 'routes.optimizedIntermediateWaypointIndex,routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters,routes.legs.startLocation,routes.legs.endLocation,routes.legs.polyline.encodedPolyline',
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
      const err = new Error('google'); err.reply = { ok: false, code: 'upstream', error: `${msg} Google said: ${why}` }; throw err;
    }
    await addSpend(PLAN_COST, true).catch((e) => context.error(e));
    const r = j.routes[0];
    const opt = optimize && Array.isArray(r.optimizedIntermediateWaypointIndex) && r.optimizedIntermediateWaypointIndex.length === order.length
      ? r.optimizedIntermediateWaypointIndex.map((k) => order[k]) : order;
    const legs = (r.legs || []).map((l) => ({
      seconds: secs(l.duration),
      minutes: Math.round(secs(l.duration) / 60),
      usualMinutes: Math.round(secs(l.staticDuration || l.duration) / 60),
      miles: Math.round(((l.distanceMeters || 0) / 1609.344) * 10) / 10,
      end: l.endLocation && l.endLocation.latLng ? { lat: l.endLocation.latLng.latitude, lng: l.endLocation.latLng.longitude } : null,
      polyline: (l.polyline && l.polyline.encodedPolyline) || '',
    }));
    // arrival times (5 minutes at each stop) and lateness against deliver-by times
    let t = leaveMs, lateMin = 0; const arrive = [], late = [];
    opt.forEach((k, i) => {
      t += (legs[i] ? legs[i].seconds : 0) * 1000; arrive.push(new Date(t).toISOString());
      const dl = deadline.get(stops[k].id);
      if (dl && t > dl) { late.push(stops[k].id); lateMin += (t - dl) / 60000; }
      t += 5 * 60000;
    });
    const s0 = r.legs && r.legs[0] && r.legs[0].startLocation && r.legs[0].startLocation.latLng;
    const total = legs.reduce((a, l) => a + l.seconds, 0);
    return { order: opt, legs, arrive, late, lateMin, total, start: s0 ? { lat: s0.latitude, lng: s0.longitude } : null };
  }

  let plan;
  try {
    plan = await google(stops.map((_, i) => i), true);
    // Fastest order misses a deliver-by time: try putting deadline stops first (in fastest order, then by deadline)
    if (plan.late.length) {
      const has = (k) => deadline.has(stops[k].id);
      const tries = [
        [...plan.order.filter(has), ...plan.order.filter((k) => !has(k))],
        [...plan.order.filter(has).sort((a, b) => deadline.get(stops[a].id) - deadline.get(stops[b].id)), ...plan.order.filter((k) => !has(k))],
      ];
      const seen = new Set([plan.order.join(',')]);
      for (const o of tries) {
        if (seen.has(o.join(','))) continue; seen.add(o.join(','));
        const p2 = await google(o, false);
        if (p2.lateMin < plan.lateMin - 0.5) { p2.reordered = true; plan = p2; }
        if (!plan.late.length) break;
      }
    }
  } catch (e) {
    if (e.reply) return reply(502, e.reply);
    throw e;
  }
  const n = stops.length;
  return reply(200, {
    ok: true,
    order: plan.order.map((i) => stops[i].id),
    legs: plan.legs.slice(0, n).map(({ seconds, ...l }) => l),
    returnLeg: plan.legs[n] ? (({ seconds, ...l }) => l)(plan.legs[n]) : null,
    start: plan.start,
    arrive: plan.arrive,
    late: plan.late,
    reordered: !!plan.reordered,
    departure: new Date(leaveMs).toISOString(),
  });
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
