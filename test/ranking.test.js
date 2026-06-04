/**
 * STEP 4 — end-to-end ranking test (the core bug).
 *
 * Scenario from the bug report:
 *   saved card = HDFC, fare = ₹6,320
 *   offers     = the REAL coupons decoded from the HAR  (HDFCEMI = ₹300 off)
 *              + the HDFC static ESTIMATE from offers.js (~10% up to ₹1,500)
 *
 * The static estimate computes 10% of ₹6,320 = ₹632 and used to OUT-RANK the
 * real coupon (biggest-number-wins). The fix: a real coupon always beats an
 * estimate. This test asserts the winner is HDFCEMI / ₹300, NOT ₹632.
 *
 * Run:  node test/ranking.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Parser = require("../content/mmt-parser.js");

const HAR_PATH = path.join(__dirname, "fixtures", "www_makemytrip_com.har");
const FARE = 6320;
const nodeGunzip = (b64) =>
  zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");

function harReviewBody() {
  const har = JSON.parse(fs.readFileSync(HAR_PATH, "utf8"));
  const entry = har.log.entries.find((e) =>
    e.request.url.includes("reviewtravellerdt")
  );
  return entry.response.content.text;
}

// The real HDFC static rule from content/offers.js (the source of the ₹632 guess).
const HDFC_STATIC_ESTIMATE = {
  bank: "HDFC",
  amount: null,
  discount: 0.1,
  maxDiscount: 1500,
  minTxn: 5000,
  promoCode: null,
  cardType: "Credit/Debit Card",
  isEstimate: true,
  source: "static",
  label: "~10% off up to ₹1500 on HDFC Bank Cards (check payment page for code)",
};

(async () => {
  // 1. Decode the REAL coupons and shape them the way content.js does.
  const parsed = await Parser.parseMmtCoupons(harReviewBody(), nodeGunzip);
  const realOffers = parsed.map((o) => ({
    bank: o.bank,
    amount: o.amount, // REAL flat rupee discount
    discount: null,
    maxDiscount: o.amount,
    minTxn: 0,
    promoCode: o.couponCode,
    cardType: Parser.deriveCardType(o.description),
    isEstimate: false,
    source: "api",
    label: o.description,
  }));

  const offers = [...realOffers, HDFC_STATIC_ESTIMATE];
  const cards = [{ bank: "HDFC", variant: "Millennia Credit Card" }];

  // 2. Rank.
  const ranked = Parser.buildRankedMatches(cards, offers, FARE);
  const winner = ranked[0];

  // 3. Report.
  const estimateSavings = Parser.offerSavings(HDFC_STATIC_ESTIMATE, FARE);
  console.log(`\nSaved card: HDFC · Millennia Credit Card     Fare: ₹${FARE}\n`);
  console.log("  Candidate HDFC offers considered:");
  offers
    .filter((o) => o.bank === "HDFC")
    .forEach((o) => {
      console.log(
        `    ${(o.promoCode || "(static estimate)").padEnd(18)} ${
          o.isEstimate ? "ESTIMATE" : "REAL    "
        }  savings=₹${Parser.offerSavings(o, FARE)}`
      );
    });
  console.log(
    `\n  Old biggest-number-wins would have shown: Save ₹${estimateSavings} (the ₹632 estimate)`
  );
  console.log(
    `  Winner now: ${winner.offer.promoCode} → Save ₹${winner.savings}  (final ≈ ₹${winner.finalPrice})  [${
      winner.isEstimate ? "estimate" : "real"
    }]`
  );

  // 4. Assertions.
  const failures = [];
  if (winner.offer.promoCode !== "HDFCEMI")
    failures.push(`winner code = ${winner.offer.promoCode}, expected HDFCEMI`);
  if (winner.savings !== 300)
    failures.push(`winner savings = ${winner.savings}, expected 300`);
  if (winner.isEstimate) failures.push("winner is an estimate — real coupon should win");
  if (winner.savings === 632)
    failures.push("winner is the ₹632 static guess — the bug is NOT fixed");
  if (winner.finalPrice !== FARE - 300)
    failures.push(`final price = ${winner.finalPrice}, expected ${FARE - 300}`);
  if (estimateSavings !== 632)
    failures.push(`sanity: estimate should compute 632, got ${estimateSavings}`);

  console.log("\n── Acceptance ──");
  console.log(`  ${winner.offer.promoCode === "HDFCEMI" ? "✓" : "✗"} real coupon HDFCEMI wins over the ₹632 estimate`);
  console.log(`  ${winner.savings === 300 ? "✓" : "✗"} savings shown = ₹300 (real), not ₹632 (guess)`);

  if (failures.length) {
    console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
    process.exit(1);
  }
  console.log("\n✅ ALL ASSERTIONS PASSED\n");
})().catch((err) => {
  console.error("\n❌ TEST ERROR:", err);
  process.exit(1);
});
