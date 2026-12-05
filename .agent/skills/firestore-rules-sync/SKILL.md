---
name: firestore-rules-sync
description: Validates alignment between TypeScript Firestore data models/queries and firestore.rules to ensure zero unauthorized client access and strict multi-tenant isolation.
---

# Firestore Security Rules & Schema Sync Skill

Use this skill whenever Firestore collections, document paths, or data access layers are created or updated.

## Verification Steps

1. **Inventory Collections in Code:**
   Scan `src/` for all `.collection(...)` and `.doc(...)` references and map their exact paths:
   - `users/{userId}` (profile & phone mapping)
   - `users/{userId}/config/{docId}` (user tool toggles: gmail, calendar, tasks, familyShared)
   - `users/{userId}/secrets/{docId}` (KMS-encrypted OAuth tokens)
   - `users/{userId}/sessions/{sessionId}` (conversation context & TikTak/Assistant routing state)
   - `families/{familyId}` (family metadata & member UID list)
   - `family_shared/{familyId}/lists/{listId}` (shared shopping/household lists)
   - `family_shared/{familyId}/events/{eventId}` (shared family calendar items)

2. **Enforce Zero-Trust `firestore.rules`:**
   Inspect `firestore.rules` and enforce the following baseline:
   - **Default Deny:** `match /{document=**} { allow read, write: if false; }` must exist at the root.
   - **Secrets Lockdown:** `users/{userId}/secrets/{docId}` MUST have `allow read, write: if false;` (accessible exclusively via Firebase Admin SDK on the backend, never from client SDKs).
   - **User Config Access:** `users/{userId}/config/{docId}` allows client read/write ONLY if `request.auth != null && request.auth.uid == userId`.
   - **Family Shared Access:** `family_shared/{familyId}/{subcollection}/{docId}` allows access ONLY if `request.auth != null && request.auth.uid in get(/databases/$(database)/documents/families/$(familyId)).data.members`.

3. **Check Composite Indexes:**
   Verify that any compound `.where()` + `.orderBy()` queries in TypeScript are declared in `firestore.indexes.json` to prevent runtime deployment failures.