/**
 * STEP 1 — offline test for the MMT coupons parser.
 *
 * Reads the captured HAR, pulls the reviewtravellerdt response body, runs
 * parseMmtCoupons() with Node's zlib.gunzipSync as the gunzip fn, and asserts
 * the real card coupons come out correctly.
 *
 * Run:  node test/parse-mmt.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Parser = require("../content/mmt-parser.js");

const HAR_PATH = path.join(__dirname, "fixtures", "www_makemytrip_com.har");
const ENDPOINT = "reviewtravellerdt";

// gunzip fn for Node: base64 → gunzip → utf-8.
const nodeGunzip = (b64) =>
  zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8");

// couponCode -> { bank (canonical normaliseBank token), amount }.
const EXPECTED = {
  HDFCEMI: { bank: "HDFC", amount: 300, display: "HDFC" },
  MMTYESEMI: { bank: "YES", amount: 836, display: "Yes Bank" },
  ICICIEMI: { bank: "ICICI", amount: 836, display: "ICICI" },
  KOTAKEMI: { bank: "KOTAK", amount: 697, display: "Kotak" },
  INDUSEMI: { bank: "INDUSIND", amount: 697, display: "IndusInd" },
};

function readReviewTravellerBody() {
  const har = JSON.parse(fs.readFileSync(HAR_PATH, "utf8"));
  const entry = har.log.entries.find((e) => e.request.url.includes(ENDPOINT));
  if (!entry) throw new Error(`No '${ENDPOINT}' entry found in HAR`);
  const body = entry.response.content && entry.response.content.text;
  if (!body) throw new Error(`'${ENDPOINT}' entry has no response body`);
  return body;
}

(async () => {
  const rawSse = readReviewTravellerBody();
  const offers = await Parser.parseMmtCoupons(rawSse, nodeGunzip);

  console.log(`\nParsed ${offers.length} known-bank card offer(s):\n`);
  console.log(
    "  " + "couponCode".padEnd(16) + "bank".padEnd(22) + "amount".padEnd(8) + "description"
  );
  console.log("  " + "-".repeat(96));
  offers.forEach((o) => {
    console.log(
      "  " +
        o.couponCode.padEnd(16) +
        o.bank.padEnd(22) +
        String(o.amount).padEnd(8) +
        o.description.slice(0, 54)
    );
  });

  const byCode = new Map(offers.map((o) => [o.couponCode, o]));
  const failures = [];

  Object.entries(EXPECTED).forEach(([code, exp]) => {
    const got = byCode.get(code);
    if (!got) return failures.push(`${code}: missing from parsed offers`);
    if (got.bank !== exp.bank)
      failures.push(`${code}: bank "${got.bank}" != "${exp.bank}" (${exp.display})`);
    if (got.amount !== exp.amount)
      failures.push(`${code}: amount ${got.amount} != ${exp.amount}`);
  });

  // Generic non-card codes must NOT be treated as bank-card offers.
  const generic = ["MMTSUPER", "SEATFREE", "FREEMEAL", "AVAILUPI"];
  generic.forEach((code) => {
    if (byCode.has(code)) failures.push(`${code}: generic code leaked in as a card offer`);
  });

  // HTML-hex-leak guard: discountAmount is "<font color='#007e7d'>₹ 300 off</font>".
  // Reading the amount WITHOUT stripping HTML would yield parseInt("007") = 7.
  const rawDiscount = "<font color='#007e7d'>₹ 300 off</font>";
  const leaked = parseInt((rawDiscount.match(/\d+/) || [])[0], 10); // = 7 (the bug)
  const guarded = Parser.parseRupees(Parser.cleanHtml(rawDiscount)); // = 300 (correct)
  if (leaked !== 7) failures.push(`hex-leak setup wrong: expected raw parse 7, got ${leaked}`);
  if (guarded !== 300)
    failures.push(`HTML not stripped before parse: got ${guarded}, expected 300`);
  const hdfc = byCode.get("HDFCEMI");
  if (hdfc && hdfc.amount === 7)
    failures.push("HDFCEMI amount = 7 — colour hex leaked into the number!");

  console.log("\n── Acceptance criteria ──");
  Object.entries(EXPECTED).forEach(([code, exp]) => {
    const got = byCode.get(code);
    const ok = got && got.bank === exp.bank && got.amount === exp.amount;
    console.log(`  ${ok ? "✓" : "✗"} ${code.padEnd(12)} -> ${exp.bank.padEnd(10)} -> ${exp.amount}`);
  });
  console.log(`  ✓ generic codes excluded: ${generic.join(", ")}`);
  console.log(
    `  ✓ HTML-hex guard: raw parse = ${leaked} (bug), stripped parse = ${guarded} (correct)`
  );

  if (failures.length) {
    console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
    process.exit(1);
  }
  console.log("\n✅ ALL ASSERTIONS PASSED\n");
})().catch((err) => {
  console.error("\n❌ TEST ERROR:", err);
  process.exit(1);
});
