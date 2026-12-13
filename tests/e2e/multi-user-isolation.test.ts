import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Conversation,
  IntakeDraft,
  InventoryItem,
  InviteCode,
  MealLog,
  PendingAction,
  ReceiptStorageStats,
  ReminderSettingsView,
  ShoppingListItem,
  UserAccount,
  UserProfile,
} from "@agent-meal/protocol";
import { createFakePiStreamFn } from "@agent-meal/adapters";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  FakeWebhookSender,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
  TEST_SECRETS_MASTER_KEY,
} from "@agent-meal/fakes";
import { createServerApp } from "@agent-meal/server";
import { extractCookiePair } from "./helpers/auth-client.js";
import { parseSseEvents } from "./helpers/sse.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe("E2E-MULTI-USER-ISOLATION & E2E-SINGLE-DB-TENANT-ISOLATION", () => {
  it("E2E-MULTI-USER-ISOLATION: isolates allergens, inventory, receipt drafts, and conversations across users on unified agentmeal.db and flat receipts/", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-iso-"));
    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      clock: new FakeClock("2026-12-06T10:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // 1. Bootstrap admin & create 2-use invite
    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin_iso",
        password: "AdminPassword123!",
      }),
    });
    expect(bootRes.status).toBe(201);
    const adminCookie = extractCookiePair(bootRes);

    const invRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: adminCookie,
      },
      body: JSON.stringify({ maxUses: 2, note: "isolation test" }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: InviteCode };

    // 2. Register user A and user B
    const regA = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alice_user",
        password: "AlicePassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regA.status).toBe(201);
    const cookieA = extractCookiePair(regA);

    const regB = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "bob_user",
        password: "BobPassword123!",
        inviteCode: invite.code,
      }),
    });
    expect(regB.status).toBe(201);
    const cookieB = extractCookiePair(regB);

    // 3. User A writes allergens, inventory, receipt draft, and conversation
    await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ allergens: ["花生", "虾"] }),
    });

    const form = new FormData();
    const copy = new Uint8Array(SAMPLE_JPEG_BYTES.byteLength);
    copy.set(SAMPLE_JPEG_BYTES);
    form.append("file", new File([copy], "receipt.jpg", { type: "image/jpeg" }));
    const draftResA = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      headers: { cookie: cookieA },
      body: form,
    });
    expect(draftResA.status).toBe(201);
    const { draft: draftA } = (await draftResA.json()) as {
      draft: IntakeDraft;
    };

    await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        name: "爱丽丝的有机西红柿",
        quantity: 3,
        unit: "个",
        location: "fridge",
      }),
    });

    const convResA = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ title: "Alice 私密晚餐" }),
    });
    const { conversation: convA } = (await convResA.json()) as {
      conversation: Conversation;
    };

    // 4. User B MUST see zero inventory, empty allergens, and 404 on A's draft/conversation
    const invB = (await (
      await ctx.app.request("/api/v1/inventory", {
        headers: { cookie: cookieB },
      })
    ).json()) as { items: InventoryItem[] };
    expect(invB.items).toHaveLength(0);

    const profB = (await (
      await ctx.app.request("/api/v1/profile", {
        headers: { cookie: cookieB },
      })
    ).json()) as { profile: UserProfile };
    expect(profB.profile.allergens).toEqual([]);

    const crossDraft = await ctx.app.request(
      `/api/v1/intake-drafts/${draftA.id}`,
      { headers: { cookie: cookieB } },
    );
    expect(crossDraft.status).toBe(404);

    const crossConv = await ctx.app.request(
      `/api/v1/conversations/${convA.id}`,
      { headers: { cookie: cookieB } },
    );
    expect(crossConv.status).toBe(404);

    // 5. Verify unified single SQLite DB + flat receipts/ layout (no users/ or control.db)
    expect(fs.existsSync(path.join(dataDir, "agentmeal.db"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "control.db"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "users"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(dataDir, "receipts", "2026-12", `${draftA.receiptImageId}.jpg`),
      ),
    ).toBe(true);
  });

  it("E2E-SINGLE-DB-TENANT-ISOLATION: blocks cross-tenant HTTP access across all 15 tenant tables and enforces SQLite composite FKs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-15t-"));
    const { streamFn } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_meal_1",
            name: "meal_log_propose_record",
            arguments: {
              mealDate: "2026-12-06",
              mealSlot: "dinner",
              title: "番茄滑蛋",
              usedItems: [],
            },
          },
        ],
      },
      { text: "已为您生成番茄滑蛋确认卡。" },
      { text: "第二轮普通对话，用于触发摘要压缩。" },
    ]);

    const ctx = createServerApp({
      dataDir,
      secretsMasterKey: TEST_SECRETS_MASTER_KEY,
      visionProvider: new FakeVisionIntakeProvider(),
      webhookSender: new FakeWebhookSender(),
      piStreamFn: streamFn,
      compactionConfig: {
        triggerMessageCount: 3,
        triggerTokenThreshold: 1,
        keepRecentMessages: 1,
      },
      clock: new FakeClock("2026-12-06T10:00:00.000Z"),
      ids: new SequentialIdGenerator(),
    });
    cleanups.push(() => {
      ctx.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Bootstrap admin, configure shared provider, register Alice & Bob
    const bootRes = await ctx.app.request("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "admin_15t",
        password: "AdminPassword123!",
      }),
    });
    const adminCookie = extractCookiePair(bootRes);

    await ctx.app.request("/api/v1/admin/settings/shared-provider", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({
        provider: "deepseek",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: "sk-shared-15table-test-key",
      }),
    });

    const invRes = await ctx.app.request("/api/v1/admin/invites", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ maxUses: 2 }),
    });
    const { invite } = (await invRes.json()) as { invite: InviteCode };

    const regA = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "tenant_alice",
        password: "AlicePassword123!",
        inviteCode: invite.code,
      }),
    });
    const cookieA = extractCookiePair(regA);
    const { user: userA } = (await regA.json()) as { user: UserAccount };

    const regB = await ctx.app.request("/api/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "tenant_bob",
        password: "BobPassword123!",
        inviteCode: invite.code,
      }),
    });
    const cookieB = extractCookiePair(regB);
    const { user: userB } = (await regB.json()) as { user: UserAccount };

    // Populate ALL 15 tenant tables for Alice via public HTTP endpoints
    // 1) receipt_images, intake_drafts, intake_draft_images, intake_draft_items
    const multiForm = new FormData();
    multiForm.append(
      "files",
      new File(
        [Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x01, 0xff, 0xd9])],
        "a1.jpg",
        { type: "image/jpeg" },
      ),
    );
    multiForm.append(
      "files",
      new File(
        [Uint8Array.from([...SAMPLE_JPEG_BYTES, 0x02, 0xff, 0xd9])],
        "a2.jpg",
        { type: "image/jpeg" },
      ),
    );
    const draftResA = await ctx.app.request("/api/v1/intake-drafts/from-image", {
      method: "POST",
      headers: { cookie: cookieA },
      body: multiForm,
    });
    expect(draftResA.status).toBe(201);
    const { draft: draftA } = (await draftResA.json()) as { draft: IntakeDraft };

    // 2) inventory_items
    const invCreateA = await ctx.app.request("/api/v1/inventory", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        name: "Alice 专属牛排",
        quantity: 2,
        unit: "块",
        location: "freezer",
      }),
    });
    const { item: invItemA } = (await invCreateA.json()) as {
      item: InventoryItem;
    };

    // 3) user_profiles
    await ctx.app.request("/api/v1/profile", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ allergens: ["海鲜"] }),
    });

    // 4) meal_logs
    const mealResA = await ctx.app.request("/api/v1/meal-logs", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        mealDate: "2026-12-06",
        mealSlot: "lunch",
        title: "Alice 香煎牛排",
        usedItems: [],
      }),
    });
    const { log: mealLogA } = (await mealResA.json()) as { log: MealLog };

    // 5) conversations, working_contexts, messages, pending_actions, context_summaries, audit_events
    const convResA = await ctx.app.request("/api/v1/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ title: "Alice 私密会话" }),
    });
    const { conversation: convA } = (await convResA.json()) as {
      conversation: Conversation;
    };

    await ctx.app.request(`/api/v1/conversations/${convA.id}/working-context`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ addCravings: ["高蛋白"] }),
    });

    const sse1 = await ctx.app.request(
      `/api/v1/conversations/${convA.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA },
        body: JSON.stringify({ content: "帮我记录番茄滑蛋" }),
      },
    );
    expect(sse1.status).toBe(200);
    const sse1Events = parseSseEvents(await sse1.text());
    const done1 = sse1Events.find((e) => e.type === "done") as
      | { pendingActions: PendingAction[] }
      | undefined;
    expect(done1?.pendingActions).toHaveLength(1);
    const pendingActionA = done1!.pendingActions[0]!;

    // Second message triggers ContextCompactor -> writes context_summaries row
    const sse2 = await ctx.app.request(
      `/api/v1/conversations/${convA.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA },
        body: JSON.stringify({ content: "好的，谢谢" }),
      },
    );
    expect(sse2.status).toBe(200);
    await sse2.text();

    // 6) shopping_list_items
    const shopResA = await ctx.app.request("/api/v1/shopping-list", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({ name: "黑胡椒", quantity: 1, unit: "瓶" }),
    });
    const { item: shopItemA } = (await shopResA.json()) as {
      item: ShoppingListItem;
    };

    // 7) reminder_settings
    const remResA = await ctx.app.request("/api/v1/settings/reminders", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: cookieA },
      body: JSON.stringify({
        enabled: true,
        channel: "feishu",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        webhookUrl: "https://hooks.example.com/alice",
      }),
    });
    expect(remResA.status).toBe(200);

    // Verify all 15 tenant tables actually contain Alice's rows in the single DB
    const tenantTables = [
      "receipt_images",
      "intake_drafts",
      "intake_draft_images",
      "intake_draft_items",
      "inventory_items",
      "user_profiles",
      "meal_logs",
      "conversations",
      "messages",
      "working_contexts",
      "context_summaries",
      "pending_actions",
      "shopping_list_items",
      "reminder_settings",
      "audit_events",
    ] as const;
    for (const table of tenantTables) {
      const row = ctx.sqlite.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE user_id = ?`)
        .get(userA.id) as { cnt: number };
      expect(row.cnt, `expected row in ${table} for Alice`).toBeGreaterThan(0);
    }

    // Bob attempts cross-tenant HTTP READ / WRITE / DELETE using Alice's exact IDs -> ALL 404
    const crossRequests: Array<[string, RequestInit]> = [
      [`/api/v1/intake-drafts/${draftA.id}`, { method: "GET" }],
      [
        `/api/v1/intake-drafts/${draftA.id}/confirm`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ items: [] }),
        },
      ],
      [
        `/api/v1/inventory/${invItemA.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "被篡改" }),
        },
      ],
      [`/api/v1/inventory/${invItemA.id}`, { method: "DELETE" }],
      [`/api/v1/meal-logs/${mealLogA.id}`, { method: "DELETE" }],
      [`/api/v1/conversations/${convA.id}`, { method: "GET" }],
      [
        `/api/v1/conversations/${convA.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "被篡改" }),
        },
      ],
      [`/api/v1/conversations/${convA.id}`, { method: "DELETE" }],
      [
        `/api/v1/conversations/${convA.id}/working-context`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ addCravings: ["被篡改"] }),
        },
      ],
      [
        `/api/v1/conversations/${convA.id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "跨租户注入" }),
        },
      ],
      [
        `/api/v1/pending-actions/${pendingActionA.id}/decision`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: "approve" }),
        },
      ],
      [
        `/api/v1/shopping-list/${shopItemA.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "purchased" }),
        },
      ],
      [`/api/v1/shopping-list/${shopItemA.id}`, { method: "DELETE" }],
    ];

    for (const [url, init] of crossRequests) {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookieB);
      const res = await ctx.app.request(url, { ...init, headers });
      expect(res.status, `cross-tenant ${init.method} ${url}`).toBe(404);
    }

    // Bob's list/settings endpoints see ZERO of Alice's data
    expect(
      ((await (await ctx.app.request("/api/v1/inventory", { headers: { cookie: cookieB } })).json()) as { items: InventoryItem[] }).items,
    ).toHaveLength(0);
    expect(
      ((await (await ctx.app.request("/api/v1/meal-logs", { headers: { cookie: cookieB } })).json()) as { logs: MealLog[] }).logs,
    ).toHaveLength(0);
    expect(
      ((await (await ctx.app.request("/api/v1/conversations", { headers: { cookie: cookieB } })).json()) as { conversations: Conversation[] }).conversations,
    ).toHaveLength(0);
    expect(
      ((await (await ctx.app.request("/api/v1/shopping-list", { headers: { cookie: cookieB } })).json()) as { items: ShoppingListItem[] }).items,
    ).toHaveLength(0);
    expect(
      ((await (await ctx.app.request("/api/v1/privacy/receipts", { headers: { cookie: cookieB } })).json()) as { stats: ReceiptStorageStats }).stats.unpurgedCount,
    ).toBe(0);
    expect(
      ((await (await ctx.app.request("/api/v1/settings/reminders", { headers: { cookie: cookieB } })).json()) as { settings: ReminderSettingsView }).settings.enabled,
    ).toBe(false);

    // Alice's data remains 100% untouched after Bob's cross-tenant attempts
    const aliceInvAfter = (await (
      await ctx.app.request("/api/v1/inventory", { headers: { cookie: cookieA } })
    ).json()) as { items: InventoryItem[] };
    expect(aliceInvAfter.items).toHaveLength(1);
    expect(aliceInvAfter.items[0]?.name).toBe("Alice 专属牛排");

    // Database-level composite FK rejects cross-tenant child insertion
    expect(() =>
      ctx.sqlite.db
        .prepare(
          `INSERT INTO messages (id, user_id, conversation_id, role, content, created_at)
           VALUES ('msg_cross_evil', ?, ?, 'user', 'hijack', '2026-12-06T12:00:00.000Z')`,
        )
        .run(userB.id, convA.id),
    ).toThrow(/FOREIGN KEY/i);

    // Confirm no legacy users/ directory or control.db was created
    expect(fs.existsSync(path.join(dataDir, "users"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "control.db"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "agentmeal.db"))).toBe(true);
  });
});
