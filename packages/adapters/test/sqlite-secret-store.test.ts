import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppError } from "@agent-meal/core";
import {
  buildSecretAad,
  reencryptAllSecretsWithCurrentMasterKey,
  SecretEnvelopeCipher,
  SecretMemoryCache,
  SqliteControlRepository,
  SqliteDatabase,
  SqliteSystemSecretStore,
  SqliteUserWebhookSecretStore,
} from "../src/index.js";

const KEY_V1 =
  "1111111111111111111111111111111111111111111111111111111111111111";
const KEY_V2 =
  "2222222222222222222222222222222222222222222222222222222222222222";
const USER_A = "usr_aaaaaaaaaaaaaaaa";
const USER_B = "usr_bbbbbbbbbbbbbbbb";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createDbWithUsers() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-sec-"));
  const dbPath = path.join(dir, "agentmeal.db");
  const sqlite = new SqliteDatabase(dbPath);
  const control = new SqliteControlRepository(sqlite);
  for (const [id, username] of [
    [USER_A, "alice"],
    [USER_B, "bob"],
  ] as const) {
    control.createUser({
      id,
      username,
      passwordHash: "scrypt$00000000000000000000000000000000$00",
      role: "user",
      status: "active",
      dailyChatQuota: 30,
      dailyVisionQuota: 10,
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    });
  }
  cleanups.push(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, sqlite };
}

