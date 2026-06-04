/**
 * FlightCC – shared MakeMyTrip parsing + ranking logic.
 *
 * Single source of truth used by THREE environments without logic drift:
 *   1. Node tests         (test/*.test.js)            – require() + zlib gunzip
 *   2. page hook (main)   (content/page-hook.js)      – DecompressionStream gunzip
 *   3. content script     (content/content.js)        – normaliseBank + ranking
 *
 * WHY THIS EXISTS — the coupons endpoint
 *   https://flights-cb.makemytrip.com/api/v2/reviewtravellerdt
 * streams Server-Sent Events. Each `data:<chunk>` line is an INDEPENDENT gzip
 * stream that is base64-encoded. Reading the body as plain text yields gibberish,
 * so the real coupons (e.g. HDFCEMI = ₹300 off) never reach a naïve scraper.
 *
 * The pipeline:
 *   for each `data:` line → base64-decode → gunzip → utf-8        (gunzipBase64Fn)
 *   concatenate all chunks → split into back-to-back JSON objects
 *   navigate cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta.data
 *            .couponCategories[0].coupons  (keep the LARGEST/latest array)
 *   STRIP HTML before reading numbers (or the colour hex #007e7d leaks in:
 *            parseInt("007") = 7 instead of 300), derive bank from the
 *            description text, keep known-bank coupons only.
 *
 * Only the single-chunk gzip primitive differs per environment; everything else
 * (parsing AND ranking) is shared.
 */
