/**
 * S2 session binding — getActiveContext (pure, mock-free).
 *
 * With opts.matchFare it must PREFER the non-expired context whose s1Total is
 * within ±2 of the fare over a more-recent non-matching one; with no match (or
 * no matchFare) it falls back to the most-recent non-expired context. Expired
 * contexts (older than the TTL) are never returned.
 *
 * Run:  node test/session-binding.test.js
 */
"use strict";

const BC = require("../content/booking-context.js");

const failures = [];
function check(name, cond) {
  console.log(`  ${cond ? "✓" : "✗"} ${name}`);
  if (!cond) failures.push(name);
}

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;

const ctxMatch = { createdAt: NOW - 10 * MIN, s1Total: 12094, tag: "match" }; // older, matches fare
const ctxRecent = { createdAt: NOW - 1 * MIN, s1Total: 99999, tag: "recent" }; // newer, non-matching
const ctxExpired = { createdAt: NOW - 40 * MIN, s1Total: 12094, tag: "expired" }; // > 30 min TTL

const pick = (opts) => BC.getActiveContext(NOW, opts);
const tag = (c) => (c ? c.tag : null);

console.log("\nmatchFare prefers the matching context over a more-recent one:");
check(
  "matchFare 12094 → 'match' (not the newer 'recent')",
  tag(pick({ matchFare: 12094, contexts: [ctxRecent, ctxMatch] })) === "match"
);
check(
  "±2 boundary: matchFare 12096 (diff 2) still → 'match'",
  tag(pick({ matchFare: 12096, contexts: [ctxRecent, ctxMatch] })) === "match"
);

console.log("\nno match → falls back to the most-recent non-expired context:");
check(
  "matchFare 55555 (no s1Total within ±2) → 'recent'",
  tag(pick({ matchFare: 55555, contexts: [ctxRecent, ctxMatch] })) === "recent"
);
check(
  "±2 boundary: matchFare 12097 (diff 3) → falls back to 'recent'",
  tag(pick({ matchFare: 12097, contexts: [ctxRecent, ctxMatch] })) === "recent"
);

console.log("\nno matchFare (default behaviour) → most recent:");
check(
  "no opts.matchFare → 'recent'",
  tag(pick({ contexts: [ctxMatch, ctxRecent] })) === "recent"
);

console.log("\nTTL: expired contexts are never returned:");
check(
  "a matching-but-expired context alone → null",
  pick({ matchFare: 12094, contexts: [ctxExpired] }) === null
);
check(
  "expired match is skipped; falls back to live 'recent'",
  tag(pick({ matchFare: 12094, contexts: [ctxExpired, ctxRecent] })) === "recent"
);

console.log("\n── Acceptance ──");
if (failures.length) {
  console.error("\n❌ TEST FAILED:\n  - " + failures.join("\n  - ") + "\n");
  process.exit(1);
}
console.log("✅ ALL ASSERTIONS PASSED\n");
