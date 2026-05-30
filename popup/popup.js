/* global chrome */

const cardListEl = document.getElementById("card-list");
const noCardsMsg = document.getElementById("no-cards-msg");
const form = document.getElementById("add-card-form");

// ─── Render ────────────────────────────────────────────────────────────────────

function renderCards(cards) {
  cardListEl.innerHTML = "";

  if (!cards || cards.length === 0) {
    noCardsMsg.style.display = "block";
    return;
  }

  noCardsMsg.style.display = "none";

  cards.forEach((card, index) => {
    const li = document.createElement("li");
    li.className = "card-item";
    li.innerHTML = `
      <div class="card-info">
        <span class="card-name">${escHtml(card.bank)} &middot; ${escHtml(card.variant)}</span>
        <span class="card-meta">${escHtml(card.network || "Credit/Debit Card")}</span>
      </div>
      <button class="btn-delete" data-index="${index}" title="Remove card">🗑</button>
    `;
    cardListEl.appendChild(li);
  });

  // Delete handlers
  cardListEl.querySelectorAll(".btn-delete").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.index, 10);
      deleteCard(idx);
    });
  });
}

// ─── Storage ──────────────────────────────────────────────────────────────────

function loadCards() {
  chrome.storage.local.get(["cards"], ({ cards }) => {
    renderCards(cards || []);
  });
}

function deleteCard(index) {
  chrome.storage.local.get(["cards"], ({ cards }) => {
    const updated = (cards || []).filter((_, i) => i !== index);
    chrome.storage.local.set({ cards: updated }, () => {
      renderCards(updated);
      showToast("Card removed");
    });
  });
}

// ─── Add Card ─────────────────────────────────────────────────────────────────

form.addEventListener("submit", (e) => {
  e.preventDefault();

  const bank = form.bank.value.trim();
  const variant = form.variant.value.trim();
  const network = form.network.value.trim();

  if (!bank || !variant) return;

  chrome.storage.local.get(["cards"], ({ cards }) => {
    const existing = cards || [];

    // Prevent exact duplicates
    const dup = existing.some(
      (c) =>
        c.bank.toUpperCase() === bank.toUpperCase() &&
        c.variant.toLowerCase() === variant.toLowerCase()
    );
    if (dup) {
      showToast("Card already added!");
      return;
    }

    const updated = [...existing, { bank, variant, network }];
    chrome.storage.local.set({ cards: updated }, () => {
      renderCards(updated);
      form.reset();
      showToast("Card added ✓");
    });
  });
});

// ─── Toast ────────────────────────────────────────────────────────────────────

function showToast(msg) {
  let toast = document.getElementById("fcc-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "fcc-toast";
    toast.className = "toast";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove("show"), 2000);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Init ─────────────────────────────────────────────────────────────────────

loadCards();