describe("Encrypted SQLite secret tables & master key rotation (ADR 0022)", () => {
  it("fails closed on write without master key and rejects malformed keys", () => {
    const { sqlite } = createDbWithUsers();

    expect(
      () => new SecretEnvelopeCipher({ masterKey: "not-a-valid-key" }),
    ).toThrow(AppError);

    const noKeyCipher = new SecretEnvelopeCipher({
      masterKey: null,
      previousMasterKeys: null,
    });
    const sysStore = new SqliteSystemSecretStore(sqlite, noKeyCipher, {
      allowEnvFallback: false,
    });
    const userStore = new SqliteUserWebhookSecretStore(
      sqlite,
      USER_A,
      noKeyCipher,
    );

    expect(() =>
      sysStore.saveProviderSettings({
        provider: "deepseek",
        baseUrl: null,
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-must-never-write-plaintext",
        visionProvider: null,
        visionBaseUrl: null,
        visionApiKey: null,
        updatedAt: "2026-12-13T00:00:00.000Z",
      }),
    ).toThrow(/AGENTMEAL_SECRETS_MASTER_KEY/);

    expect(() =>
      userStore.saveWebhookSecrets({
        webhookUrl: "https://hooks.example.com/secret-hook",
        authSecret: "bearer-secret",
        updatedAt: "2026-12-13T00:00:00.000Z",
      }),
    ).toThrow(/AGENTMEAL_SECRETS_MASTER_KEY/);

    expect(
      (
        sqlite.db
          .prepare("SELECT COUNT(*) AS cnt FROM system_secrets")
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        sqlite.db
          .prepare("SELECT COUNT(*) AS cnt FROM user_secrets")
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
  });

  it("encrypts system_secrets and user_secrets with AAD binding, blocks cross-user copy/tampering, and rotates keys seamlessly", () => {
    const { dbPath, sqlite } = createDbWithUsers();

    const cipherV1 = new SecretEnvelopeCipher({
      masterKey: KEY_V1,
      previousMasterKeys: null,
    });
    const userCache = new SecretMemoryCache<{
      webhookUrl: string | null;
      authSecret: string | null;
      signingSecret?: string | null;
      updatedAt: string | null;
    } | null>();
    const sysStoreV1 = new SqliteSystemSecretStore(sqlite, cipherV1, {
      allowEnvFallback: false,
    });
    const userStoreA = new SqliteUserWebhookSecretStore(
      sqlite,
      USER_A,
      cipherV1,
      userCache,
    );

    const sharedKey = "sk-deepseek-encrypted-shared-999888";
    const webhookUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/secret-a";
    const authSecret = "wh-auth-secret-777";
    const signingSecret = "feishu-signing-secret-666";

    sysStoreV1.saveProviderSettings({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: sharedKey,
      visionProvider: null,
      visionBaseUrl: null,
      visionApiKey: null,
      updatedAt: "2026-12-13T01:00:00.000Z",
    });
    userStoreA.saveWebhookSecrets({
      webhookUrl,
      authSecret,
      signingSecret,
      updatedAt: "2026-12-13T01:00:00.000Z",
    });

    // Roundtrip reads work
    expect(sysStoreV1.getProviderSettings()?.apiKey).toBe(sharedKey);
    expect(userStoreA.getWebhookSecrets()?.webhookUrl).toBe(webhookUrl);
    expect(userStoreA.getWebhookSecrets()?.authSecret).toBe(authSecret);
    expect(userStoreA.getWebhookSecrets()?.signingSecret).toBe(signingSecret);

    // Zero plaintext in raw SQLite bytes
    sqlite.db.exec("PRAGMA wal_checkpoint(FULL);");
    const rawDb = fs.readFileSync(dbPath);
    expect(rawDb.includes(Buffer.from(sharedKey))).toBe(false);
    expect(rawDb.includes(Buffer.from(webhookUrl))).toBe(false);
    expect(rawDb.includes(Buffer.from(authSecret))).toBe(false);
    expect(rawDb.includes(Buffer.from(signingSecret))).toBe(false);

    // Cross-user ciphertext copy attack: copy Alice's user_secrets envelope to Bob -> AAD verification MUST reject!
    const aliceRow = sqlite.db
      .prepare("SELECT * FROM user_secrets WHERE user_id = ?")
      .get(USER_A) as {
      key_id: string;
      format: string;
      iv: string;
      tag: string;
      ciphertext: string;
      updated_at: string;
    };
    sqlite.db
      .prepare(
        `INSERT INTO user_secrets (user_id, key_id, format, iv, tag, ciphertext, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        USER_B,
        aliceRow.key_id,
        aliceRow.format,
        aliceRow.iv,
        aliceRow.tag,
        aliceRow.ciphertext,
        aliceRow.updated_at,
      );

    const userStoreB = new SqliteUserWebhookSecretStore(
      sqlite,
      USER_B,
      cipherV1,
    );
    expect(() => userStoreB.getWebhookSecrets()).toThrow(AppError);

    // Clean up tampered Bob row before rotation test
    sqlite.db.prepare("DELETE FROM user_secrets WHERE user_id = ?").run(USER_B);

    // Ciphertext tampering detection directly on SecretEnvelopeCipher
    const env = cipherV1.encrypt(
      "secret",
      buildSecretAad("system_secrets", "default"),
    );
    const badTag = Buffer.from(env.tag, "base64");
    badTag[0] = (badTag[0]! ^ 0xff) & 0xff;
    expect(() =>
      cipherV1.decrypt(
        { ...env, tag: badTag.toString("base64") },
        buildSecretAad("system_secrets", "default"),
      ),
    ).toThrow(AppError);

    // Key rotation: V2 current + V1 previous -> readable -> reencrypt -> V2 only still readable!
    const cipherV2WithPrev = new SecretEnvelopeCipher({
      masterKey: KEY_V2,
      previousMasterKeys: [KEY_V1],
    });
    const sysStoreV2Prev = new SqliteSystemSecretStore(
      sqlite,
      cipherV2WithPrev,
      { allowEnvFallback: false },
    );
    expect(sysStoreV2Prev.getProviderSettings()?.apiKey).toBe(sharedKey);

    const rotated = reencryptAllSecretsWithCurrentMasterKey(
      sqlite,
      cipherV2WithPrev,
    );
    expect(rotated.systemRotated).toBe(1);
    expect(rotated.userRotated).toBe(1);
    expect(rotated.totalRotated).toBe(2);

    // Second rotation is idempotent (0 rows left to rotate)
    const rotatedAgain = reencryptAllSecretsWithCurrentMasterKey(
      sqlite,
      cipherV2WithPrev,
    );
    expect(rotatedAgain.totalRotated).toBe(0);

    // Drop V1 completely -> V2 alone decrypts both tables cleanly
    const cipherV2Only = new SecretEnvelopeCipher({
      masterKey: KEY_V2,
      previousMasterKeys: null,
    });
    const sysStoreV2Only = new SqliteSystemSecretStore(sqlite, cipherV2Only, {
      allowEnvFallback: false,
    });
    const userStoreAV2Only = new SqliteUserWebhookSecretStore(
      sqlite,
      USER_A,
      cipherV2Only,
    );
    expect(sysStoreV2Only.getProviderSettings()?.apiKey).toBe(sharedKey);
    expect(userStoreAV2Only.getWebhookSecrets()?.webhookUrl).toBe(webhookUrl);
    expect(userStoreAV2Only.getWebhookSecrets()?.authSecret).toBe(authSecret);
    expect(userStoreAV2Only.getWebhookSecrets()?.signingSecret).toBe(
      signingSecret,
    );

    // Clearing webhookUrl, authSecret, and signingSecret deletes the user_secrets row cleanly
    userStoreAV2Only.saveWebhookSecrets({
      webhookUrl: null,
      authSecret: null,
      signingSecret: null,
      updatedAt: "2026-12-13T00:05:00.000Z",
    });
    expect(userStoreAV2Only.getWebhookSecrets()).toBeNull();
    expect(
      (
        sqlite.db
          .prepare("SELECT COUNT(*) AS cnt FROM user_secrets WHERE user_id = ?")
          .get(USER_A) as { cnt: number }
      ).cnt,
    ).toBe(0);

    // Re-save and verify deleting user cascades user_secrets automatically
    userStoreAV2Only.saveWebhookSecrets({
      webhookUrl,
      authSecret,
      updatedAt: "2026-12-13T00:06:00.000Z",
    });
    sqlite.db.prepare("DELETE FROM users WHERE id = ?").run(USER_A);
    expect(
      (
        sqlite.db
          .prepare("SELECT COUNT(*) AS cnt FROM user_secrets WHERE user_id = ?")
          .get(USER_A) as { cnt: number }
      ).cnt,
    ).toBe(0);
  });
});
