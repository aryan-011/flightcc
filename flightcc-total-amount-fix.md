# FlightCC — Fix: anchor the final value to the real Total Amount

**Scope:** price detection + final-value formula (review page).
**Status:** Plan / analysis (no code committed).
**Out of scope (Phase II):** payment-page convenience fee, per-method modelling.

---

## 1. Problem

The discount is scraped correctly, but the **price it is subtracted from is a guess**.

- `detectFlightPrice()` falls back to taking the **median of every ₹ figure** in
  `document.body.innerText`. A review page contains base fare, taxes, the total,
  add-ons, cancellation penalties, meal/seat prices and EMI breakdowns — the
  median of that set has no defined relationship to the amount actually payable.
- When the CSS selectors miss and the median lands oddly, the function returns
  `null`, so the overlay shows `Save ₹X` with **no final value at all** (the
  "Final ≈ ₹X" line only renders when `price` is truthy).

Net effect: `Final = Total − Offer` is either wrong or not shown.

---

## 2. Current flow

```
reviewtravellerdt SSE  (base64 + gzip, already decoded by the parser)
        │
        ├─ parseMmtCoupons() ────────────► offers {bank, code, amount}      ✓ correct
        │
        └─ Total Amount lives in this stream ──► IGNORED                     ✗ never read

content.js run()
        ├─ getLiveOffers()        → offers (API + DOM + static)              ✓
        ├─ detectFlightPrice()    → median ₹ guess from DOM body text        ✗ wrong source
        └─ buildRankedMatches()   → finalPrice = price − savings             ✗ wrong base
                └─ overlay: "Save ₹X"; final hidden when price is null
```

```mermaid
flowchart TD
    A["reviewtravellerdt SSE<br/>(decoded · has offers + Total Amount)"] --> B["getLiveOffers()<br/>real coupons ✓"]
    A -. "Total Amount ignored" .-> X["(unused)"]
    D["DOM body scan"] --> C["detectFlightPrice()<br/>median ₹ guess ✗"]
    B --> R["buildRankedMatches()<br/>final = price − savings ✗"]
    C --> R
    R --> O["FlightCC overlay<br/>Save ₹X · final unreliable"]
```

---

## 3. Root cause

The authoritative total is **already in the response the parser decodes** — it is
simply never extracted. The price path reads DOM noise instead of the structured
fare summary that sits next to the coupons.

Verified against the captured HAR fixture (`reviewtravellerdt`):

```
cards.FARE_BREAKUP.data.footer.totFare   → "₹ 6,970"   (the Total Amount)
cards.FARE_BREAKUP.data.footer.totTxt    → "Total Amount"
cards.FARE_BREAKUP.data.fareBreakUpItems → [
    { title: "Base Fare",            total: "₹ 5,231" },
    { title: "Taxes and Surcharges", total: "₹ 1,739" }
]
```

`5,231 + 1,739 = 6,970` — base + taxes reconcile to `totFare`.

---

## 4. Resolution

1. Extract `totFare` from `cards.FARE_BREAKUP.data.footer` in the SSE blob that is
   already decoded for coupons. This is the real Total Amount for the current page.
2. Compute `Final = Total Amount − Offer Value`. `Offer Value` is the existing
   scraped/flat discount ("Save ₹X") — unchanged.
3. Use base + taxes as a reconciliation guard: if they don't sum to `totFare`
   (small tolerance for rounding), treat the total as unknown and do **not** show a
   final value rather than show a wrong one.
4. Display `Total · Save · Final` in the overlay whenever a real total is known.

> Convenience fee (payment page) is intentionally left for Phase II. Because this
> fix reads MMT's own reported total for the current page, it stays correct on the
> review page (no conv fee) and provides the clean base Phase II layers on top of.

---

## 5. Implementation (file / function level)

### `content/mmt-parser.js`
- Add `extractFareTotal(decodedText)`:
  - Reuse `splitJsonObjects()` to walk the decoded blob.
  - Find an object with `obj.cards.FARE_BREAKUP.data.footer`.
  - Return `{ total, label, base, taxes }` where:
    - `total = parseRupees(cleanHtml(footer.totFare))`
    - `label = footer.totTxt`
    - `base` / `taxes` pulled from `fareBreakUpItems[].total` (by title match), via
      `parseRupees(cleanHtml(...))` so the colour-hex-leak guard still applies.
- Decode the blob once, then run **both** `parseDecodedBlob` (offers) and
  `extractFareTotal` (total) over it. Export `extractFareTotal`.

### `content/page-hook.js`
- In `handleCouponsResponse`, after posting structured offers, also extract the
  fare total from the same decoded text and post a new message:
  `{ source: "flightcc-page-hook", type: "FLIGHTCC_FARE_TOTAL", total, base, taxes, url }`.

### `content/content.js`
- Listen for `FLIGHTCC_FARE_TOTAL`; store it (e.g. `apiFareTotal`).
- Rewrite `detectFlightPrice()` as a priority chain:
  1. `apiFareTotal` (from the API) — preferred.
  2. DOM fallback: locate the "Total Amount" row in the fare summary and read the
     adjacent ₹ value (covers cached/non-intercepted loads).
  3. Existing CSS-selector path.
  4. Median guess — last resort only.
- Overlay: when a real total is known, always show
  `Total ₹{total} · Save ₹{savings} · Final ₹{total − savings}`. Remove the
  condition that currently hides the final line when `price` is falsy/estimate.

---

## 6. Reconciliation guard

```
if (base != null && taxes != null && total != null) {
    if (abs((base + taxes) - total) > TOLERANCE)  // TOLERANCE ≈ 2 (rupees)
        total = null;   // drifted — don't render a final value
}
```

---

## 7. Test plan (against the existing HAR fixture)

- `extractFareTotal()` on the fixture returns `total = 6970`, `base = 5231`,
  `taxes = 1739`, `label = "Total Amount"`.
- Reconciliation passes (5231 + 1739 == 6970).
- `Final = 6970 − savings` for a matched coupon (e.g. ICICIEMI 836 → 6134).
- Total missing → no final value rendered, "Save ₹X" still shown.
- Existing coupon-parse tests continue to pass (offers path untouched).

---

## 8. Expected result

Overlay changes from:

```
Save ₹1,007
```

to:

```
Total ₹6,970 · Save ₹1,007 · Final ₹5,963
```

anchored to MMT's own reported Total Amount instead of a median DOM guess.
