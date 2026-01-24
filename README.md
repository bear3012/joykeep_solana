# JoyKeep (Hackathon Demo)
"Our business value isn't just transaction fees—it's unlocking the Web2-to-Web3 trust gap."
> ✅ **Live Demo:** https://lablabzip--destinybear3012.replit.app  
> ✅ **Health Check:** https://lablabzip--destinybear3012.replit.app/health  
> ✅ **UI Entry:** https://lablabzip--destinybear3012.replit.app/ (redirects to `/test.html`)

**Quick judge checklist (30s):**
1. Open **Live Demo** → UI loads
2. Open **/health** → returns `{"ok": true, ...}`
3. (Optional) Run an intent → observe settlement/dispute flow in the timeline

## 🏆 Hackathon Recognition & Mentor Feedback (4/5 Avg)

Despite hackathon time constraints, mentors consistently scored JoyKeep **4/5** across originality, execution, and UI clarity.

**Mentor highlights**
- **Originality (4/5):** “Highly innovative approach to Agentic Commerce.”
- **Technical Execution (4/5):** “Well executed with solid protocol logic.”
> Key feedback: strengthen business impact + deepen risk signals (addressed in roadmap below).
---
## 🌐 Commercial Thesis: Chargeback-like Certainty for Crypto Services

**Problem (Web2 → Web3 adoption barrier):**  
For digital services, users fear “service uncertainty” — once crypto is sent, there is no familiar *chargeback* when delivery fails.

**JoyKeep’s wedge (where we start):**  
High-frequency digital services where agents/users pay for outcomes (SaaS seats, API access, compute, subscriptions, B2B delivery).

**Solution (From long-term risk → short-window certainty):**  
Instead of paying upfront for a 30–90 day service, JoyKeep locks the budget and releases it in **time slices** (default: 3 days) **only after verification**.  
If risk signals appear, settlement halts automatically (“Stop Without Audit”) and dispute evidence can be collected in a structured, auditable way.

**Why this matters:**  
JoyKeep reduces the cost of trust to near-zero and makes Web3 payments feel safe for non-technical users — the Joy Slime UI translates cold contract hashes into clear states (Hunting / Captured / Settled).

---

## 💰 Monetization: Free Protocol, Paid Distribution Layer

JoyKeep does **not charge protocol fees** in the early stage — adoption matters more than rent extraction.
We grow the ecosystem by shipping two SDKs:

- **Green SDK (Free / Neutral):** a lightweight integration for merchants & agents to adopt JoyKeep’s settlement + verification rails with zero cost.
- **Visual SDK (Ad-supported UI):** an optional, high-conversion UX layer (Joy Slime dashboard + dispute evidence UI + settlement timeline).  
  Monetization happens via **contextual sponsorship / promoted merchants / verified provider highlights** inside the UI, not by taxing transactions.

This mirrors the “free rails → monetized distribution” pattern:
**open protocol for everyone**, and **paid visibility + tooling** for businesses that want growth and trust badges.

---

## 🚀 Post-Hackathon Roadmap (Direct Response to Mentor Feedback)

1) **Reputation Layer (Merchant Credit System)**  
   Trusted providers get faster settlement; higher-risk providers trigger stricter verification and faster halts.

2) **Predictive Risk Analytics**  
   Add early-warning signals to pause funds before service failure becomes irreversible.

3) **JoyLaw Integration (Dispute Layer)**  
   Extend beyond binary outcomes to handle complex edge cases with evidence-first, auditable verdicts.


# JoyKeep — Bidirectional Proof Settlement for Long‑Term Seats & APIs (Hackathon MVP)

> **One‑liner:** JoyKeep is a **USDC-native settlement protocol** (Circle wallets + x402-style probes) that turns **long-term subscriptions** (30‑day multiples + common terms like 1Q/6M/1Y) into **verifiable settlement slices**.  
> It shrinks dispute windows from **months** to **days** by releasing funds **only after proof signals** in each slice.

> **AI constraint (hackathon):** Joy (agent) uses **Google Gemini only**. All value movement uses **Circle infrastructure** (or demo-safe stubs where explicitly stated).

---

## What you will demo (Chat‑first, judge-friendly)

