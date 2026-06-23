# FlightCC — Multi-Site Expansion: Implementation & Research Plan

**Extends:** `flightcc-multisite-research-agenda.md`
**Owner:** PM (research) · Builder: Ashu · **Scope:** Enhanced research methodology + concrete technical approaches
**Status:** Planning. Not a build document yet — research gate (Days 1–2) must pass before implementation begins.

---

## How This Document Extends the Original Agenda

The original 4-day agenda answers *"does the MMT approach generalize?"* and is deliberately light on implementation specifics so that Day 3 (adapter design) is driven by observed HAR data rather than assumptions. This document supplies what the original intentionally defers:

- Concrete DevTools capture procedures and HAR analysis checklists for Days 1–2
- A structured per-site datasheet template that fills the rubric into a repeatable form
- JSON schema for the site config, grounded in actual field names currently hardcoded
- Named refactors for every MMT-specific coupling across the four content files
- Engine pseudocode for the config-driven replacement of each hardcoded path
- Manifest, test, and phasing specifics

The Day-3 adapter spec can be filled in directly from the schemas here, adjusted for whatever the HAR captures reveal.

---

## Part A — Research Plan Enhancements

### A1. Day 1 Additions — Landscape Lock with Evidence, Not Screenshots

The original agenda calls for a "quick accessibility pass." Make it structured.

**For each candidate (Cleartrip, EaseMyTrip, Ixigo, Goibibo), answer three gates before committing to Day 2:**

| Gate | Pass condition | Fail condition |
|------|---------------|----------------|
| Offer surface reachable without booking | Payment/offers page visible as a guest, or review page reachable with a dummy search | Hard redirect to login before any offer or total is shown |
| Bank offer exists at all | At least one visible bank-name + rupee or percent offer visible in the checkout flow | No third-party bank offers visible anywhere |
| Not fully image-locked | Offer text is in the DOM (inspect element shows text nodes or readable attributes) | All offer copy is inside `<img>` tags with no accessible alt text |

**15-minute HAR capture procedure per site:**

1. Open DevTools → Network tab → clear → filter to `Fetch/XHR`.
2. Run a one-way domestic search (e.g., DEL-BOM, +7 days, 1 adult).
3. Click through to the review/traveller page. Note whether login is demanded.
4. On the payment page, expand the offers/coupons section. Note what's visible.
5. Without closing DevTools, right-click the Network panel background → *Save all as HAR with content*. Name it `[site]-day1-probe.har`.
6. In the Elements tab, inspect one visible offer card. Is it a DOM text node or inside `src=""` of an `<img>`?
7. Record the three gate answers in the datasheet (Section A3).

**Goibibo shared-stack probe — specific check:**

Goibibo is MMT-owned; the hypothesis is they share the backend. In the captured HAR, look for:

```
grep -i "reviewtravellerdt\|DISCOUNT_OFFERS_V2\|totFare" [goibibo-har-file]
```

If the MMT-specific JSON field names appear verbatim in Goibibo responses, adapter cost drops to near-zero. Also check the request hostname — if API calls resolve to `*.makemytrip.com` or a shared CDN subdomain, that confirms the stack.

**Day 1 upgraded deliverable:** Ranked shortlist with gate pass/fail per candidate, plus Goibibo shared-stack verdict (yes / no / partial).

---

### A2. Day 2 Enhancements — HAR Capture and Network Analysis

**Capture at three stages, not once:**

| Capture point | Why | Filename |
|---|---|---|
| After search results load | Catches any pre-checkout offer teasers | `[site]-search.har` |
| After clicking a flight (review/fare summary page) | Core — where MMT's `reviewtravellerdt` fires | `[site]-review.har` |
| After reaching payment page and expanding offers | May trigger a separate offers API call | `[site]-payment.har` |

**Five-step network analysis per HAR:**

**Step 1 — Find the total source.** In DevTools Network → response body search (Ctrl+F in response pane), search for the number shown on screen as "Total Amount." Record:
- Which request URL contains it
- Full JSON path (e.g., `response.data.fareDetails.totalFare`)
- Response format (plain JSON / gzipped JSON / SSE / GraphQL)

**Step 2 — Find the offer source.** On the payment page with offers visible, look for requests that fire when the offers panel opens. In the response body, search for a known bank name ("HDFC", "ICICI") and a coupon code pattern (`[A-Z0-9]{4,15}`). Record:
- Whether structured codes exist (`couponCode`/`promoCode` field in JSON) or DOM-only
- Response format
- Whether the offers array is behind an authentication gate

