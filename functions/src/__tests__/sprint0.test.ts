import * as fs from "fs";
import * as path from "path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {doc, getDoc, setDoc} from "firebase/firestore";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  it,
} from "vitest";

describe("Sprint 0: firestore.rules IDOR & secrets lockdown", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rulesPath = path.resolve(__dirname, "../../../firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "familyai-assistant-test",
      firestore: {
        rules,
        host: "127.0.0.1",
        port: 8080,
      },
    });
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "users/userA"), {
        phoneE164: "+972501111111",
        displayName: "User A",
        familyId: "fam1",
        role: "admin",
      });
      await setDoc(doc(adminDb, "users/userA/secrets/google_oauth"), {
        encryptedRefreshToken: "kms-ciphertext",
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      });
      await setDoc(doc(adminDb, "users/userB/config/preferences"), {
        gmailEnabled: true,
        calendarEnabled: false,
        tasksEnabled: false,
        familySharedEnabled: false,
      });
      await setDoc(doc(adminDb, "families/fam1"), {
        name: "Family One",
        memberIds: ["userA"],
      });
      await setDoc(doc(adminDb, "family_shared/fam1/lists/shopping"), {
        title: "Shopping",
        items: [],
      });
    });
  });

  it("denies unauthenticated access to all collections", async () => {
    const unauthDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthDb, "users/userA")));
    await assertFails(
      getDoc(doc(unauthDb, "users/userA/secrets/google_oauth"))
    );
    await assertFails(
      getDoc(doc(unauthDb, "family_shared/fam1/lists/shopping"))
    );
  });

  it("blocks users from reading/writing users/{userId}/secrets",
    async () => {
      const userADb = testEnv.authenticatedContext("userA").firestore();
      await assertFails(
        getDoc(doc(userADb, "users/userA/secrets/google_oauth"))
      );
      await assertFails(
        setDoc(doc(userADb, "users/userA/secrets/google_oauth"), {
          encryptedRefreshToken: "tampered",
        })
      );
    });

  it("enforces IDOR tenant isolation on users/{userId}/config", async () => {
    const userADb = testEnv.authenticatedContext("userA").firestore();
    await assertSucceeds(
      setDoc(doc(userADb, "users/userA/config/preferences"), {
        gmailEnabled: true,
        calendarEnabled: true,
        tasksEnabled: false,
        familySharedEnabled: false,
      })
    );
    await assertFails(
      getDoc(doc(userADb, "users/userB/config/preferences"))
    );
    await assertFails(
      setDoc(doc(userADb, "users/userB/config/preferences"), {
        gmailEnabled: false,
      })
    );
  });

  it("enforces family membership ACL on family_shared/{familyId}", async () => {
    const userADb = testEnv.authenticatedContext("userA").firestore();
    const outsiderDb = testEnv.authenticatedContext("userC").firestore();

    await assertSucceeds(
      getDoc(doc(userADb, "family_shared/fam1/lists/shopping"))
    );
    await assertFails(
      getDoc(doc(outsiderDb, "family_shared/fam1/lists/shopping"))
    );
    await assertFails(
      setDoc(doc(outsiderDb, "family_shared/fam1/lists/shopping"), {
        title: "Hacked",
        items: [],
      })
    );
  });
});
