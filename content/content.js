/**
 * Content script for MakeMyTrip.
 * Installs a page-level network hook, scrapes live DOM offers, merges both,
 * and shows the best saved-card match.
 */

(function () {
  "use strict";

  const OVERLAY_ID = "flightcc-overlay";
  const HOOK_MESSAGE_TYPE = "FLIGHTCC_API_SNIPPETS";
  const API_OFFERS = [];
  const API_OFFER_KEYS = new Set();
  let rerunTimer = null;
  let observersStarted = false;

  injectPageHook();
  listenForApiMessages();

  function injectPageHook() {
    if (document.getElementById("flightcc-page-hook")) {
      return;
    }

    const script = document.createElement("script");
    script.id = "flightcc-page-hook";
    script.src = chrome.runtime.getURL("content/page-hook.js");
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  }

  function listenForApiMessages() {
    window.addEventListener("message", (event) => {
      if (event.source !== window || event.origin !== window.location.origin) {
        return;
      }

      const data = event.data;
      if (!data || data.source !== "flightcc-page-hook" || data.type !== HOOK_MESSAGE_TYPE) {
        return;
      }

      const snippets = Array.isArray(data.snippets) ? data.snippets : [];
      let added = false;

      snippets.forEach((snippet) => {
        const offer = buildOfferFromText(snippet, "api", data.url);
        if (!offer) {
          return;
        }

        const key = [
          offer.source,
          offer.bank,
          offer.discount ?? "",
          offer.maxDiscount ?? "",
          offer.promoCode ?? "",
          offer.label,
        ].join("|");

        if (!API_OFFER_KEYS.has(key)) {
          API_OFFER_KEYS.add(key);
          API_OFFERS.push(offer);
          added = true;
        }
      });

      if (added) {
        scheduleRun(300);
      }
    });
  }

  function scheduleRun(delay) {
    clearTimeout(rerunTimer);
    rerunTimer = setTimeout(run, delay);
  }

  function normaliseBank(text) {
    const value = String(text || "").toUpperCase();
    if (value.includes("HDFC")) return "HDFC";
    if (value.includes("AXIS")) return "AXIS";
    if (value.includes("SBI") || value.includes("STATE BANK")) return "SBI";
    if (value.includes("ICICI")) return "ICICI";
    if (value.includes("KOTAK")) return "KOTAK";
    if (value.includes("INDUSIND") || value.includes("INDUS IND")) return "INDUSIND";
    if (value.includes("AMEX") || value.includes("AMERICAN EXPRESS")) return "AMERICAN EXPRESS";
    if (value.includes("YES BANK") || value.includes("YESBANK")) return "YES";
    if (value.includes("CITI")) return "CITI";
    if (value.includes("RBL")) return "RBL";
    if (value.includes("STANDARD CHARTERED") || value.includes("SC BANK")) {
      return "STANDARD CHARTERED";
    }
    if (value.includes("IDFC") || value.includes("IDFC FIRST")) return "IDFC";
    return null;
  }

  function extractPercent(text) {
    const match = String(text).match(/(\d+)\s*%/);
    return match ? parseInt(match[1], 10) / 100 : null;
  }

  function extractMaxDiscount(text) {
    const match = String(text).match(/(?:upto|up to|max(?:imum)?|flat)\s*[₹rs.\s]*([\d,]+)/i);
    return match ? parseInt(match[1].replace(/,/g, ""), 10) : null;
  }

  function extractPromoCode(text) {
    const explicit = String(text).match(
      /(?:use\s+code|coupon\s*(?:code)?|promo\s*(?:code)?|apply\s+code)[:\s]+([A-Z0-9]{4,15})\b/i
    );
    if (explicit) return explicit[1].toUpperCase();

    const quoted = String(text).match(/["']([A-Z0-9]{4,15})["']/);
    if (quoted) return quoted[1].toUpperCase();

    const blocked = new Set([
      "HDFC",
      "AXIS",
      "ICICI",
      "KOTAK",
      "SBI",
      "YES",
      "RBL",
      "AMEX",
      "VISA",
      "MASTERCARD",
      "RUPAY",
      "WITH",
      "FROM",
      "BANK",
      "CARD",
      "DEBIT",
      "CREDIT",
      "OFFER",
      "UPTO",
      "FLAT",
      "SAVE",
      "APPLY",
      "BOOK",
      "FREE",
      "TRIP",
      "SALE",
      "DEAL",
      "CASH",
      "BACK",
      "ONLY",
      "BEST",
    ]);

    const tokens = String(text).match(/\b([A-Z]{2,8}[0-9]{1,6}|[0-9]{1,4}[A-Z]{2,8})\b/g);
    if (!tokens) {
      return null;
    }

    const candidate = tokens.find((token) => !blocked.has(token));
    return candidate || null;
  }

  function buildOfferFromText(text, source, url) {
    const cleaned = String(text || "").trim().replace(/\s+/g, " ");
    if (cleaned.length < 12) {
      return null;
    }

    const bank = normaliseBank(cleaned);
    if (!bank) {
      return null;
    }

    const discount = extractPercent(cleaned);
    const maxDiscount = extractMaxDiscount(cleaned);
    const promoCode = extractPromoCode(cleaned);
    const looksLikeOffer = /offer|coupon|promo|discount|cashback|save|bank/i.test(cleaned);

    if (!looksLikeOffer && !discount && !maxDiscount && !promoCode) {
      return null;
    }

    return {
      bank,
      discount,
      maxDiscount,
      promoCode,
      label: cleaned.slice(0, 160),
      source,
      url: url || "",
    };
  }

  function scrapeDomOffers() {
    const results = [];
    const seen = new Set();
    const selectors = [
      ".couponListingWrap .couponItem",
      ".offerCardWrap",
      ".bankOfferItem",
      ".appBnftItm",
      ".makeFlex.offerListing",
      "[data-cy='bankOffer']",
      "[data-cy='couponOffer']",
      "[class*='BankOffer']",
      "[class*='bankOffer']",
      "[class*='CouponItem']",
      "[class*='couponItem']",
      "[class*='OfferCard']",
      "[class*='offerCard']",
      "[class*='PromoCode']",
      "[class*='promoCode']",
      "[class*='offer']:not(script):not(style)",
      "[class*='coupon']:not(script):not(style)",
      "[class*='promo']:not(script):not(style)",
    ];

    selectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => {
        const text = element.innerText || "";
        if (!text || seen.has(text)) {
          return;
        }

        seen.add(text);
        const offer = buildOfferFromText(text, "dom");
        if (offer) {
          results.push(offer);
        }
      });
    });

    if (results.length > 0) {
      return results;
    }

    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = node.nodeValue || "";
      if (!seen.has(text)) {
        const offer = buildOfferFromText(text, "dom");
        if (offer) {
          results.push(offer);
          seen.add(text);
        }
      }
      node = walker.nextNode();
    }

    return results;
  }

  function getLiveOffers() {
    const merged = [];
    const keys = new Set();

    [...API_OFFERS, ...scrapeDomOffers()].forEach((offer) => {
      const key = [
        offer.bank,
        offer.discount ?? "",
        offer.maxDiscount ?? "",
        offer.promoCode ?? "",
        offer.label,
      ].join("|");

      if (!keys.has(key)) {
        keys.add(key);
        merged.push(offer);
      }
    });

    return merged;
  }

  function removeOverlay() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) {
      existing.remove();
    }
  }

  function showOverlay(best, allMatches, price) {
    removeOverlay();

    const container = document.createElement("div");
    container.id = OVERLAY_ID;

    const otherMatchesHtml = allMatches
      .slice(1, 4)
      .map(
        (match) => `
        <div class="fcc-alt-row">
          <span class="fcc-alt-card">${match.card.bank} ${match.card.variant}</span>
          <span class="fcc-alt-save">${formatOfferBenefit(match, price)}</span>
        </div>`
      )
      .join("");

    const promoCode = best.offer.promoCode;
    const sourceLabel =
      best.offer.source === "api"
        ? `🛰 API offer · ${(best.offer.url || "live response").slice(0, 64)}`
        : "🟢 DOM offer from page";

    container.innerHTML = `
      <div class="fcc-header">
        <span class="fcc-logo">✈ FlightCC</span>
        <button class="fcc-close" id="fcc-close-btn">✕</button>
      </div>
      <div class="fcc-best">
        <div class="fcc-label">Best live offer for your saved cards</div>
        <div class="fcc-card-name">${best.card.bank} · ${best.card.variant}</div>
        <div class="fcc-savings">${formatOfferBenefit(best, price)}</div>
        ${
          promoCode
            ? `<div class="fcc-promo" title="Click to copy" id="fcc-copy-code">🎟 Use code: <strong>${promoCode}</strong></div>`
            : `<div class="fcc-no-code">⚠️ Code not found in live response</div>`
        }
        ${price && best.finalPrice > 0 ? `<div class="fcc-final">Final price ≈ <strong>₹${best.finalPrice.toLocaleString("en-IN")}</strong></div>` : ""}
      </div>
      ${
        allMatches.length > 1
          ? `<div class="fcc-others">
              <div class="fcc-others-title">Other live options</div>
              ${otherMatchesHtml}
            </div>`
          : ""
      }
      <div class="fcc-source">${sourceLabel}</div>
    `;

    document.body.appendChild(container);

    document.getElementById("fcc-close-btn").addEventListener("click", removeOverlay);

    const copyEl = document.getElementById("fcc-copy-code");
    if (copyEl && promoCode) {
      copyEl.addEventListener("click", () => {
        navigator.clipboard.writeText(promoCode).then(() => {
          copyEl.textContent = "✅ Copied!";
          setTimeout(() => {
            copyEl.innerHTML = `🎟 Use code: <strong>${promoCode}</strong>`;
          }, 1500);
        });
      });
    }
  }

  function showNoMatchOverlay(hasOffers) {
    removeOverlay();

    const container = document.createElement("div");
    container.id = OVERLAY_ID;
    container.innerHTML = `
      <div class="fcc-header">
        <span class="fcc-logo">✈ FlightCC</span>
        <button class="fcc-close" id="fcc-close-btn">✕</button>
      </div>
      <div class="fcc-no-match">
        ${
          hasOffers
            ? "Live offers were found, but none matched your saved cards."
            : "No live offers found yet. Open the fare details or payment offers section."
        }<br/>
        <small>FlightCC is only showing live MMT data now.</small>
      </div>
    `;

    document.body.appendChild(container);
    document.getElementById("fcc-close-btn").addEventListener("click", removeOverlay);
  }

  function detectFlightPrice() {
    const selectors = [
      ".price-info .actual-price",
      ".fareDetail .amount",
      "[class*='price'] [class*='amount']",
      ".priceSection .fare",
      ".__price_grown",
      ".fli-result-ctn .actual-price",
    ];

    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!element) {
        continue;
      }

      const value = parseInt((element.innerText || "").replace(/[^\d]/g, ""), 10);
      if (value > 500) {
        return value;
      }
    }

    const allText = document.body ? document.body.innerText : "";
    const matches = [...allText.matchAll(/₹\s*([\d,]{4,7})/g)];
    const prices = matches
      .map((match) => parseInt(match[1].replace(/,/g, ""), 10))
      .filter((price) => price >= 1000 && price <= 200000)
      .sort((left, right) => left - right);

    if (prices.length === 0) {
      return null;
    }

    return prices[Math.floor(prices.length / 2)];
  }

  function formatOfferBenefit(match, price) {
    if (price && match.savings > 0) {
      return `Save ₹${match.savings}`;
    }

    if (match.offer.discount) {
      const percent = Math.round(match.offer.discount * 100);
      return match.offer.maxDiscount
        ? `~${percent}% off (up to ₹${match.offer.maxDiscount})`
        : `~${percent}% off`;
    }

    if (match.offer.maxDiscount) {
      return `Up to ₹${match.offer.maxDiscount} off`;
    }

    return "Eligible";
  }

  function run() {
    if (!document.body) {
      return;
    }

    chrome.storage.local.get(["cards"], ({ cards }) => {
      if (!cards || cards.length === 0) {
        removeOverlay();
        return;
      }

      const offers = getLiveOffers();
      const price = detectFlightPrice();

      if (offers.length === 0) {
        showNoMatchOverlay(false);
        return;
      }

      const matches = [];
      cards.forEach((card) => {
        const cardBank = normaliseBank(card.bank) || String(card.bank).toUpperCase();
        offers.forEach((offer) => {
          if (offer.bank !== cardBank) {
            return;
          }

          let savings = 0;
          let finalPrice = price;
          let score = 0;

          if (price && offer.discount) {
            const rawSavings = price * offer.discount;
            savings = offer.maxDiscount ? Math.min(rawSavings, offer.maxDiscount) : rawSavings;
            savings = Math.round(savings);
            finalPrice = Math.round(price - savings);
            score = savings;
          } else if (offer.maxDiscount) {
            savings = offer.maxDiscount;
            score = offer.maxDiscount;
          } else if (offer.discount) {
            score = Math.round(offer.discount * 10000);
          }

          matches.push({ card, offer, savings, finalPrice, score });
        });
      });

      const deduped = new Map();
      matches.forEach((match) => {
        const key = `${match.card.bank}-${match.card.variant}`;
        if (!deduped.has(key) || match.score > deduped.get(key).score) {
          deduped.set(key, match);
        }
      });

      const ranked = [...deduped.values()].sort((left, right) => right.score - left.score);
      if (ranked.length === 0) {
        showNoMatchOverlay(true);
        return;
      }

      showOverlay(ranked[0], ranked, price);
    });
  }

  function startObservers() {
    if (observersStarted || !document.documentElement) {
      return;
    }
    observersStarted = true;

    let lastUrl = location.href;
    const observer = new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
      }
      scheduleRun(400);
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "MMT_PAGE_LOADED") {
      scheduleRun(800);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        startObservers();
        scheduleRun(1500);
      },
      { once: true }
    );
  } else {
    startObservers();
    scheduleRun(1500);
  }

  window.addEventListener("load", () => scheduleRun(1200), { once: true });
})();
