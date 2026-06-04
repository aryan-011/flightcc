(() => {
  "use strict";

  if (window.__FLIGHTCC_PAGE_HOOK__) {
    return;
  }
  window.__FLIGHTCC_PAGE_HOOK__ = true;

  const MESSAGE_TYPE = "FLIGHTCC_API_SNIPPETS";
  const OFFERS_MESSAGE_TYPE = "FLIGHTCC_STRUCTURED_OFFERS";
  // MMT coupons endpoint: response is SSE + base64 + gzip. Handled specially
  // via the shared parser (FlightCCMmtParser), not the loose snippet path.
  const COUPONS_ENDPOINT = "reviewtravellerdt";
  const URL_HINTS = [
    "offer",
    "coupon",
    "promo",
    "discount",
    "payment",
    "checkout",
    "fare",
    "review",
    "benefit",
    "wallet",
    "bank",
  ];
  const TEXT_HINTS = [
    "offer",
    "coupon",
    "promo",
    "discount",
    "cashback",
    "bank",
    "credit card",
    "debit card",
    "use code",
    "apply code",
    "%",
    "₹",
  ];

  function shouldInspectUrl(url) {
    if (!url) return false;
    const value = String(url).toLowerCase();
    return URL_HINTS.some((hint) => value.includes(hint));
  }

  function hasInterestingText(text) {
    const value = String(text).toLowerCase();
    return TEXT_HINTS.some((hint) => value.includes(hint));
  }

  function collectSnippets(value, snippets, depth) {
    if (depth > 6 || snippets.size >= 40 || value == null) {
      return;
    }

    if (typeof value === "string") {
      const text = value.trim().replace(/\s+/g, " ");
      if (text.length >= 16 && text.length <= 300 && hasInterestingText(text)) {
        snippets.add(text);
      }
      return;
    }

    if (typeof value === "number" || typeof value === "boolean") {
      return;
    }

    if (Array.isArray(value)) {
      value.slice(0, 30).forEach((item) => collectSnippets(item, snippets, depth + 1));
      return;
    }

    if (typeof value === "object") {
      const parts = [];
      Object.entries(value)
        .slice(0, 30)
        .forEach(([key, entryValue]) => {
          if (
            typeof entryValue === "string" ||
            typeof entryValue === "number" ||
            typeof entryValue === "boolean"
          ) {
            parts.push(`${key}: ${entryValue}`);
          }
          collectSnippets(entryValue, snippets, depth + 1);
        });

      const combined = parts.join(" | ").trim();
      if (combined.length >= 16 && combined.length <= 400 && hasInterestingText(combined)) {
        snippets.add(combined);
      }
    }
  }

  function postSnippets(url, snippets) {
    if (snippets.size === 0) {
      return;
    }

    window.postMessage(
      {
        source: "flightcc-page-hook",
        type: MESSAGE_TYPE,
        url,
        snippets: [...snippets].slice(0, 20),
      },
      window.location.origin
    );
  }

  function inspectPayload(url, bodyText, contentType) {
    const isJson = contentType.includes("json");
    if (!isJson && !shouldInspectUrl(url)) {
      return;
    }

    if (typeof bodyText !== "string" || !bodyText.trim()) {
      return;
    }

    const snippets = new Set();

    if (isJson) {
      try {
        const data = JSON.parse(bodyText);
        collectSnippets(data, snippets, 0);
      } catch {
        return;
      }
    } else if (hasInterestingText(bodyText)) {
      snippets.add(bodyText.trim().replace(/\s+/g, " ").slice(0, 300));
    }

    postSnippets(url, snippets);
  }

  function isCouponsEndpoint(url) {
    return !!url && String(url).includes(COUPONS_ENDPOINT);
  }

  /**
   * Decode the MMT coupons SSE response via the shared parser and post clean
   * STRUCTURED offers (couponCode / bank / amount / description / cardType /
   * isEnabled) to the content script — never raw text. The raw SSE body is
   * base64+gzip, so we never fall through to the snippet path for it.
   *
   * Gzip in the browser uses DecompressionStream('gzip') via the shared
   * gunzipBase64Browser helper; the whole call is wrapped in try/catch so an
   * unsupported environment degrades gracefully (content.js DOM/static path).
   */
  async function handleCouponsResponse(url, fullText) {
    const parser =
      (typeof self !== "undefined" && self.FlightCCMmtParser) ||
      (typeof window !== "undefined" && window.FlightCCMmtParser);
    if (!parser || typeof parser.parseMmtCoupons !== "function") {
      return; // parser not loaded — don't emit base64 garbage as snippets
    }
    if (typeof fullText !== "string" || !fullText) return;
    try {
      const parsed = await parser.parseMmtCoupons(fullText, parser.gunzipBase64Browser);
      if (!Array.isArray(parsed) || parsed.length === 0) return;
      // Enrich with cardType (Credit / Debit / EMI) so content.js can rank
      // card-type eligibility without re-deriving it.
      const offers = parsed.map((o) => ({
        couponCode: o.couponCode,
        bank: o.bank,
        amount: o.amount,
        description: o.description,
        cardType: parser.deriveCardType(o.description),
        isEnabled: o.isEnabled,
      }));
      window.postMessage(
        { source: "flightcc-page-hook", type: OFFERS_MESSAGE_TYPE, url, offers },
        window.location.origin
      );
    } catch (e) {
      // swallow — DOM scrape + static offers in content.js still cover this
    }
  }

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
    const contentType = response.headers.get("content-type") || "";

    if (isCouponsEndpoint(requestUrl)) {
      response
        .clone()
        .text()
        .then((text) => handleCouponsResponse(requestUrl, text))
        .catch(() => {});
    } else if (shouldInspectUrl(requestUrl) || contentType.includes("json")) {
      response
        .clone()
        .text()
        .then((text) => inspectPayload(requestUrl, text, contentType));
    }

    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__flightccUrl = url;
    return originalOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      const requestUrl = this.__flightccUrl;
      const contentType = this.getResponseHeader("content-type") || "";

      if (isCouponsEndpoint(requestUrl)) {
        if (typeof this.responseText === "string") {
          handleCouponsResponse(requestUrl, this.responseText);
        }
        return;
      }

      if (
        typeof this.responseText === "string" &&
        (shouldInspectUrl(requestUrl) || contentType.includes("json"))
      ) {
        inspectPayload(requestUrl, this.responseText, contentType);
      }
    });

    return originalSend.apply(this, args);
  };
})();
