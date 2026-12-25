import {
  ApiErrorSchema,
  type ActiveConversationRunView,
  type AdminAdjustCreditsInput,
  type AdminOverview,
  type AdminUpdateUserInput,
  type AdminUserSummary,
  type AgentSseEvent,
  type AuthBootstrapAdminInput,
  type AuthLoginInput,
  type AuthRegisterInput,
  type AuthStatusView,
  type CancelConversationRunOutput,
  type ClearPurchasedShoppingListOutput,
  type ConfirmIntakeDraftInput,
  type ConfirmIntakeDraftOutput,
  type Conversation,
  type CreateInventoryItemInput,
  type CreateInviteInput,
  type CreateMealLogInput,
  type CreateReceiptJobInput,
  type CreateReceiptJobResponse,
  type CreateShoppingListItemInput,
  type CreditAccountView,
  type DecidePendingActionInput,
  type DecidePendingActionOutput,
  type ErrorCode,
  type IntakeDraft,
  type InventoryItem,
  type InviteCode,
  type ListConversationsQuery,
  type ListInventoryQuery,
  type ListShoppingListQuery,
  type MealLog,
  type Message,
  type PatchWorkingContextInput,
  type PendingAction,
  type PurgeReceiptsInput,
  type PurgeReceiptsOutput,
  type ReceiptJob,
  type ReceiptJobProgressEvent,
  type ReceiptStorageStats,
  type ReceiptUploadPresignRequest,
  type ReceiptUploadPresignResponse,
  type ReceiptUploadPresignTarget,
  type ReminderSettingsView,
  type ShoppingListItem,
  type TestReminderOutput,
  type UpdateConversationInput,
  type UpdateInventoryItemInput,
  type UpdateReminderSettingsInput,
  type UpdateShoppingListItemInput,
  type UpdateUserProfileInput,
  type UserProfile,
  type WorkingContext,
} from "@agent-meal/protocol";
import { ReceiptJobSseParser, SseStreamParser, TypedSseStreamParser } from "./sse";

export class ApiClientError extends Error {
  readonly code: ErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
  readonly retryable: boolean;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(params: {
    code: ErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
    message: string;
    retryable: boolean;
    status: number;
    details?: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = "ApiClientError";
    this.code = params.code;
    this.retryable = params.retryable;
    this.status = params.status;
    this.details = params.details;
  }
}

export interface HealthResponse {
  status: string;
  version: string;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: Message[];
  workingContext: WorkingContext;
  pendingActions: PendingAction[];
  activeRun?: ActiveConversationRunView | null;
}

export interface ConversationListResult {
  conversations: Conversation[];
  activeConversationIds: string[];
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const text = await res.text().catch(() => "");
  if (text.length > 0) {
    try {
      const json: unknown = JSON.parse(text);
      const parsed = ApiErrorSchema.safeParse(json);
      if (parsed.success) {
        return new ApiClientError({
          code: parsed.data.error.code,
          message: parsed.data.error.message,
          retryable: parsed.data.error.retryable,
          status: res.status,
          details: parsed.data.error.details,
        });
      }
    } catch {
      // fall through to generic HTTP error
    }
  }

  return new ApiClientError({
    code: "UNKNOWN_ERROR",
    message: `请求失败 (HTTP ${res.status})`,
    retryable: res.status >= 500,
    status: res.status,
  });
}

async function fetchChecked(
  input: string,
  init?: RequestInit,
  networkErrorMessage = "无法连接到本地 AgentMeal 服务，请确认后端已启动。",
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(input, {
      ...init,
      credentials: "same-origin",
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }
    throw new ApiClientError({
      code: "NETWORK_ERROR",
      message: networkErrorMessage,
      retryable: true,
      status: 0,
    });
  }

  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (
      err.status === 401 &&
      !input.startsWith("/api/v1/auth/") &&
      unauthorizedHandler
    ) {
      unauthorizedHandler();
    }
    throw err;
  }

  return res;
}

async function requestJson<T>(
  input: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetchChecked(input, init);
  return (await res.json()) as T;
}

function requestJsonBody<T>(
  input: string,
  method: "POST" | "PUT" | "PATCH",
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  return requestJson<T>(input, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

async function readTypedSseResponse<T>(
  res: Response,
  parser: TypedSseStreamParser<T>,
  onEvent: (event: T, seq: number | null) => void,
): Promise<void> {
  if (!res.body) {
    throw new ApiClientError({
      code: "INTERNAL_ERROR",
      message: "服务端未返回可读的 SSE 事件流。",
      retryable: true,
      status: res.status,
    });
  }

  const reader = res.body.getReader();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const { frames } = parser.push(value);
        for (const frame of frames) {
          onEvent(frame.event, frame.id);
        }
      }
    }
    const { frames } = parser.flush();
    for (const frame of frames) {
      onEvent(frame.event, frame.id);
    }
  } finally {
    reader.releaseLock();
  }
}

