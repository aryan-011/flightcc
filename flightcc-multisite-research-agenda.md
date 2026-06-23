# FlightCC — Multi-site expansion: 4-day research agenda (PRD v0)

**Owner:** PM (this doc) · **Builder:** Ashu · **Window:** 4 working days
**Status:** Research / discovery. No production build this week.

---

## 0. The objective for the week

Answer one question with evidence, not assumption:

> **Does the MMT approach generalize, and to which OTAs first?**

Concretely, by end of week we have: (a) a ranked, evidence-backed target list,
(b) a per-site extractability datasheet, (c) an adapter abstraction that lets one
codebase serve MMT + ≥2 others, and (d) a recommended first build target with
effort and risk. This is research that *de-risks* the build — we are not shipping
a second site this week.

**Guiding rule:** we do not guess how any site works internally. MMT is the
proven template; every claim about another site must come from a captured HAR or
a directly observed page. "Unknown until measured" is an acceptable answer.

---

## 1. Strategic scope (decided, not to re-litigate)

- Google Flights / Skyscanner are **meta-search** — they redirect to airline or
  OTA sites to book. The booking, offers, and payment happen on the destination
  site. That destination site is where FlightCC lives. Meta-search itself is not
  a target.
- FlightCC's value = **matching bank/card offers**. Those concentrate on **OTAs**,
  not airline-direct sites. Therefore:
  - **Primary surface:** major Indian OTAs.
  - **Secondary (sidebar research only this week):** airline-direct sites
    (IndiGo, Air India Express, Akasa) — validate whether they even show
    third-party bank offers before investing.

---

## 2. Target universe & prioritization (grounded in market data)

| Site | Flight relevance | Why it ranks here | Status |
|------|------------------|-------------------|--------|
| MakeMyTrip | ~54–60% of online flight bookings (Group) | Market leader | **Done** |
| Goibibo | MMT-owned | Likely shares MMT tech → possible cheap win | Probe |
| Cleartrip | Air-focused, ~7–9% | High flight intent, second-tier leader | Shortlist |
| EaseMyTrip | Air-focused, ~7–9%, "no conv fee" | High flight intent + conv-fee=0 test case | Shortlist |
| Ixigo | ~7–9%, huge reach (rail-led, growing air) | Reach; air growing | Shortlist |
| Yatra | ~5–9%, corporate-focused | Consumer card-offer relevance lower | Defer |
| Airline-direct | n/a | Fewer third-party bank offers | Sidebar |

**Working shortlist to deep-dive this week (pick 2–3 on Day 1): Cleartrip,
EaseMyTrip, Ixigo — plus a quick Goibibo "shared-stack" probe.**

---

## 3. The research instrument — Extractability Rubric

Every shortlisted site gets the same datasheet. This is the MMT playbook turned
into a checklist. Capture HARs across the full flow first, then fill this in.

| # | Question | What "good" looks like |
|---|----------|------------------------|
| 1 | **Flow shape** — what pages exist (search → review → traveller → payment)? Where do offers appear? Where's the grand total shown? | Clear review + payment pages, like MMT |
| 2 | **Total source** — is the grand total in a structured API response? JSON path? Or DOM-only? Visible label? | API JSON path (like MMT `totFare`) |
| 3 | **Offer source** — are bank/card offers in an API response (bank, code, amount) or DOM-only / images? Coupon codes present? | Structured API offers w/ codes |
| 4 | **Reconciliation** — can components (base + taxes + conv fee) be verified to sum to total? | Yes — gives us a drift alarm |
| 5 | **Conv-fee model** — present? per-payment-method? (EMT claims none) | Known + extractable |
| 6 | **Access friction** — login required to reach offers/payment? Guest checkout for recon? | Guest checkout reaches payment |
| 7 | **Anti-bot** — Cloudflare / bot-challenge / interception blocking? | No challenge on content scripts |
| 8 | **Stack hints** — SPA framework, how state is hydrated (helps DOM fallback) | Hydrated state in DOM/JSON |
| 9 | **Effort bucket** — API-clean (low) / DOM-label-doable (med) / hostile (high) | Low or medium |

**Feasibility score 0–5:** +1 each for structured total, structured offers,
reconciliation possible, no hard login wall, no hostile anti-bot. Score ≥3 = green.

---

## 4. Day-by-day agenda

### Day 1 — Landscape lock & target shortlist (a decision day)
- **Goal:** stop guessing about scope; lock the 2–3 sites to deep-dive.
- **Method:**
  - Confirm the OTA-first cut by spot-checking 2 airline-direct sites: do
    IndiGo / Air India Express actually show third-party bank offers at
    checkout? (15-min look each — kills or keeps the airline sidebar.)
  - Quick accessibility pass on each shortlist candidate: can you reach a
    review/payment page as a guest without booking? Note login walls.
  - Score candidates on reach (market data, fixed) × offers present × access.
