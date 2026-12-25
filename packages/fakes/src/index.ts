import type {
  AuditEvent,
  ContextSummary,
  Conversation,
  IntakeDraft,
  InventoryItem,
  ListConversationsQuery,
  ListInventoryQuery,
  ListShoppingListQuery,
  MealLog,
  Message,
  PendingAction,
  PendingActionStatus,
  ReceiptImage,
  ReceiptSourceType,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderSettings,
  ShoppingListItem,
  UserProfile,
  WorkingContext,
} from "@agent-meal/protocol";
import {
  AppError,
  maskWebhookUrl,
  validateWebhookUrlSyntax,
  type AuditRepository,
  type Clock,
  type ConversationRepository,
  type IdGenerator,
  type ImageStore,
  type IntakeDraftRepository,
  type InventoryRepository,
  type MealLogRepository,
  type PendingActionRepository,
  type ProfileRepository,
  type ReminderDeliveryOutcomePatch,
  type ReminderSettingsRepository,
  type ReminderWebhookGateway,
  type SavedImageInfo,
  type SecretStore,
  type ShoppingListRepository,
  type StoredProviderSettings,
  type StoredWebhookSecrets,
  type TransactionManager,
  type VisionIntakeProvider,
  type WebhookCredentialsPatch,
  type WebhookCredentialsSummary,
  type WebhookDispatchRequest,
  type WebhookDispatchResult,
  type WebhookExpiringItemSummary,
  type WebhookSecretStore,
  type WebhookSender,
} from "@agent-meal/core";

export class FakeClock implements Clock {
  private current: Date;

  constructor(initialIso = "2026-12-06T08:00:00.000Z") {
    this.current = new Date(initialIso);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }

  set(iso: string): void {
    this.current = new Date(iso);
  }
}

export class SequentialIdGenerator implements IdGenerator {
  private seq = 0;