**Step 3 — Check for SSE + gzip (same as MMT).** In the HAR for the suspected offers endpoint, check `content.encoding`. If it is `base64` and the body starts with `data:` lines, it is SSE-over-base64. Verify:

```bash
node -e "
const z = require('zlib');
console.log(z.gunzipSync(Buffer.from('<paste-one-data-chunk>', 'base64')).toString())
"
```

If this yields readable JSON, `decodeSseBlob` from `mmt-parser.js` can be reused directly — the highest-leverage reuse question in the entire research.

**Step 4 — Check anti-bot signals.** Look for:
- Response status 403 / 429 / 503 on API requests
- `cf-ray` or `x-amzn-waf` headers (Cloudflare / AWS WAF)
- Response body containing `cf_chl` or `_cf_chl` (JavaScript challenge)
- Encrypted JS that assembles API request signatures

**Step 5 — Identify SPA framework.** In browser console:

```js
// Check for hydrated state
['__NEXT_DATA__', '__INITIAL_STATE__', '__data', 'ng-version'].forEach(k => {
  if (window[k] || document.querySelector(`[${k}]`)) console.log('Found:', k);
});
```

- `__NEXT_DATA__` in a `<script>` tag → Next.js (React SSR, state accessible in `window`)
- `window.__INITIAL_STATE__` / `window.__data` → Redux/Vuex hydration
- `ng-version` attribute → Angular
- No hydration state → pure client-side SPA; DOM fallback must rely on CSS selectors (fragile)

Record the framework because hydrated state allows a reliable DOM fallback compared to fragile CSS selectors.

---

### A3. Per-Site Datasheet Template

Fill one copy per site during Day 2. This template maps directly to the Extractability Rubric from the original agenda.

```
SITE: _______________
DATE OF CAPTURE: _______________
HAR FILES: _______________

── FLOW SHAPE ──────────────────────────────────────────────────────────────
Pages observed: search / _____________ / review / payment
Offers appear at: [ ] search results  [ ] review page  [ ] payment page  [ ] dedicated offers tab
Grand total label on screen: "_______________"

── TOTAL SOURCE ────────────────────────────────────────────────────────────
Source type:  [ ] API JSON  [ ] SSE+gzip (like MMT)  [ ] DOM only  [ ] GraphQL
Request URL (pattern): _______________
JSON path to total amount (if API): _______________
JSON path to base fare (if present): _______________
JSON path to taxes (if present): _______________
Reconciliation possible:  [ ] Yes  [ ] No  [ ] Unknown

── OFFER SOURCE ────────────────────────────────────────────────────────────
Source type:  [ ] Structured API (couponCode field)  [ ] DOM only  [ ] Images  [ ] API but no codes
Request URL (pattern): _______________
Response format:  [ ] Plain JSON  [ ] SSE+gzip  [ ] HTML fragment  [ ] GraphQL
JSON path to coupons/offers array (if API): _______________
Fields present:  couponCode[ ]  bank[ ]  amount[ ]  description[ ]  isEnabled[ ]
Actual promo codes in response:  [ ] Yes  [ ] No

── CONV FEE MODEL ──────────────────────────────────────────────────────────
Conv fee present:  [ ] Yes  [ ] No  [ ] Claimed zero (EMT)
Per-method:  [ ] Yes  [ ] No
Conv fee visible in API:  [ ] Yes  [ ] No  [ ] DOM only

── ACCESS FRICTION ─────────────────────────────────────────────────────────
Guest checkout reaches review page:  [ ] Yes  [ ] No — login required at: _______________
Guest checkout reaches payment/offers:  [ ] Yes  [ ] No — login required at: _______________

── ANTI-BOT ────────────────────────────────────────────────────────────────
Cloudflare present:  [ ] Yes  [ ] No  [ ] Unclear (check cf-ray header)
Bot challenge pages observed:  [ ] Yes  [ ] No
Content scripts blocked:  [ ] Yes  [ ] No  [ ] Not tested

── STACK ───────────────────────────────────────────────────────────────────
SPA framework: _______________
Hydrated state object (window.__X):  [ ] Yes — key: _______________  [ ] No
Offer DOM container class/ID (if any): _______________

── FEASIBILITY SCORE (0–5) ─────────────────────────────────────────────────
+1 structured total in API:          [ ]
+1 structured offers with codes:     [ ]
+1 reconciliation possible:          [ ]
+1 no hard login wall before offers: [ ]
+1 no hostile anti-bot:              [ ]
TOTAL: ___/5   BUCKET: [ ] API-clean (≥4)  [ ] DOM-doable (2–3)  [ ] Hostile (0–1)

── EFFORT ESTIMATE ─────────────────────────────────────────────────────────
Decode pipeline same as MMT (SSE+gzip):  [ ] Yes → reuse decodeSseBlob  [ ] No → new decoder
JSON path divergence from MMT:  [ ] Minor  [ ] Major  [ ] DOM-only fallback needed
Estimated adapter size:  [ ] Config-only  [ ] Config + thin JS  [ ] Full new parser module
Shared decode (decodeSseBlob reusable as-is):  [ ] Yes  [ ] No

── BLOCKERS / OPEN QUESTIONS ───────────────────────────────────────────────
```

