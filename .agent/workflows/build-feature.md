---
description: End-to-end feature development workflow — from PRD & Privacy review to implementation, security testing, and deployment.
---

# Build Feature Workflow

Execute this sequential pipeline whenever building a new capability or feature for the Family AI Assistant.

---

## Phase 1: Product Requirements Document (PRD) & Threat Modeling
**Active Persona:** `Product Owner` (`.agent/agents/product-owner.md`)

1. Draft a concise **PRD** in `docs/prds/<feature-name>.md` containing:
   - **Problem & Goal:** What user or family need does this solve?
   - **User Flows:** Step-by-step interaction via WhatsApp (including TikTak dual-user prefix routing if relevant) and/or `mytiktak.com/assistant` settings UI.
   - **Data & Permissions Scope:**
     - Does it use MVP read-only Google scopes (`gmail.readonly`, `calendar.readonly`, `tasks.readonly`)?
     - Does it touch private `users/{userId}` data or `family_shared/{familyId}`?
     - Which user toggle in `users/{userId}/config` controls this capability?
   - **Acceptance Criteria:** Testable functional requirements.
   - **Abuse & Privacy Cases:** Explicit threat scenarios (e.g., cross-family-member data leakage, Prompt Injection via email/calendar content) and required mitigations.

2. **CHECKPOINT — STOP FOR APPROVAL:**
   Present the PRD summary to the user and **wait for explicit approval** before writing any application code.

---

## Phase 2: Architecture & Implementation
**Active Personas:**
- `Backend & Security Architect` (`.agent/agents/backend-security.md`)
- `Frontend & Auth Flow Engineer` (`.agent/agents/frontend-web.md`) — *if web settings/OAuth UI changes are needed*

1. **Database & Rules First:**
   - Update TypeScript interfaces and Firestore schemas (`users`, `families`, `family_shared`, `sessions`).
   - Update `firestore.rules` and `firestore.indexes.json` in lockstep.
   - Run the **`firestore-rules-sync`** skill to verify alignment.

2. **Backend / AI Tool Implementation:**
   - Implement input validation with `zod`.
   - Enforce Cloud KMS encryption for any token handling.
   - Wrap all external Google data (Gmail/Calendar/Tasks) in `<external_untrusted_data>` XML tags.
   - Bind AI tools dynamically based on `users/{userId}/config`.

3. **Frontend / Web Portal Implementation (if applicable):**
   - Implement UI changes under `mytiktak.com/assistant` (Hebrew-RTL, mobile-first).
   - Enforce `HttpOnly` session cookies and CSRF protection.

---

## Phase 3: Security & QA Verification
**Active Persona:** `QA & AppSec Engineer` (`.agent/agents/qa-appsec.md`)

1. Write automated tests covering:
   - Happy-path functional acceptance criteria from the PRD.
   - Tenant isolation / IDOR negative tests (User A attempting to access User B's data).
   - Prompt Injection resilience tests with untrusted external payloads.
   - User config toggle enforcement (disabled tool is unbound).
2. Run the **`security-audit`** skill across all created and modified files and fix any findings immediately.

---

## Phase 4: Build & Deploy
1. **CHECKPOINT — ASK BEFORE DEPLOYING:**
   Summarize the implemented changes, test results, and security audit status. Ask the user if they are ready to deploy.
2. Upon confirmation, invoke the **`compile-and-deploy`** skill to lint, build, test against emulators, verify the GCP project ID is NOT TikTak, and deploy.