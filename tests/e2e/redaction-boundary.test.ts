import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  FakeWebhookSender,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
  TEST_SECRETS_MASTER_KEY_V2,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { createAuthenticatedServer } from "./helpers/auth-client.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rotateScriptPath = path.resolve(
  currentDir,
  "../../scripts/rotate-master-key.mjs",
);

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-REDACTION-BOUNDARY", () => {
  it("never leaks plaintext API keys in HTTP responses, SQLite audit_events, or server logs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-redact-"));
    const secretKey = "sk-deepseek-supersecret-99887766";
    const capturedLogs: string[] = [];

    const vision = new FakeVisionIntakeProvider(() => {
      throw new Error(`Provider failed using Bearer ${secretKey} and ${secretKey}`);
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      visionProvider: vision,
      clock: new FakeClock("2026-12-06T08:00:00.000Z"),
      ids: new SequentialIdGenerator(),
      logSink: {
        write: (entry) => capturedLogs.push(JSON.stringify(entry)),
      },
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const putRes = await ctx.request("/api/v1/admin/settings/shared-provider", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: secretKey,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(secretKey);
    expect(putText).toContain("sk-***7766");

    const getRes = await ctx.request("/api/v1/admin/settings/shared-provider");
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain(secretKey);
    expect(getText).toContain("sk-***7766");

    // User-facing /settings/provider must expose neither plaintext nor masked admin key
    const userGetRes = await ctx.request("/api/v1/settings/provider");
    expect(userGetRes.status).toBe(200);
    const userGetText = await userGetRes.text();
    expect(userGetText).not.toContain(secretKey);
    expect(userGetText).not.toContain("7766");

    // Trigger an error whose message contains the secret key
    const form = new FormData();
    const copy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    copy.set(SAMPLE_JPEG_BYTES);
    form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
    const failRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form,
    });
    expect(failRes.status).toBe(502);
    const failText = await failRes.text();
    expect(failText).not.toContain(secretKey);

    // Check audit_events rows in SQLite
    const auditEvents = ctx.auditRepo.listRecent(50);
    const auditSerialized = JSON.stringify(auditEvents);
    expect(auditSerialized).not.toContain(secretKey);

    // Check raw SQLite database file does not contain plaintext key
    const rawDbText = fs.readFileSync(ctx.ctx.sqlite.dbPath).toString("latin1");
    expect(rawDbText).not.toContain(secretKey);

    // Check captured logs do not contain plaintext key
    expect(capturedLogs.join("\n")).not.toContain(secretKey);
  });
});

