/**
 * FlightCC – cross-page booking-offer context (S1 ⇄ S2).
 *
 * THE PROBLEM
 *   Offers (the real bank coupons) are only ever visible on the REVIEW page
 *   S1 = www.makemytrip.com — they are NOT rendered on the PAYMENT page
 *   S2 = payments.makemytrip.com, which also runs PerimeterX bot detection, so
 *   we cannot (and must not) intercept any request there. To still show the best
 *   saved-card offer on S2 we PERSIST what S1 saw, then RECOMPUTE the finals on
 *   S2 against the page's FRESH "Total Due" (which already bundles the
 *   convenience fee AND every add-on — seat, meal, cab, lounge, …).
 *
 * WHAT LIVES HERE
 *   • parsePaymentTotals(rows)         — PURE parser for the S2 fare-summary block
 *   • pickActiveContext / getActiveContext — PURE session binding (TTL + ±fare)
 *   • recomputeFromContext(...)        — re-rank S1 offers vs the fresh S2 total,
 *                                        routed THROUGH the shared ranking engine
 *   • saveContext / loadActiveContexts — thin chrome.storage.local wrappers (S1
 *                                        write, S2 read); the ONLY chrome.* here
 *
 * PURITY CONTRACT (mirrors mmt-parser.js): every parsing/binding function is free
 * of chrome.* and document.* so the Node tests need no DOM and no mocks. DOM
 * access lives only in content.js's detectPaymentTotalFromDom wrapper; chrome
 * I/O is confined to saveContext / loadActiveContexts below.
 *
 * The ranking itself is NOT reimplemented — recomputeFromContext only adjusts
 * each offer's savings INPUT per the three S2 offer rules, then delegates to
 * FlightCCMmtParser.buildRankedMatches (same comparator the review page uses).
 */
