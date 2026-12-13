import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ContextSummary,
  Conversation,
  IntakeDraft,
  UserModelStatusView,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";
import { createAuthenticatedServer } from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("P1 Quality & Ops Governance E2E (ADR 0011-0013)", () => {
  it("E2E-LLM-CONTEXT-SUMMARIZER: uses PiContextSummarizer without charging extra quota and degrades cleanly on failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-sum-"));
    const { streamFn: chatStreamFn } = createFakePiStreamFn((_, idx) => ({
      text: `第 ${idx + 1} 轮主对话回复。`,
    }));

    let summarizerCalls = 0;
    const { streamFn: summarizerStreamFn } = createFakePiStreamFn(() => {
      summarizerCalls += 1;
      if (summarizerCalls === 1) {
        return {
          text: JSON.stringify({
            confirmedDecisions: ["优先消耗西红柿做清淡晚餐"],
            rejectedOptions: ["油炸类菜品"],
            mentionedFacts: ["两人用餐且限15分钟"],
            openQuestions: ["主食配米饭还是面条"],
          }),
        };
      }
      // Second compaction simulates LLM timeout -> should degrade cleanly
      return { hang: true };
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: chatStreamFn,
      summarizerStreamFn,
      summarizerTimeoutMs: 50,
      compactionConfig: {
        triggerMessageCount: 4,
        keepRecentMessages: 2,
      },
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "LLM摘要测试" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    // 2 turns = 4 messages -> triggers 1st compaction via PiContextSummarizer (source=llm)
    for (let i = 1; i <= 2; i += 1) {
      const res = await ctx.request(
        `/api/v1/conversations/${conversation.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: `第 ${i} 轮：今晚两人吃清淡点` }),
        },
      );
      expect(res.status).toBe(200);
      const events = parseSseEvents(await res.text());
      expect(events.some((e) => e.type === "done")).toBe(true);
    }

    const detail1 = (await (
      await ctx.request(`/api/v1/conversations/${conversation.id}`)
    ).json()) as { latestSummary: ContextSummary | null };
    expect(detail1.latestSummary?.confirmedDecisions).toEqual([
      "优先消耗西红柿做清淡晚餐",
    ]);
    expect(detail1.latestSummary?.rejectedOptions).toEqual(["油炸类菜品"]);

    // Verify audit recorded source=llm
    const audits1 = ctx.auditRepo.listRecent(20);
    const llmCompactAudit = audits1.find(
      (a) => a.eventType === "context_compaction.succeeded",
    );
    expect(llmCompactAudit?.payload).toMatchObject({ source: "llm" });

    // Compaction did NOT consume any extra chat quota (2 chat turns => 2 used)
    const settingsRes = await ctx.request("/api/v1/settings/provider");
    const { settings } = (await settingsRes.json()) as {
      settings: UserModelStatusView;
    };
    expect(settings.quota?.dailyChatUsed).toBe(2);

    // 1 more turn (uncovered reaches 4 again) -> triggers 2nd compaction whose LLM times out -> degrades cleanly to deterministic_fallback
    const res3 = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "第 3 轮：明天换个汤面" }),
      },
    );
    expect(res3.status).toBe(200);
    const events3 = parseSseEvents(await res3.text());
    expect(events3.some((e) => e.type === "done")).toBe(true);

    const audits2 = ctx.auditRepo.listRecent(10);
    const fallbackAudit = audits2.find(
      (a) =>
        a.eventType === "context_compaction.succeeded" &&
        a.payload.source === "deterministic_fallback",
    );
    expect(fallbackAudit).toBeDefined();
    expect(summarizerCalls).toBe(2);
  });

  it("E2E-ALLERGEN-TEXT-DISAMBIGUATION: avoids false warning on safe avoidance replies while blocking risky text and tool proposals", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-disamb-"));

    const { streamFn } = createFakePiStreamFn([
      // Turn 1: explicit safe avoidance reply mentioning allergen
      {
        text: "考虑到您对花生过敏，已为您避开花生油，改用橄榄油清炒时蔬。",
      },
      // Turn 2: risky recommendation mentioning allergen positively
      {
        text: "今晚推荐宫保鸡丁，最后撒上花生米炒香即可。",
      },
    ]);

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      piStreamFn: streamFn,
      clock: new FakeClock("2026-12-07T04:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await ctx.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allergens: ["花生"] }),
    });

    const convRes = await ctx.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "过敏语境消歧" }),
    });
    const { conversation } = (await convRes.json()) as {
      conversation: Conversation;
    };

    // Turn 1: Safe avoidance mention -> no warning appended, no allergen.text_warning audit
    const safeRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "帮我推荐一道安全晚餐" }),
      },
    );
    const safeEvents = parseSseEvents(await safeRes.text());
    const safeDone = safeEvents.find((e) => e.type === "done");
    expect(safeDone?.type).toBe("done");
    if (safeDone?.type === "done") {
      expect(safeDone.content).not.toContain("[安全警告]");
    }
    expect(
      ctx.auditRepo
        .listRecent(20)
        .some((a) => a.eventType === "allergen.text_warning"),
    ).toBe(false);

    // Turn 2: Positive allergen mention -> warning appended + allergen.text_warning recorded
    const riskyRes = await ctx.request(
      `/api/v1/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "来个宫保鸡丁做法" }),
      },
    );
    const riskyEvents = parseSseEvents(await riskyRes.text());
    const riskyDone = riskyEvents.find((e) => e.type === "done");
    expect(riskyDone?.type).toBe("done");
    if (riskyDone?.type === "done") {
      expect(riskyDone.content).toContain("[安全警告]");
      expect(riskyDone.content).toContain("花生");
    }
    const textWarningAudit = ctx.auditRepo
      .listRecent(10)
      .find((a) => a.eventType === "allergen.text_warning");
    expect(textWarningAudit).toBeDefined();
    expect(textWarningAudit?.payload).toMatchObject({
      matchedClauseIndexes: [1],
    });
  });

  it("E2E-RECEIPT-RETENTION-SWEEP: automatically purges expired confirmed receipts while protecting recent, pending_review, and failed drafts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-ret-"));
    const clock = new FakeClock("2026-11-01T00:00:00.000Z");

    let failNextVision = false;
    const visionProvider = new FakeVisionIntakeProvider(async () => {
      if (failNextVision) {
        throw new Error("simulated VLM failure");
      }
      return {
        purchasedAt: "2026-11-01",
        items: [
          {
            rawText: "鲜土鸡蛋",
            name: "鸡蛋",
            category: "egg_dairy",
            quantity: 6,
            unit: "个",
            location: "fridge",
            estimatedShelfLifeDays: 14,
            confidence: 0.95,
            isFood: true,
          },
        ],
      };
    });

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      receiptRetentionDays: 30,
      visionProvider,
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const uploadReceipt = async (tag: string, bearerToken = ctx.sessionToken) => {
      const form = new FormData();
      // Make unique JPEG bytes by appending a comment byte after valid JPEG magic header
      const uniqueBytes = new Uint8Array(SAMPLE_JPEG_BYTES.length + tag.length);
      uniqueBytes.set(SAMPLE_JPEG_BYTES, 0);
      uniqueBytes.set(new TextEncoder().encode(tag), SAMPLE_JPEG_BYTES.length);
      form.set("file", new File([uniqueBytes], `${tag}.jpg`, { type: "image/jpeg" }));
      return ctx.ctx.app.request("/api/v1/intake-drafts/from-image", {
        method: "POST",
        headers: { authorization: `Bearer ${bearerToken}` },
        body: form,
      });
    };

    // Day 0: 1 old confirmed draft
    const resOldConfirmed = await uploadReceipt("old-confirmed");
    expect(resOldConfirmed.status).toBe(201);
    const { draft: oldConfirmed } = (await resOldConfirmed.json()) as {
      draft: IntakeDraft;
    };
    const confirmOld = await ctx.request(
      `/api/v1/intake-drafts/${oldConfirmed.id}/confirm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: oldConfirmed.items.map((item) => ({
            id: item.id,
            name: item.name,
            category: item.category,
            quantity: item.quantity,
            unit: item.unit,
            location: item.location,
            expiresAt: item.expiresAt,
            selected: item.selected,
          })),
        }),
      },
    );
    expect(confirmOld.status).toBe(200);

    // Day 0: 1 old pending_review draft (MUST be protected!)
    const resOldPending = await uploadReceipt("old-pending");
    expect(resOldPending.status).toBe(201);

    // Day 0: 1 old failed draft (MUST be protected by automatic retention!)
    failNextVision = true;
    const resOldFailed = await uploadReceipt("old-failed");
    expect(resOldFailed.status).toBe(502);
    failNextVision = false;

    // Day 20: re-authenticate after 7-day session TTL and upload 1 recent confirmed draft (MUST be protected since < 30 days old)
    clock.set("2026-11-21T00:00:00.000Z");
    const day20Session = await ctx.ctx.authService.login({
      username: "test_admin",
      password: "AdminTestPassword123!",
    });
    const resRecentConfirmed = await uploadReceipt(
      "recent-confirmed",
      day20Session.sessionToken,
    );
    expect(resRecentConfirmed.status).toBe(201);
    const { draft: recentConfirmed } = (await resRecentConfirmed.json()) as {
      draft: IntakeDraft;
    };
    await ctx.ctx.app.request(
      `/api/v1/intake-drafts/${recentConfirmed.id}/confirm`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${day20Session.sessionToken}`,
        },
        body: JSON.stringify({
          items: recentConfirmed.items.map((item) => ({
            id: item.id,
            name: item.name,
            category: item.category,
            quantity: item.quantity,
            unit: item.unit,
            location: item.location,
            expiresAt: item.expiresAt,
            selected: item.selected,
          })),
        }),
      },
    );

    // Advance to Day 35 (2026-12-06): only old-confirmed (>30d) should be purged
    clock.set("2026-12-06T00:00:00.000Z");
    const sweep = await ctx.ctx.runMaintenanceSweep();
    expect(sweep.purgedReceipts).toBe(1);

    const day35Session = await ctx.ctx.authService.login({
      username: "test_admin",
      password: "AdminTestPassword123!",
    });
    const statsRes = await ctx.ctx.app.request("/api/v1/privacy/receipts", {
      headers: { authorization: `Bearer ${day35Session.sessionToken}` },
    });
    const { stats } = (await statsRes.json()) as {
      stats: { purgedCount: number; unpurgedCount: number };
    };
    expect(stats.purgedCount).toBe(1);
    expect(stats.unpurgedCount).toBe(3);

    const purgeAudit = await ctx.ctx.tenantScope.withTenant(
      ctx.user.id,
      (tenant) =>
        tenant.auditRepo
          .listRecent(10)
          .find((a) => a.eventType === "receipt_images.purged"),
    );
    expect(purgeAudit?.actor).toBe("system");
  });

  it("E2E-ORPHAN-RECEIPT-AND-STORAGE-QUOTA: enforces per-user receipt quota, rolls back partial multi-image failures, cleans >24h orphans + empty month dirs, expires pending_actions, and prunes old audits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-e2e-orphan-"));
    const clock = new FakeClock("2026-12-13T10:00:00.000Z");

    const ctx = await createAuthenticatedServer({
      dataDir: dir,
      maxUserReceiptBytes: 50, // tightly bounded for deterministic quota test
      auditRetentionDays: 30,
      visionProvider: new FakeVisionIntakeProvider(),
      clock,
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Partial multi-image failure (2nd file invalid) rolls back 1st image completely
    const badForm = new FormData();
    const validImg = new Uint8Array(SAMPLE_JPEG_BYTES);
    const badImg = new Uint8Array([0x00, 0x01, 0x02, 0x03]); // invalid magic bytes
    badForm.append("files", new File([validImg], "p1.jpg", { type: "image/jpeg" }));
    badForm.append("files", new File([badImg], "p2.jpg", { type: "image/jpeg" }));
    const badRes = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: badForm,
    });
    expect(badRes.status).toBe(415);

    const afterRollbackCount = ctx.ctx.sqlite
      .prepareCached("SELECT COUNT(*) AS c FROM receipt_images WHERE user_id = ?")
      .get(ctx.user.id) as { c: number };
    expect(afterRollbackCount.c).toBe(0);
    const filesOnDiskAfterRollback = await ctx.ctx.tenantScope
      .getImageStore()
      .listStoredImages();
    expect(filesOnDiskAfterRollback).toHaveLength(0);

    // 2. Per-user receipt storage quota: upload 30-byte JPEG -> succeeds; second 30-byte JPEG -> 413 PAYLOAD_TOO_LARGE
    const makeUniqueJpeg = (tag: string) => {
      const tagBytes = new TextEncoder().encode(tag);
      const out = new Uint8Array(SAMPLE_JPEG_BYTES.length + tagBytes.length);
      out.set(SAMPLE_JPEG_BYTES, 0);
      out.set(tagBytes, SAMPLE_JPEG_BYTES.length);
      return out;
    };

    const form1 = new FormData();
    form1.append(
      "file",
      new File([makeUniqueJpeg("quota-one-1234567")], "q1.jpg", {
        type: "image/jpeg",
      }),
    );
    const up1 = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form1,
    });
    expect(up1.status).toBe(201);
    const { draft: draft1 } = (await up1.json()) as { draft: IntakeDraft };

    const form2 = new FormData();
    form2.append(
      "file",
      new File([makeUniqueJpeg("quota-two-1234567")], "q2.jpg", {
        type: "image/jpeg",
      }),
    );
    const up2 = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form2,
    });
    expect(up2.status).toBe(413);
    const err2 = (await up2.json()) as { error: { code: string } };
    expect(err2.error.code).toBe("PAYLOAD_TOO_LARGE");

    // Confirm draft1 and purge -> frees quota -> second upload now succeeds!
    const confirmRes = await ctx.request(`/api/v1/intake-drafts/${draft1.id}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: draft1.items.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          location: item.location,
          expiresAt: item.expiresAt,
          selected: item.isFood,
        })),
      }),
    });
    expect(confirmRes.status).toBe(200);
    const purgeRes = await ctx.request("/api/v1/privacy/receipts/purge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(purgeRes.status).toBe(200);

    const form3 = new FormData();
    form3.append(
      "file",
      new File([makeUniqueJpeg("quota-three-12345")], "q3.jpg", {
        type: "image/jpeg",
      }),
    );
    const up3 = await ctx.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      body: form3,
    });
    expect(up3.status).toBe(201);

    // 3. Orphan cleanup (>24h DB orphan + >24h disk orphan cleaned & empty month dir removed; <24h orphan protected)
    const oldMonthDir = path.join(dir, "receipts", "2026-10");
    fs.mkdirSync(oldMonthDir, { recursive: true });
    const oldDbOrphanPath = path.join(oldMonthDir, "img_db_orphan_old.jpg");
    fs.writeFileSync(oldDbOrphanPath, SAMPLE_JPEG_BYTES);
    const oldDiskOrphanPath = path.join(oldMonthDir, "img_disk_orphan_old.jpg");
    fs.writeFileSync(oldDiskOrphanPath, SAMPLE_JPEG_BYTES);
    const oldMtime = new Date("2026-12-10T00:00:00.000Z");
    fs.utimesSync(oldDiskOrphanPath, oldMtime, oldMtime);

    const freshMonthDir = path.join(dir, "receipts", "2026-12");
    fs.mkdirSync(freshMonthDir, { recursive: true });
    const freshDbOrphanPath = path.join(freshMonthDir, "img_db_orphan_fresh.jpg");
    fs.writeFileSync(freshDbOrphanPath, SAMPLE_JPEG_BYTES);

    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO receipt_images (id, user_id, sha256, source_type, mime_type, size_bytes, relative_path, created_at, purged_at)
         VALUES (?, ?, ?, 'receipt_photo', 'image/jpeg', ?, ?, ?, NULL)`,
      )
      .run(
        "img_db_orphan_old",
        ctx.user.id,
        "1".repeat(64),
        SAMPLE_JPEG_BYTES.byteLength,
        "2026-10/img_db_orphan_old.jpg",
        "2026-12-10T00:00:00.000Z",
      );
    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO receipt_images (id, user_id, sha256, source_type, mime_type, size_bytes, relative_path, created_at, purged_at)
         VALUES (?, ?, ?, 'receipt_photo', 'image/jpeg', ?, ?, ?, NULL)`,
      )
      .run(
        "img_db_orphan_fresh",
        ctx.user.id,
        "2".repeat(64),
        SAMPLE_JPEG_BYTES.byteLength,
        "2026-12/img_db_orphan_fresh.jpg",
        "2026-12-13T05:00:00.000Z",
      );

    // 4. Seed expired pending_action + old audit_events + old admin_audit_events + old quota_usage_daily
    const { conversation: conv } = ctx.tenant.conversationService.createConversation({
      title: "清理测试",
    });
    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO pending_actions (id, user_id, conversation_id, action_type, status, title, payload_json, result_json, created_at, expires_at, decided_at)
         VALUES ('pa_stale', ?, ?, 'inventory_add', 'pending', 'stale', '{}', NULL, '2026-12-10T00:00:00.000Z', '2026-12-11T00:00:00.000Z', NULL)`,
      )
      .run(ctx.user.id, conv.id);
    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO audit_events (id, user_id, event_type, actor, entity_type, entity_id, payload_json, created_at)
         VALUES ('aud_ancient', ?, 'test.old', 'system', 'Test', NULL, '{}', '2026-10-01T00:00:00.000Z')`,
      )
      .run(ctx.user.id);
    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO admin_audit_events (id, event_type, actor, entity_type, entity_id, payload_json, created_at)
         VALUES ('aaud_ancient', 'admin.old', 'user', 'Test', NULL, '{}', '2026-10-01T00:00:00.000Z')`,
      )
      .run();
    ctx.ctx.sqlite
      .prepareCached(
        `INSERT INTO quota_usage_daily (user_id, usage_date, chat_count, vision_count)
         VALUES (?, '2026-10-01', 5, 2)`,
      )
      .run(ctx.user.id);

    const sweep = await ctx.ctx.runMaintenanceSweep();
    expect(sweep.purgedOrphanReceipts).toBe(2);
    expect(sweep.expiredPendingActions).toBe(1);
    expect(sweep.prunedAuditEvents).toBeGreaterThanOrEqual(1);
    expect(sweep.prunedAdminAudits).toBeGreaterThanOrEqual(1);
    expect(sweep.prunedQuotaRows).toBe(1);

    // >24h orphans & empty 2026-10 dir removed; <24h orphan strictly protected!
    expect(fs.existsSync(oldDbOrphanPath)).toBe(false);
    expect(fs.existsSync(oldDiskOrphanPath)).toBe(false);
    expect(fs.existsSync(oldMonthDir)).toBe(false);
    expect(fs.existsSync(freshDbOrphanPath)).toBe(true);

    const stalePa = ctx.ctx.sqlite
      .prepareCached("SELECT status, decided_at FROM pending_actions WHERE id = 'pa_stale'")
      .get() as { status: string; decided_at: string | null };
    expect(stalePa.status).toBe("expired");
    expect(stalePa.decided_at).toBe("2026-12-13T10:00:00.000Z");
  });
});