---

### A4. Day 3 Enhancement — Paper-Validate Existing Code Against Each Adapter

Before writing any new code, take each green site's datasheet and walk through the MMT code path field by field, marking what changes. The MMT-specific literals currently hardcoded (full list in Part B, Section B2) become a diff checklist:

| Extraction target | MMT value/path | [Site] value/path | Same? |
|---|---|---|---|
| SSE endpoint hint | `reviewtravellerdt` | | |
| Coupon array JSON path | `cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta.data.couponCategories[0].coupons` | | |
| Coupon code field | `couponCode` | | |
| Coupon amount field | `discountAmount` | | |
| Coupon description field | `description` | | |
| Coupon enabled field | `isEnabled` | | |
| Total amount path | `cards.FARE_BREAKUP.data.footer.totFare` | | |
| Total label path | `cards.FARE_BREAKUP.data.footer.totTxt` | | |
| Base fare match | `/base fare/i` | | |
| Tax match | `/tax\|surcharge/i` | | |
| Response format | SSE + base64 + gzip | | |
| Page message type | `MMT_PAGE_LOADED` | | |

Any row that differs = one config field. Any format row that differs = engine change required.

---

### A5. Day 4 Enhancement — Feasibility Matrix Format

Add two columns to the original matrix — adapter effort estimate and shared-decode answer:

| Site | Score | Bucket | Top Risk | Adapter effort | Shared decode? |
|------|-------|--------|----------|---------------|----------------|
| MMT (baseline) | 5/5 | API-clean | — | Done | SSE+gzip ✓ |
| Goibibo | TBD | TBD | May share MMT stack exactly | TBD | TBD |
| Cleartrip | TBD | TBD | TBD | TBD | TBD |
| EaseMyTrip | TBD | TBD | Conv-fee = 0 (verify) | TBD | TBD |
| Ixigo | TBD | TBD | Anti-bot unknown | TBD | TBD |

"Shared decode?" answers whether `decodeSseBlob` in `mmt-parser.js` can be reused as-is (format is identical SSE+gzip). This is the single highest-leverage reuse question — the decode is the hardest part of the MMT integration and took the most effort to build.

---

## Part B — Technical Implementation Approaches

> **Prerequisite:** Part B execution begins only after Part A research confirms ≥1 site with feasibility score ≥3. The config schema and refactors described below are shaped by real HAR findings, not assumptions.

---

### B1. Site Config Schema Design

Each site is expressed as one JSON config file + zero or one JS extraction module (for custom decode paths). Everything currently hardcoded in the four content files that is MMT-specific becomes a field in this schema.

**Full proposed schema** (`content/sites/[site].config.json`):