JoyKeep’s **product story** is: **Chat generates an executable “contract object” (Intent)**, Streamer executes it, and everything is auditable via **append-only traces**.

### 6-step demo script (≈ 6–7 minutes)

**0) Setup context (10s)**
- Show the UI has **Chat** (left) + **Bundle/Timeline** (right).
- Mention: “Right panel is our audit log: every decision & payment is recorded as traces.”

---

**1) Use Chat to create an Intent (≈ 1 min)**  
In chat, type:

> `I want to rent a seat in SG for 30 days, budget 0.30 USDC/day. Pick the best supplier and create the contract.`

**Must show on screen**
- Chat reply includes something like: **“created intent … intentId=…”**
- Timeline shows **discovery traces**, e.g.:
  - `DISCOVERY_CANDIDATES`
  - `DECISION_PICK`
  - `DISCOVERY`

**What you say**
- “Chat isn’t for chatting — it’s generating an executable contract object (intent) from natural language.”
- “The selection decision is recorded in traces so it’s reviewable.”

---

**2) Use Chat to explain & confirm decisions (≈ 45s)**  
Ask:

> `Why did you pick this supplier? What assumptions are you making?`

**Must show**
- Chat explains using facts from the bundle/traces:
  - region match, durationDays, price within budget
  - whether fallback supplier was used (if yes, be transparent)

**What you say**
- “Same intent: we can **execute** it and also **explain** it with trace evidence for judges/arbitration.”

---

**3) Activate execution layer + use Chat as a status narrator (≈ 1 min)**  
Two acceptable ways (choose one):

**A. Safer / more deterministic (recommended):** click **Activate** button in UI  
**B. More product-like:** in chat type:  
> `Activate this contract and start settlement.`

**Must show**
- Timeline starts growing with slice/probe/payout related traces (depending on your streamer naming):
  - `INTENT_ACTIVATED`
  - `SLICE_OPEN` / `PROBE_RESULT` / `SLICE_PAYOUT` (or your equivalents)
- Chat says something like: “Activated. Streamer heartbeat started.”

**What you say**
- “Chat tells the story in human language. Streamer does the work. Both write to the same audit log.”
- “Idempotency: we enforce **one terminal outcome per slice** — no double payouts.”

---

**4) Trigger the dispute story from Chat (≈ 1 min)**  
In chat, type:

> `The service seems down. I want to dispute this slice and pause settlement.`

**Must show**
- intent status becomes **`PAUSED_DISPUTE`**
- trace `PAUSE_SETTLEMENT` appears
- Chat prompts: “Paused until … please submit evidence.”

**What you say**
- “When buyer disputes, we **stop settlement** immediately and make it auditable.”
- “No payout happens while paused.”

---

**5) Multi‑modal evidence submission (≈ 1–1.5 min)**  
Upload a screenshot/log (or add text evidence) in the UI; it calls `POST /api/evidence/submit`.

**Must show**
- Trace `EVIDENCE_SUBMITTED` appears with:
  - `sha256`, `bytes`, `fileUrl`
- Open the `fileUrl` (served from `/evidence/...`) to show the file exists.
- (Optional) If Gemini analysis is enabled: `EVIDENCE_AI_ANALYSIS` trace appears, and chat summarizes:
  - summary, supportsBuyer/seller, confidence

**What you say**
- “Chat guides evidence submission, but evidence is **materialized as a file + sha256**, suitable for judges/arbitration.”
- “Analysis is optional; the immutable evidence + trace hash is the core.”

---

**6) Close dispute with refund (Scheme A) (≈ 1 min)**  
In chat, type:

> `Close dispute and refund the remaining amount.`

(or click a “Refund”/“Close dispute” action in UI if you have it.)

**Must show**
- intent status becomes **`REVOKED`** (or your refund terminal state)
- A refund receipt trace appears (Scheme A), e.g.:
  - `REFUND_REMAINING` (ledger receipt)
- Chat explains: “Refund executed as Scheme A: internal ledger receipt (demo-safe) + trace recorded.”

**What you say**
- “Hackathon build uses Scheme A receipt (fast, demo-safe). In production we’d add onchain/offchain transfer.”

---

## Why this exists

Long-term seats / API subscriptions have a painful risk profile:

