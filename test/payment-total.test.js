/**
 * S2 payment-total parser — parsePaymentTotals (pure, mock-free).
 *
 * Covers the confirmed payment-page fare-summary shapes:
 *   • loaded cart (Total Due + Fare + Conv Fee + 4 add-ons) reconciles,
 *   • simple cart (Fare + Conv Fee only) reconciles with addOns 0,
 *   • dropping any line row breaks the GENERIC reconciliation (sum of ALL rows),
 *   • a missing "Total Due" row yields null.
 *
 * Run:  node test/payment-total.test.js
 */
"use strict";

// Wire the shared engine so parsePaymentTotals uses the real parseRupees.
globalThis.FlightCCMmtParser = require("../content/mmt-parser.js");
const BC = require("../content/booking-context.js");

const failures = [];
function check(name, cond) {
  console.log(`  ${cond ? "✓" : "✗"} ${name}`);
  if (!cond) failures.push(name);
}
function eq(name, got, want) {
  check(`${name} = ${want}`, got === want);
  if (got !== want) failures[failures.length - 1] = `${name}: got ${got}, want ${want}`;
}

const r = (label, valueText) => ({ label, valueText });

// ── Loaded cart — all six rows (the screenshot) ──────────────────────────────
const LOADED = [
  r("Total Due", "₹ 17,231"),
  r("Fare", "₹ 12,094"),
  r("Convenience Fee", "₹ 870"),
  r("Seat", "₹ 754"),
  r("Trip Secure", "₹ 549"),
  r("Meal", "₹ 490"),
  r("Airport Cab", "₹ 2,474"),
];

console.log("\nLoaded cart (Total Due 17,231 + 6 line rows):");
const loaded = BC.parsePaymentTotals(LOADED);
check("parses (not null)", loaded !== null);
if (loaded) {
  eq("total", loaded.total, 17231);
  eq("fare", loaded.fare, 12094);
  eq("convFee", loaded.convFee, 870);
  eq("componentsSum", loaded.componentsSum, 17231);
  eq("addOns (754+549+490+2474)", loaded.addOns, 4267);
  check("reconciliation passes (|sum-total|<=2)", Math.abs(loaded.componentsSum - loaded.total) <= 2);
}

// ── Simple cart — no add-ons ─────────────────────────────────────────────────
const SIMPLE = [
  r("Total Due", "₹ 13,167"),
  r("Fare", "₹ 12,397"),
  r("Convenience Fee", "₹ 770"),
];

console.log("\nSimple cart (Fare 12,397 + Conv 770 = Total Due 13,167):");
const simple = BC.parsePaymentTotals(SIMPLE);
check("parses (not null)", simple !== null);
if (simple) {
  eq("total", simple.total, 13167);
  eq("fare", simple.fare, 12397);
  eq("convFee", simple.convFee, 770);
  eq("addOns", simple.addOns, 0);
  check("reconciliation passes", Math.abs(simple.componentsSum - simple.total) <= 2);
}

// ── Drop one add-on row → component sum no longer matches Total Due ───────────
console.log("\nDrift: drop the Airport Cab row (sum 14,757 ≠ Total Due 17,231):");
const DROPPED = LOADED.filter((row) => row.label !== "Airport Cab");
const dropped = BC.parsePaymentTotals(DROPPED);
check("reconciliation FAILS → total unknown (null)", dropped === null);

// ── Missing the "Total Due" row entirely → null ──────────────────────────────
console.log("\nMissing Total Due row:");
const NO_TOTAL = LOADED.filter((row) => row.label !== "Total Due");
const noTotal = BC.parsePaymentTotals(NO_TOTAL);
check("returns null", noTotal === null);

console.log("\n── Acceptance ──");
if (failures.length) {
  console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
  process.exit(1);
}
console.log("✅ ALL ASSERTIONS PASSED\n");