```json
{
  "siteId": "cleartrip",
  "displayName": "Cleartrip",

  "urlMatchers": {
    "hostPattern": "*://*.cleartrip.com/*",
    "reviewPagePattern": "/flights/checkout/",
    "paymentPagePattern": "/flights/payment/",
    "pageLoadMessageType": "CT_PAGE_LOADED"
  },

  "decodePipeline": {
    "type": "sse_gzip_base64",
    "endpointHint": "reviewtravellerdt",
    "fallback": "json"
  },

  "totalExtraction": {
    "source": "api",
    "jsonPathParent": "cards.FARE_BREAKUP.data",
    "jsonPath": "footer.totFare",
    "labelPath": "footer.totTxt",
    "itemsPath": "fareBreakUpItems",
    "basefareMatch": "base fare",
    "taxesMatch": "tax|surcharge",
    "domFallback": {
      "labelRegex": "total amount",
      "selectors": ["[class*='totalFare']", ".fare-total", ".grand-total"]
    },
    "reconciliationTolerance": 2
  },

  "offerExtraction": {
    "source": "api",
    "endpointHint": "reviewtravellerdt",
    "jsonPath": "cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta.data.couponCategories[0].coupons",
    "fields": {
      "couponCode": "couponCode",
      "description": "description",
      "discountAmount": "discountAmount",
      "isEnabled": "isEnabled"
    },
    "domFallback": {
      "containerSelectors": [
        ".couponListingWrap .couponItem",
        "[class*='offerCard']",
        "[data-cy='bankOffer']"
      ]
    }
  },

  "convFeeModel": {
    "present": true,
    "perMethod": false,
    "value": null,
    "source": "none"
  },

  "interceptRules": [
    {
      "urlPattern": "reviewtravellerdt",
      "pipeline": "sse_gzip_base64",
      "extracts": ["offers", "fareTotal"]
    }
  ],

  "staticOffersFile": "content/sites/cleartrip.offers.js"
}
```

**`decodePipeline.type` enum values:**

| Value | When to use |
|---|---|
| `sse_gzip_base64` | MMT pattern — `data:` lines, base64+gzip chunks; `decodeSseBlob` reusable directly |
| `json` | Plain JSON response; no decode needed |
| `gzip_json` | Single gzipped body (not SSE); needs one gunzip call |
| `graphql` | GraphQL; requires a query-specific `resultPath` config field |
| `dom_only` | No useful API; DOM scraping only |

**`offerExtraction.source` enum values:**

| Value | Overlay behavior |
|---|---|
| `api` | Shows real coupon code + amount |
| `api_no_codes` | Shows amount + "Eligible" (no code to display) |
| `dom` | DOM-scraped; shows offer text, code if parseable |

---

### B2. Engine Refactoring Plan

The refactor has two phases: (1) extract all MMT-specific literals into the MMT config file, (2) make the engine read from a config object. The key constraint: Vanilla JS, no build system — the config must be loadable as a plain JS assignment that sets `window.__FLIGHTCC_SITE_CONFIG__`, the same pattern `offers.js` uses for `window.__FLIGHTCC_STATIC_OFFERS__`.

**Complete map of hardcoded MMT-specific literals → config destination:**

| Hardcoded element | Current file (approx. line) | Moves to config field |
|---|---|---|
| `"reviewtravellerdt"` endpoint hint | `page-hook.js:14`, `mmt-parser.js:14` | `decodePipeline.endpointHint` |
| `cards.DISCOUNT_OFFERS_V2...coupons` JSON path | `mmt-parser.js:196–207` | `offerExtraction.jsonPath` |
| `coupon.couponCode`, `coupon.description`, `coupon.discountAmount` field names | `mmt-parser.js:231–248` | `offerExtraction.fields` |
| `footer.totFare`, `footer.totTxt` | `mmt-parser.js:290–296` | `totalExtraction.jsonPath`, `totalExtraction.labelPath` |
| `/base fare/i`, `/tax\|surcharge/i` title matches | `mmt-parser.js:258–259` | `totalExtraction.basefareMatch`, `totalExtraction.taxesMatch` |
| `.couponListingWrap .couponItem` + 24 CSS selectors | `content.js:424–451` | `offerExtraction.domFallback.containerSelectors` |
| `/total amount/i` DOM label regex | `content.js:588` | `totalExtraction.domFallback.labelRegex` |
| `.fareDetail .amount`, `.__price_grown` etc. | `content.js:626–633` | `totalExtraction.domFallback.selectors` |
| `"MMT_PAGE_LOADED"` message type | `content.js:941`, `service_worker.js:14` | `urlMatchers.pageLoadMessageType` |
| `makemytrip.com` host check | `service_worker.js:10` | `SUPPORTED_HOSTS` array in `service_worker.js` |

**What does NOT change** (already site-agnostic):
- `cleanHtml`, `parseRupees`, `normaliseBank`, `deriveCardType` — text processing utilities
- `splitJsonObjects`, `extractSseDataChunks`, `gunzipBase64Browser`, `decodeSseBlob` — decode pipeline
- `buildRankedMatches`, `offerSavings`, `compareMatches` — ranking algorithm
- The overlay renderer, popup logic, card storage model