export const api = {
  getHealth(): Promise<HealthResponse> {
    return requestJson<HealthResponse>("/api/v1/health");
  },

  getAuthStatus(): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/status");
  },

  bootstrapAdmin(input: AuthBootstrapAdminInput): Promise<AuthStatusView> {
    return requestJsonBody<AuthStatusView>("/api/v1/auth/bootstrap", "POST", input);
  },

  registerWithInvite(input: AuthRegisterInput): Promise<AuthStatusView> {
    return requestJsonBody<AuthStatusView>("/api/v1/auth/register", "POST", input);
  },

  login(input: AuthLoginInput): Promise<AuthStatusView> {
    return requestJsonBody<AuthStatusView>("/api/v1/auth/login", "POST", input);
  },

  logout(): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/logout", {
      method: "POST",
    });
  },

  async getAdminOverview(): Promise<AdminOverview> {
    const res = await requestJson<{ overview: AdminOverview }>(
      "/api/v1/admin/overview",
    );
    return res.overview;
  },

  async listAdminInvites(): Promise<InviteCode[]> {
    const res = await requestJson<{ invites: InviteCode[] }>(
      "/api/v1/admin/invites",
    );
    return res.invites;
  },

  async createAdminInvite(input: CreateInviteInput): Promise<InviteCode> {
    const res = await requestJsonBody<{ invite: InviteCode }>(
      "/api/v1/admin/invites",
      "POST",
      input,
    );
    return res.invite;
  },

  async revokeAdminInvite(id: string): Promise<InviteCode> {
    const res = await requestJson<{ invite: InviteCode }>(
      `/api/v1/admin/invites/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return res.invite;
  },

  async listAdminUsers(): Promise<AdminUserSummary[]> {
    const res = await requestJson<{ users: AdminUserSummary[] }>(
      "/api/v1/admin/users",
    );
    return res.users;
  },

  async updateAdminUser(
    id: string,
    input: AdminUpdateUserInput,
  ): Promise<AdminUserSummary> {
    const res = await requestJsonBody<{ user: AdminUserSummary }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}`,
      "PATCH",
      input,
    );
    return res.user;
  },

  async adjustAdminUserCredits(
    userId: string,
    input: AdminAdjustCreditsInput,
  ): Promise<CreditAccountView> {
    return requestJsonBody<CreditAccountView>(
      `/api/v1/admin/users/${encodeURIComponent(userId)}/credits`,
      "POST",
      input,
    );
  },

  getCredits(): Promise<CreditAccountView> {
    return requestJson<CreditAccountView>("/api/v1/credits");
  },

  async listInventory(query: ListInventoryQuery = {}): Promise<InventoryItem[]> {
    const params = new URLSearchParams();
    if (query.query) params.set("query", query.query);
    if (query.category) params.set("category", query.category);
    if (query.location) params.set("location", query.location);
    if (query.status) params.set("status", query.status);
    if (query.expiringWithinDays !== undefined) {
      params.set("expiringWithinDays", String(query.expiringWithinDays));
    }
    const qs = params.toString();
    const res = await requestJson<{ items: InventoryItem[] }>(
      `/api/v1/inventory${qs ? `?${qs}` : ""}`,
    );
    return res.items;
  },

  async createInventoryItem(
    input: CreateInventoryItemInput,
  ): Promise<InventoryItem> {
    const res = await requestJsonBody<{ item: InventoryItem }>(
      "/api/v1/inventory",
      "POST",
      input,
    );
    return res.item;
  },

  async updateInventoryItem(
    id: string,
    input: UpdateInventoryItemInput,
  ): Promise<InventoryItem> {
    const res = await requestJsonBody<{ item: InventoryItem }>(
      `/api/v1/inventory/${encodeURIComponent(id)}`,
      "PATCH",
      input,
    );
    return res.item;
  },

  async deleteInventoryItem(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/inventory/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  presignReceiptUploads(
    input: ReceiptUploadPresignRequest,
  ): Promise<ReceiptUploadPresignResponse> {
    return requestJsonBody<ReceiptUploadPresignResponse>(
      "/api/v1/receipt-uploads/presign",
      "POST",
      input,
    );
  },

  async uploadPresignedFile(
    target: ReceiptUploadPresignTarget,
    file: File | Blob,
    signal?: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(target.uploadUrl, {
        method: target.method,
        headers: target.headers,
        body: file,
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      throw new ApiClientError({
        code: "NETWORK_ERROR",
        message: "直传小票图片到对象存储失败，请检查网络连接后重试。",
        retryable: true,
        status: 0,
      });
    }

    if (!res.ok) {
      throw new ApiClientError({
        code: "SERVICE_UNAVAILABLE",
        message: `对象存储直传失败 (HTTP ${res.status})`,
        retryable: res.status >= 500,
        status: res.status,
      });
    }
  },

  createReceiptJob(
    input: CreateReceiptJobInput,
    idempotencyKey?: string,
  ): Promise<CreateReceiptJobResponse> {
    return requestJsonBody<CreateReceiptJobResponse>(
      "/api/v1/receipt-jobs",
      "POST",
      input,
      idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
    );
  },

  async getReceiptJob(id: string): Promise<ReceiptJob> {
    const res = await requestJson<{ job: ReceiptJob }>(
      `/api/v1/receipt-jobs/${encodeURIComponent(id)}`,
    );
    return res.job;
  },

  async streamReceiptJobProgress(
    id: string,
    onEvent: (event: ReceiptJobProgressEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetchChecked(
        `/api/v1/receipt-jobs/${encodeURIComponent(id)}/stream`,
        {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
          },
          signal,
        },
        "无法连接小票识别进度流，请稍后重试。",
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      throw err;
    }

    await readTypedSseResponse(res, new ReceiptJobSseParser(), (event) => {
      onEvent(event);
    });
  },

  async getIntakeDraft(id: string): Promise<IntakeDraft> {
    const res = await requestJson<{ draft: IntakeDraft }>(
      `/api/v1/intake-drafts/${encodeURIComponent(id)}`,
    );
    return res.draft;
  },

  confirmIntakeDraft(
    id: string,
    input: ConfirmIntakeDraftInput,
  ): Promise<ConfirmIntakeDraftOutput> {
    return requestJsonBody<ConfirmIntakeDraftOutput>(
      `/api/v1/intake-drafts/${encodeURIComponent(id)}/confirm`,
      "POST",
      input,
    );
  },

  async getProfile(): Promise<UserProfile> {
    const res = await requestJson<{ profile: UserProfile }>("/api/v1/profile");
    return res.profile;
  },

  async updateProfile(input: UpdateUserProfileInput): Promise<UserProfile> {
    const res = await requestJsonBody<{ profile: UserProfile }>(
      "/api/v1/profile",
      "PUT",
      input,
    );
    return res.profile;
  },

  async listMealLogs(days = 14, limit = 50): Promise<MealLog[]> {
    const res = await requestJson<{ logs: MealLog[] }>(
      `/api/v1/meal-logs?days=${encodeURIComponent(days)}&limit=${encodeURIComponent(limit)}`,
    );
    return res.logs;
  },

  async createMealLog(input: CreateMealLogInput): Promise<MealLog> {
    const res = await requestJsonBody<{ log: MealLog }>(
      "/api/v1/meal-logs",
      "POST",
      input,
    );
    return res.log;
  },

  async deleteMealLog(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/meal-logs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  async listConversationsWithActive(
    query: ListConversationsQuery = {},
  ): Promise<ConversationListResult> {
    const params = new URLSearchParams();
    if (query.includeArchived) params.set("includeArchived", "true");
    if (query.archivedOnly) params.set("archivedOnly", "true");
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    const res = await requestJson<{
      conversations: Conversation[];
      activeConversationIds?: string[];
    }>(`/api/v1/conversations${qs ? `?${qs}` : ""}`);
    return {
      conversations: res.conversations,
      activeConversationIds: res.activeConversationIds ?? [],
    };
  },

  async listConversations(
    query: ListConversationsQuery = {},
  ): Promise<Conversation[]> {
    const res = await this.listConversationsWithActive(query);
    return res.conversations;
  },

  createConversation(title?: string): Promise<{
    conversation: Conversation;
    workingContext: WorkingContext;
  }> {
    return requestJsonBody<{
      conversation: Conversation;
      workingContext: WorkingContext;
    }>("/api/v1/conversations", "POST", title ? { title } : {});
  },

  async updateConversation(
    id: string,
    input: UpdateConversationInput,
  ): Promise<Conversation> {
    const res = await requestJsonBody<{ conversation: Conversation }>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
      "PATCH",
      input,
    );
    return res.conversation;
  },

  async deleteConversation(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  getConversationDetail(id: string): Promise<ConversationDetail> {
    return requestJson<ConversationDetail>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
    );
  },

  async patchWorkingContext(
    conversationId: string,
    patch: PatchWorkingContextInput,
  ): Promise<WorkingContext> {
    const res = await requestJsonBody<{ workingContext: WorkingContext }>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/working-context`,
      "PATCH",
      patch,
    );
    return res.workingContext;
  },

  async streamConversationMessage(
    conversationId: string,
    content: string,
    onEvent: (event: AgentSseEvent, seq: number | null) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetchChecked(
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ content }),
          signal,
        },
        "流式连接失败，请确认本地服务正常运行。",
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      throw err;
    }

    await readTypedSseResponse(res, new SseStreamParser(), onEvent);
  },

  async reattachConversationStream(
    conversationId: string,
    afterSeq: number,
    onEvent: (event: AgentSseEvent, seq: number | null) => void,
    signal?: AbortSignal,
  ): Promise<{ attached: boolean }> {
    const params = new URLSearchParams();
    if (afterSeq > 0) {
      params.set("afterSeq", String(afterSeq));
    }
    const qs = params.toString();
    let res: Response;
    try {
      res = await fetchChecked(
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/stream${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
          },
          signal,
        },
        "重连对话流失败，请稍后重试。",
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return { attached: false };
      }
      throw err;
    }

    if (res.status === 204) {
      return { attached: false };
    }

    await readTypedSseResponse(res, new SseStreamParser(), onEvent);
    return { attached: true };
  },

  cancelConversationRun(
    conversationId: string,
  ): Promise<CancelConversationRunOutput> {
    return requestJson<CancelConversationRunOutput>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/cancel`,
      { method: "POST" },
    );
  },

  decidePendingAction(
    id: string,
    input: DecidePendingActionInput,
  ): Promise<DecidePendingActionOutput> {
    return requestJsonBody<DecidePendingActionOutput>(
      `/api/v1/pending-actions/${encodeURIComponent(id)}/decision`,
      "POST",
      input,
    );
  },

  async getReceiptStorageStats(): Promise<ReceiptStorageStats> {
    const res = await requestJson<{ stats: ReceiptStorageStats }>(
      "/api/v1/privacy/receipts",
    );
    return res.stats;
  },

  purgeReceiptImages(
    input: Partial<PurgeReceiptsInput> = {},
  ): Promise<PurgeReceiptsOutput> {
    return requestJsonBody<PurgeReceiptsOutput>(
      "/api/v1/privacy/receipts/purge",
      "POST",
      input,
    );
  },

  async listShoppingList(
    query: ListShoppingListQuery = {},
  ): Promise<ShoppingListItem[]> {
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    if (query.query) params.set("query", query.query);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    const res = await requestJson<{ items: ShoppingListItem[] }>(
      `/api/v1/shopping-list${qs ? `?${qs}` : ""}`,
    );
    return res.items;
  },

  addShoppingListItem(
    input: CreateShoppingListItemInput,
  ): Promise<{ item: ShoppingListItem; merged: boolean }> {
    return requestJsonBody<{ item: ShoppingListItem; merged: boolean }>(
      "/api/v1/shopping-list",
      "POST",
      input,
    );
  },

  async updateShoppingListItem(
    id: string,
    input: UpdateShoppingListItemInput,
  ): Promise<ShoppingListItem> {
    const res = await requestJsonBody<{ item: ShoppingListItem }>(
      `/api/v1/shopping-list/${encodeURIComponent(id)}`,
      "PATCH",
      input,
    );
    return res.item;
  },

  async deleteShoppingListItem(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/shopping-list/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  clearPurchasedShoppingList(): Promise<ClearPurchasedShoppingListOutput> {
    return requestJson<ClearPurchasedShoppingListOutput>(
      "/api/v1/shopping-list/clear-purchased",
      { method: "POST" },
    );
  },

  async getReminderSettings(): Promise<ReminderSettingsView> {
    const res = await requestJson<{ settings: ReminderSettingsView }>(
      "/api/v1/settings/reminders",
    );
    return res.settings;
  },

  async updateReminderSettings(
    input: UpdateReminderSettingsInput,
  ): Promise<ReminderSettingsView> {
    const res = await requestJsonBody<{ settings: ReminderSettingsView }>(
      "/api/v1/settings/reminders",
      "PUT",
      input,
    );
    return res.settings;
  },

  sendTestReminder(): Promise<TestReminderOutput> {
    return requestJson<TestReminderOutput>("/api/v1/settings/reminders/test", {
      method: "POST",
    });
  },
};