  nextId(prefix = "id"): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, "0")}`;
  }
}

export class InMemoryDatabase implements TransactionManager {
  readonly inventory = new Map<string, InventoryItem>();
  readonly receiptImages = new Map<string, ReceiptImage>();
  readonly intakeDrafts = new Map<string, IntakeDraft>();
  profile: UserProfile | null = null;
  readonly mealLogs = new Map<string, MealLog>();
  readonly conversations = new Map<string, Conversation>();
  readonly messages: Message[] = [];
  readonly workingContexts = new Map<string, WorkingContext>();
  readonly contextSummaries: ContextSummary[] = [];
  readonly pendingActions = new Map<string, PendingAction>();
  readonly shoppingList = new Map<string, ShoppingListItem>();
  reminderSettings: ReminderSettings | null = null;
  readonly auditEvents: AuditEvent[] = [];

  runInTransaction<T>(fn: () => T): T {
    const invSnap = structuredClone(this.inventory);
    const imgSnap = structuredClone(this.receiptImages);
    const draftSnap = structuredClone(this.intakeDrafts);
    const profileSnap = structuredClone(this.profile);
    const mealSnap = structuredClone(this.mealLogs);
    const convSnap = structuredClone(this.conversations);
    const msgSnap = structuredClone(this.messages);
    const wcSnap = structuredClone(this.workingContexts);
    const sumSnap = structuredClone(this.contextSummaries);
    const paSnap = structuredClone(this.pendingActions);
    const shopSnap = structuredClone(this.shoppingList);
    const remSnap = structuredClone(this.reminderSettings);
    const auditSnap = structuredClone(this.auditEvents);
    try {
      return fn();
    } catch (err) {
      this.inventory.clear();
      for (const [k, v] of invSnap) this.inventory.set(k, v);
      this.receiptImages.clear();
      for (const [k, v] of imgSnap) this.receiptImages.set(k, v);
      this.intakeDrafts.clear();
      for (const [k, v] of draftSnap) this.intakeDrafts.set(k, v);
      this.profile = profileSnap;
      this.mealLogs.clear();
      for (const [k, v] of mealSnap) this.mealLogs.set(k, v);
      this.conversations.clear();
      for (const [k, v] of convSnap) this.conversations.set(k, v);
      this.messages.length = 0;
      this.messages.push(...msgSnap);
      this.workingContexts.clear();
      for (const [k, v] of wcSnap) this.workingContexts.set(k, v);
      this.contextSummaries.length = 0;
      this.contextSummaries.push(...sumSnap);
      this.pendingActions.clear();
      for (const [k, v] of paSnap) this.pendingActions.set(k, v);
      this.shoppingList.clear();
      for (const [k, v] of shopSnap) this.shoppingList.set(k, v);
      this.reminderSettings = remSnap;
      this.auditEvents.length = 0;
      this.auditEvents.push(...auditSnap);
      throw err;
    }
  }
}

export class InMemoryInventoryRepository implements InventoryRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  create(item: InventoryItem): InventoryItem {
    const copy = structuredClone(item);
    this.db.inventory.set(copy.id, copy);
    return structuredClone(copy);
  }

  createMany(items: InventoryItem[]): InventoryItem[] {
    return items.map((item) => this.create(item));
  }

  findById(id: string): InventoryItem | null {
    const found = this.db.inventory.get(id);
    return found ? structuredClone(found) : null;
  }

  findBySourceDraftId(draftId: string): InventoryItem[] {
    return [...this.db.inventory.values()]
      .filter((item) => item.sourceDraftId === draftId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((item) => structuredClone(item));
  }

  list(query: ListInventoryQuery = {}): InventoryItem[] {
    return [...this.db.inventory.values()]
      .filter((item) => {
        if (query.query && !item.name.toLowerCase().includes(query.query.toLowerCase())) {
          return false;
        }
        if (query.category && item.category !== query.category) {
          return false;
        }
        if (query.location && item.location !== query.location) {
          return false;
        }
        if (query.status && item.status !== query.status) {
          return false;
        }
        return true;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((item) => structuredClone(item));
  }

  listExpiring(params: {
    maxExpiresAtIso: string;
    includeExpired: boolean;
    minExpiresAtIso?: string;
    limit: number;
  }): InventoryItem[] {
    return [...this.db.inventory.values()]
      .filter((item) => {
        if (item.status !== "active" && item.status !== "low") return false;
        if (!item.expiresAt) return false;
        if (item.expiresAt > params.maxExpiresAtIso) return false;
        if (
          !params.includeExpired &&
          params.minExpiresAtIso &&
          item.expiresAt < params.minExpiresAtIso
        ) {
          return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          a.expiresAt!.localeCompare(b.expiresAt!) || a.id.localeCompare(b.id),
      )
      .slice(0, params.limit)
      .map((item) => structuredClone(item));
  }

  update(item: InventoryItem): InventoryItem {
    const copy = structuredClone(item);
    this.db.inventory.set(copy.id, copy);
    return structuredClone(copy);
  }

  delete(id: string): boolean {
    return this.db.inventory.delete(id);
  }
}

export class InMemoryIntakeDraftRepository implements IntakeDraftRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  createReceiptImage(image: ReceiptImage): ReceiptImage {
    const copy = structuredClone(image);
    this.db.receiptImages.set(copy.id, copy);
    return structuredClone(copy);
  }

  findReceiptImageBySha256(sha256: string): ReceiptImage | null {
    for (const img of this.db.receiptImages.values()) {
      if (img.sha256 === sha256) {
        return structuredClone(img);
      }
    }
    return null;
  }

  private listReceiptImages(): ReceiptImage[] {
    return [...this.db.receiptImages.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((img) => structuredClone(img));
  }

  getReceiptStorageStats(): ReceiptStorageStats {
    let unpurgedCount = 0;
    let unpurgedBytes = 0;
    let purgedCount = 0;
    let purgeableCount = 0;
    let purgeableBytes = 0;

    for (const img of this.db.receiptImages.values()) {
      if (img.purgedAt !== null) {
        purgedCount += 1;
        continue;
      }
      unpurgedCount += 1;
      unpurgedBytes += img.sizeBytes;
      const latestDraft = this.findLatestDraftByReceiptImageId(img.id);
      if (latestDraft && latestDraft.status !== "pending_review") {
        purgeableCount += 1;
        purgeableBytes += img.sizeBytes;
      }
    }

    return {
      unpurgedCount,
      unpurgedBytes,
      purgedCount,
      purgeableCount,
      purgeableBytes,
    };
  }

  listPurgeableReceiptImages(params: {
    olderThanIso?: string;
    includeFailed: boolean;
    includeCancelled: boolean;
  }): ReceiptImage[] {
    const out: ReceiptImage[] = [];
    for (const img of this.listReceiptImages()) {
      if (img.purgedAt !== null) continue;
      const latestDraft = this.findLatestDraftByReceiptImageId(img.id);
      if (!latestDraft || latestDraft.status === "pending_review") continue;
      if (latestDraft.status === "failed" && !params.includeFailed) continue;
      if (latestDraft.status === "cancelled" && !params.includeCancelled) {
        continue;
      }
      if (params.olderThanIso && img.createdAt > params.olderThanIso) {
        continue;
      }
      out.push(img);
    }
    return out;
  }

  markReceiptImagePurged(id: string, purgedAt: string): ReceiptImage | null {
    const existing = this.db.receiptImages.get(id);
    if (!existing) return null;
    const updated: ReceiptImage = { ...existing, purgedAt };
    this.db.receiptImages.set(id, updated);
    return structuredClone(updated);
  }

  deleteReceiptImage(id: string): boolean {
    return this.db.receiptImages.delete(id);
  }

  listOrphanReceiptImages(olderThanIso: string): ReceiptImage[] {
    return this.listReceiptImages().filter(
      (img) =>
        img.purgedAt === null &&
        img.createdAt <= olderThanIso &&
        !this.findLatestDraftByReceiptImageId(img.id),
    );
  }

  findLatestDraftByReceiptImageId(receiptImageId: string): IntakeDraft | null {
    const matches = [...this.db.intakeDrafts.values()]
      .filter(
        (d) =>
          d.receiptImageId === receiptImageId ||
          (d.receiptImageIds?.includes(receiptImageId) ?? false),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  findReusableDraftByImageHashes(sha256List: string[]): IntakeDraft | null {
    if (sha256List.length === 0) return null;
    const candidates = [...this.db.intakeDrafts.values()]
      .reverse()
      .filter((d) => d.status === "pending_review" || d.status === "confirmed")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    for (const draft of candidates) {
      const imageIds =
        draft.receiptImageIds && draft.receiptImageIds.length > 0
          ? draft.receiptImageIds
          : [draft.receiptImageId];
      if (imageIds.length !== sha256List.length) continue;
      let matches = true;
      for (let i = 0; i < imageIds.length; i += 1) {
        const img = this.db.receiptImages.get(imageIds[i]!);
        if (!img || img.sha256 !== sha256List[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return structuredClone(draft);
      }
    }
    return null;
  }

  createDraft(draft: IntakeDraft): IntakeDraft {
    const copy = structuredClone({
      ...draft,
      receiptImageIds:
        draft.receiptImageIds && draft.receiptImageIds.length > 0
          ? Array.from(new Set(draft.receiptImageIds))
          : [draft.receiptImageId],
    });
    this.db.intakeDrafts.set(copy.id, copy);
    return structuredClone(copy);
  }

  findDraftById(id: string): IntakeDraft | null {
    const found = this.db.intakeDrafts.get(id);
    return found ? structuredClone(found) : null;
  }

  updateDraft(draft: IntakeDraft): IntakeDraft {
    const copy = structuredClone(draft);
    this.db.intakeDrafts.set(copy.id, copy);
    return structuredClone(copy);
  }
}

export class InMemoryProfileRepository implements ProfileRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  get(): UserProfile | null {
    return this.db.profile ? structuredClone(this.db.profile) : null;
  }

  save(profile: UserProfile): UserProfile {
    this.db.profile = structuredClone(profile);
    return structuredClone(this.db.profile);
  }
}

export class InMemoryAuditRepository implements AuditRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  append(event: AuditEvent): AuditEvent {
    const copy = structuredClone(event);
    this.db.auditEvents.push(copy);
    return structuredClone(copy);
  }

  listRecent(limit = 50): AuditEvent[] {
    return this.db.auditEvents
      .slice(-limit)
      .reverse()
      .map((e) => structuredClone(e));
  }
}

export class InMemoryMealLogRepository implements MealLogRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  create(log: MealLog): MealLog {
    const copy = structuredClone(log);
    this.db.mealLogs.set(copy.id, copy);
    return structuredClone(copy);
  }

  findById(id: string): MealLog | null {
    const found = this.db.mealLogs.get(id);
    return found ? structuredClone(found) : null;
  }

  listRecent(params: { sinceIso?: string; limit?: number } = {}): MealLog[] {
    const limit = params.limit ?? 20;
    return [...this.db.mealLogs.values()]
      .filter((l) => !params.sinceIso || l.mealDate >= params.sinceIso)
      .sort(
        (a, b) =>
          b.mealDate.localeCompare(a.mealDate) ||
          b.createdAt.localeCompare(a.createdAt),
      )
      .slice(0, limit)
      .map((l) => structuredClone(l));
  }

  delete(id: string): boolean {
    return this.db.mealLogs.delete(id);
  }
}

export class InMemoryConversationRepository implements ConversationRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  createConversation(conversation: Conversation): Conversation {
    const copy = structuredClone(conversation);
    this.db.conversations.set(copy.id, copy);
    return structuredClone(copy);
  }

  findConversationById(id: string): Conversation | null {
    const found = this.db.conversations.get(id);
    return found ? structuredClone(found) : null;
  }

  listConversations(query: ListConversationsQuery = {}): Conversation[] {
    const limit = query.limit ?? 50;

    return [...this.db.conversations.values()]
      .filter((c) => {
        if (query.archivedOnly) return c.archivedAt !== null;
        if (query.includeArchived) return true;
        return c.archivedAt === null;
      })
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
      )
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  updateConversation(conversation: Conversation): Conversation {
    const copy = structuredClone(conversation);
    this.db.conversations.set(copy.id, copy);
    return structuredClone(copy);
  }

  deleteConversation(id: string): boolean {
    const existed = this.db.conversations.delete(id);
    if (!existed) return false;
    this.db.workingContexts.delete(id);
    for (let i = this.db.messages.length - 1; i >= 0; i -= 1) {
      if (this.db.messages[i]?.conversationId === id) {
        this.db.messages.splice(i, 1);
      }
    }
    for (let i = this.db.contextSummaries.length - 1; i >= 0; i -= 1) {
      if (this.db.contextSummaries[i]?.conversationId === id) {
        this.db.contextSummaries.splice(i, 1);
      }
    }
    for (const [actionId, action] of this.db.pendingActions.entries()) {
      if (action.conversationId === id) {
        this.db.pendingActions.delete(actionId);
      }
    }
    return true;
  }

  appendMessage(message: Message): Message {
    const copy = structuredClone(message);
    this.db.messages.push(copy);
    return structuredClone(copy);
  }

  listMessages(conversationId: string): Message[] {
    return this.db.messages
      .filter((m) => m.conversationId === conversationId)
      .map((m) => structuredClone(m));
  }

  listMessagesAfter(
    conversationId: string,
    afterMessageId: string | null,
  ): Message[] {
    const all = this.listMessages(conversationId);
    if (!afterMessageId) return all;
    const idx = all.findIndex((m) => m.id === afterMessageId);
    return idx >= 0 ? all.slice(idx + 1) : all;
  }

  getWorkingContext(conversationId: string): WorkingContext | null {
    const found = this.db.workingContexts.get(conversationId);
    return found ? structuredClone(found) : null;
  }

  saveWorkingContext(context: WorkingContext): WorkingContext {
    const copy = structuredClone(context);
    this.db.workingContexts.set(copy.conversationId, copy);
    return structuredClone(copy);
  }

  getLatestContextSummary(conversationId: string): ContextSummary | null {
    const matches = this.db.contextSummaries.filter(
      (s) => s.conversationId === conversationId,
    );
    const latest = matches[matches.length - 1];
    return latest ? structuredClone(latest) : null;
  }

  saveContextSummary(summary: ContextSummary): ContextSummary {
    const copy = structuredClone(summary);
    this.db.contextSummaries.push(copy);
    return structuredClone(copy);
  }
}

export class InMemoryPendingActionRepository
  implements PendingActionRepository
{
  constructor(private readonly db: InMemoryDatabase) {}

  create(action: PendingAction): PendingAction {
    const copy = structuredClone(action);
    this.db.pendingActions.set(copy.id, copy);
    return structuredClone(copy);
  }

  findById(id: string): PendingAction | null {
    const found = this.db.pendingActions.get(id);
    return found ? structuredClone(found) : null;
  }

  listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): PendingAction[] {
    return [...this.db.pendingActions.values()]
      .filter(
        (a) =>
          a.conversationId === conversationId &&
          (!status || a.status === status),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((a) => structuredClone(a));
  }

  update(action: PendingAction): PendingAction {
    const copy = structuredClone(action);
    this.db.pendingActions.set(copy.id, copy);
    return structuredClone(copy);
  }
}

export class InMemoryImageStore implements ImageStore {
  readonly files = new Map<string, Uint8Array>();

  async saveImage(input: {
    id: string;
    bytes: Uint8Array;
    declaredMimeType?: string;
    createdAt: Date;
  }): Promise<SavedImageInfo> {
    if (input.bytes.byteLength === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "上传的图片文件为空。",
        statusCode: 400,
      });
    }
    const mimeType =
      input.declaredMimeType === "image/png" ||
      input.declaredMimeType === "image/webp"
        ? input.declaredMimeType
        : "image/jpeg";
    const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
    const rel = `receipts/2026-12/${input.id}.${ext}`;
    this.files.set(rel, new Uint8Array(input.bytes));
    return {
      relativePath: rel,
      mimeType,
      sizeBytes: input.bytes.byteLength,
    };
  }

  async purgeImage(relativePath: string): Promise<void> {
    this.files.delete(relativePath);
  }
}

export class InMemorySecretStore implements SecretStore {
  private settings: StoredProviderSettings | null = null;

  getProviderSettings(): StoredProviderSettings | null {
    return this.settings ? structuredClone(this.settings) : null;
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    this.settings = structuredClone(settings);
  }
}

export type FakeVisionHandler = (input: {
  bytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  images?: Array<{
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
  }>;
  sourceType: ReceiptSourceType;
}) => Promise<unknown> | unknown;

export class FakeVisionIntakeProvider implements VisionIntakeProvider {
  private handler: FakeVisionHandler;

  constructor(handler?: FakeVisionHandler) {
    this.handler =
      handler ??
      ((input) => {
        const count = input.images?.length ?? 1;
        if (count <= 1) {
          return SANITIZED_SUPERMARKET_RECEIPT_FIXTURE;
        }
        return {
          purchasedAt: SANITIZED_SUPERMARKET_RECEIPT_FIXTURE.purchasedAt,
          items: [
            ...SANITIZED_SUPERMARKET_RECEIPT_FIXTURE.items,
            ...Array.from({ length: count - 1 }, (_, idx) => ({
              rawText: `续页${idx + 2} 猪排骨 500g`,
              name: idx === 0 ? "猪排骨" : `续页食材${idx + 2}`,
              category: "meat",
              quantity: 500,
              unit: "g",
              location: "freezer" as const,
              estimatedShelfLifeDays: 30,
              confidence: 0.94,
              isFood: true,
            })),
          ],
        };
      });
  }

  setHandler(handler: FakeVisionHandler): void {
    this.handler = handler;
  }

  async extractReceipt(input: {
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    images?: Array<{
      bytes: Uint8Array;
      mimeType: "image/jpeg" | "image/png" | "image/webp";
    }>;
    sourceType: ReceiptSourceType;
  }): Promise<unknown> {
    return await this.handler(input);
  }
}

export const SANITIZED_SUPERMARKET_RECEIPT_FIXTURE = {
  purchasedAt: "2026-12-06T07:30:00.000Z",
  items: [
    {
      rawText: "鲜土鸡蛋 12枚",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      location: "fridge" as const,
      estimatedShelfLifeDays: 14,
      confidence: 0.96,
      isFood: true,
    },
    {
      rawText: "番茄 500g",
      name: "西红柿",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      location: "fridge" as const,
      estimatedShelfLifeDays: 5,
      confidence: 0.93,
      isFood: true,
    },
    {
      rawText: "中号环保购物袋",
      name: "购物袋",
      category: "non_food",
      quantity: 1,
      unit: "个",
      location: "pantry" as const,
      estimatedShelfLifeDays: null,
      confidence: 0.99,
      isFood: false,
    },
  ],
};

export const SAMPLE_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);

export const SAMPLE_JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

export * from "./receipt-fixtures.js";
export * from "./receipt-golden-dataset.js";
export * from "./control-fakes.js";

export class InMemoryShoppingListRepository implements ShoppingListRepository {
  constructor(private readonly db: InMemoryDatabase) {}

  create(item: ShoppingListItem): ShoppingListItem {
    const copy = structuredClone(item);
    this.db.shoppingList.set(copy.id, copy);
    return structuredClone(copy);
  }

  findById(id: string): ShoppingListItem | null {
    const found = this.db.shoppingList.get(id);
    return found ? structuredClone(found) : null;
  }

  findPendingByNormalizedName(normalizedName: string): ShoppingListItem | null {
    for (const item of this.db.shoppingList.values()) {
      if (item.status === "pending" && item.normalizedName === normalizedName) {
        return structuredClone(item);
      }
    }
    return null;
  }

  findByLinkedDraftId(draftId: string): ShoppingListItem[] {
    return [...this.db.shoppingList.values()]
      .filter((i) => i.linkedDraftId === draftId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((i) => structuredClone(i));
  }

  list(query?: ListShoppingListQuery): ShoppingListItem[] {
    let items = [...this.db.shoppingList.values()];
    if (query?.status) {
      items = items.filter((i) => i.status === query.status);
    }
    if (query?.query && query.query.trim()) {
      const q = query.query.trim().toLowerCase();
      items = items.filter(
        (i) =>
          i.name.toLowerCase().includes(q) ||
          i.normalizedName.toLowerCase().includes(q) ||
          (i.notes ?? "").toLowerCase().includes(q),
      );
    }
    const rank = (s: ShoppingListItem["status"]) =>
      s === "pending" ? 0 : s === "purchased" ? 1 : 2;
    items.sort(
      (a, b) =>
        rank(a.status) - rank(b.status) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
    if (query?.limit) {
      items = items.slice(0, query.limit);
    }
    return items.map((i) => structuredClone(i));
  }

  update(item: ShoppingListItem): ShoppingListItem {
    const copy = structuredClone(item);
    this.db.shoppingList.set(copy.id, copy);
    return structuredClone(copy);
  }

  delete(id: string): boolean {
    return this.db.shoppingList.delete(id);
  }

  deletePurchased(): number {
    let count = 0;
    for (const [id, item] of this.db.shoppingList.entries()) {
      if (item.status === "purchased") {
        this.db.shoppingList.delete(id);
        count += 1;
      }
    }
    return count;
  }
}

export class InMemoryReminderSettingsRepository
  implements ReminderSettingsRepository
{
  constructor(private readonly db: InMemoryDatabase) {}

  get(): ReminderSettings | null {
    return this.db.reminderSettings ? structuredClone(this.db.reminderSettings) : null;
  }

  save(settings: ReminderSettings): ReminderSettings {
    this.db.reminderSettings = structuredClone(settings);
    return structuredClone(settings);
  }

  recordDeliveryOutcome(patch: ReminderDeliveryOutcomePatch): ReminderSettings {
    const base: ReminderSettings = this.db.reminderSettings ?? {
      enabled: false,
      channel: "generic_json",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      lastSentLocalDate: null,
      lastAttemptAt: null,
      lastStatus: "never",
      lastError: null,
      nextRetryAt: null,
      dailyFailCount: 0,
      updatedAt: patch.updatedAt,
    };
    const next: ReminderSettings = {
      ...base,
      ...(patch.lastSentLocalDate !== undefined
        ? { lastSentLocalDate: patch.lastSentLocalDate }
        : {}),
      lastAttemptAt: patch.lastAttemptAt,
      lastStatus: patch.lastStatus,
      lastError: patch.lastError,
      nextRetryAt: patch.nextRetryAt,
      dailyFailCount: patch.dailyFailCount,
      updatedAt: patch.updatedAt,
    };
    this.db.reminderSettings = structuredClone(next);
    return structuredClone(next);
  }
}

export class InMemoryWebhookSecretStore implements WebhookSecretStore {
  private secrets: StoredWebhookSecrets | null = null;

  getWebhookSecrets(): StoredWebhookSecrets | null {
    return this.secrets ? structuredClone(this.secrets) : null;
  }

  saveWebhookSecrets(secrets: StoredWebhookSecrets): void {
    this.secrets = structuredClone(secrets);
  }
}

export class FakeWebhookSender implements WebhookSender {
  readonly sentRequests: WebhookDispatchRequest[] = [];
  nextResult: WebhookDispatchResult = { ok: true, statusCode: 200 };
  urlValidator?: (url: string) => Promise<void> | void;

  async validateUrl(url: string): Promise<void> {
    validateWebhookUrlSyntax(url);
    if (this.urlValidator) {
      await this.urlValidator(url);
    }
  }

  async send(request: WebhookDispatchRequest): Promise<WebhookDispatchResult> {
    await this.validateUrl(request.url);
    this.sentRequests.push(structuredClone(request));
    return { ...this.nextResult };
  }
}

export class InMemoryReminderWebhookGateway implements ReminderWebhookGateway {
  constructor(
    private readonly secretStore: WebhookSecretStore,
    private readonly sender: WebhookSender,
  ) {}

  private summarize(
    webhookUrl: string | null | undefined,
    authSecret: string | null | undefined,
    signingSecret: string | null | undefined,
  ): WebhookCredentialsSummary {
    const hasUrl = Boolean(webhookUrl && webhookUrl.trim().length > 0);
    const hasAuthSecret = Boolean(authSecret && authSecret.trim().length > 0);
    const hasSigningSecret = Boolean(
      signingSecret && signingSecret.trim().length > 0,
    );
    return {
      webhookUrlConfigured: hasUrl,
      webhookUrlMasked: hasUrl ? maskWebhookUrl(webhookUrl) : null,
      authSecretConfigured: hasAuthSecret,
      signingSecretConfigured: hasSigningSecret,
    };
  }

  getSummary(): WebhookCredentialsSummary {
    const secrets = this.secretStore.getWebhookSecrets();
    return this.summarize(
      secrets?.webhookUrl,
      secrets?.authSecret,
      secrets?.signingSecret,
    );
  }

  async validateUrl(url: string): Promise<void> {
    await this.sender.validateUrl(url);
  }

  updateCredentials(patch: WebhookCredentialsPatch): WebhookCredentialsSummary {
    const existing = this.secretStore.getWebhookSecrets();
    const nextWebhookUrl =
      patch.webhookUrl !== undefined
        ? patch.webhookUrl?.trim() || null
        : (existing?.webhookUrl ?? null);
    const nextAuthSecret =
      patch.authSecret !== undefined
        ? patch.authSecret?.trim() || null
        : (existing?.authSecret ?? null);
    const nextSigningSecret =
      patch.signingSecret !== undefined
        ? patch.signingSecret?.trim() || null
        : (existing?.signingSecret ?? null);

    this.secretStore.saveWebhookSecrets({
      webhookUrl: nextWebhookUrl,
      authSecret: nextAuthSecret,
      signingSecret: nextSigningSecret,
      updatedAt: patch.updatedAt,
    });
    return this.summarize(nextWebhookUrl, nextAuthSecret, nextSigningSecret);
  }

  async dispatch(input: {
    channel: ReminderChannel;
    title: string;
    body: string;
    items: WebhookExpiringItemSummary[];
    isTest: boolean;
    signal?: AbortSignal;
  }): Promise<WebhookDispatchResult> {
    const secrets = this.secretStore.getWebhookSecrets();
    const webhookUrl = secrets?.webhookUrl?.trim() ?? "";
    if (!webhookUrl) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "尚未配置 Webhook 地址，请先保存后再发送提醒。",
        statusCode: 400,
        retryable: false,
      });
    }
    await this.sender.validateUrl(webhookUrl);
    return this.sender.send({
      url: webhookUrl,
      channel: input.channel,
      title: input.title,
      body: input.body,
      items: input.items,
      authSecret: secrets?.authSecret ?? null,
      signingSecret: secrets?.signingSecret ?? null,
      isTest: input.isTest,
      signal: input.signal,
    });
  }
}

export const TEST_SECRETS_MASTER_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export const TEST_SECRETS_MASTER_KEY_V2 =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

export function createInMemoryRepositories(
  db: InMemoryDatabase = new InMemoryDatabase(),
) {
  return {
    db,
    inventoryRepo: new InMemoryInventoryRepository(db),
    intakeDraftRepo: new InMemoryIntakeDraftRepository(db),
    profileRepo: new InMemoryProfileRepository(db),
    auditRepo: new InMemoryAuditRepository(db),
    mealLogRepo: new InMemoryMealLogRepository(db),
    conversationRepo: new InMemoryConversationRepository(db),
    pendingActionRepo: new InMemoryPendingActionRepository(db),
    shoppingListRepo: new InMemoryShoppingListRepository(db),
    reminderSettingsRepo: new InMemoryReminderSettingsRepository(db),
  };
}