**Per-file refactor breakdown:**

**`content/page-hook.js` — 3 changes:**
1. Remove `const COUPONS_ENDPOINT = "reviewtravellerdt"` (line 14) → read from `window.__FLIGHTCC_SITE_CONFIG__.decodePipeline.endpointHint`
2. `isCouponsEndpoint(url)` check → `url.includes(config.decodePipeline.endpointHint)`
3. `handleCouponsResponse` dispatch → route through `config.interceptRules` to dispatch by `pipeline` type

**`content/content.js` — 5 changes:**
1. DOM offer selectors in `scrapeDomOffers` → `config.offerExtraction.domFallback.containerSelectors`
2. Price selectors in `detectFlightPrice` → `config.totalExtraction.domFallback.selectors`
3. `"total amount"` regex in `detectTotalFromDom` → `config.totalExtraction.domFallback.labelRegex`
4. `"MMT_PAGE_LOADED"` message listener → `config.urlMatchers.pageLoadMessageType`
5. Hardcoded injection list → inject any parser module specified by config

**`content/mmt-parser.js` — 4 function changes:**
- `couponsFromObject(obj)` → accept `config` param, use `config.offerExtraction.jsonPath` via `navigateJsonPath`
- `parseDecodedBlob(text)` → accept `config` param, pass `config.offerExtraction.fields` for field mapping
- `extractFareTotal(text)` → accept `config` param for all JSON paths
- `parseMmtReview` / `parseMmtCoupons` → keep as backward-compatible wrappers that pass MMT_CONFIG

**`background/service_worker.js` — 1 change:**
```js
// Replace single MMT check with multi-site list (kept in sync with manifest host_permissions)
const SUPPORTED_HOSTS = ["makemytrip.com", "cleartrip.com", "easemytrip.com", "ixigo.com"];
if (!SUPPORTED_HOSTS.some(host => tab.url.toLowerCase().includes(host))) return;
```

---

### B3. Network Interception Generalization

**Current dispatch in `page-hook.js`:**
```
fetch/XHR intercept
  └── isCouponsEndpoint(url)
        ├── YES → handleCouponsResponse (SSE+gzip decode → post offers + fare)
        └── NO  → shouldInspectUrl(url) → inspectPayload (snippet mining)
```

**Generalized config-driven dispatch:**
```
fetch/XHR intercept
  └── for each rule in config.interceptRules:
        if url.includes(rule.urlPattern):
          switch rule.pipeline:
            "sse_gzip_base64" → handleSseGzipResponse(url, body, rule)
            "json"            → handleJsonResponse(url, body, rule)
            "gzip_json"       → handleGzipJsonResponse(url, body, rule)
            "graphql"         → handleGraphqlResponse(url, body, rule)
  └── else if shouldInspectUrl(url):
          → inspectPayload (existing snippet path — unchanged)
```

