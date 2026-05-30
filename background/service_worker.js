/**
 * Background service worker.
 * Listens for tab updates and sends a message to the content script
 * to trigger a re-scan when navigating within MMT (SPA navigation
 * doesn't always re-fire content scripts).
 */

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (
    changeInfo.status === "complete" &&
    tab.url &&
    tab.url.includes("makemytrip.com")
  ) {
    // Content script is already injected via manifest; just ping it to re-run
    chrome.tabs.sendMessage(tabId, { type: "MMT_PAGE_LOADED" }).catch(() => {
      // Tab may not have content script ready yet — that's fine, it has its own timer
    });
  }
});