(function (root, factory) {
  "use strict";
  const mod = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = mod; // Node (require)
  }
  if (root) {
    root.FlightCCMmtParser = mod; // browser main world + content-script world
  }
})(
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof self !== "undefined"
    ? self
    : this,
  function () {
    "use strict";

    // ── Bank normalisation ──────────────────────────────────────────────────
    // Canonical tokens MUST be identical wherever banks are normalised (here,
    // and content.js's saved-card normalisation) or API offers won't line up
    // with the user's cards.
    //
    // ORDERING MATTERS for substrings:
    //   • "CENTRAL BANK OF INDIA" and "STATE BANK OF INDIA" both CONTAIN
    //     "BANK OF INDIA" — so Central Bank and SBI are matched BEFORE BOI,
    //     otherwise they'd be misread as Bank of India.
    //   • "AU" is too short to match raw (it appears inside many words), so we
    //     only match qualified forms ("AU BANK" / "AU DEBIT" / ...).
    function normaliseBank(text) {
      const value = String(text || "").toUpperCase();

      // Checked first: contains "BANK OF INDIA" but is NOT Bank of India.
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
      if (
        value.includes("JAMMU") ||
        value.includes("J&K") ||
        value.includes("J & K")
      )
        return "J&K";
      // AU Small Finance Bank — qualified matches only (avoid bare "AU").
      if (
        value.includes("AU BANK") ||
        value.includes("AU SMALL FINANCE") ||
        value.includes("AU CREDIT") ||
        value.includes("AU DEBIT")
      )
        return "AU";
      // Bank of India — AFTER Central Bank / SBI above.
      if (value.includes("BOI") || value.includes("BANK OF INDIA")) return "BOI";

      if (value.includes("AMEX") || value.includes("AMERICAN EXPRESS"))
        return "AMERICAN EXPRESS";
      if (value.includes("CITI")) return "CITI";
      if (value.includes("RBL")) return "RBL";
      if (value.includes("STANDARD CHARTERED") || value.includes("SC BANK"))
        return "STANDARD CHARTERED";
      return null;
    }

    /** Credit / Debit / EMI from offer copy. */
    function deriveCardType(text) {
      const s = String(text || "").toLowerCase();
      const hasCredit = s.includes("credit");
      const hasDebit = s.includes("debit");
      const hasEmi = s.includes("emi");
      if (hasEmi) return "EMI";
      if (hasCredit && hasDebit) return "Credit/Debit Card";
      if (hasCredit) return "Credit Card";
      if (hasDebit) return "Debit Card";
      return "Credit/Debit Card";
    }

    // ── Text helpers ────────────────────────────────────────────────────────

    /** Strips ALL HTML tags (MMT wraps copy in <font color='#hhhhhh'> tags),
     *  decodes a few entities, collapses whitespace. MUST run before any number
     *  is read from the text, or the colour hex leaks into the amount. */
    function cleanHtml(input) {
      return String(input || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&rupee;|&#8377;/gi, "₹")
        .replace(/\s+/g, " ")
        .trim();
    }

    /** First rupee amount in text → integer rupees, or null. Assumes HTML has
     *  already been stripped (see cleanHtml). */
    function parseRupees(text) {
      const m = String(text || "").match(/([\d,]+)/);
      if (!m) return null;
      const n = parseInt(m[1].replace(/,/g, ""), 10);
      return Number.isFinite(n) ? n : null;
    }

    // ── SSE → base64 chunks ─────────────────────────────────────────────────

    /** Base64 payloads of every `data:` line in an SSE body. */
    function extractSseDataChunks(rawText) {
      const chunks = [];
      String(rawText || "")
        .split(/\r?\n/)
        .forEach((line) => {
          if (line.slice(0, 5).toLowerCase() === "data:") {
            const payload = line.slice(5).trim();
            if (payload) chunks.push(payload);
          }
        });
      return chunks;
    }

    // ── Concatenated-JSON splitter ──────────────────────────────────────────

    /** The decoded blob is several JSON objects back-to-back (NOT one valid
     *  document). Split on brace depth, honouring strings and escapes. */
    function splitJsonObjects(blob) {
      const objects = [];
      let depth = 0;
      let start = -1;
      let inString = false;
      let escaped = false;
      const s = String(blob || "");
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === '"') inString = false;
          continue;
        }
        if (c === '"') {
          inString = true;
        } else if (c === "{") {
          if (depth === 0) start = i;
          depth++;
        } else if (c === "}") {
          if (depth > 0) {
            depth--;
            if (depth === 0 && start >= 0) {
              objects.push(s.slice(start, i + 1));
              start = -1;
            }
          }
        }
      }
      return objects;
    }

    // ── Coupon extraction ───────────────────────────────────────────────────

    /** Path inside an object that holds the coupons array. */
    function couponsFromObject(obj) {
      const cat =
        obj &&
        obj.cards &&
        obj.cards.DISCOUNT_OFFERS_V2 &&
        obj.cards.DISCOUNT_OFFERS_V2.data &&
        obj.cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta &&
        obj.cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta.data &&
        obj.cards.DISCOUNT_OFFERS_V2.data.viewCouponsCta.data.couponCategories;
      if (Array.isArray(cat) && cat[0] && Array.isArray(cat[0].coupons)) {
        return cat[0].coupons;
      }
      return null;
    }

    /** Given the fully-decoded blob, returns clean known-bank offer objects:
     *  { couponCode, bank, amount, description, isEnabled }. Pure + synchronous. */
    function parseDecodedBlob(decodedText) {
      // The coupons array is emitted multiple times as the stream grows
      // (e.g. 22 then 25). Keep the LARGEST, and the latest among equal sizes.
      let bestCoupons = null;
      splitJsonObjects(decodedText).forEach((json) => {
        let obj;
        try {
          obj = JSON.parse(json);
        } catch (e) {
          return;
        }
        const coupons = couponsFromObject(obj);
        if (coupons && (!bestCoupons || coupons.length >= bestCoupons.length)) {
          bestCoupons = coupons;
        }
      });

      if (!bestCoupons) return [];

      const offers = [];
      bestCoupons.forEach((coupon) => {
        if (!coupon || !coupon.couponCode) return;
        // STRIP HTML FIRST — otherwise the colour hex in discountAmount
        // ("<font color='#007e7d'>₹ 300 off</font>") leaks: parseInt("007") = 7.
        const description = cleanHtml(coupon.description);
        const bank = normaliseBank(description);
        if (!bank) return; // generic code (MMTSUPER/SEATFREE/…) → not a card offer
        const amount =
          parseRupees(cleanHtml(coupon.discountAmount)) ?? parseRupees(description);
        offers.push({
          couponCode: String(coupon.couponCode),
          bank,
          amount,
          description,
          isEnabled: coupon.isEnabled !== false,
        });
      });
      return offers;
    }

    // ── gzip primitive (environment-specific) ───────────────────────────────

    function isNode() {
      return (
        typeof process !== "undefined" &&
        process.versions != null &&
        process.versions.node != null
      );
    }

    /** Decode one base64 gzip chunk → utf-8 string in the BROWSER, via
     *  DecompressionStream('gzip'): atob → Uint8Array → Blob.stream()
     *  → pipeThrough(DecompressionStream). Throws if the API is unavailable so
     *  the caller can gracefully fall back. */
    async function gunzipBase64Browser(base64) {
      if (typeof DecompressionStream === "undefined" || typeof atob === "undefined") {
        throw new Error("FlightCC: DecompressionStream/atob unavailable");
      }
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const decompressed = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
      ).arrayBuffer();
      return new TextDecoder("utf-8").decode(decompressed);
    }

    /** Auto-detected default decoder when the caller doesn't supply one:
     *  Node → zlib (sync); browser → DecompressionStream. */
    async function defaultGunzipBase64(base64) {
      if (isNode()) {
        const zlib = require("zlib");
        return zlib.gunzipSync(Buffer.from(base64, "base64")).toString("utf8");
      }
      return gunzipBase64Browser(base64);
    }

    // ── Top-level parse entry point ─────────────────────────────────────────

    /**
     * Parse the raw SSE response body of reviewtravellerdt into clean offers:
     *   [{ couponCode, bank, amount(number rupees), description, isEnabled }]
     *
     * @param {string} rawSseText  full SSE response body
     * @param {(b64:string)=>(string|Promise<string>)} [gunzipBase64Fn]
     *        decodes ONE base64 gzip chunk to its utf-8 string. Node tests pass
     *        a zlib.gunzipSync-based fn; the page hook passes the browser
     *        DecompressionStream fn. Defaults to environment auto-detection.
     * @returns {Promise<Array>} offers (empty array on any failure)
     */
    async function parseMmtCoupons(rawSseText, gunzipBase64Fn) {
      const gunzip =
        typeof gunzipBase64Fn === "function" ? gunzipBase64Fn : defaultGunzipBase64;
      const chunks = extractSseDataChunks(rawSseText);
      if (chunks.length === 0) return [];

      let decoded = "";
      for (const chunk of chunks) {
        try {
          decoded += await gunzip(chunk);
        } catch (e) {
          // One bad chunk shouldn't sink the whole stream — skip it.
        }
      }
      if (!decoded) return [];

      try {
        return parseDecodedBlob(decoded);
      } catch (e) {
        return [];
      }
    }

    // ── Ranking (shared so content.js and the Node tests agree) ─────────────

    /** Source preference, higher = better. Used only as a final tiebreaker. */
    function sourceRank(source) {
      if (source === "api") return 3; // structured coupon straight from the API
      if (source === "dom") return 2; // scraped live from the page
      if (source === "static") return 1; // offers.js estimate
      return 0;
    }

    /**
     * Rupee savings for an offer at a given fare.
     *   • REAL offers (isEstimate=false): use the concrete flat `amount`
     *     directly. NEVER compute a percentage from a guess.
     *   • ESTIMATES (isEstimate=true, from offers.js): percentage math, capped.
     *     Estimates are the ONLY offers allowed to use percentages.
     */
    function offerSavings(offer, price) {
      if (!offer) return 0;
      if (offer.isEstimate) {
        if (price && offer.discount) {
          const raw = price * offer.discount;
          const capped = offer.maxDiscount ? Math.min(raw, offer.maxDiscount) : raw;
          return Math.round(capped);
        }
        return typeof offer.maxDiscount === "number" ? offer.maxDiscount : 0;
      }
      if (typeof offer.amount === "number" && offer.amount > 0) return offer.amount;
      if (typeof offer.maxDiscount === "number" && offer.maxDiscount > 0)
        return offer.maxDiscount;
      return 0;
    }

    /**
     * Match comparator. Sorts BEST first. The order is deliberate:
     *   (1) a REAL coupon always beats an ESTIMATE, regardless of rupee value
     *       — so HDFCEMI ₹300 (real) wins over a ₹632 static guess;
     *   (2) then higher savings;
     *   (3) then better source.
     */
    function compareMatches(a, b) {
      if (!!a.isEstimate !== !!b.isEstimate) return a.isEstimate ? 1 : -1;
      if (b.savings !== a.savings) return b.savings - a.savings;
      return (
        sourceRank(b.offer && b.offer.source) - sourceRank(a.offer && a.offer.source)
      );
    }

    /**
     * Match saved cards to offers and return ranked matches (best first).
     * Each match: { card, offer, savings, finalPrice, isEstimate }.
     *
     * @param {Array} cards   saved cards ({ bank, variant })
     * @param {Array} offers  normalised offers ({ bank, amount|discount|maxDiscount,
     *                        minTxn, isEstimate, source, ... })
     * @param {number|null} price  detected fare (optional)
     * @param {object} [options]
     * @param {(card,offer)=>boolean} [options.isCompatible] extra eligibility gate
     *        (content.js uses this for credit/debit card-type compatibility)
     */
    function buildRankedMatches(cards, offers, price, options) {
      options = options || {};
      const isCompatible =
        typeof options.isCompatible === "function"
          ? options.isCompatible
          : function () {
              return true;
            };
      const cardList = Array.isArray(cards) ? cards : [];
      const offerList = Array.isArray(offers) ? offers : [];

      const matches = [];
      cardList.forEach((card) => {
        const cardBank =
          normaliseBank(card && card.bank) ||
          String((card && card.bank) || "").toUpperCase();
        offerList.forEach((offer) => {
          if (!offer || offer.bank !== cardBank) return;
          // Skip offers whose minimum transaction the fare doesn't meet.
          if (price && offer.minTxn && price < offer.minTxn) return;
          if (!isCompatible(card, offer)) return;

          const savings = offerSavings(offer, price);
          const finalPrice = price ? Math.max(0, Math.round(price - savings)) : null;
          matches.push({
            card,
            offer,
            savings,
            finalPrice,
            isEstimate: !!offer.isEstimate,
          });
        });
      });

      // Keep the single best offer per saved card, then rank globally.
      const byCard = new Map();
      matches.forEach((m) => {
        const key =
          String((m.card && m.card.bank) || "") +
          "|" +
          String((m.card && m.card.variant) || "");
        const prev = byCard.get(key);
        if (!prev || compareMatches(m, prev) < 0) byCard.set(key, m);
      });

      return Array.from(byCard.values()).sort(compareMatches);
    }

    return {
      // parsing
      parseMmtCoupons,
      parseDecodedBlob,
      extractSseDataChunks,
      splitJsonObjects,
      gunzipBase64Browser,
      // text / bank
      normaliseBank,
      deriveCardType,
      cleanHtml,
      parseRupees,
      // ranking
      offerSavings,
      compareMatches,
      buildRankedMatches,
      sourceRank,
    };
  }
);
