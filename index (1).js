// api/index.js
// Én-fil mock-API for Vercel (Node 18+/20+)
// Håndterer:
//  - POST /preflight/validate
//  - POST /errors/advise
//  - GET  /healthz
//
// Bruker ingen rammeverk (ren Node) for å passe i én fil.
// CORS er slått på for alle origins. Ikke legg hemmeligheter her i prod.


/** --------------------------- Utils --------------------------- **/
function send(res, status, data = {}, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  for (const [k,v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(body);
}

function notFound(res) {
  send(res, 404, { error: 'Not Found' });
}

async function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      try {
        if (!data) return resolve({});
        const obj = JSON.parse(data);
        resolve(obj);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

/** -------------------- In-memory config/data ------------------ **/

// Minimal preflight-regler (kan byttes med fil/DB om ønskelig)
const PREFLIGHT = {
  product_core: {
    title: { max_len: 80, forbidden_terms_list_id: "ebay_forbidden_terms_v1" },
    description: { min_len: 200, html_allowed: true },
    images: { min: 3, max: 12, min_px: 500, watermark_block: true }
  },
  identifiers: {
    brand: { required_if_category_requires: true, fallback: "Unbranded" },
    mpn: { required_if_category_requires: true, fallback: "Does Not Apply" },
    gtin: { types: ["UPC","EAN","ISBN"], allow_blank_if_invalid: true }
  },
  category: {
    category_id: { required: true },
    item_specifics: {
      source: "ebay_api_schema",
      validate_predefined_values: true,
      must_have: ["Brand","Color","Size","Type"]
    }
  },
  pricing: {
    fees_buffer_pct: 14,
    min_margin_pct: 8,
    auto_pause_if_below_min_margin: true
  },
  supplier: {
    type: { allowed: ["own_inventory","wholesale_contract"] },
    oos_policy: { on_oos: "pause_listing_try_fallback_supplier" }
  },
  policies: {
    shipping_policy_id: { required: true },
    returns_policy_id: { required: true },
    item_location: { required: true },
    rate_table_attached: { required_if_policy_uses_rate_table: true }
  },
  duplicate_guard: {
    check_gtin: true,
    check_title_fuzzy: 0.92,
    action_on_match: "increase_quantity"
  },
  throttling: {
    batch_size: 40,
    max_parallel_calls: 5,
    retry: { strategy: "exponential_backoff", base_ms: 1000, max_retries: 6 }
  },
  account_health: {
    selling_limits_ok: true,
    holds_or_restrictions: "none"
  },
  audit: {
    log_fields: ["sku","category_id","price","supplier_url","policy_ids","gtin","mpn"],
    webhook_on_fail: "ops_alerts/ebay_uploads"
  }
};

const ERROR_MAP = [
  {
    pattern: /(duplicate|already\s*exists|21919067)/i,
    code: "DUPLICATE_LISTING",
    label: "Duplicate listing",
    fixSteps: [
      "Søk etter eksisterende listing (GTIN/Title/SKU)",
      "Øk quantity på eksisterende listing i stedet for å opprette ny",
      "Deaktiver kloner"
    ],
    severity: "medium"
  },
  {
    pattern: /(rate\s*limit|throttl|call usage limit has been reached)/i,
    code: "API_RATE_LIMIT",
    label: "API rate limit / throttling",
    fixSteps: [
      "Exponential backoff + jitter (1s,2s,4s,8s...)",
      "Reduser batch-størrelse og parallellitet",
      "Cache kategori-/schema-oppslag"
    ],
    severity: "low"
  },
  {
    pattern: /(item specifics.*missing|mpn.*missing|invalid category|21919303)/i,
    code: "SPECIFICS_MISSING",
    label: "Item specifics / kategori-krav mangler",
    fixSteps: [
      "Hent eBay-kategori schema",
      "Fyll alle påkrevde felter",
      "Bruk predefinerte verdier (Brand: Unbranded/Generic)"
    ],
    severity: "high"
  },
  {
    pattern: /(auth token.*expired|hard expired)/i,
    code: "TOKEN_EXPIRED",
    label: "eBay-token utløpt",
    fixSteps: [
      "Generer nytt eBay-token (AutoDS: Store → Edit → Reconnect)",
      "Re-try upload"
    ],
    severity: "medium"
  },
  {
    pattern: /(policy violation.*drop(ship|shipping)|retail to retail)/i,
    code: "DROPSHIP_POLICY",
    label: "Dropshipping policy violation",
    fixSteps: [
      "Bruk kun egen beholdning eller grossist med avtale",
      "Dokumentér faktura/avtale før relisting"
    ],
    severity: "high"
  }
];

/** --------------------------- Handlers ------------------------ **/
async function handlePreflightValidate(req, res) {
  try {
    const body = await readJson(req);
    const warnings = [];
    const errors = [];

    const title = (body.title || "").trim();
    if (title.length > PREFLIGHT.product_core.title.max_len) {
      warnings.push(`Title > ${PREFLIGHT.product_core.title.max_len} chars (will be truncated).`);
    }
    const desc = (body.description || "");
    if (desc.length < PREFLIGHT.product_core.description.min_len) {
      warnings.push(`Description < ${PREFLIGHT.product_core.description.min_len} chars.`);
    }
    const imgs = Array.isArray(body.images) ? body.images : [];
    if (imgs.length < PREFLIGHT.product_core.images.min) {
      errors.push(`Images < ${PREFLIGHT.product_core.images.min}.`);
    }
    if (!body.categoryId) {
      errors.push("Missing categoryId.");
    } else {
      // Minimumskrav fra spec (mock av schema)
      for (const must of PREFLIGHT.category.item_specifics.must_have) {
        if (!body.itemSpecifics || !(must in body.itemSpecifics)) {
          errors.push(`Missing item specific: ${must}`);
        }
      }
    }
    if (!body.shippingPolicyId) errors.push("Missing shippingPolicyId.");
    if (!body.returnsPolicyId) errors.push("Missing returnsPolicyId.");
    if (!body.itemLocation) errors.push("Missing itemLocation.");

    // Margin-sjekk
    const source = Number(body.sourcePrice || 0);
    const target = Number(body.targetPrice || 0);
    if (source && target) {
      const feesBuffer = target * (PREFLIGHT.pricing.fees_buffer_pct / 100);
      const grossMargin = target - source - feesBuffer;
      const marginPct = target ? (grossMargin / target) * 100 : 0;
      if (marginPct < PREFLIGHT.pricing.min_margin_pct) {
        errors.push(`Margin ${marginPct.toFixed(2)}% < min ${PREFLIGHT.pricing.min_margin_pct}%`);
      }
    }

    send(res, 200, { pass: errors.length === 0, warnings, errors });
  } catch (e) {
    send(res, 400, { error: 'Invalid JSON', detail: String(e?.message || e) });
  }
}

async function handleErrorAdvise(req, res) {
  try {
    const body = await readJson(req);
    const err = String(body.errorText || '');
    if (!err) return send(res, 400, { error: "Missing 'errorText'." });
    const hit = ERROR_MAP.find(m => m.pattern.test(err));
    if (!hit) return send(res, 200, { label: "Unknown error", steps: ["Log full error", "Retry with backoff", "Open support ticket"], severity: "low" });
    send(res, 200, { label: hit.label, code: hit.code, steps: hit.fixSteps, severity: hit.severity });
  } catch (e) {
    send(res, 400, { error: 'Invalid JSON', detail: String(e?.message || e) });
  }
}

/** ----------------------------- Export ------------------------ **/
// Vercel vil kjøre denne som en serverless-funksjon. Vi bruker èn index handler
// og ruter basert på URL (vi setter opp rewrites i vercel.json).
module.exports = async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') return send(res, 200, {});

  const url = req.url || '/';
  if (req.method === 'GET' && url.startsWith('/healthz')) {
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.startsWith('/preflight/validate')) {
    return handlePreflightValidate(req, res);
  }
  if (req.method === 'POST' && url.startsWith('/errors/advise')) {
    return handleErrorAdvise(req, res);
  }
  return notFound(res);
};
