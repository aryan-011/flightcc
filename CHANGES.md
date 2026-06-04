# FlightCC – Bug Fix Notes

## Context

The extension scrapes live discount offer cards/banners from MakeMyTrip and matches them
against the user's saved credit cards. The screenshot shared shows a typical MMT offer
banner — the **HDFCEMI** card with a "₹ 300 off" badge — which exposed two extraction
bugs causing wrong discount values to be shown for some credit cards.

---

## Bug 1 — `extractMaxDiscount` extracted wrong amounts for some offer texts

### Root cause

The old pattern order was:

```
Pattern A  →  keyword (off / get / save / upto …) BEFORE amount
Pattern B  →  ₹ symbol BEFORE amount + keyword AFTER
```

Pattern A ran **first** with a loose keyword list that included `"off"`, `"get"`, and
`"save"`. This caused two concrete wrong-extraction scenarios:

| Input text | Old result | Expected |
|---|---|---|
| `"Get 10% off upto ₹500"` | **10** (grabbed the %) | 500 |
| `"Save Rs. 300 extra"` | 300 (correct by luck) | 300 |

For the first case: Pattern A matched keyword `"get"`, then the loose character class
`[₹rs.\s]*` consumed nothing meaningful, and `([\d,]+)` grabbed `"10"` — the
percentage — instead of the actual rupee amount `500`.

Pattern B was also too narrow — it only handled `"instant"` as the adjective between
the amount and the keyword, so texts like `"₹ 300 additional discount"` or `"₹ 300
flat off"` fell through to the unreliable Pattern C.

### Fix (`content/content.js` → `extractMaxDiscount`)

Patterns are now run in **precision-first order**:

| Priority | Pattern | Handles |
|---|---|---|
| P1 (new top) | `₹ N [adjective?] keyword` | `"₹ 300 off"`, `"₹ 300 instant discount"`, `"₹ 836 cashback"`, `"₹ 300 additional off"` |
| P2 | `keyword ₹ N` | `"upto ₹1500"`, `"flat ₹500"` |
| P3 | `keyword Rs N` (no ₹ symbol) | `"upto Rs. 500"`, `"flat Rs 300"` |
| P4 (fallback) | any `₹ N` near discount word | last resort for edge cases |

`"off"`, `"get"`, and `"save"` were **removed from the prefix-keyword list** in P2
because they appear *after* amounts in natural language, not before rupee symbols.

P1 now covers multiple adjectives between the amount and the discount keyword:
`instant`, `additional`, `flat`, `direct`, `extra`, `assured`.

---

## Bug 2 — EMI discounts outscored direct card payment discounts

### Root cause

The HDFCEMI banner has **two different discount types in one card**:

- `"₹ 300 instant discount using HDFC Bank Credit Card"` — for direct card payment
- `"up to 500 off on 6 & 9 month EMI"` — only applicable when paying in EMI instalments

Both were scraped from the same DOM element. The scoring logic treated both equally:
`score = maxDiscount`. So EMI score (500) > direct card score (300), and the overlay
showed `"Save ₹500"` — which is wrong for a user paying outright with their credit card.

### Fix (`content/content.js` → `buildOfferFromText` + `run`)

**Step 1** — Added `isEmiOnly` field in `buildOfferFromText`:

```js
const hasEmi = /\bemi\b/i.test(cleaned);
const hasDirectCard = /credit\s*card|debit\s*card|net\s*banking|upi/i.test(cleaned);
const isEmiOnly = hasEmi && !hasDirectCard;
```

An offer is marked `isEmiOnly = true` only when the text mentions EMI **and does not**
also mention credit card / debit card / net banking / UPI. This avoids false-positives:
the HDFCEMI banner mentions "HDFC Bank Credit Card" so `isEmiOnly = false` for it — only
a standalone `"500 off on 6 & 9 month EMI"` snippet would be marked EMI-only.

**Step 2** — Halve the score for EMI-only offers in `run()`:

```js
if (offer.isEmiOnly) score = Math.round(score * 0.5);
```