- **Pay upfront**: buyer bears huge risk (revoked access / downgrade / rug).
- **Pay later**: seller bears huge risk (bad debt).

JoyKeep flips the risk: funds can be committed upfront (liquidity proof), but **release happens in short, auditable slices**.

---

## Vision: Becoming the “Visa” of the Agentic Economy (Grand Vision)

While JoyKeep starts as a payment protocol, our ultimate goal is to become the foundational **trust layer** for the entire Web3 and Agentic ecosystem — the **“certainty rails”** for an AI‑driven future.

- **Bridging the Web2–Web3 Gap:** We recognize that **“transaction anxiety”** is one of the biggest barriers to Web3 mass adoption. JoyKeep removes this by providing a familiar, secure experience where users don’t need to be security experts to transact.
- **Agent‑Led Risk Orchestration:** In our ecosystem, the user doesn’t audit the contract — **the Agent (Joy) + protocol orchestrate risk**. By shifting from *long‑term uncertainty* to *3‑day certainty*, we can mitigate most potential capital loss automatically via short settlement slices.
- **Trust Infrastructure:** Just as Visa enabled global e‑commerce, JoyKeep enables **Agentic Commerce**. We solve the trust problem at the protocol level so the next billion users (and their agents) can enter Web3 with confidence.

## 🚀 Post‑Hackathon Roadmap (Response to Mentor Feedback)

- **Technical Depth (Ken Huang):** Integrate **predictive analytics** to detect early risk signals, and a decentralized **reputation system** that rewards compliant merchants with **faster settlement cycles**.
- **Business Impact (Nandita Krishnan):** Our value lies in **scalability**. By reducing the cost of trust toward near‑zero, we unlock a market where agents can transact autonomously and safely.
- **The Joy Interface:** The **Joy Slime** remains our graphical soul — a UI state machine that makes cold smart‑contract states (**Hunting / Captured / Settled**) transparent and human‑readable.

---

## What the MVP actually is (truthful)

This repo contains:

- A **Trace Store** (append-only JSONL) that makes every action inspectable.
- A **Streamer** (heartbeat state machine) that performs **“one slice → one probe → one payout”**.
- A **Treasury** module that can do **real Circle payouts** (Arc Testnet) and is **idempotent across restarts**.
- A **Chat agent** (Gemini) that:
  - turns natural language into an **Intent**
  - explains decisions by referencing **bundle + traces**
  - drives dispute flows (pause, evidence prompts, close/refund)

