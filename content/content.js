/**
 * Content script for MakeMyTrip.
 * Installs a page-level network hook, scrapes live DOM offers, merges both,
 * and shows the best saved-card match.
 *
 * FIX 1: Overlay no longer triggers re-runs on its own DOM mutations.
 * FIX 2: extractRupeeDiscount() handles "Get ₹836 instant discount" patterns.
 * FIX 3: Static offers from offers.js are now merged in via getLiveOffers().
 * FIX 4: overlayState tracks what is currently shown so identical results
 *         don't teardown + re-render the overlay unnecessarily.
 */

(function () {
  "use strict";

  const OVERLAY_ID = "flightcc-overlay";
  const HOOK_MESSAGE_TYPE = "FLIGHTCC_API_SNIPPETS";
  const HOOK_OFFERS_TYPE = "FLIGHTCC_STRUCTURED_OFFERS";
  const HOOK_FARE_TOTAL_TYPE = "FLIGHTCC_FARE_TOTAL";
  const API_OFFERS = []; // text-snippet fallback offers (non-coupons endpoints)
  const API_OFFER_KEYS = new Set();
  // Structured offers from the coupons API, keyed by couponCode so the repeated
  // stream emissions (24 then 30 coupons …) OVERWRITE rather than duplicate.
  const structuredOffers = new Map();
  // MMT's real Total Amount from the reviewtravellerdt API (page hook), as
  // { total, base, taxes }. Preferred source for detectFlightPrice(); null
  // until the API reports it. base/taxes feed the reconciliation guard.
  let apiFareTotal = null;
  let rerunTimer = null;
  let observersStarted = false;

  // ── Overlay state tracking ────────────────────────────────────────────────
  // Stores a fingerprint of the last rendered result so we skip re-renders
  // when nothing has actually changed (avoids the flicker / re-popup loop).
  let lastOverlayFingerprint = null;
  let overlayDismissed = false; // user explicitly closed it this session

  // PerimeterX bot detection runs on payments.makemytrip.com (S2) and watches
  // the request surface. On the payment page FlightCC is strictly DOM-read only:
  // we NEVER install the main-world page hook and NEVER intercept fetch/XHR.
  // Only the review/search pages (S1, www.makemytrip.com) use the live API path.
  if (!isPaymentPage()) {
    injectPageHook();
    listenForApiMessages();
  }

  // ─── Page awareness ───────────────────────────────────────────────────────

  /** S2 — the payment page on its OWN subdomain (PerimeterX-watched). Detected
   *  by hostname; a visible "Total Due" label corroborates but isn't required. */
  function isPaymentPage() {
    return (
      typeof location !== "undefined" &&
      location.hostname === "payments.makemytrip.com"
    );
  }

  /** S1 — the existing www flow (search / review). Any makemytrip.com page that
   *  is NOT the payment subdomain. */
  function isReviewPage() {
    return (
      typeof location !== "undefined" &&
      /(^|\.)makemytrip\.com$/i.test(location.hostname) &&
      !isPaymentPage()
    );
  }

  // ─── Page hook injection ──────────────────────────────────────────────────

  function injectPageHook() {
    // Inject the shared parser first so the page hook can decode the coupons
    // response, then the hook itself. Both run in the page's main world. They
    // load in parallel — the hook only needs the parser at response time (long
    // after load) and guards for its presence defensively.
    injectMainWorldScript("flightcc-mmt-parser", "content/mmt-parser.js");
    injectMainWorldScript("flightcc-page-hook", "content/page-hook.js");
  }

  function injectMainWorldScript(id, file) {
    if (document.getElementById(id)) return;
    const script = document.createElement("script");
    script.id = id;
    script.src = chrome.runtime.getURL(file);
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  // ─── Listen for API snippets from page-hook ───────────────────────────────

  function listenForApiMessages() {
    window.addEventListener("message", (event) => {
      if (event.source !== window || event.origin !== window.location.origin) {
        return;
      }
      const data = event.data;
      if (!data || data.source !== "flightcc-page-hook") return;

      // Preferred path: fully-parsed structured offers from the MMT coupons
      // API — couponCode / bank / amount already resolved by the shared parser.
      if (data.type === HOOK_OFFERS_TYPE) {
        ingestStructuredOffers(
          Array.isArray(data.offers) ? data.offers : [],
          data.url
        );
        return;
      }

      // MMT's real Total Amount (anchors Final = total − savings; preferred
      // over any DOM/median price guess).
      if (data.type === HOOK_FARE_TOTAL_TYPE) {
        ingestFareTotal(data);
        return;
      }

      // Fallback path: loose text snippets to be regex-mined.
      if (data.type === HOOK_MESSAGE_TYPE) {
        ingestSnippets(Array.isArray(data.snippets) ? data.snippets : [], data.url);
        return;
      }
    });
  }

  /**
   * Store MMT's real Total Amount (and base/taxes for the reconciliation guard)
   * from the page hook. Re-runs only when the numbers actually change so a
   * repeated stream emission doesn't churn the overlay.
   */
  function ingestFareTotal(data) {
    const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const next = { total: num(data.total), base: num(data.base), taxes: num(data.taxes) };
    const prev = apiFareTotal;
    const changed =
      !prev ||
      prev.total !== next.total ||
      prev.base !== next.base ||
      prev.taxes !== next.taxes;
    apiFareTotal = next;
    if (changed) scheduleRun(300);
  }

  function addApiOffer(offer) {
    const key = [
      offer.source,
      offer.bank,
      offer.discount ?? "",
      offer.maxDiscount ?? "",
      offer.promoCode ?? "",
      offer.label,
    ].join("|");
    if (API_OFFER_KEYS.has(key)) return false;
    API_OFFER_KEYS.add(key);
    API_OFFERS.push(offer);
    return true;
  }

  /**
   * Structured offers from the shared parser — couponCode, bank and the REAL
   * flat amount are already resolved, so we use them DIRECTLY (no regex, no
   * percentage guess). Stored in a Map keyed by couponCode so repeated stream
   * emissions overwrite the same entry instead of piling up duplicates.
   */
  function ingestStructuredOffers(offers, url) {
    let changed = false;
    offers.forEach((o) => {
      if (!o || !o.bank || !o.couponCode) return;
      if (o.isEnabled === false) return; // don't surface unusable codes

      const description = String(o.description || "");
      const amount = typeof o.amount === "number" ? o.amount : null;

      const offer = {
        bank: o.bank, // already canonical (normaliseBank ran in the parser)
        amount, // REAL flat rupee discount — used directly as savings
        discount: null, // not a percentage offer
        maxDiscount: amount, // mirror for legacy display paths
        minTxn: 0,
        promoCode: o.couponCode, // real code straight from the API
        promoConfidence: "high",
        cardType: o.cardType || extractCardType(description),
        isEstimate: false, // REAL coupon, not a static guess
        label: description || `${o.bank} card offer`,
        source: "api",
        url: url || "",
      };

      const prev = structuredOffers.get(o.couponCode);
      if (!prev || prev.amount !== offer.amount || prev.bank !== offer.bank) {
        changed = true;
      }
      structuredOffers.set(o.couponCode, offer);
    });
    if (changed) scheduleRun(300);
  }

  /** Loose text snippets (non-coupons endpoints) — mined via the regex path. */
  function ingestSnippets(snippets, url) {
    let added = false;
    snippets.forEach((snippet) => {
      const offer = buildOfferFromText(snippet, "api", url);
      if (offer && addApiOffer(offer)) added = true;
    });
    if (added) scheduleRun(300);
  }

  // ─── Schedule / run ───────────────────────────────────────────────────────

  function scheduleRun(delay) {
    clearTimeout(rerunTimer);
    rerunTimer = setTimeout(run, delay);
  }

  // ─── Bank normalisation ───────────────────────────────────────────────────

  function normaliseBank(text) {
    // Single source of truth lives in content/mmt-parser.js (loaded as a
    // content script before this file). Delegate to it so API-derived banks and
    // saved-card banks always normalise identically. The inline copy below is a
    // fallback for the rare case the shared module failed to load.
    if (
      typeof window !== "undefined" &&
      window.FlightCCMmtParser &&
      window.FlightCCMmtParser.normaliseBank
    ) {
      return window.FlightCCMmtParser.normaliseBank(text);
    }

    // Fallback — kept byte-identical to content/mmt-parser.js normaliseBank.
    // ORDERING: "CENTRAL BANK OF INDIA" and "STATE BANK OF INDIA" both contain
    // "BANK OF INDIA", so Central Bank and SBI are matched before BOI.
    const value = String(text || "").toUpperCase();
    if (value.includes("CENTRAL BANK")) return "CENTRAL BANK OF INDIA";
    if (value.includes("SBI") || value.includes("STATE BANK")) return "SBI";
    if (value.includes("HDFC")) return "HDFC";
    if (value.includes("AXIS")) return "AXIS";
    if (value.includes("ICICI")) return "ICICI";
    if (value.includes("KOTAK")) return "KOTAK";
    if (value.includes("INDUSIND") || value.includes("INDUS IND")) return "INDUSIND";
    if (value.includes("IDFC")) return "IDFC FIRST";
    if (value.includes("YES BANK") || value.includes("YESBANK")) return "YES";
    if (value.includes("CANARA")) return "CANARA";
    if (value.includes("FEDERAL")) return "FEDERAL";
    if (value.includes("PNB") || value.includes("PUNJAB NATIONAL")) return "PNB";
    if (value.includes("DBS")) return "DBS";
    if (value.includes("BAJAJ")) return "BAJAJ";
    if (value.includes("JAMMU") || value.includes("J&K") || value.includes("J & K")) return "J&K";
    if (
      value.includes("AU BANK") || value.includes("AU SMALL FINANCE") ||
      value.includes("AU CREDIT") || value.includes("AU DEBIT")
    ) return "AU";
    if (value.includes("BOI") || value.includes("BANK OF INDIA")) return "BOI";
    if (value.includes("AMEX") || value.includes("AMERICAN EXPRESS")) return "AMERICAN EXPRESS";
    if (value.includes("CITI")) return "CITI";
    if (value.includes("RBL")) return "RBL";
    if (value.includes("STANDARD CHARTERED") || value.includes("SC BANK")) return "STANDARD CHARTERED";
    return null;
  }

  // ─── Offer field extractors ───────────────────────────────────────────────

  function extractPercent(text) {
    const match = String(text).match(/(\d+)\s*%/);
    return match ? parseInt(match[1], 10) / 100 : null;
  }

  /**
   * Extracts a rupee discount amount from offer text.
   *
   * Patterns run in priority order — most precise first:
   *   P1 (highest): ₹ symbol + amount + discount keyword after
   *       "₹ 300 off", "₹ 300 instant discount", "₹836 cashback"
   *   P2: keyword before ₹ symbol + amount
   *       "upto ₹1500", "flat ₹500", "max ₹1000"
   *   P3: keyword before plain number (no ₹, fallback)
   *       "upto Rs. 500", "flat Rs 300"
   *   P4: any ₹ amount when discount context word is present (last resort)
   */
  function extractMaxDiscount(text) {
    const str = String(text);

    // P1: ₹ BEFORE amount, discount keyword AFTER (handles "₹ 300 off" badge format)
    // Supports optional adjective between amount and keyword: instant, additional, flat, etc.
    const p1 = str.match(
      /[₹]\s*([\d,]+)\s*(?:(?:instant|additional|flat|direct|extra|assured)\s+)?(?:discount|cashback|off|saving)/i
    );
    if (p1) return parseInt(p1[1].replace(/,/g, ""), 10);

    // P2: keyword BEFORE ₹ symbol + amount ("upto ₹1500", "flat ₹500")
    // Deliberately excludes "off", "get", "save" — they follow amounts, not precede ₹ values
    const p2 = str.match(
      /(?:upto|up to|max(?:imum)?|flat|save)\s*[₹]\s*([\d,]+)/i
    );
    if (p2) return parseInt(p2[1].replace(/,/g, ""), 10);

    // P3: keyword before plain Rs/number when no ₹ symbol present
    // Only fires when a discount context word also exists in the string
    const p3 = str.match(/(?:upto|up to|max(?:imum)?|flat)\s*(?:rs\.?\s*)?([\d,]+)/i);
    if (p3 && /discount|cashback|off|saving/i.test(str)) {
      return parseInt(p3[1].replace(/,/g, ""), 10);
    }

    // P4: any ₹ amount if discount context is present (last resort)
    const p4 = str.match(/[₹]\s*([\d,]{3,6})/);
    if (p4 && /discount|cashback|off|save|saving/i.test(str)) {
      return parseInt(p4[1].replace(/,/g, ""), 10);
    }

    return null;
  }

  /**
   * Extracts a minimum-transaction threshold from offer text, if stated.
   * e.g. "on a minimum booking of ₹5,000", "min txn ₹3000", "minimum spend Rs 4000"
   * Returns the rupee amount, or null when no threshold is mentioned.
   */
  function extractMinTxn(text) {
    const m = String(text).match(
      /min(?:imum)?\s*(?:transaction|txn|booking|spend|spends|purchase|order|cart)\s*(?:value|amount|of)?\s*[:\-]?\s*[₹rs.\s]*([\d,]+)/i
    );
    if (m) return parseInt(m[1].replace(/,/g, ""), 10);
    return null;
  }

  /**
   * Extracts a promo code AND a confidence level.
   * Confidence gates whether we surface the code as usable in the overlay:
   *   high   → explicit "use code XXXX" / "apply code XXXX"
   *   medium → quoted token e.g. "MMTAXIS"
   *   low    → heuristic alphanumeric guess (NOT shown as a usable code)
   * Returns { code, confidence } or null.
   */
  function extractPromoCode(text) {
    // High confidence: explicit "use code XXXX" form
    const explicit = String(text).match(
      /(?:use\s+code|coupon\s*(?:code)?|promo\s*(?:code)?|apply\s+code)[:\s]+([A-Z0-9]{4,15})\b/i
    );
    if (explicit) return { code: explicit[1].toUpperCase(), confidence: "high" };

    // Medium confidence: quoted token  e.g. "MMTAXIS"
    const quoted = String(text).match(/["']([A-Z0-9]{4,15})["']/);
    if (quoted) return { code: quoted[1].toUpperCase(), confidence: "medium" };

    // Low confidence: alphanumeric token that merely looks like a promo code
    const blocked = new Set([
      "HDFC","AXIS","ICICI","KOTAK","SBI","YES","RBL","AMEX",
      "VISA","MASTERCARD","RUPAY","WITH","FROM","BANK","CARD",
      "DEBIT","CREDIT","OFFER","UPTO","FLAT","SAVE","APPLY",
      "BOOK","FREE","TRIP","SALE","DEAL","CASH","BACK","ONLY",
      "BEST","INSTANT","DISCOUNT","CASHBACK","EMI","COST","NO",
      "GET","USE","AND","THE","FOR","ON","OF",
    ]);

    const tokens = String(text).match(/\b([A-Z]{2,8}[0-9]{1,6}|[0-9]{1,4}[A-Z]{2,8})\b/g);
    if (tokens) {
      const candidate = tokens.find((t) => !blocked.has(t));
      if (candidate) return { code: candidate, confidence: "low" };
    }

    return null;
  }

  /**
   * Extracts card type (credit / debit / EMI) from offer text.
   * Returns one of: "Credit Card", "Debit Card", "Credit/Debit Card", "EMI"
   */
  function extractCardType(text) {
    const str = String(text).toLowerCase();
    const hasCredit = str.includes("credit");
    const hasDebit = str.includes("debit");
    const hasEmi = str.includes("emi");

    if (hasEmi) return "EMI";
    if (hasCredit && hasDebit) return "Credit/Debit Card";
    if (hasCredit) return "Credit Card";
    if (hasDebit) return "Debit Card";
    return "Credit/Debit Card";
  }

  /**
   * Infers whether a saved card is credit or debit from its variant text.
   * The card model has no explicit credit/debit field, so we default to
   * "Credit Card" — FlightCC is a flight-rewards-card product and the vast
   * majority of saved cards are credit cards.
   */
  function inferUserCardType(card) {
    const text = String(card.variant || "").toLowerCase();
    if (text.includes("debit")) return "Debit Card";
    if (text.includes("credit")) return "Credit Card";
    return "Credit Card";
  }

  /**
   * Returns true if an offer's card-type requirement is compatible with the
   * user's card. Conservative — only filters out *clear* mismatches:
   *   - offer that applies to both ("Credit/Debit Card") → always compatible
   *   - EMI offers → kept (already deprioritized via score), debit-EMI exists too
   *   - a "Debit Card"-only offer for a credit card (and vice-versa) → filtered
   */
  function cardTypeCompatible(userCardType, offerCardType) {
    if (!offerCardType || offerCardType === "Credit/Debit Card") return true;
    if (offerCardType === "EMI") return true;
    return userCardType === offerCardType;
  }

  function buildOfferFromText(text, source, url) {
    const cleaned = String(text || "").trim().replace(/\s+/g, " ");
    if (cleaned.length < 12) return null;

    const bank = normaliseBank(cleaned);
    if (!bank) return null;

    const discount = extractPercent(cleaned);
    const maxDiscount = extractMaxDiscount(cleaned);
    const minTxn = extractMinTxn(cleaned) || 0;
    const promo = extractPromoCode(cleaned);
    const promoCode = promo ? promo.code : null;
    const promoConfidence = promo ? promo.confidence : null;
    const cardType = extractCardType(cleaned);
    const looksLikeOffer = /offer|coupon|promo|discount|cashback|save|bank|emi/i.test(cleaned);

    if (!looksLikeOffer && !discount && !maxDiscount && !promoCode) return null;

    // Retained as metadata (no longer affects ranking): whether the offer is
    // EMI-only with no direct card-payment path.
    const hasEmi = /\bemi\b/i.test(cleaned);
    const hasDirectCard = /credit\s*card|debit\s*card|net\s*banking|upi/i.test(cleaned);
    const isEmiOnly = hasEmi && !hasDirectCard;

    return {
      bank,
      amount: maxDiscount, // scraped rupee figure → treated as the real savings
      discount,
      maxDiscount,
      minTxn,
      promoCode,
      promoConfidence,
      cardType,
      isEmiOnly,
      isEstimate: false, // live page/API data is real, not a static guess
      label: cleaned.slice(0, 200),
      source,
      url: url || "",
    };
  }

  // ─── DOM scraping ─────────────────────────────────────────────────────────

  function scrapeDomOffers() {
    const results = [];
    const seen = new Set();

    const selectors = [
      ".couponListingWrap .couponItem",
      ".offerCardWrap",
      ".bankOfferItem",
      ".appBnftItm",
      ".makeFlex.offerListing",
      // MMT offer card/banner format ("HDFCEMI · ₹ 300 off" style cards)
      "[class*='offerCard']",
      "[class*='OfferCard']",
      "[class*='offerItem']",
      "[class*='OfferItem']",
      "[class*='bankCard']",
      "[class*='BankCard']",
      "[class*='discountBanner']",
      "[class*='DiscountBanner']",
      "[data-cy='bankOffer']",
      "[data-cy='couponOffer']",
      "[data-cy='offerCard']",
      "[class*='BankOffer']",
      "[class*='bankOffer']",
      "[class*='CouponItem']",
      "[class*='couponItem']",
      "[class*='PromoCode']",
      "[class*='promoCode']",
      "[class*='offer']:not(script):not(style)",
      "[class*='coupon']:not(script):not(style)",
      "[class*='promo']:not(script):not(style)",
    ];

    selectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((el) => {
        // Never scrape our own overlay
        if (el.closest(`#${OVERLAY_ID}`)) return;
        const text = el.innerText || "";
        if (!text || seen.has(text)) return;
        seen.add(text);
        const offer = buildOfferFromText(text, "dom");
        if (offer) results.push(offer);
      });
    });

    if (results.length > 0) return results;

    // Fallback: text node walker
    const walker = document.createTreeWalker(
      document.body || document.documentElement,
      NodeFilter.SHOW_TEXT
    );
    let node = walker.nextNode();
    while (node) {
      // Skip text inside our overlay
      if (!node.parentElement || node.parentElement.closest(`#${OVERLAY_ID}`)) {
        node = walker.nextNode();
        continue;
      }
      const text = node.nodeValue || "";
      if (!seen.has(text)) {
        const offer = buildOfferFromText(text, "dom");
        if (offer) {
          results.push(offer);
          seen.add(text);
        }
      }
      node = walker.nextNode();
    }

    return results;
  }

  // ─── Merge live + static offers ───────────────────────────────────────────

  function getStaticOffers() {
    const raw = window.__FLIGHTCC_STATIC_OFFERS__;
    if (!Array.isArray(raw)) return [];

    return raw.map((o) => ({
      bank: o.bank,
      amount: null, // estimates have no real flat amount — percentage only
      discount: o.discount || null,
      maxDiscount: o.maxDiscount || null,
      minTxn: o.minTxn || 0,
      promoCode: o.promoCode || null,
      promoConfidence: o.promoCode ? "high" : null,
      cardType: "Credit/Debit Card",
      isEmiOnly: false,
      isEstimate: true, // offers.js values are typical/approximate guesses
      label: o.label || "",
      source: "static",
      url: "",
    }));
  }

  function getLiveOffers() {
    const merged = [];
    const keys = new Set();

    // Structured API offers first (real coupons), then snippet/DOM (real), then
    // static (estimates, last-resort fallback).
    const all = [
      ...structuredOffers.values(),
      ...API_OFFERS,
      ...scrapeDomOffers(),
      ...getStaticOffers(),
    ];

    all.forEach((offer) => {
      const key = [
        offer.bank,
        offer.discount ?? "",
        offer.maxDiscount ?? "",
        offer.amount ?? "",
        offer.promoCode ?? "",
        offer.label,
      ].join("|");

      if (!keys.has(key)) {
        keys.add(key);
        merged.push(offer);
      }
    });

    return merged;
  }

  // ─── Price detection ──────────────────────────────────────────────────────

  /**
   * MMT's API total, gated by the base + taxes reconciliation guard. If base,
   * taxes AND total are all known but base + taxes don't sum to total (beyond a
   * ±2 rupee rounding tolerance), the total has drifted — return null so we
   * fall back rather than anchor a final value to a number we can't trust.
   */
  function reconciledApiTotal() {
    if (!apiFareTotal) return null;
    const { total, base, taxes } = apiFareTotal;
    if (typeof total !== "number" || !Number.isFinite(total)) return null;
    if (typeof base === "number" && typeof taxes === "number") {
      if (Math.abs(base + taxes - total) > 2) return null;
    }
    return total;
  }

  /**
   * DOM fallback for the Total Amount — covers cached / non-intercepted loads
   * where the API hook never fired. Finds the tightest fare-summary row whose
   * label matches /total amount/i, then reads the ₹ value that follows it.
   */
  function detectTotalFromDom() {
    if (!document.body) return null;
    const parser = typeof window !== "undefined" ? window.FlightCCMmtParser : null;
    const parseRupees =
      parser && typeof parser.parseRupees === "function"
        ? parser.parseRupees
        : (t) => {
            const m = String(t || "").match(/([\d,]+)/);
            return m ? parseInt(m[1].replace(/,/g, ""), 10) : null;
          };

    let best = null;
    let bestLen = Infinity;
    document.querySelectorAll("div, span, p, li, td, tr").forEach((el) => {
      if (el.closest(`#${OVERLAY_ID}`)) return; // never read our own overlay
      const text = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 80) return; // keep it to a single summary row
      if (!/total amount/i.test(text)) return;
      if (!/₹|\brs\.?\b|\binr\b/i.test(text)) return; // must carry a value
      if (text.length < bestLen) {
        best = text;
        bestLen = text.length;
      }
    });
    if (best == null) return null;

    // Drop everything up to and including the label so a number inside the
    // label (rare) can't be mistaken for the amount.
    const after = best.replace(/^.*?total amount/i, "");
    const value = parseRupees(after);
    return typeof value === "number" && Number.isFinite(value) && value > 500
      ? value
      : null;
  }

  // ─── S2 payment-total extraction (DOM wrapper around the pure parser) ───────

  /**
   * Locate the smallest element that contains the whole fare-summary block —
   * i.e. one that holds the "Total Due", "Fare" AND "Convenience Fee" labels.
   * Scoping the row scan to this block keeps unrelated ₹ figures elsewhere on the
   * payment page out of the component sum (the reconciliation guard then only
   * trips on genuine drift, not on stray prices). Falls back to <body>.
   */
  function findFareSummaryRoot() {
    let best = null;
    let bestLen = Infinity;
    document.querySelectorAll("div, section, table, ul, main").forEach((el) => {
      if (el.closest(`#${OVERLAY_ID}`)) return;
      const t = el.innerText || "";
      if (!/total\s*due/i.test(t)) return;
      if (!/\bfare\b/i.test(t)) return;
      if (!/convenience\s*fee/i.test(t)) return;
      if (t.length < bestLen) {
        best = el;
        bestLen = t.length;
      }
    });
    return best || document.body;
  }

  /**
   * Collect EVERY fare-summary row as { label, valueText }. A row is a small
   * element whose text carries exactly ONE rupee figure plus a textual label
   * (so a bare "₹ 17,231" value cell is skipped, and the whole-card element —
   * too long, many figures — is skipped). Generic by design: any row that isn't
   * Total Due / Fare / Convenience Fee is treated as an add-on by the parser.
   */
  function collectPaymentRows() {
    const root = findFareSummaryRoot();
    if (!root) return [];
    const AMOUNT = /(?:₹|\brs\.?\b|\binr\b)\s*[\d,]+(?:\.\d+)?/gi;
    const rows = [];
    const seen = new Set();
    root.querySelectorAll("div, span, p, li, td, tr, dd, dt").forEach((el) => {
      if (el.closest(`#${OVERLAY_ID}`)) return; // never read our own overlay
      const text = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 60) return; // keep it to a single summary row
      const amounts = text.match(AMOUNT);
      if (!amounts || amounts.length !== 1) return; // exactly one ₹ value per row
      const valueText = amounts[0];
      const label = text.replace(valueText, "").replace(/\s+/g, " ").trim();
      if (!/[a-z]/i.test(label)) return; // must carry a textual label, not a value
      const key = label.toLowerCase() + "|" + valueText;
      if (seen.has(key)) return; // de-dupe nested duplicates of the same row
      seen.add(key);
      rows.push({ label, valueText });
    });
    return rows;
  }

  /**
   * Read the payment-page Total Due (+ fare / conv fee / add-ons) by collecting
   * the fare-summary rows and handing them to the PURE parser, which applies the
   * generic reconciliation guard. Returns { total, fare, convFee, addOns,
   * componentsSum } or null when the total can't be trusted. Never reads inside
   * #flightcc-overlay.
   */
  function detectPaymentTotalFromDom() {
    if (!document.body) return null;
    const BC = typeof window !== "undefined" ? window.BookingContext : null;
    if (!BC || typeof BC.parsePaymentTotals !== "function") return null;
    return BC.parsePaymentTotals(collectPaymentRows());
  }

  /**
   * Detected fare for the current page, as a priority chain — first hit wins:
   *   1. MMT's real Total Amount from the API (reconciled)        — authoritative
   *   2. the "Total Amount" fare-summary row in the DOM           — cached loads
   *   3. existing CSS-selector price lookups
   *   4. median of all ₹ figures in the page                      — LAST resort
   * Sources 3–4 are the old guesses, kept only as fallbacks below the real total.
   */
  function detectFlightPrice() {
    // 1. Real total from the API.
    const apiTotal = reconciledApiTotal();
    if (typeof apiTotal === "number" && apiTotal > 0) return apiTotal;

    // 2. "Total Amount" row in the DOM.
    const domTotal = detectTotalFromDom();
    if (typeof domTotal === "number" && domTotal > 0) return domTotal;

    // 3. Existing CSS-selector lookups.
    const selectors = [
      ".price-info .actual-price",
      ".fareDetail .amount",
      "[class*='price'] [class*='amount']",
      ".priceSection .fare",
      ".__price_grown",
      ".fli-result-ctn .actual-price",
    ];

    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const value = parseInt((el.innerText || "").replace(/[^\d]/g, ""), 10);
      if (value > 500) return value;
    }

    // 4. Median-of-₹-figures guess — last resort only.
    const allText = document.body ? document.body.innerText : "";
    const matches = [...allText.matchAll(/₹\s*([\d,]{4,7})/g)];
    const prices = matches
      .map((m) => parseInt(m[1].replace(/,/g, ""), 10))
      .filter((p) => p >= 1000 && p <= 200000)
      .sort((a, b) => a - b);

    if (prices.length === 0) return null;
    return prices[Math.floor(prices.length / 2)];
  }

  // ─── Overlay helpers ──────────────────────────────────────────────────────

  function formatOfferBenefit(match, price) {
    const offer = match.offer;

    // REAL coupon (structured/DOM) — show the concrete flat savings + code.
    if (!offer.isEstimate) {
      if (match.savings > 0) return `Save ₹${match.savings.toLocaleString("en-IN")}`;
      return "Eligible";
    }

    // ESTIMATE (offers.js) — never present as a precise saving. Always tag (est.)
    // so a guessed number isn't mistaken for a real discount.
    if (offer.discount) {
      const pct = Math.round(offer.discount * 100);
      return offer.maxDiscount
        ? `~${pct}% off up to ₹${offer.maxDiscount.toLocaleString("en-IN")} (est.)`
        : `~${pct}% off (est.)`;
    }
    if (offer.maxDiscount) {
      return `Up to ₹${offer.maxDiscount.toLocaleString("en-IN")} (est.)`;
    }
    return "Estimated";
  }

  /**
   * Headline "Total · Save · Final" line, anchored to MMT's real Total Amount.
   *   • Total: shown whenever a real total is known (price is a positive number).
   *   • Save:  the offer benefit — real "Save ₹X", or an "(est.)"-tagged estimate.
   *   • Final: total − savings, shown ONLY for real coupons with a known total.
   *
   * Estimates never show a Final: their savings is a percentage guess and a
   * fabricated final would read as a precise payable amount. When the total is
   * genuinely unknown (all four price sources failed) only Save is shown — we
   * never invent a total.
   */
  function formatSummaryLine(best, price) {
    const benefit = formatOfferBenefit(best, price);
    const totalKnown =
      typeof price === "number" && Number.isFinite(price) && price > 0;
    if (!totalKnown) return benefit; // Save only — no Total, no Final

    const parts = [`Total ₹${price.toLocaleString("en-IN")}`, benefit];
    if (!best.isEstimate && best.finalPrice > 0) {
      parts.push(`Final ₹${best.finalPrice.toLocaleString("en-IN")}`);
    }
    return parts.join(" · ");
  }

  function removeOverlay() {
    const el = document.getElementById(OVERLAY_ID);
    if (el) el.remove();
  }

  function fingerprintResult(best, price) {
    if (!best) return "no-match";
    return [
      best.card.bank,
      best.card.variant,
      best.offer.bank,
      best.savings ?? "",
      best.offer.promoCode ?? "",
      best.isEstimate ? "est" : "real",
      price ?? "",
    ].join("|");
  }

  function showOverlay(best, allMatches, price) {
    // ── Don't re-render if the overlay is already showing the same result ──
    const fp = fingerprintResult(best, price);
    if (fp === lastOverlayFingerprint && document.getElementById(OVERLAY_ID)) {
      return; // already showing — skip
    }
    lastOverlayFingerprint = fp;

    removeOverlay();

    const container = document.createElement("div");
    container.id = OVERLAY_ID;

    const promoCode = best.offer.promoCode;
    // Only surface a code the user can actually rely on. Low-confidence
    // heuristic guesses are NOT shown as usable codes (a wrong code is worse
    // than no code) — we tell the user to check the payment page instead.
    const showCode =
      promoCode &&
      (best.offer.promoConfidence === "high" ||
        best.offer.promoConfidence === "medium");
    const sourceTag =
      best.offer.source === "api"
        ? `🛰 Live API offer`
        : best.offer.source === "static"
        ? `📋 Typical offer (verify on page)`
        : `🟢 Live page offer`;

    const cardTypeTag = best.offer.cardType
      ? `<span class="fcc-card-type">${best.offer.cardType}</span>`
      : "";

    const otherMatchesHtml = allMatches
      .slice(1, 4)
      .map(
        (m) => `
        <div class="fcc-alt-row">
          <div class="fcc-alt-left">
            <span class="fcc-alt-card">${m.card.bank} · ${m.card.variant}</span>
            <span class="fcc-alt-meta">${m.offer.cardType || ""}</span>
          </div>
          <span class="fcc-alt-save">${formatOfferBenefit(m, price)}</span>
        </div>`
      )
      .join("");

    container.innerHTML = `
      <div class="fcc-header">
        <span class="fcc-logo">✈ FlightCC</span>
        <button class="fcc-close" id="fcc-close-btn" title="Close">✕</button>
      </div>
      <div class="fcc-best">
        <div class="fcc-label">Best offer for your saved cards</div>
        <div class="fcc-card-name">${best.card.bank} · ${best.card.variant}</div>
        ${cardTypeTag}
        <div class="fcc-savings">${formatSummaryLine(best, price)}</div>
        <div class="fcc-offer-desc">${best.offer.label}</div>
        ${
          showCode
            ? `<div class="fcc-promo" title="Click to copy" id="fcc-copy-code">🎟 Use code: <strong>${promoCode}</strong></div>`
            : `<div class="fcc-no-code">⚠ No verified code — check payment page</div>`
        }
      </div>
      ${
        allMatches.length > 1
          ? `<div class="fcc-others">
               <div class="fcc-others-title">Other options</div>
               ${otherMatchesHtml}
             </div>`
          : ""
      }
      <div class="fcc-source">${sourceTag}</div>
    `;

    document.body.appendChild(container);

    document.getElementById("fcc-close-btn").addEventListener("click", () => {
      removeOverlay();
      overlayDismissed = true;        // user closed it — don't auto-reopen this session
      lastOverlayFingerprint = null;
    });

    const copyEl = document.getElementById("fcc-copy-code");
    if (copyEl && showCode) {
      copyEl.addEventListener("click", () => {
        navigator.clipboard.writeText(promoCode).then(() => {
          copyEl.textContent = "✅ Copied!";
          setTimeout(() => {
            copyEl.innerHTML = `🎟 Use code: <strong>${promoCode}</strong>`;
          }, 1500);
        });
      });
    }
  }

  function showNoMatchOverlay(hasOffers) {
    const fp = hasOffers ? "no-match-has-offers" : "no-match-no-offers";
    if (fp === lastOverlayFingerprint && document.getElementById(OVERLAY_ID)) return;
    lastOverlayFingerprint = fp;

    removeOverlay();

    const container = document.createElement("div");
    container.id = OVERLAY_ID;
    container.innerHTML = `
      <div class="fcc-header">
        <span class="fcc-logo">✈ FlightCC</span>
        <button class="fcc-close" id="fcc-close-btn">✕</button>
      </div>
      <div class="fcc-no-match">
        ${
          hasOffers
            ? "Live offers found, but none matched your saved cards."
            : "No offers detected yet. Open payment / offers section on MMT."
        }<br/>
        <small>FlightCC shows live MMT data only.</small>
      </div>
    `;

    document.body.appendChild(container);
    document.getElementById("fcc-close-btn").addEventListener("click", () => {
      removeOverlay();
      overlayDismissed = true;
      lastOverlayFingerprint = null;
    });
  }

  // ─── Main run ─────────────────────────────────────────────────────────────

  function run() {
    if (!document.body) return;

    // If user explicitly dismissed the overlay, don't auto-reopen unless
    // the page URL has changed (new flight selection).
    if (overlayDismissed && document.getElementById(OVERLAY_ID) === null) {
      return;
    }

    // S2 (payments.makemytrip.com) takes a completely separate, DOM-read-only
    // path: no page hook, no SSE/coupons, no DOM offer scrape — see runPaymentPage.
    if (isPaymentPage()) {
      runPaymentPage();
      return;
    }
    runReviewPage();
  }

  // ─── Review page (S1) — the existing live-offers flow ──────────────────────

  function runReviewPage() {
    chrome.storage.local.get(["cards"], ({ cards }) => {
      if (!cards || cards.length === 0) {
        removeOverlay();
        return;
      }

      const offers = getLiveOffers();
      const price = detectFlightPrice();

      if (offers.length === 0) {
        showNoMatchOverlay(false);
        return;
      }

      // ── S1 write ──────────────────────────────────────────────────────────
      // Persist this booking's offers + total so the payment page (S2, a
      // DIFFERENT subdomain where offers aren't rendered and PerimeterX forbids
      // request interception) can recompute finals against its fresh Total Due.
      // Additive only — does not change how offers/totals are extracted above.
      if (
        window.BookingContext &&
        typeof window.BookingContext.saveContext === "function"
      ) {
        window.BookingContext.saveContext({
          version: 1,
          createdAt: Date.now(),
          hostname: location.hostname,
          url: location.href,
          s1Total:
            typeof price === "number" && Number.isFinite(price) ? price : null,
          cards,
          offers,
          // TODO(session-key): bind by a real MMT booking id if one is ever
          // confirmed, instead of the s1Total ±2 content heuristic.
        });
      }

      // Shared ranking logic lives in mmt-parser.js (loaded as a content script
      // before this file). Bail gracefully rather than crash if it's absent.
      if (
        !window.FlightCCMmtParser ||
        typeof window.FlightCCMmtParser.buildRankedMatches !== "function"
      ) {
        return;
      }

      // Rank via the shared logic so the Node tests and the live extension
      // agree. Core rule: a REAL coupon (isEstimate=false) always beats a static
      // ESTIMATE, regardless of rupee value — so HDFCEMI ₹300 (real) wins over a
      // ₹632 static guess. Card-type compatibility is injected as a gate.
      const ranked = window.FlightCCMmtParser.buildRankedMatches(
        cards,
        offers,
        price,
        {
          isCompatible: (card, offer) =>
            cardTypeCompatible(inferUserCardType(card), offer.cardType),
        }
      );

      if (ranked.length === 0) {
        showNoMatchOverlay(true);
        return;
      }

      showOverlay(ranked[0], ranked, price);
    });
  }

  // ─── Payment page (S2) — DOM-read only, recompute from saved context ────────

  /**
   * S2 flow on payments.makemytrip.com. Strictly DOM-read: it reads the page's
   * fresh "Total Due" (which already bundles the convenience fee AND every
   * add-on), binds to the offers S1 saved for this booking, and recomputes the
   * finals through the SAME ranking engine. No request interception whatsoever.
   */
  function runPaymentPage() {
    const BC = typeof window !== "undefined" ? window.BookingContext : null;
    if (!BC || typeof BC.recomputeFromContext !== "function") return;

    // 1–2. Read the Total Due. Unknown (couldn't reconcile) → soft state, never
    // a guessed number.
    const totals = detectPaymentTotalFromDom();
    if (!totals || typeof totals.total !== "number") {
      showPaymentMessage(
        "Couldn't read the Total Due — please verify the amount on the payment page."
      );
      return;
    }
    const { total, fare, convFee, addOns } = totals;

    // 3. Bind to the booking context S1 captured (prefer the one whose total
    // matches this fare). No context → tell the user to open offers/review first.
    BC.loadActiveContexts(() => {
      const context = BC.getActiveContext(Date.now(), { matchFare: fare });
      if (!context) {
        showPaymentMessage(
          "Open the offers / review page on MakeMyTrip first — offers aren't shown on the payment page."
        );
        return;
      }

      // 4. Recompute finals against the FRESH Total Due (routes through the
      // existing engine; FLAT / waivesConvenienceFee / fare-only-% handled there).
      const ranked = BC.recomputeFromContext(
        context,
        total,
        { fare, convFee, addOns },
        {
          rankOptions: {
            isCompatible: (card, offer) =>
              cardTypeCompatible(inferUserCardType(card), offer.cardType),
          },
        }
      );

      if (!ranked || ranked.length === 0) {
        showNoMatchOverlay(true);
        return;
      }

      // 5. Render via the existing overlay, using Total Due as the total.
      showOverlay(ranked[0], ranked, total);
    });
  }

  /**
   * Soft overlay state for the payment page (total unknown, or no saved context
   * to bind to). Reuses the existing overlay markup/classes — additive helper,
   * does not modify showNoMatchOverlay.
   */
  function showPaymentMessage(text) {
    const fp = "payment-msg:" + text;
    if (fp === lastOverlayFingerprint && document.getElementById(OVERLAY_ID)) return;
    lastOverlayFingerprint = fp;

    removeOverlay();

    const container = document.createElement("div");
    container.id = OVERLAY_ID;
    container.innerHTML = `
      <div class="fcc-header">
        <span class="fcc-logo">✈ FlightCC</span>
        <button class="fcc-close" id="fcc-close-btn">✕</button>
      </div>
      <div class="fcc-no-match">
        ${text}<br/>
        <small>FlightCC shows live MMT data only.</small>
      </div>
    `;

    document.body.appendChild(container);
    document.getElementById("fcc-close-btn").addEventListener("click", () => {
      removeOverlay();
      overlayDismissed = true;
      lastOverlayFingerprint = null;
    });
  }

  // ─── Observers ────────────────────────────────────────────────────────────

  function startObservers() {
    if (observersStarted || !document.documentElement) return;
    observersStarted = true;

    let lastUrl = location.href;

    const observer = new MutationObserver((mutations) => {
      // Ignore mutations that are only our own overlay being added/removed
      const onlyOverlayMutations = mutations.every((mutation) => {
        return [...mutation.addedNodes, ...mutation.removedNodes].every((node) => {
          return (
            node.nodeType !== Node.ELEMENT_NODE ||
            node.id === OVERLAY_ID ||
            node.closest?.(`#${OVERLAY_ID}`)
          );
        });
      });

      if (onlyOverlayMutations) return; // skip — this is our own overlay change

      // URL changed → reset dismissed state so overlay can reappear for new search
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        overlayDismissed = false;
        lastOverlayFingerprint = null;
      }

      scheduleRun(600);
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // ─── Message from service worker ─────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "MMT_PAGE_LOADED") {
      overlayDismissed = false;
      lastOverlayFingerprint = null;
      scheduleRun(800);
    }
  });

  // ─── Boot ─────────────────────────────────────────────────────────────────

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      startObservers();
      scheduleRun(1500);
    }, { once: true });
  } else {
    startObservers();
    scheduleRun(1500);
  }

  window.addEventListener("load", () => scheduleRun(1200), { once: true });
})();