This ensures a direct-payment `"₹ 300 off"` (score 300) always outranks an EMI-only
`"₹ 500 off on EMI"` (effective score 250) in the deduplication step.

Static offers (from `offers.js`) are explicitly set to `isEmiOnly: false`.

---

## Bug 3 — Missing DOM selectors for MMT's offer card/banner format

### Root cause

The MMT offer cards shown in the screenshot use class names that weren't covered by the
existing selector list. Elements like `offerItem`, `bankCard`, and `discountBanner` were
not targeted, so the scraper fell through to the less reliable text-node walker.

### Fix (`content/content.js` → `scrapeDomOffers`)

Added selectors:

```
[class*='offerCard']      [class*='OfferCard']
[class*='offerItem']      [class*='OfferItem']
[class*='bankCard']       [class*='BankCard']
[class*='discountBanner'] [class*='DiscountBanner']
[data-cy='offerCard']
```

---

## Files changed

| File | Changes |
|---|---|
| `content/content.js` | `extractMaxDiscount` rewritten (4 precision-ordered patterns); `buildOfferFromText` adds `isEmiOnly` field; `run()` halves score for EMI-only offers; `scrapeDomOffers` has additional MMT selectors; `getStaticOffers` explicitly sets `isEmiOnly: false` |

No changes to `offers.js`, `popup/`, `background/`, or `manifest.json`.

---

## Test cases to verify

| Offer text | Expected `maxDiscount` |
|---|---|
| `"HDFCEMI ₹ 300 off"` | 300 |
| `"Get ₹ 300 instant discount using HDFC Bank Credit Card"` | 300 |
| `"Get 10% off upto ₹500"` | 500 ← **was returning 10 before** |
| `"Also Get additional up to 500 off on 6 & 9 month EMI"` | 500 (EMI offer, deprioritized in ranking) |
| `"upto ₹1500 off on HDFC"` | 1500 |
| `"flat Rs. 300 discount"` | 300 |
| `"₹836 cashback on Axis"` | 836 |
| `"₹ 300 additional off"` | 300 ← **was missed before (Pattern B too narrow)** |

---
---

# Phase 0 — Correctness & Trust

Phase 0 extends the original bug fixes from "shows the wrong discount value" to a broader
guarantee: **FlightCC never shows a number, code, or offer it can't defend.** Four changes,
all contained to `content/content.js`. No popup UI / manifest changes.

## Item 1 — Enforce minimum transaction (`minTxn`) eligibility

**Problem:** `minTxn` existed on every static offer but was **never compared against the
fare**. The extension could surface "Save ₹1,500 on HDFC" on a ₹2,000 fare that doesn't
even qualify (offer needs a ₹5,000 minimum spend).

**Change:**
- New helper `extractMinTxn(text)` — pulls a stated threshold from live offer text
  (e.g. `"minimum booking of ₹5,000"`, `"min txn ₹3000"`).
- `buildOfferFromText` now sets `minTxn` on every offer (live offers extract it; default 0).
- In `run()`, the matching loop skips an offer when the price is known and below `minTxn`:
  ```js
  if (price && offer.minTxn && price < offer.minTxn) return;
  ```
- **Conservative by design:** if the price can't be detected (`price === null`), the offer
  is *not* hidden — we don't suppress on missing data.

## Item 2 — Filter clear credit / debit mismatches

**Problem:** matching was bank-name-only. `cardType` was extracted but never used, so a
"Debit Card only" offer would be shown to a user holding only a credit card.

**Constraint discovered:** the saved-card model is `{ bank, variant, network }` — there is
**no explicit credit/debit field** (`network` is Visa/Mastercard/Rupay/Amex/Diners).

**Change:**
- New helper `inferUserCardType(card)` — reads "debit"/"credit" from the variant text,
  **defaulting to "Credit Card"** (FlightCC is a flight-rewards-card product; saved cards
  are overwhelmingly credit).
- New helper `cardTypeCompatible(userType, offerType)` — only filters *clear* mismatches:
  - offers for both ("Credit/Debit Card") → always kept
  - EMI offers → kept (debit-EMI exists; already deprioritized via score)
  - "Debit Card"-only vs a credit card (and vice-versa) → filtered out
