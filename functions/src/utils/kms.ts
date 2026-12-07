import {KeyManagementServiceClient} from "@google-cloud/kms";

const DEFAULT_KMS_KEY_NAME =
  "projects/familyai-assistant/locations/me-west1/" +
  "keyRings/family-assistant-keyring/cryptoKeys/oauth-token-key";

export interface KmsClientLike {
  encrypt(request: {
    name: string;
    plaintext: Uint8Array;
    additionalAuthenticatedData?: Uint8Array;
  }): Promise<[{ciphertext?: Uint8Array | string | null}, unknown, unknown]>;
  decrypt(request: {
    name: string;
    ciphertext: Uint8Array;
    additionalAuthenticatedData?: Uint8Array;
  }): Promise<[{plaintext?: Uint8Array | string | null}, unknown, unknown]>;
}

let cachedClient: KeyManagementServiceClient | null = null;

/**
 * Returns a singleton Cloud KMS client.
 * @return {KeyManagementServiceClient} KMS client instance.
 */
function getDefaultKmsClient(): KeyManagementServiceClient {
  if (!cachedClient) {
    cachedClient = new KeyManagementServiceClient();
  }
  return cachedClient;
}

/**
 * Returns the configured Cloud KMS CryptoKey resource name.
 * @return {string} KMS key resource path.
 */
export function getKmsKeyName(): string {
  return (
    process.env.KMS_OAUTH_KEY_NAME ||
    process.env.KMS_KEY_RESOURCE ||
    DEFAULT_KMS_KEY_NAME
  );
}

/**
 * Directly encrypts an OAuth token using Cloud KMS with userId bound as
 * Additional Authenticated Data (AAD) to prevent ciphertext swapping.
 *
 * @param {string} plaintext Plaintext OAuth refresh token.
 * @param {string} userId Owner userId bound as AAD.
 * @param {KmsClientLike} client Optional KMS client for testing.
 * @param {string} keyName Optional KMS key resource path.
 * @return {Promise<string>} Base64-encoded ciphertext.
 */
export async function encryptToken(
  plaintext: string,
  userId: string,
  client: KmsClientLike = getDefaultKmsClient(),
  keyName: string = getKmsKeyName()
): Promise<string> {
  if (!plaintext || !userId) {
    throw new Error("encryptToken requires non-empty plaintext and userId");
  }

  const [result] = await client.encrypt({
    name: keyName,
    plaintext: Buffer.from(plaintext, "utf8"),
    additionalAuthenticatedData: Buffer.from(userId, "utf8"),
  });

  if (!result.ciphertext) {
    throw new Error("KMS encrypt returned empty ciphertext");
  }

  return Buffer.from(result.ciphertext).toString("base64");
}

/**
 * Decrypts a Base64-encoded Cloud KMS ciphertext using userId as AAD.
 *
 * @param {string} ciphertextBase64 Base64-encoded KMS ciphertext.
 * @param {string} userId Owner userId bound as AAD.
 * @param {KmsClientLike} client Optional KMS client for testing.
 * @param {string} keyName Optional KMS key resource path.
 * @return {Promise<string>} Decrypted plaintext token.
 */
export async function decryptToken(
  ciphertextBase64: string,
  userId: string,
  client: KmsClientLike = getDefaultKmsClient(),
  keyName: string = getKmsKeyName()
): Promise<string> {
  if (!ciphertextBase64 || !userId) {
    throw new Error("decryptToken requires non-empty ciphertext and userId");
  }

  const [result] = await client.decrypt({
    name: keyName,
    ciphertext: Buffer.from(ciphertextBase64, "base64"),
    additionalAuthenticatedData: Buffer.from(userId, "utf8"),
  });

  if (!result.plaintext) {
    throw new Error("KMS decrypt returned empty plaintext");
  }

  return Buffer.from(result.plaintext).toString("utf8");
}
