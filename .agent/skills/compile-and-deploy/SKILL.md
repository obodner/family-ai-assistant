---
name: compile-and-deploy
description: Builds, type-checks, runs security/unit tests against Firebase Emulators, and safely deploys Cloud Functions, Firestore Rules, and Web Portal assets to GCP.
---

# Compilation, Verification & GCP Deployment Skill

Execute this pipeline whenever the user asks to build, test, compile, or deploy the Family AI Assistant.

## Step 1: Static Analysis & TypeScript Compilation
1. Run dependency audit and TypeScript compiler in strict mode:
   ```bash
   npm run lint && npm run build && npm test
   firebase use
   firebase deploy --only firestore:rules,firestore:indexes
   firebase deploy --only functions,hosting:assistant