- **Deliverable:** ranked shortlist with rationale; 2–3 sites chosen for Day 2.
- **Gate:** if a candidate has a hard login wall before any offer/total is
  visible, drop it for this week (recon cost too high).

### Day 2 — Extractability recon on shortlisted sites (core technical research)
- **Goal:** fill the Rubric (§3) for each shortlisted site from real captures.
- **Method:**
  - For each site, run a dummy search → reach review → reach payment, capturing
    a HAR at each step (DevTools → Save all as HAR). Save as fixtures.
  - Decode/inspect responses the way we did for MMT: find the total, find the
    offers, check whether components reconcile.
  - Record anti-bot / login friction encountered.
- **Deliverable:** one extractability datasheet + feasibility score per site,
  plus saved HAR fixtures (these become test fixtures later).
- **Gate:** any site scoring ≥3 stays a build candidate; <3 is parked with the
  specific blocker noted.

### Day 3 — Generalization & adapter design
- **Goal:** make "reuse the MMT codebase" concrete, not aspirational.
- **Method:**
  - Diff the datasheets: what's common across sites (total, offers, reconcile,
    page-awareness) vs genuinely site-specific.
  - Specify the **adapter interface + config schema** (the config-driven layer):
    each site = a config describing total source, offer source, reconciliation,
    page detection — read by one shared engine.
  - Paper-validate: can MMT + each shortlisted site be expressed purely as a
    config against the shared engine? Where it can't, list the engine change.
- **Deliverable:** adapter spec v1 + a list of refactors needed to lift the
  MMT-specific logic out of the engine into config.

### Day 4 — Synthesis: feasibility matrix, build order, PRD v1
- **Goal:** a decision-ready plan for the first non-MMT build.
- **Method:** consolidate everything into a matrix and a recommendation.
- **Deliverable (PRD v1):**
  - Feasibility matrix: site × score × effort bucket × top risk.
  - Recommended first build target after MMT, with the "why."
  - Effort/phasing sketch for that first integration.
  - Risk register and open questions to resolve before building.

---

## 5. Reuse strategy — what "same codebase" actually requires

The MMT extension works because of a pipeline: intercept → decode → extract
(total + offers) → reconcile → rank → overlay. To reuse it, the **engine must
stop knowing about MMT specifically.** The Day-3 output is the abstraction that
makes each site a config, not a fork:

- **Shared engine (site-agnostic):** decode pipeline, reconciliation guard,
  ranking, overlay, recompute lifecycle.
- **Per-site adapter (config + thin code):** which response carries the total,
  the JSON path or DOM label, where offers live, how to detect review vs payment,
  the conv-fee model.

This is the same config-driven direction already on the FlightCC roadmap; the
multi-site push is the forcing function that makes us actually build it.

---

## 6. Risks & open questions (to be answered by the research, not assumed)

- **Anti-bot:** some OTAs run bot-detection that may interfere with content
  scripts or challenge pages. Unknown per site until Day 2.
- **Login walls:** if offers/payment are gated behind login, guest-flow recon is
  harder and the user-side UX changes.
- **Offer-format variety:** offers may be DOM-only or images on some sites
  (no structured API), pushing us to label-based DOM extraction or parking them.
- **Conv-fee variance:** per-method fees, or none (EMT). The engine must handle
  a zero/absent conv fee cleanly.
- **Drift across more sites:** more surfaces = more breakage; reinforces the need
  for reconciliation-as-alarm and (later) the self-healing config pipeline.
- **ToS / legal:** intercepting and automating on third-party sites carries
  terms-of-service risk. Flagging as a real product risk to assess before scaling
  — this is not legal advice, and we should get a clear-eyed read before a public
  multi-site launch.

---

## 7. Definition of done (for the week)

- [ ] Shortlist of 2–3 OTAs locked with rationale (Day 1).
- [ ] Extractability datasheet + feasibility score + saved HARs per site (Day 2).
- [ ] Adapter spec v1 + engine-refactor list (Day 3).
- [ ] Feasibility matrix + recommended first build target + PRD v1 (Day 4).

If we have all four, the week succeeded — even if we build zero new sites.

---

## 8. Out of scope this week

- Writing any production adapter for a new site.
- Airline-direct integrations (sidebar validation only).
- The self-healing AI agent (separate roadmap item; needs accumulated drift data).
- Yatra (deferred on relevance).