- Wired into `run()`:
  ```js
  if (!cardTypeCompatible(userCardType, offer.cardType)) return;
  ```

## Item 3 — Don't present approximate offers as precise final prices

**Problem:** static offers are *typical/approximate* ("~10% off"), yet they could win the
ranking and render a hard `Final ≈ ₹X` and a precise `Save ₹X`. A precise number that's
wrong destroys trust.

**Change (`formatOfferBenefit` + `showOverlay`):**
- For `source: "static"` offers, `formatOfferBenefit` no longer returns a precise
  `Save ₹X`; it falls back to the honest `~X% off (up to ₹Y)` / `Up to ₹Y off` framing.
- The hard `Final ≈ ₹X` line is rendered **only for observed offers** (`api` / `dom`),
  never for static:
  ```js
  price && best.finalPrice > 0 && best.offer.source !== "static"
  ```

## Item 4 — Gate promo codes by confidence

**Problem:** `extractPromoCode` would return a heuristic alphanumeric guess as a usable
code. A *wrong* code is worse than no code — the user tries it, it fails, they lose trust.

**Change:**
- `extractPromoCode` now returns `{ code, confidence }`:
  - `high` → explicit `"use code XXXX"` / `"apply code XXXX"`
  - `medium` → quoted token (e.g. `"MMTAXIS"`)
  - `low` → heuristic guess
- `buildOfferFromText` carries `promoConfidence`; static offers with a curated code are `high`.
- `showOverlay` only renders a usable, copyable code when confidence is `high`/`medium`
  (`showCode`). Low-confidence guesses now show **"⚠ No verified code — check payment page"**
  instead of a code the user might waste time on.

---

## What these changes mean for the MVP (expected results)

| Before | After |
|---|---|
| Could show "Save ₹1,500" on a fare that doesn't meet the offer's minimum | Ineligible offers are hidden once the fare is known; nothing the user can't actually claim |
| A debit-only offer could surface for a credit-card user | Clear credit↔debit mismatches are filtered out |
| Static "typical" offers showed a hard `Final ≈ ₹X` / `Save ₹X` that was often wrong | Static offers show honest `~% off` / `Up to ₹Y` framing; precise final price only for **real, observed** offers |
| A guessed promo code could be shown as "Use code: XYZ123" | Only verified codes are shown; otherwise the user is sent to the payment page |
| Net effect | Fewer, **higher-trust** suggestions. The overlay may show *less* in edge cases — that's intentional: every figure it does show is now defensible. |

**Trade-off to watch:** the eligibility filters can occasionally hide a *valid* offer
(e.g. a debit-card user who typed just "Platinum" is treated as credit; an offer whose
`minTxn` text was mis-parsed). These are acceptable for an MVP that prioritizes trust over
recall, and they motivate Phase 1 (a server-side curated catalog + a real credit/debit
field in the popup).

## Files changed (Phase 0)

| File | Changes |
|---|---|
| `content/content.js` | New helpers `extractMinTxn`, `inferUserCardType`, `cardTypeCompatible`; `extractPromoCode` now returns `{ code, confidence }`; `buildOfferFromText` adds `minTxn` + `promoConfidence`; `getStaticOffers` adds `promoConfidence`; `formatOfferBenefit` suppresses precise savings for static offers; `showOverlay` gates promo code by confidence and hides hard final price for static offers; `run()` adds `minTxn` + card-type eligibility filters |

## Known follow-ups (not in Phase 0)

- **XSS hardening:** `showOverlay` injects scraped `offer.label` / `promoCode` into
  `innerHTML` without escaping. Scraped page text re-inserted as HTML is an injection
  vector — recommend an `escHtml()` (popup.js already has one) as the immediate next fix.
- **Network-aware matching** (Visa/Mastercard/Amex/Rupay/Diners) — deferred to Phase 2.
- Add an explicit **credit/debit field** to the Add-Card popup to remove the inference
  guess in Item 2.
