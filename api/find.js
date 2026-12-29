// api/find.js — find Amazon products by keyword, and list a product's colors/sizes
// ---------------------------------------------------------------------------
// GET /api/find?q=plaid+accent+chair              →  up to 10 matches
// GET /api/find?q=accent+chair&brand=COLAMY&page=2
// GET /api/find?variations=B0B2VNKGJR             →  that product's colors/sizes
// GET /api/find?variations=B0B2VNKGJR&page=2
//
// Why this exists: matching a product seen on video to its exact listing means
// comparing photos across several candidates, then picking the right color.
// api/enrich.js keeps only the first search hit, and api/product.js needs the
// ASIN up front. This returns every candidate with its listing photos.
//
// Not used by the Goodie Bag Generator itself.
//
// Each match also carries Amazon's price and stock status for its main offer:
//   price, priceDisplay   the featured offer's price (null when there is none)
//   availability          IN_STOCK, IN_STOCK_SCARCE, OUT_OF_STOCK, LEADTIME,
//                         PREORDER, AVAILABLE_DATE, UNAVAILABLE or UNKNOWN as
//                         Amazon reports it, or NO_OFFER when Amazon returned
//                         no offer at all
//   inStock               true only for IN_STOCK and IN_STOCK_SCARCE
// Both can be up to a day old (see the cache below), so check the page before
// relying on them.
//
// Limits (the endpoint is open, like /api/product, so keep it cheap to serve):
//   - One live Amazon call per request, then the same 1.1s pause the other
//     endpoints use to stay under 1 request per second.
//   - Results, including empty ones, are cached in Upstash for 1 day.
//
// Uses the same env vars as api/enrich.js. No new secrets.
// Docs: affiliate-program.amazon.com/creatorsapi/docs (SearchItems, GetVariations)
// ---------------------------------------------------------------------------

import { Redis } from "@upstash/redis";

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

// ── Config (matches api/product.js) ──────────────────────────────────────────
const TOKEN_URL   = "https://api.amazon.com/auth/o2/token";        // v3.1, NA (LwA)
const API_BASE    = "https://creatorsapi.amazon/catalog/v1";
const MARKETPLACE = "www.amazon.com";
const PARTNER_TAG = "smawormom06-20";
const CACHE_TTL   = 60 * 60 * 24;
const PAGE_SIZE   = 10;                 // the most either call returns
const MAX_PAGE    = 10;                 // searchItems stops at page 10
const MAX_TEXT    = 100;
const VALID_ASIN  = /^[A-Z0-9]{10}$/;

const ITEM_RESOURCES = [
  "itemInfo.title",
  "itemInfo.byLineInfo",
  "itemInfo.productInfo",
  "images.primary.large",
  "images.variants.large",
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

// Price and stock of the first (featured) offer. No offer means it cannot be
// bought from the listing right now.
function offer(hit) {
  const listing = hit.offersV2?.listings?.[0];
  const availability = listing ? (listing.availability?.type || "UNKNOWN") : "NO_OFFER";
  return {
    price: listing?.price?.money?.amount ?? null,
    priceDisplay: listing?.price?.money?.displayAmount ?? null,
    availability,
    availabilityMessage: listing?.availability?.message || null,
    inStock: availability === "IN_STOCK" || availability === "IN_STOCK_SCARCE",
  };
}

function shape(hit) {
  const info = hit.itemInfo || {};
  const photos = [hit.images?.primary, ...(hit.images?.variants || [])]
    .map(p => p?.large?.url)
    .filter(Boolean);
  return {
    asin: hit.asin,
    parentASIN: hit.parentASIN || null,
    detailPageURL: hit.detailPageURL || null,       // carries the partner tag
    title: info.title?.displayValue || null,
    brand: info.byLineInfo?.brand?.displayValue || null,
    productInfo: info.productInfo || null,          // passed through as returned
    variationAttributes: hit.variationAttributes || [],   // e.g. color_name: Navy
    photos: [...new Set(photos)],                   // main photo first
    ...offer(hit),
  };
}

// Amazon's own docs show both "values" and "Values", so accept either.
function shapeSummary(s = {}) {
  return {
    variationCount: s.variationCount ?? null,
    pageCount: s.pageCount ?? null,
    dimensions: (s.variationDimensions || []).map(d => ({
      name: d.name || null,
      displayName: d.displayName || null,
      values: d.values || d.Values || [],
    })),
  };
}

// Turns the query string into one Amazon call, or an error message.
function plan(query) {
  const text = v => String(v || "").trim().replace(/\s+/g, " ");
  const q = text(query?.q);
  const brand = text(query?.brand);
  const asin = text(query?.variations).toUpperCase();
  const page = query?.page === undefined ? 1 : Number(query.page);

  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    return { error: `page must be a whole number from 1 to ${MAX_PAGE}` };
  }
  if (asin && (q || brand)) return { error: "use either variations or q/brand, not both" };

  if (asin) {
    if (!VALID_ASIN.test(asin)) return { error: "variations must be one ASIN: 10 characters, A-Z and 0-9" };
    return {
      operation: "getVariations",
      key: `gbg:variations2:${asin}:${page}`,
      body: {
        asin,
        variationCount: PAGE_SIZE,
        variationPage: page,
        resources: [...ITEM_RESOURCES, "variationSummary.variationDimension"],
      },
      read: j => ({
        items: (j?.variationsResult?.items || []).filter(h => h?.asin).map(shape),
        summary: shapeSummary(j?.variationsResult?.variationSummary),
      }),
    };
  }

  if (!q && !brand) return { error: "q, brand or variations required" };
  if (q.length > MAX_TEXT || brand.length > MAX_TEXT) return { error: `q and brand can be at most ${MAX_TEXT} characters` };
  return {
    operation: "searchItems",
    key: `gbg:find2:${JSON.stringify([q.toLowerCase(), brand.toLowerCase(), page])}`,
    body: {
      ...(q && { keywords: q }),
      ...(brand && { brand }),
      itemCount: PAGE_SIZE,
      itemPage: page,
      resources: ITEM_RESOURCES,
    },
    read: j => ({
      items: (j?.searchResult?.items || []).filter(h => h?.asin).map(shape),
      totalResultCount: j?.searchResult?.totalResultCount ?? 0,
    }),
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const call = plan(req.query);
  if (call.error) return res.status(400).json({ error: call.error });
  res.setHeader("Cache-Control", "no-store");

  try {
    // Cache first. A cache failure falls through to a live lookup.
    try {
      const cached = await redis.get(call.key);
      if (cached) return res.status(200).json({ ...cached, cached: true });
    } catch { /* ignore */ }

    const token = await getToken();
    const r = await fetch(`${API_BASE}/${call.operation}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "x-marketplace": MARKETPLACE,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...call.body, marketplace: MARKETPLACE, partnerTag: PARTNER_TAG }),
    });
    if (!r.ok) {
      // Amazon's reason (for example "no variations") is what tells the caller
      // what to do next, so pass a short piece of it along.
      const reason = (await r.text().catch(() => "")).slice(0, 300);
      return res.status(r.status === 429 ? 429 : 502).json({ error: `Amazon ${call.operation} failed: ${r.status}`, reason });
    }

    const result = call.read(await r.json());
    try { await redis.set(call.key, result, { ex: CACHE_TTL }); } catch { /* ignore */ }
    // Pause after a live call, as api/enrich.js does, to respect 1 request per second.
    await new Promise(resolve => setTimeout(resolve, 1100));
    return res.status(200).json({ ...result, cached: false });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