describe("E2E-ENCRYPTED-SECRETS-AND-ROTATION", () => {
  it("fails closed without master key, encrypts secrets into SQLite with AAD binding, and rotates master key losslessly via CLI", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-rotate-"));
    cleanups.push(() => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    const sharedApiKey = "sk-deepseek-shared-rotation-776655";
    const webhookUrl = "https://hooks.example.com/agentmeal/secret-path-4433";
    const webhookAuth = "whsec_rotation_secret_112233";

    // Phase 1: Missing master key -> Fail-closed on both shared provider & user webhook writes
    {
      const noKeyServer = await createAuthenticatedServer({
        dataDir: dir,
        secretsMasterKey: null,
        webhookSender: new FakeWebhookSender(),
        clock: new FakeClock("2026-12-13T08:00:00.000Z"),
        ids: new SequentialIdGenerator(),
      });
      try {
        expect(noKeyServer.ctx.hasSecretsMasterKey).toBe(false);

        const failAdminRes = await noKeyServer.request(
          "/api/v1/admin/settings/shared-provider",
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              provider: "deepseek",
              chatModel: "deepseek-chat",
              visionModel: "deepseek-flash",
              apiKey: sharedApiKey,
            }),
          },
        );
        expect(failAdminRes.status).toBe(500);

        const failReminderRes = await noKeyServer.request(
          "/api/v1/settings/reminders",
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              enabled: true,
              channel: "generic_json",
              withinDays: 3,
              remindHour: 18,
              timezone: "Asia/Shanghai",
              webhookUrl,
              authSecret: webhookAuth,
            }),
          },
        );
        expect(failReminderRes.status).toBe(500);

        // Atomic rollback verification: zero rows in system_secrets, user_secrets, AND reminder_settings
        const sysCount = noKeyServer.ctx.sqlite
          .prepareCached("SELECT COUNT(*) AS c FROM system_secrets")
          .get() as { c: number };
        const usrCount = noKeyServer.ctx.sqlite
          .prepareCached("SELECT COUNT(*) AS c FROM user_secrets")
          .get() as { c: number };
        const remCount = noKeyServer.ctx.sqlite
          .prepareCached("SELECT COUNT(*) AS c FROM reminder_settings")
          .get() as { c: number };
        expect(sysCount.c).toBe(0);
        expect(usrCount.c).toBe(0);
        expect(remCount.c).toBe(0);
      } finally {
        noKeyServer.close();
      }
    }

    // Phase 2: Reopen with KEY_V1 -> save shared key + user webhook -> verify encrypted storage & zero secrets.json
    let adminUserId = "";
    let aliceUserId = "";
    {
      const v1Ctx = createServerApp({
        dataDir: dir,
        secretsMasterKey: TEST_SECRETS_MASTER_KEY,
        webhookSender: new FakeWebhookSender(),
        clock: new FakeClock("2026-12-13T08:05:00.000Z"),
      });
      try {
        await v1Ctx.ready;
        const adminLogin = await v1Ctx.authService.login({
          username: "test_admin",
          password: "AdminTestPassword123!",
        });
        adminUserId = adminLogin.user.id;
        const adminHeaders = {
          authorization: `Bearer ${adminLogin.sessionToken}`,
          "content-type": "application/json",
        };

        const saveSharedRes = await v1Ctx.app.request(
          "/api/v1/admin/settings/shared-provider",
          {
            method: "PUT",
            headers: adminHeaders,
            body: JSON.stringify({
              provider: "deepseek",
              chatModel: "deepseek-chat",
              visionModel: "deepseek-flash",
              apiKey: sharedApiKey,
            }),
          },
        );
        expect(saveSharedRes.status).toBe(200);

        // Create second user alice & save her webhook
        const invite = v1Ctx.adminService.createInvite(adminLogin.user, {
          maxUses: 1,
        });
        const aliceReg = await v1Ctx.authService.registerWithInvite({
          username: "alice_rot",
          password: "AlicePassword123!",
          inviteCode: invite.code,
        });
        aliceUserId = aliceReg.user.id;

        const saveRemRes = await v1Ctx.app.request("/api/v1/settings/reminders", {
          method: "PUT",
          headers: {
            authorization: `Bearer ${aliceReg.sessionToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            enabled: true,
            channel: "generic_json",
            withinDays: 3,
            remindHour: 18,
            timezone: "Asia/Shanghai",
            webhookUrl,
            authSecret: webhookAuth,
          }),
        });
        expect(saveRemRes.status).toBe(200);

        // Zero filesystem secret files created
        expect(fs.existsSync(path.join(dir, "secrets.json"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "secrets"))).toBe(false);

        // Zero plaintext bytes in agentmeal.db
        const rawDb = fs
          .readFileSync(path.join(dir, "agentmeal.db"))
          .toString("latin1");
        expect(rawDb).not.toContain(sharedApiKey);
        expect(rawDb).not.toContain(webhookUrl);
        expect(rawDb).not.toContain(webhookAuth);
      } finally {
        v1Ctx.close();
      }
    }

    // Phase 3: Cross-user AAD tampering attack fails decryption
    {
      const rawSqlite = new DatabaseSync(path.join(dir, "agentmeal.db"));
      try {
        const aliceRow = rawSqlite
          .prepare("SELECT * FROM user_secrets WHERE user_id = ?")
          .get(aliceUserId) as {
          key_id: string;
          format: string;
          iv: string;
          tag: string;
          ciphertext: string;
          updated_at: string;
        };
        rawSqlite
          .prepare(
            `INSERT INTO user_secrets (user_id, key_id, format, iv, tag, ciphertext, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            adminUserId,
            aliceRow.key_id,
            aliceRow.format,
            aliceRow.iv,
            aliceRow.tag,
            aliceRow.ciphertext,
            aliceRow.updated_at,
          );
      } finally {
        rawSqlite.close();
      }

      const checkAadCtx = createServerApp({
        dataDir: dir,
        secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      });
      try {
        await expect(
          checkAadCtx.tenantScope.withReminderService(adminUserId, (svc) =>
            svc.getSettingsView(),
          ),
        ).rejects.toThrow(/无法解密密钥记录/);
      } finally {
        // Remove tampered row before running rotation CLI
        checkAadCtx.sqlite
          .prepareCached("DELETE FROM user_secrets WHERE user_id = ?")
          .run(adminUserId);
        checkAadCtx.close();
      }
    }

    // Phase 4: Run CLI rotation script (V1 -> V2) and verify idempotency
    const rotateOut1 = execFileSync(
      process.execPath,
      [rotateScriptPath, "--data-dir", dir],
      {
        env: {
          ...process.env,
          AGENTMEAL_SECRETS_MASTER_KEY: TEST_SECRETS_MASTER_KEY_V2,
          AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS: TEST_SECRETS_MASTER_KEY,
        },
        encoding: "utf8",
      },
    );
    const parsed1 = JSON.parse(rotateOut1) as {
      ok: boolean;
      rotatedSystem: number;
      rotatedUsers: number;
    };
    expect(parsed1.ok).toBe(true);
    expect(parsed1.rotatedSystem).toBe(1);
    expect(parsed1.rotatedUsers).toBe(1);

    // Second run is a no-op
    const rotateOut2 = execFileSync(
      process.execPath,
      [rotateScriptPath, "--data-dir", dir],
      {
        env: {
          ...process.env,
          AGENTMEAL_SECRETS_MASTER_KEY: TEST_SECRETS_MASTER_KEY_V2,
          AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS: TEST_SECRETS_MASTER_KEY,
        },
        encoding: "utf8",
      },
    );
    const parsed2 = JSON.parse(rotateOut2) as {
      rotatedSystem: number;
      rotatedUsers: number;
      skippedSystem: number;
      skippedUsers: number;
    };
    expect(parsed2.rotatedSystem).toBe(0);
    expect(parsed2.rotatedUsers).toBe(0);
    expect(parsed2.skippedSystem).toBe(1);
    expect(parsed2.skippedUsers).toBe(1);

    // Phase 5: Drop KEY_V1 completely and boot with ONLY KEY_V2 -> both shared key & webhook work!
    const v2Sender = new FakeWebhookSender();
    const v2Ctx = createServerApp({
      dataDir: dir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY_V2,
      previousSecretsMasterKeys: null,
      webhookSender: v2Sender,
    });
    try {
      await v2Ctx.ready;
      const adminLogin = await v2Ctx.authService.login({
        username: "test_admin",
        password: "AdminTestPassword123!",
      });
      const sharedRes = await v2Ctx.app.request(
        "/api/v1/admin/settings/shared-provider",
        {
          headers: { authorization: `Bearer ${adminLogin.sessionToken}` },
        },
      );
      expect(sharedRes.status).toBe(200);
      const sharedBody = (await sharedRes.json()) as {
        settings: { apiKeyConfigured: boolean; apiKeyMasked: string | null };
      };
      expect(sharedBody.settings.apiKeyConfigured).toBe(true);
      expect(sharedBody.settings.apiKeyMasked).toBe("sk-***6655");

      const aliceLogin = await v2Ctx.authService.login({
        username: "alice_rot",
        password: "AlicePassword123!",
      });
      const testRemRes = await v2Ctx.app.request(
        "/api/v1/settings/reminders/test",
        {
          method: "POST",
          headers: { authorization: `Bearer ${aliceLogin.sessionToken}` },
        },
      );
      expect(testRemRes.status).toBe(200);
      expect(v2Sender.sentRequests).toHaveLength(1);
      expect(v2Sender.sentRequests[0]?.url).toBe(webhookUrl);
      expect(v2Sender.sentRequests[0]?.authSecret).toBe(webhookAuth);
    } finally {
      v2Ctx.close();
    }
  });
});
