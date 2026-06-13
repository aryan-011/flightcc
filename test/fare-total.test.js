/**
 * STEP 2 — offline test for the MMT fare-total extractor.
 *
 * The authoritative Total Amount lives in the SAME reviewtravellerdt SSE blob
 * the coupons come from (cards.FARE_BREAKUP.data.footer) — it was simply never
 * read. This decodes that blob with Node's zlib gunzip (same fn as
 * parse-mmt.test.js), runs extractFareTotal(), and asserts the real total,
 * base, taxes and label, plus the base+taxes reconciliation.
 *
 * Run:  node test/fare-total.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Parser = require("../content/mmt-parser.js");

const HAR_PATH = path.join(__dirname, "fixtures", "www_makemytrip_com.har");
const ENDPOINT = "reviewtravellerdt";

// gunzip fn for Node: base64 → gunzip → utf-8 (same as parse-mmt.test.js).
const nodeGunzip = (b64) =>
  zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");

function readReviewTravellerBody() {
  const har = JSON.parse(fs.readFileSync(HAR_PATH, "utf8"));
  const entry = har.log.entries.find((e) => e.request.url.includes(ENDPOINT));
  if (!entry) throw new Error(`No '${ENDPOINT}' entry found in HAR`);
  const body = entry.response.content && entry.response.content.text;
  if (!body) throw new Error(`'${ENDPOINT}' entry has no response body`);
  return body;
}

// Decode the SSE body to its concatenated-JSON blob (extractFareTotal is pure
// and runs on the decoded text — no second gunzip needed in the live path
// since parseMmtReview shares the decode).
function decodeBlob(rawSse) {
  let decoded = "";
  for (const chunk of Parser.extractSseDataChunks(rawSse)) {
    try {
      decoded += nodeGunzip(chunk);
    } catch (e) {
      // skip a bad chunk
    }
  }
  return decoded;
}

(() => {
  const decoded = decodeBlob(readReviewTravellerBody());
  const fare = Parser.extractFareTotal(decoded);

  console.log("\nFare summary extracted from the reviewtravellerdt blob:\n");
  console.log("  " + JSON.stringify(fare));

  const failures = [];

  if (!fare) {
    failures.push("extractFareTotal returned null on the fixture (expected a fare object)");
  } else {
    if (fare.total !== 6970) failures.push(`total ${fare.total} != 6970`);
    if (fare.base !== 5231) failures.push(`base ${fare.base} != 5231`);
    if (fare.taxes !== 1739) failures.push(`taxes ${fare.taxes} != 1739`);
    if (fare.label !== "Total Amount")
      failures.push(`label "${fare.label}" != "Total Amount"`);
    // Reconciliation: base + taxes must sum to total.
    if (fare.base + fare.taxes !== fare.total)
      failures.push(
        `reconcile: ${fare.base} + ${fare.taxes} = ${fare.base + fare.taxes} != total ${fare.total}`
      );
  }

  // Missing FARE_BREAKUP → null (NOT a partial object).
  const noFare = Parser.extractFareTotal(
    '{"cards":{"DISCOUNT_OFFERS_V2":{"data":{}}}}{"meta":{"x":1}}'
  );
  if (noFare !== null)
    failures.push(`missing-FARE_BREAKUP input should return null, got ${JSON.stringify(noFare)}`);

  // Empty / non-JSON input → null (no throw).
  const empty = Parser.extractFareTotal("not json at all");
  if (empty !== null) failures.push(`garbage input should return null, got ${JSON.stringify(empty)}`);

  console.log("\n── Acceptance criteria ──");
  console.log(`  ${fare && fare.total === 6970 ? "✓" : "✗"} total  = 6970`);
  console.log(`  ${fare && fare.base === 5231 ? "✓" : "✗"} base   = 5231`);
  console.log(`  ${fare && fare.taxes === 1739 ? "✓" : "✗"} taxes  = 1739`);
  console.log(`  ${fare && fare.label === "Total Amount" ? "✓" : "✗"} label  = "Total Amount"`);
  console.log(
    `  ${fare && fare.base + fare.taxes === fare.total ? "✓" : "✗"} reconcile: 5231 + 1739 === 6970`
  );
  console.log(`  ${noFare === null ? "✓" : "✗"} missing FARE_BREAKUP → null`);

  if (failures.length) {
    console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
    process.exit(1);
  }
  console.log("\n✅ ALL ASSERTIONS PASSED\n");
})();
