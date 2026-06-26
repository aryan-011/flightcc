/**
 * S2 recompute — recomputeFromContext against the FRESH Total Due (the 17,231
 * loaded cart). Routes through the shared ranking engine; this asserts the three
 * offer-type rules end-to-end:
 *
 *   • FLAT real coupon         → final = total − flat  (add-ons stay in `total`)
 *   • waivesConvenienceFee     → final = total − convFee − discount
 *   • percentage estimate      → discount = rate × FARE, never rate × total
 *                                (so the ₹2,474 airport cab is never discounted)
 *
 * Run:  node test/recompute.test.js
 */
"use strict";

// recomputeFromContext delegates to FlightCCMmtParser.buildRankedMatches.
globalThis.FlightCCMmtParser = require("../content/mmt-parser.js");
const BC = require("../content/booking-context.js");

const failures = [];
function check(name, cond) {
  console.log(`  ${cond ? "✓" : "✗"} ${name}`);
  if (!cond) failures.push(name);
}

// The loaded cart from the screenshot.
const TOTAL = 17231;
const PARTS = { fare: 12094, convFee: 870, addOns: 4267 };

function recompute(offer, card) {
  const context = {
    cards: [card || { bank: offer.bank, variant: "Test Credit Card" }],
    offers: [offer],
  };
  return BC.recomputeFromContext(context, TOTAL, PARTS);
}

// ── (1) FLAT real coupon — final = total − flat ──────────────────────────────
console.log("\nFlat real coupon (₹1,000) with add-ons present:");
{
  const ranked = recompute({
    bank: "HDFC",
    amount: 1000,
    discount: null,
    maxDiscount: 1000,
    minTxn: 0,
    isEstimate: false,
    source: "api",
    promoCode: "HDFCFLAT",
    cardType: "Credit/Debit Card",
    label: "Flat ₹1000 off",
  });
  const best = ranked[0];
  check("a match is produced", !!best);
  check("savings = flat 1000", best && best.savings === 1000);
  check("final = total − flat = 16231 (add-ons NOT separately discounted)", best && best.finalPrice === TOTAL - 1000);
  check("final equals 17231 − 1000 exactly", best && best.finalPrice === 16231);
}

// ── (2) waivesConvenienceFee — final = total − convFee − discount ────────────
console.log("\nWaives convenience fee (+ ₹500 extra discount):");
{
  const ranked = recompute({
    bank: "AXIS",
    waivesConvenienceFee: true,
    amount: 500, // extra flat discount on top of waiving the fee
    isEstimate: false,
    source: "api",
    promoCode: "AXISNOFEE",
    cardType: "Credit/Debit Card",
    label: "No convenience fee + ₹500 off",
  });
  const best = ranked[0];
  check("a match is produced", !!best);
  check("savings = convFee 870 + discount 500 = 1370", best && best.savings === 1370);
  check("final = total − convFee − discount = 15861", best && best.finalPrice === TOTAL - 870 - 500);
}
console.log("\nWaives convenience fee only (no extra discount):");
{
  const ranked = recompute({
    bank: "AXIS",
    waivesConvenienceFee: true,
    isEstimate: false,
    source: "api",
    promoCode: "AXISFEEWAIVE",
    cardType: "Credit/Debit Card",
    label: "Convenience fee waived",
  });
  const best = ranked[0];
  check("savings = convFee 870 (fee removed)", best && best.savings === 870);
  check("final = total − convFee = 16361", best && best.finalPrice === TOTAL - 870);
}

// ── (3) percentage estimate on FARE only — discount = rate × fare ────────────
console.log("\nPercentage estimate (~10%) applies to FARE only:");
{
  const ranked = recompute({
    bank: "HDFC",
    amount: null,
    discount: 0.1,
    maxDiscount: 5000, // high cap so it does not bind
    minTxn: 0,
    isEstimate: true,
    source: "static",
    cardType: "Credit/Debit Card",
    label: "~10% off (est.)",
  });
  const best = ranked[0];
  const onFare = Math.round(0.1 * 12094); // 1209
  const onTotal = Math.round(0.1 * TOTAL); // 1723
  check("a match is produced", !!best);
  check(`savings = round(10% × fare 12094) = ${onFare}`, best && best.savings === onFare);
  check(`savings is NOT round(10% × total) = ${onTotal} (add-ons not discounted)`, best && best.savings !== onTotal);
  check("stays tagged as an estimate", best && best.isEstimate === true);
}

console.log("\n── Acceptance ──");
if (failures.length) {
  console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
  process.exit(1);
}
console.log("✅ ALL ASSERTIONS PASSED\n");