(function (root, factory) {
  "use strict";
  const mod = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = mod; // Node (require)
  }
  if (root) {
    root.BookingContext = mod; // content-script world (window/globalThis)
  }
})(
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof self !== "undefined"
    ? self
    : this,
  function () {
    "use strict";

    // A booking session is short — the user moves S1 → S2 within minutes. 30 min
    // is a generous window that still expires a stale cart before it can bind to
    // a brand-new booking. Overridable per-call via opts.ttlMs (used by tests).
    const CONTEXT_TTL_MS = 30 * 60 * 1000;
    // Fare/total match tolerance in rupees (rounding between S1 and S2 displays).
    const FARE_MATCH_TOLERANCE = 2;
    // chrome.storage key + how many recent contexts we retain.
    const STORAGE_KEY = "flightcc_booking_contexts";
    const MAX_CONTEXTS = 5;

    // In-memory mirror of the stored contexts. Populated by loadActiveContexts
    // (S2) / saveContext (S1); read by getActiveContext when no explicit list is
    // passed. Keeps getActiveContext synchronous AND pure (no chrome.* inside).
    let contextCache = [];

    // ── small helpers ────────────────────────────────────────────────────────

    function numOrNull(v) {
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    }

    /**
     * Resolve the shared ranking engine (FlightCCMmtParser). Prefer an explicitly
     * injected one (tests pass { parser }); otherwise read the global the parser
     * module installs on window/globalThis/self. No require() at module scope so
     * this file loads identically as a content script and under Node.
     */
    function resolveEngine(opts) {
      if (opts && opts.parser) return opts.parser;
      const g =
        (typeof globalThis !== "undefined" && globalThis) ||
        (typeof self !== "undefined" && self) ||
        (typeof window !== "undefined" && window) ||
        null;
      return g && g.FlightCCMmtParser ? g.FlightCCMmtParser : null;
    }

    /**
     * Shared rupee parser when the engine is available, else a byte-identical
     * inline fallback (same regex as FlightCCMmtParser.parseRupees) so parsing is
     * deterministic even before the engine global exists.
     */
    function resolveParseRupees(opts) {
      const engine = resolveEngine(opts);
      if (engine && typeof engine.parseRupees === "function") {
        return engine.parseRupees;
      }
      return function (text) {
        const m = String(text || "").match(/([\d,]+)/);
        if (!m) return null;
        const n = parseInt(m[1].replace(/,/g, ""), 10);
        return Number.isFinite(n) ? n : null;
      };
    }

    // ── S2 total extraction (PURE) ───────────────────────────────────────────

    /**
     * Parse the payment-page fare-summary block.
     *
     *   rows: [{ label, valueText }, …] — EVERY row in the block. label is the
     *         text ("Total Due", "Fare", "Convenience Fee", "Seat", …); valueText
     *         is the rupee figure ("₹ 17,231").
     *
     * Returns { total, fare, convFee, addOns, componentsSum } or null when the
     * "Total Due" row is absent OR the line rows don't reconcile to it.
     *
     *   total        = the /total due/i row (grand total — already includes conv
     *                  fee AND every add-on).
     *   fare         = the /\bfare\b/i row (excluding /total/i).
     *   convFee      = the /convenience\s*fee/i row.
     *   components   = EVERY row except Total Due (fare, conv fee, AND all add-ons
     *                  — seat, meal, cab, lounge, baggage … — NOT hardcoded).
     *   componentsSum= sum of every component row's value.
     *   addOns       = componentsSum − fare − convFee (the add-on subtotal).
     *
     * RECONCILIATION GUARD (generic): abs(componentsSum − total) must be ≤ 2.
     * This sums ALL line rows, not just fare + conv fee, so it passes on both the
     * simple cart and the fully-loaded one, and fails ONLY when the rows genuinely
     * don't add up — the real drift signal. On failure we return null (total
     * unknown) rather than render a guessed number.
     */
    function parsePaymentTotals(rows, opts) {
      const parseRupees = resolveParseRupees(opts);
      const list = Array.isArray(rows) ? rows : [];

      const isTotalDue = (label) => /total\s*due/i.test(String(label || ""));
      const isFare = (label) =>
        /\bfare\b/i.test(String(label || "")) && !/total/i.test(String(label || ""));
      const isConvFee = (label) => /convenience\s*fee/i.test(String(label || ""));

      let total = null;
      let fare = null;
      let convFee = null;
      let componentsSum = 0;
      let sawComponent = false;

      list.forEach((row) => {
        if (!row) return;
        const label = row.label;
        const value = parseRupees(row.valueText);
        if (typeof value !== "number" || !Number.isFinite(value)) return;

        if (isTotalDue(label)) {
          // Keep the FIRST Total Due we see (it's the grand total / header).
          if (total == null) total = value;
          return; // Total Due is NOT a component row.
        }

        // Every non-Total-Due row is a component (fare, conv fee, or add-on).
        componentsSum += value;
        sawComponent = true;
        if (fare == null && isFare(label)) fare = value;
        if (convFee == null && isConvFee(label)) convFee = value;
      });

      if (total == null) return null; // no "Total Due" → unknown, never guess.

      // GENERIC reconciliation: the sum of ALL line rows must match Total Due.
      if (!sawComponent || Math.abs(componentsSum - total) > FARE_MATCH_TOLERANCE) {
        return null; // rows don't add up → treat total as unknown.
      }

      const addOns = componentsSum - (fare || 0) - (convFee || 0);
      return { total, fare, convFee, addOns, componentsSum };
    }

    // ── Session binding (PURE) ───────────────────────────────────────────────

    /**
     * Pure core of getActiveContext. Given a list of stored contexts and `now`:
     *   • drop every context older than the TTL,
     *   • when opts.matchFare is a number, PREFER the (most-recent) non-expired
     *     context whose s1Total is within ±FARE_MATCH_TOLERANCE of matchFare,
     *   • otherwise (or if none match) fall back to the most-recent non-expired
     *     context — the default behaviour.
     * Returns the chosen context or null.
     */
    function pickActiveContext(contexts, now, opts) {
      opts = opts || {};
      const ttl = typeof opts.ttlMs === "number" ? opts.ttlMs : CONTEXT_TTL_MS;
      const nowMs = typeof now === "number" ? now : Date.now();

      const live = (Array.isArray(contexts) ? contexts : []).filter(
        (c) => c && typeof c.createdAt === "number" && nowMs - c.createdAt <= ttl
      );
      if (live.length === 0) return null;

      // Most-recent first — both the matched subset and the fallback want this.
      const byRecent = live.slice().sort((a, b) => b.createdAt - a.createdAt);

      if (typeof opts.matchFare === "number" && Number.isFinite(opts.matchFare)) {
        const matched = byRecent.find(
          (c) =>
            typeof c.s1Total === "number" &&
            Math.abs(c.s1Total - opts.matchFare) <= FARE_MATCH_TOLERANCE
        );
        if (matched) return matched;
        // TODO(session-key): if a real MMT booking id is ever confirmed, bind by
        // it here (exact id match) BEFORE this ±fare heuristic.
      }

      return byRecent[0]; // most-recent non-expired (existing/default behaviour).
    }

    /**
     * getActiveContext(now, opts) — keeps the no-opts behaviour (most-recent
     * non-expired context from the in-memory cache). opts.matchFare biases the
     * choice toward a context whose s1Total matches the fare; opts.contexts lets
     * callers (tests) supply the list directly instead of using the cache.
     */
    function getActiveContext(now, opts) {
      opts = opts || {};
      const contexts = Array.isArray(opts.contexts) ? opts.contexts : contextCache;
      return pickActiveContext(contexts, now, opts);
    }

    // ── Recompute against the fresh S2 Total Due (routes through the engine) ──

    /**
     * Rewrite ONE S1 offer so the shared engine's offerSavings(offer, total)
     * yields the S2-correct saving — WITHOUT touching the ranking comparator.
     * Three offer kinds, per the cross-page spec:
     *
     *   (1) waivesConvenienceFee → final = total − convFee − discount.
     *       savings = convFee + any extra flat discount the coupon also gives.
     *       Emitted as a REAL flat offer (amount = that savings).
     *
     *   (2) percentage ESTIMATE applying to the FARE ONLY → discount = rate×fare,
     *       NEVER rate×total, so add-ons (cab, seat, meal …) are never discounted.
     *       Baked into a flat cap (discount cleared, maxDiscount = rate×fare) and
     *       kept isEstimate=true so it stays tagged "(est.)" and ranks below reals.
     *
     *   (3) FLAT real coupon → final = total − flat. The flat amount already sits
     *       in `amount`; add-ons live inside `total`, so subtracting is correct
     *       as-is — returned unchanged.
     */
    function adjustOfferForPayment(offer, ctx) {
      if (!offer) return offer;
      const convFee = numOrNull(ctx.convFee);
      const fare = numOrNull(ctx.fare);

      // (1) Waives the convenience fee (a real benefit).
      if (offer.waivesConvenienceFee) {
        const extra = numOrNull(offer.amount) || 0;
        const savings = (convFee || 0) + extra;
        return Object.assign({}, offer, {
          isEstimate: false,
          amount: savings,
          discount: null,
          maxDiscount: savings,
        });
      }

      // (2) Percentage estimate on the FARE ONLY.
      if (offer.isEstimate && typeof offer.discount === "number" && offer.discount > 0) {
        let savings;
        if (typeof fare === "number" && fare > 0) {
          savings = Math.round(fare * offer.discount);
          if (typeof offer.maxDiscount === "number" && offer.maxDiscount > 0) {
            savings = Math.min(savings, offer.maxDiscount); // honour the cap
          }
        } else {
          // Fare unknown — fall back to the static cap, NEVER rate × total.
          savings = typeof offer.maxDiscount === "number" ? offer.maxDiscount : 0;
        }
        return Object.assign({}, offer, {
          isEstimate: true,
          discount: null,
          maxDiscount: savings,
        });
      }

      // (3) Flat real coupon — unchanged.
      return offer;
    }

    /**
     * recomputeFromContext(context, total, { fare, convFee, addOns }, opts)
     *
     * Re-rank the saved S1 offers against the FRESH S2 Total Due. The total
     * already includes the convenience fee AND every add-on, so no S1 value is
     * replayed. Each offer's saving is adjusted per adjustOfferForPayment, then
     * the EXISTING engine (buildRankedMatches + its comparator) does the ranking.
     * opts.rankOptions is forwarded (content.js passes the card-type gate).
     *
     * Returns the ranked match array (best first), or [] when it can't run.
     */
    function recomputeFromContext(context, total, parts, opts) {
      opts = opts || {};
      parts = parts || {};
      const engine = resolveEngine(opts);
      if (!engine || typeof engine.buildRankedMatches !== "function") return [];
      if (!context || !Array.isArray(context.offers)) return [];
      if (typeof total !== "number" || !Number.isFinite(total)) return [];

      const ctx = { total, fare: numOrNull(parts.fare), convFee: numOrNull(parts.convFee) };
      const adjusted = context.offers.map((o) => adjustOfferForPayment(o, ctx));
      const cards = Array.isArray(context.cards) ? context.cards : [];

      return engine.buildRankedMatches(cards, adjusted, total, opts.rankOptions || {});
    }

    // ── chrome.storage wrappers (the ONLY chrome.* in this module) ───────────

    function hasChromeStorage() {
      return (
        typeof chrome !== "undefined" &&
        chrome.storage &&
        chrome.storage.local
      );
    }

    /**
     * S1 write path: persist a booking context (review page). Prunes expired
     * entries, appends the new one and caps the list. Mirrors into contextCache.
     */
    function saveContext(context, cb) {
      if (!context) {
        if (cb) cb(contextCache);
        return;
      }
      if (!hasChromeStorage()) {
        contextCache = contextCache.concat([context]).slice(-MAX_CONTEXTS);
        if (cb) cb(contextCache);
        return;
      }
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        const now = Date.now();
        const existing = Array.isArray(res && res[STORAGE_KEY]) ? res[STORAGE_KEY] : [];
        const live = existing.filter(
          (c) => c && typeof c.createdAt === "number" && now - c.createdAt <= CONTEXT_TTL_MS
        );
        const next = live.concat([context]).slice(-MAX_CONTEXTS);
        chrome.storage.local.set({ [STORAGE_KEY]: next }, () => {
          contextCache = next;
          if (cb) cb(next);
        });
      });
    }

    /**
     * S2 read path: load stored contexts into the cache, then hand them back.
     * getActiveContext can run synchronously afterwards off the cache.
     */
    function loadActiveContexts(cb) {
      if (!hasChromeStorage()) {
        if (cb) cb(contextCache);
        return;
      }
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        contextCache = Array.isArray(res && res[STORAGE_KEY]) ? res[STORAGE_KEY] : [];
        if (cb) cb(contextCache);
      });
    }

    return {
      // constants
      CONTEXT_TTL_MS,
      FARE_MATCH_TOLERANCE,
      // S2 total parsing (pure)
      parsePaymentTotals,
      // session binding (pure)
      pickActiveContext,
      getActiveContext,
      // recompute (pure; routes through the shared engine)
      recomputeFromContext,
      adjustOfferForPayment,
      // chrome.storage wrappers
      saveContext,
      loadActiveContexts,
    };
  }
);