> For judge-speed debugging, there are also **/api/demo/** endpoints that bypass the LLM.  
> In the actual demo script above, **Chat is the primary entry** (the product).

---

## Terms supported (contract duration)

**Supported:**
- **Any multiple of 30 days**: 30 / 60 / 90 / 120 / … / 360
- **Common cycle aliases (same meaning):**
  - **1Q** = 90 days
  - **6M** = 180 days
  - **1Y** = 365 days (special-case)

**Implementation note:** streamer normalizes/validates terms via `normalizeContractDays()`.

---

## Core idea

### 1) Staked Intent (Buyer)
Buyer commits the total contract value into a vault-like lock (**logical ledger in MVP**; smart contract escrow is roadmap).  
This proves liquidity and eliminates seller bad‑debt.

### 2) Proof every slice (PoS) + Proof on activation/dispute (PoE)
Each slice has a **Settlement Window** (last 24h of that slice). Only inside this window:
- we probe,
- and (if proof says `ACTIVE`) we settle.

Signals:
- **PoS (Proof of Service):** “seat/API still works” (verifier/provider probe)
- **PoE (Proof of Entitlement):** at activation and during disputes (MVP uses traces + UI/manual control; optional Gemini analysis)

### 3) Slice plan (3/4/5 days, restart-stable)
**Elastic plan (current code intent):**  
`FIRST=3d` → `EARLY=4d` → `MID=4d/5d` → `LATE=4d` → `LAST=3d`

- **Deterministic**: seeded by `intentId`, restarts do not change the plan.
- 5d is inserted only to match total days exactly.

---

## Heartbeat (the “protocol engine”)

Chat is passive (only runs when a user sends a message). Settlement must run even when nobody chats.

So `server/app.js` runs a heartbeat loop:

- every `STREAMER_HEARTBEAT_MS` → `streamer.tick({ store, probeOnce })`
- `tick()` drives a **state machine**:
  - open slice → probe in window → (if due) payout once → advance slice

---

## Risk controls implemented (aligned to code)

### A. Probe Window
- Probe & settlement are only allowed in the **last 24h** of a slice (`settlementWindowMs()`).
- Outside the window, streamer does nothing.

### B. Idempotency (no double payout)
Per-slice idempotency key:
- `idemKey = slice:<intentId>:<sliceIndex>`

Idempotency is enforced in two places:
1) **Trace-level**: streamer checks existing trace types for the same `sliceIndex` before re-running.
2) **Treasury-level**: `treasury.pay()` maintains an **on-disk idempotency cache** (JSONL) so restart cannot double-send.

Result: **each slice can pay at most once**.

### C. Cost spike mitigation: Delay‑merge (non‑consecutive)
In the settlement window, streamer estimates fee pressure:
- `estFee = probeFeeNow + gasFeeNow`
- `baseline = firstProbeFeeUSDC + anchorFeeUSDC`
- `spikeThreshold = baseline * 1.3`

Rules (current streamer intent):
- Only some slices are allowed to delay‑merge (deterministic rule).
- Delay‑merge requires not already in debt + not in cooldown + `estFee > spikeThreshold`.
- If delay‑merge triggers: skip this slice probe+payout, roll into carry, set debt, and force-exec next slice.

### D. Probe fee safety cap
- The x402 probe price is capped: `probeFeeCap = firstProbeFeeUSDC * 1.3`.
- If quoted price exceeds cap: record a spike trace and **pause settlement** for dispute/manual resolution.

### E. Dispute pause (protective; no money movement)
When proof is not acceptable (`INCONCLUSIVE`, spike rejected, or guard fails), streamer enters:
- `intent.status = PAUSED_DISPUTE`
- trace: `PAUSE_SETTLEMENT` (with reason + proof fields)

No payout happens while paused.

---

## Fees accounting (buyer-funded narrative)

**Narrative:**
- Probe + gas costs are **paid by the protocol treasury wallet** (MVP practicality),
- but **accounted against the buyer’s locked total**, reducing what can later be paid/refunded.

Recommended accounting fields:
- `feeSpentUSDC` — total probe+gas actually spent by treasury for this intent
- `releasedUSDC` — total amount released to seller
- `refundedUSDC` — total amount refunded to buyer (Scheme A receipt in MVP)

Then refundable remaining ≈ `totalRentUSDC - releasedUSDC - feeSpentUSDC - refundedUSDC`.

---

## Refund scheme A (used in this hackathon build)

**Scheme A (MVP): internal ledger receipt (no onchain refund tx)**

- When a contract is **REVOKED** (manual refund) or dispute times out with no seller evidence:
  - record a refund trace (e.g. `REFUND_REMAINING`) with a `receiptId`
  - update intent with `refund.status=EXECUTED`, `refundedUSDC += amount`

Why: hackathon speed + avoid reverse-transfer complexity.

---

## Real vs demo payments (Treasury)

`server/modules/treasury.js` supports:

- **DEMO** mode: returns a mock `txHash` for fast UI wiring.
- **CIRCLE** mode: executes real Circle W3S transactions and polls `/transactions/{id}` until it obtains an onchain `txHash` + explorer URL.

To convince judges “this is real”:
- In **CIRCLE mode**, the trace metadata should include a real `txHash` + explorer URL.
- In **DEMO mode**, it will be clearly marked as mock in metadata.

---

## APIs used in this repo (current)

### Chat endpoint (product entry)
- `POST /api/chat`  
  Body: `{ message, intentId? }`  
  Creates or updates an intent, returns `{ reply, bundle }`.

> In the demo script, steps 1/2/3/4/6 can be triggered purely via Chat messages.

### Demo endpoints (no LLM; for debugging)
- `POST /api/demo/create_intent`  
  Body: `{ sku, region, budget, durationDays, sellerAddress?, totalRentUSDC? }`
- `POST /api/demo/activate`  
  Body: `{ intentId, sellerAddress?, reason? }`
- `POST /api/demo/bundle`  
  Body: `{ intentId }`
- `GET /api/demo/intents?status=ACTIVE|DRAFT|PAUSED_DISPUTE|REVOKED`

### Evidence endpoints (multi‑modal dispute proof)
- `POST /api/evidence/submit`  
  Body supports: `{ intentId, kind?, mime?, filename?, dataBase64?, text?, url?, note?, actor?, analyze?, markCounterEvidenceOk? }`  
  Returns `{ evidence, analysis?, bundle }`
- `GET /api/evidence/list?intentId=...`
- Evidence files are served at: `GET /evidence/<filename>` (static)

### Dispute endpoints (manual control; README-aligned)
- `POST /api/dispute/open`  
  Body: `{ intentId, reason?, windowMs? }`  
  → sets `PAUSED_DISPUTE`, records `PAUSE_SETTLEMENT`, sets `sellerEvidenceUntilMs`
- `POST /api/dispute/counter_evidence`  
  Body: `{ intentId, ok, note? }`  
  → sets `sellerCounterEvidenceOk` (+ trace)
- `POST /api/dispute/counter_evidence_ok` *(compat shortcut)*  
  Body: `{ intentId, note? }`  
  → sets counter evidence OK = true
- `POST /api/dispute/resume`  
  Body: `{ intentId }`  
  → resumes to ACTIVE
- `POST /api/dispute/close`  
  Body: `{ intentId, action: "RESUME" | "REFUND" | "AUTO", reason?, note? }`  
  - `RESUME` → ACTIVE  
  - `REFUND` → executes Scheme A refund receipt  
  - `AUTO` → RESUME if seller OK, else REFUND

---

## Traces (canonical / judge-friendly)

Core events you should rely on:

- Discovery: `DISCOVERY_CANDIDATES`, `DECISION_PICK`, `DISCOVERY`
- Activation: `POE_VERIFIED`, `INTENT_ACTIVATED`
- Slice: `SLICE_OPEN`, `PROBE_RESULT`, `SLICE_PAYOUT` *(names may vary by build, but the pattern is “open → probe → payout”)*  
- Dispute: `PAUSE_SETTLEMENT`, `EVIDENCE_SUBMITTED`, `EVIDENCE_AI_ANALYSIS` *(optional)*
- Stop/refund: `REFUND_REMAINING`, `STOPPED_BY_REVOKE`

Probe result canonical field:
- `PROBE_RESULT.meta.statusText ∈ { ACTIVE, REVOKED, INCONCLUSIVE }`

---

## Demo mode (fast-forward time)

Example `.env` (tune to your machine / rate limits):

```bash
DEMO_MODE=1
DEMO_FAST_START=1
DEMO_DAY_MS=5000
DEMO_HOUR_MS=200
STREAMER_HEARTBEAT_MS=200

# x402 demo pricing (probe fee)
X402_DEMO_MODE=1
X402_DEMO_PRICE=0.02

# contract days for demo endpoints
DEFAULT_CONTRACT_DAYS=90
```

Notes:
- `DEMO_FAST_START=1` backdates `startAtMs` so you enter settlement windows quickly.
- If you hit rate limits, increase `STREAMER_HEARTBEAT_MS` (e.g. 1000–2000ms).

---

## Repository layout (high-level)

```
frontend/                       # React UI (Joy chat + Dashboard)
server/
  app.js                        # API entry + heartbeat loop
  agent/joy.js                  # Gemini agent
  routes/
    setup.js                    # entity secret generate/register + recovery
    setup-sandbox.js            # demo-safe setup stub
  modules/
    trace-store.js              # intents + append-only trace log (JSONL persistence)
    streamer.js                 # slice scheduler + settlement state machine
    treasury.js                 # Circle payouts + safety caps + idempotency cache
    x402-client.js              # 402 → pay → retry (optional in demo)
  vendor/
    verifier-gateway.js         # mock verifier gateway for demos
```

---

## What is real vs mock (transparent)

**Real today**
- JSONL persistence for intents/traces (append-only)
- Restart-safe idempotency for payouts (treasury idempotency cache)
- Circle W3S transaction flow + txHash polling (when enabled)

**Mock / replaceable in MVP**
- Marketplace listings & sellers
- Verifier gateway behavior (demo stubs)
- Onchain vault/bond enforcement (roadmap)

---

## License
MIT (see `LICENSE`)
