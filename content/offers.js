/**
 * Static MMT bank offer rules.
 * These are common/evergreen offers — the content script also scrapes live offers from the page.
 *
 * discount: fraction (0.10 = 10%)
 * maxDiscount: max rupee savings
 * minTxn: minimum transaction amount to qualify
 */
/**
 * Static discount rules only — NO promo codes here.
 * Promo codes are only shown if scraped live from the MMT page.
 * Discount values are typical/approximate for these banks on MMT.
 */
const STATIC_OFFERS = [
  {
    bank: "HDFC",
    variants: ["all"],
    discount: 0.10,
    maxDiscount: 1500,
    minTxn: 5000,
    promoCode: null,
    label: "~10% off up to ₹1500 on HDFC Bank Cards (check payment page for code)",
  },
  {
    bank: "AXIS",
    variants: ["all"],
    discount: 0.08,
    maxDiscount: 1200,
    minTxn: 5000,
    promoCode: null,
    label: "~8% off up to ₹1200 on Axis Bank Cards (check payment page for code)",
  },
  {
    bank: "SBI",
    variants: ["all"],
    discount: 0.10,
    maxDiscount: 1000,
    minTxn: 5000,
    promoCode: null,
    label: "~10% off up to ₹1000 on SBI Cards (check payment page for code)",
  },
  {
    bank: "ICICI",
    variants: ["all"],
    discount: 0.07,
    maxDiscount: 1000,
    minTxn: 4000,
    promoCode: null,
    label: "~7% off up to ₹1000 on ICICI Bank Cards (check payment page for code)",
  },
  {
    bank: "KOTAK",
    variants: ["all"],
    discount: 0.10,
    maxDiscount: 1500,
    minTxn: 5000,
    promoCode: null,
    label: "~10% off up to ₹1500 on Kotak Bank Cards (check payment page for code)",
  },
  {
    bank: "INDUSIND",
    variants: ["all"],
    discount: 0.10,
    maxDiscount: 1200,
    minTxn: 5000,
    promoCode: null,
    label: "~10% off up to ₹1200 on IndusInd Bank Cards (check payment page for code)",
  },
  {
    bank: "AMERICAN EXPRESS",
    variants: ["all"],
    discount: 0.05,
    maxDiscount: 800,
    minTxn: 3000,
    promoCode: null,
    label: "~5% off up to ₹800 on American Express Cards (check payment page for code)",
  },
  {
    bank: "YES",
    variants: ["all"],
    discount: 0.08,
    maxDiscount: 1000,
    minTxn: 4000,
    promoCode: null,
    label: "~8% off up to ₹1000 on Yes Bank Cards (check payment page for code)",
  },
];

// Expose globally for content.js (both run in the same content script context)
window.__FLIGHTCC_STATIC_OFFERS__ = STATIC_OFFERS;