The config reaches `page-hook.js` (which runs in the page's main world) via `window.__FLIGHTCC_SITE_CONFIG__`, written by the content script before injecting the hook — the same pattern used by `window.__FLIGHTCC_STATIC_OFFERS__` today.

---

### B4. Offer and Total Extraction Generalization

**`parseCouponsFromObject` — generalized signature:**

```js
function parseCouponsFromObject(obj, config) {
  const coupons = navigateJsonPath(obj, config.offerExtraction.jsonPath);
  if (!Array.isArray(coupons)) return [];

  const f = config.offerExtraction.fields;
  return coupons
    .filter(c => c && c[f.couponCode])
    .map(c => ({
      couponCode: String(c[f.couponCode]),
      description: cleanHtml(c[f.description] || ""),
      amount: parseRupees(cleanHtml(c[f.discountAmount] || ""))
             ?? parseRupees(cleanHtml(c[f.description] || "")),
      isEnabled: c[f.isEnabled] !== false
    }))
    .filter(c => normaliseBank(c.description));
}
```

**`navigateJsonPath` — dot-split path navigator (no external library):**

```js
function navigateJsonPath(obj, path) {
  if (!path || !obj) return undefined;
  return path.split('.').reduce((cur, key) => {
    if (cur == null) return undefined;
    const arrMatch = key.match(/^(.+)\[(\d+)\]$/);
    if (arrMatch) return cur[arrMatch[1]]?.[Number(arrMatch[2])];
    return cur[key];
  }, obj);
}
```

**Three offer extraction patterns:**

| Pattern | Config `offerExtraction.source` | Overlay behavior |
|---|---|---|
| Structured API with coupon codes (preferred) | `"api"` | Shows real code + amount; `isEstimate: false` |
| Structured API, amounts only | `"api_no_codes"` | Shows amount + "Eligible" (no code); `promoConfidence: null` |
| DOM only (hostile / fallback) | `"dom"` | Existing `buildOfferFromText` pipeline; uses `config.offerExtraction.domFallback.containerSelectors` |

**`extractFareTotal` — generalized signature:**

```js
function extractFareTotal(decodedText, config) {
  const tc = config.totalExtraction;
  for (const json of splitJsonObjects(decodedText)) {
    let obj;
    try { obj = JSON.parse(json); } catch { continue; }

    const parent = navigateJsonPath(obj, tc.jsonPathParent);
    if (!parent) continue;

    const total = parseRupees(cleanHtml(navigateJsonPath(parent, tc.jsonPath)));
    if (!total) continue;

    const items = navigateJsonPath(parent, tc.itemsPath);
    return {
      total,
      label: navigateJsonPath(parent, tc.labelPath) || "Total",
      base: items ? fareItemAmount(items, new RegExp(tc.basefareMatch, 'i')) : null,
      taxes: items ? fareItemAmount(items, new RegExp(tc.taxesMatch, 'i')) : null
    };
  }
  return null;
}
```

---

### B5. Manifest Updates

**Multi-site manifest structure:**

```json
{
  "host_permissions": [
    "*://*.makemytrip.com/*",
    "*://*.cleartrip.com/*",
    "*://*.easemytrip.com/*",
    "*://*.ixigo.com/*"
  ],

  "content_scripts": [
    {
      "matches": ["*://*.makemytrip.com/*"],
      "js": [
        "content/sites/mmt.config.js",
        "content/mmt-parser.js",
        "content/sites/mmt.offers.js",
        "content/content.js"
      ],
      "css": ["content/overlay.css"],
      "run_at": "document_start"
    },
    {
      "matches": ["*://*.cleartrip.com/*"],
      "js": [
        "content/sites/cleartrip.config.js",
        "content/mmt-parser.js",
        "content/sites/cleartrip.offers.js",
        "content/content.js"
      ],
      "css": ["content/overlay.css"],
      "run_at": "document_start"
    }
  ],

  "web_accessible_resources": [
    {
      "resources": ["content/page-hook.js", "content/mmt-parser.js"],
      "matches": [
        "*://*.makemytrip.com/*",
        "*://*.cleartrip.com/*",
        "*://*.easemytrip.com/*",
        "*://*.ixigo.com/*"
      ]
    }
  ]
}
```

**Per-site config file pattern** (`content/sites/mmt.config.js`):

```js
// Sets window.__FLIGHTCC_SITE_CONFIG__ before content.js runs
window.__FLIGHTCC_SITE_CONFIG__ = {
  siteId: "mmt",
  displayName: "MakeMyTrip",
  // ... full schema from B1
};
```

**Permission prompt strategy:** Adding new `host_permissions` triggers Chrome to disable the extension and prompt the user to re-enable. To minimize friction, add all likely future site permissions to `host_permissions` in Phase 1 (before their content scripts are written). The extension only injects scripts when a matching `content_scripts.matches` entry exists — pre-adding permissions causes no behavior change on those sites until the script entry is added in Phase 2.

---

### B6. Test Strategy

**Preserve MMT regression baseline:** The existing three test files (`parse-mmt.test.js`, `fare-total.test.js`, `ranking.test.js`) must pass without modification after the refactor. The generalized functions get new signatures; the MMT-named exports become thin wrappers:

```js
// In mmt-parser.js — backward-compatible exports
const MMT_CONFIG = require('./sites/mmt.config.js');

async function parseMmtCoupons(rawSseText, gunzipFn) {
  return parseCoupons(rawSseText, gunzipFn, MMT_CONFIG);
}

function extractFareTotalMmt(decodedText) {
  return extractFareTotal(decodedText, MMT_CONFIG);
}
```

**New test files per site (post Day 2):**

```
test/
  fixtures/
    www_makemytrip_com.har         ← existing (do not rename)
    www_cleartrip_com_review.har   ← captured Day 2
    www_cleartrip_com_payment.har  ← captured Day 2
  parse-mmt.test.js                ← existing, unchanged
  fare-total.test.js               ← existing, unchanged
  ranking.test.js                  ← existing, unchanged
  parse-cleartrip.test.js          ← new, mirrors parse-mmt.test.js structure
  fare-total-cleartrip.test.js     ← new, mirrors fare-total.test.js structure
```

**HAR as the test contract:** The HAR captured during Day 2 research is the spec. If the HAR contains `{ couponCode: "CTHDFC500", bank: "HDFC", amount: 500 }`, the test asserts exactly that. When a site changes its API response structure, the HAR test fails loudly — surfacing drift before users notice.

**What does NOT need new tests:**
- `buildRankedMatches` — already site-agnostic in `ranking.test.js`
- `normaliseBank`, `cleanHtml`, `parseRupees` — no site specificity
- Overlay CSS, popup — unchanged

---

### B7. Deployment Phasing

**Phase 0 (current):** MMT only. All hardcoded. No config layer.

**Phase 1 — Internal refactor, no user-visible change (v1.2.0):**
- Introduce the config layer; the only config loaded is `content/sites/mmt.config.js`
- `content.js`, `mmt-parser.js`, `page-hook.js` use `window.__FLIGHTCC_SITE_CONFIG__` internally
- MMT behavior is preserved exactly — same overlay, same ranking, same codes
- All three existing Node tests must pass
- Pre-add future site `host_permissions` to manifest (no script entries yet → no behavior change)
- **Risk:** regression in MMT behavior. The HAR test suite is the guard.

**Phase 2 — Add first new site (v1.3.0):**
- Add `content_scripts` entry for first site (e.g., Cleartrip)
- Add `cleartrip.config.js` and `cleartrip.offers.js`
- MMT path is untouched — separate `content_scripts` entry means Cleartrip config is only injected on Cleartrip URLs
- New `test/parse-cleartrip.test.js` from the Day 2 HAR fixture must pass
- **Risk:** new-site adapter bugs. Isolated by per-site `content_scripts` — a bad Cleartrip adapter cannot affect MMT.

**Phase 3+ — Additional sites:** Each is additive. The shared engine (Phase 1) is the only shared risk surface.

**Rollback:** Because each site's config is in its own injected file loaded by a separate `content_scripts` entry, a broken adapter can be disabled by removing only that entry, leaving all other sites untouched.

---

## Summary: Files to Create / Modify

| File | Action | Phase |
|---|---|---|
| `content/sites/mmt.config.js` | Create — MMT config extracted from hardcoded literals | Phase 1 |
| `content/sites/mmt.offers.js` | Create — move `offers.js` MMT rules here | Phase 1 |
| `content/mmt-parser.js` | Modify — generalize 4 functions; add `navigateJsonPath`; keep backward-compat exports | Phase 1 |
| `content/page-hook.js` | Modify — remove 3 hardcoded MMT dependencies; config-driven dispatch | Phase 1 |
| `content/content.js` | Modify — remove 5 hardcoded MMT dependencies; read from config | Phase 1 |
| `background/service_worker.js` | Modify — replace MMT-only URL check with `SUPPORTED_HOSTS` | Phase 1 |
| `manifest.json` | Modify — pre-add future host_permissions; keep content_scripts MMT-only for now | Phase 1 |
| `content/sites/cleartrip.config.js` | Create — Cleartrip adapter config (post Day 2 research) | Phase 2 |
| `content/sites/cleartrip.offers.js` | Create — Cleartrip static offer rules | Phase 2 |
| `manifest.json` | Modify — add Cleartrip content_scripts entry | Phase 2 |
| `test/parse-cleartrip.test.js` | Create — HAR-based test for Cleartrip coupon parsing | Phase 2 |
| `test/fixtures/www_cleartrip_com_*.har` | Create — Day 2 HAR captures | Phase 2 |

---

## Definition of Done — Full Expansion

- [ ] Days 1–4 research deliverables from original agenda complete
- [ ] At least one site scores ≥3 feasibility and has a saved HAR fixture
- [ ] Phase 1 refactor ships (v1.2.0) — all existing MMT tests pass; MMT user behavior unchanged
- [ ] Phase 2 ships first new site (v1.3.0) — new-site HAR test passes; MMT unaffected
- [ ] Overlay on new site shows real coupon code (or "Eligible" if `api_no_codes`) with correct bank match
- [ ] No new host permission prompt required beyond what was pre-added in Phase 1
