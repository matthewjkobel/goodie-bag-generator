// api/product.js — Creators API product details by ASIN (v3.1, North America)
// ---------------------------------------------------------------------------
// GET /api/product?asins=B0GF86PSNH,B0HGFPRB8L   →   { items, notFound }
//
// Returns the listing facts needed to write a product brief: title, brand,
// the "About this item" features, and whatever product / technical /
// manufacture info Amazon returns for the ASIN. Also the price and stock status
// of its main offer (price, priceDisplay, availability, availabilityMessage,
// inStock), in the same form as api/find.js. Those two can be up to a day old.
//
// Why this exists: api/enrich.js searches by keyword and returns only title,
// price, image and link. This looks up exact ASINs and returns the details.
//
// Limits (the endpoint is open, like /api/enrich, so keep it cheap to serve):
//   - ASINs only: 10 characters, A-Z and 0-9. Anything else is rejected.
//   - At most 10 ASINs per request (one getItems call).
//   - Results and misses are cached in Upstash for 1 day (price and stock move).
//   - One live Amazon call per request, followed by the same 1.1s pause that
//     api/enrich.js uses to stay under 1 request per second.
//
// Uses the same env vars as api/enrich.js. No new secrets.
// ---------------------------------------------------------------------------

import { Redis } from "@upstash/redis";

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

// ── Config (matches api/enrich.js) ───────────────────────────────────────────
const TOKEN_URL   = "https://api.amazon.com/auth/o2/token";        // v3.1, NA (LwA)
const API_URL     = "https://creatorsapi.amazon/catalog/v1/getItems";
const MARKETPLACE = "www.amazon.com";
const PARTNER_TAG = "smawormom06-20";
const CACHE_TTL   = 60 * 60 * 24;       // a day: price and stock move
const MISS_TTL    = 60 * 60 * 24;       // remember unknown ASINs for a day
const MAX_ASINS   = 10;                 // getItems accepts up to 10 per call
const VALID_ASIN  = /^[A-Z0-9]{10}$/;

const RESOURCES = [
  "itemInfo.title",
  "itemInfo.byLineInfo",
  "itemInfo.features",
  "itemInfo.productInfo",
  "itemInfo.technicalInfo",
  "itemInfo.manufactureInfo",
  "parentASIN",
  "offersV2.listings.price",
  "offersV2.listings.availability",
];

// ── In-memory token cache (module scope), same pattern as api/enrich.js ──────
let tokenCache = { value: null, expiresAt: 0 };

async function getToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.value;
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: process.env.CREATORS_CLIENT_ID,
      client_secret: process.env.CREATORS_CLIENT_SECRET,
      scope: "creatorsapi::default",
    }),
  });
  if (!r.ok) throw new Error(`Token request failed: ${r.status}`);
  const j = await r.json();
  tokenCache = { value: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
  return tokenCache.value;
}

// Keep only what a brief needs. Sub-objects are passed through as Amazon
// returns them, so nothing here depends on a field path we have not seen.
function shape(hit) {
  const info = hit.itemInfo || {};
  const listing = hit.offersV2?.listings?.[0];
  const availability = listing ? (listing.availability?.type || "UNKNOWN") : "NO_OFFER";
  return {
    asin: hit.asin,
    parentASIN: hit.parentASIN || null,
    detailPageURL: hit.detailPageURL || null,       // carries the partner tag
    title: info.title?.displayValue || null,
    brand: info.byLineInfo?.brand?.displayValue || null,
    features: info.features?.displayValues || [],
    productInfo: info.productInfo || null,
    technicalInfo: info.technicalInfo || null,
    manufactureInfo: info.manufactureInfo || null,
    price: listing?.price?.money?.amount ?? null,
    priceDisplay: listing?.price?.money?.displayAmount ?? null,
    availability,                                   // NO_OFFER when Amazon returned no offer
    availabilityMessage: listing?.availability?.message || null,
    inStock: availability === "IN_STOCK" || availability === "IN_STOCK_SCARCE",
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const raw = String(req.query?.asins || "");
  const asins = [...new Set(raw.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))];
  if (asins.length === 0) return res.status(400).json({ error: "asins required, comma-separated" });
  if (asins.length > MAX_ASINS) return res.status(400).json({ error: `at most ${MAX_ASINS} asins per request` });
  if (!asins.every(a => VALID_ASIN.test(a))) return res.status(400).json({ error: "each asin must be 10 characters, A-Z and 0-9" });

  try {
    const found = {};        // asin → product
    const notFound = [];
    const toFetch = [];

    // Cache first. A cache failure falls through to a live lookup.
    for (const asin of asins) {
      let cached = null;
      try { cached = await redis.get(`gbg:asin2:${asin}`); } catch { /* ignore */ }
      if (cached && cached.miss) notFound.push(asin);
      else if (cached) found[asin] = { ...cached, cached: true };
      else toFetch.push(asin);
    }

    if (toFetch.length > 0) {
      const token = await getToken();
      const r = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "x-marketplace": MARKETPLACE,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          itemIds: toFetch,
          itemIdType: "ASIN",
          marketplace: MARKETPLACE,
          partnerTag: PARTNER_TAG,
          resources: RESOURCES,
        }),
      });
      if (!r.ok) return res.status(502).json({ error: `Amazon lookup failed: ${r.status}` });

      const j = await r.json();
      const hits = j?.itemsResult?.items || [];
      for (const hit of hits) {
        if (!hit?.asin) continue;
        const product = shape(hit);
        found[hit.asin] = { ...product, cached: false };
        try { await redis.set(`gbg:asin2:${hit.asin}`, product, { ex: CACHE_TTL }); } catch { /* ignore */ }
      }
      for (const asin of toFetch) {
        if (found[asin]) continue;
        notFound.push(asin);
        try { await redis.set(`gbg:asin2:${asin}`, { miss: true }, { ex: MISS_TTL }); } catch { /* ignore */ }
      }
      // Pause after a live call, as api/enrich.js does, to respect 1 request per second.
      await new Promise(resolve => setTimeout(resolve, 1100));
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      items: asins.filter(a => found[a]).map(a => found[a]),   // same order as requested
      notFound,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
