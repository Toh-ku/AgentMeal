import {
  ApiErrorSchema,
  type AdminOverview,
  type AdminUpdateUserInput,
  type AdminUserSummary,
  type AgentSseEvent,
  type AuthBootstrapAdminInput,
  type AuthLoginInput,
  type AuthRegisterInput,
  type AuthStatusView,
  type ClearPurchasedShoppingListOutput,
  type ConfirmIntakeDraftInput,
  type ConfirmIntakeDraftOutput,
  type ContextSummary,
  type Conversation,
  type CreateInventoryItemInput,
  type CreateInviteInput,
  type CreateMealLogInput,
  type CreateShoppingListItemInput,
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
  type ProviderSettingsView,
  type PurgeReceiptsInput,
  type PurgeReceiptsOutput,
  type ReceiptSourceType,
  type ReceiptStorageStats,
  type ReminderSettingsView,
  type ShoppingListItem,
  type TestReminderOutput,
  type UpdateConversationInput,
  type UpdateInventoryItemInput,
  type UpdateProviderSettingsInput,
  type UpdateReminderSettingsInput,
  type UpdateShoppingListItemInput,
  type UpdateUserProfileInput,
  type UserProfile,
  type WorkingContext,
} from "@agent-meal/protocol";
import { SseStreamParser } from "./sse";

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
  latestSummary: ContextSummary | null;
  pendingActions: PendingAction[];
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

async function requestJson<T>(
  input: string,
  init?: RequestInit,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(input, {
      ...init,
      credentials: "same-origin",
    });
  } catch {
    throw new ApiClientError({
      code: "NETWORK_ERROR",
      message: "无法连接到本地 AgentMeal 服务，请确认后端已启动。",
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

  return (await res.json()) as T;
}

export const api = {
  getHealth(): Promise<HealthResponse> {
    return requestJson<HealthResponse>("/api/v1/health");
  },

  getAuthStatus(): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/status");
  },

  bootstrapAdmin(input: AuthBootstrapAdminInput): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  },

  registerWithInvite(input: AuthRegisterInput): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  },

  login(input: AuthLoginInput): Promise<AuthStatusView> {
    return requestJson<AuthStatusView>("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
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
    const res = await requestJson<{ invite: InviteCode }>(
      "/api/v1/admin/invites",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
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
    const res = await requestJson<{ user: AdminUserSummary }>(
      `/api/v1/admin/users/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return res.user;
  },

  async getSharedProviderSettings(): Promise<ProviderSettingsView> {
    const res = await requestJson<{ settings: ProviderSettingsView }>(
      "/api/v1/admin/settings/shared-provider",
    );
    return res.settings;
  },

  async updateSharedProviderSettings(
    input: UpdateProviderSettingsInput,
  ): Promise<ProviderSettingsView> {
    const res = await requestJson<{ settings: ProviderSettingsView }>(
      "/api/v1/admin/settings/shared-provider",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return res.settings;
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
    const res = await requestJson<{ item: InventoryItem }>("/api/v1/inventory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return res.item;
  },

  async updateInventoryItem(
    id: string,
    input: UpdateInventoryItemInput,
  ): Promise<InventoryItem> {
    const res = await requestJson<{ item: InventoryItem }>(
      `/api/v1/inventory/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return res.item;
  },

  async deleteInventoryItem(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/inventory/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  async createIntakeDraftFromImage(
    file: File,
    sourceType: ReceiptSourceType,
  ): Promise<IntakeDraft> {
    return this.createIntakeDraftFromImages([file], sourceType);
  },

  async createIntakeDraftFromImages(
    files: File[],
    sourceType: ReceiptSourceType,
  ): Promise<IntakeDraft> {
    const formData = new FormData();
    if (files.length === 1 && files[0]) {
      formData.set("file", files[0]);
    } else {
      for (const file of files) {
        formData.append("files", file);
      }
    }
    formData.set("sourceType", sourceType);
    const res = await requestJson<{ draft: IntakeDraft }>(
      "/api/v1/intake-drafts/from-image",
      {
        method: "POST",
        body: formData,
      },
    );
    return res.draft;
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
    return requestJson<ConfirmIntakeDraftOutput>(
      `/api/v1/intake-drafts/${encodeURIComponent(id)}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
  },

  async getProfile(): Promise<UserProfile> {
    const res = await requestJson<{ profile: UserProfile }>("/api/v1/profile");
    return res.profile;
  },

  async updateProfile(input: UpdateUserProfileInput): Promise<UserProfile> {
    const res = await requestJson<{ profile: UserProfile }>("/api/v1/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return res.profile;
  },

  async listMealLogs(days = 14, limit = 50): Promise<MealLog[]> {
    const res = await requestJson<{ logs: MealLog[] }>(
      `/api/v1/meal-logs?days=${encodeURIComponent(days)}&limit=${encodeURIComponent(limit)}`,
    );
    return res.logs;
  },

  async createMealLog(input: CreateMealLogInput): Promise<MealLog> {
    const res = await requestJson<{ log: MealLog }>("/api/v1/meal-logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return res.log;
  },

  async deleteMealLog(id: string): Promise<void> {
    await requestJson<{ deleted: boolean }>(
      `/api/v1/meal-logs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  async listConversations(
    query: ListConversationsQuery = {},
  ): Promise<Conversation[]> {
    const params = new URLSearchParams();
    if (query.includeArchived) params.set("includeArchived", "true");
    if (query.archivedOnly) params.set("archivedOnly", "true");
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    const res = await requestJson<{ conversations: Conversation[] }>(
      `/api/v1/conversations${qs ? `?${qs}` : ""}`,
    );
    return res.conversations;
  },

  createConversation(title?: string): Promise<{
    conversation: Conversation;
    workingContext: WorkingContext;
  }> {
    return requestJson<{
      conversation: Conversation;
      workingContext: WorkingContext;
    }>("/api/v1/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(title ? { title } : {}),
    });
  },

  async updateConversation(
    id: string,
    input: UpdateConversationInput,
  ): Promise<Conversation> {
    const res = await requestJson<{ conversation: Conversation }>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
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
    const res = await requestJson<{ workingContext: WorkingContext }>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/working-context`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      },
    );
    return res.workingContext;
  },

  async streamConversationMessage(
    conversationId: string,
    content: string,
    onEvent: (event: AgentSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ content }),
          signal,
        },
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      throw new ApiClientError({
        code: "NETWORK_ERROR",
        message: "流式连接失败，请确认本地服务正常运行。",
        retryable: true,
        status: 0,
      });
    }

    if (!res.ok) {
      const err = await parseErrorResponse(res);
      if (err.status === 401 && unauthorizedHandler) {
        unauthorizedHandler();
      }
      throw err;
    }

    if (!res.body) {
      throw new ApiClientError({
        code: "INTERNAL_ERROR",
        message: "服务端未返回可读的 SSE 事件流。",
        retryable: true,
        status: res.status,
      });
    }

    const reader = res.body.getReader();
    const parser = new SseStreamParser();

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          const { events } = parser.push(value);
          for (const ev of events) {
            onEvent(ev);
          }
        }
      }
      const { events } = parser.flush();
      for (const ev of events) {
        onEvent(ev);
      }
    } finally {
      reader.releaseLock();
    }
  },

  decidePendingAction(
    id: string,
    input: DecidePendingActionInput,
  ): Promise<DecidePendingActionOutput> {
    return requestJson<DecidePendingActionOutput>(
      `/api/v1/pending-actions/${encodeURIComponent(id)}/decision`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
  },

  async getProviderSettings(): Promise<ProviderSettingsView> {
    const res = await requestJson<{ settings: ProviderSettingsView }>(
      "/api/v1/settings/provider",
    );
    return res.settings;
  },

  async updateProviderSettings(
    input: UpdateProviderSettingsInput,
  ): Promise<ProviderSettingsView> {
    const res = await requestJson<{ settings: ProviderSettingsView }>(
      "/api/v1/settings/provider",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return res.settings;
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
    return requestJson<PurgeReceiptsOutput>("/api/v1/privacy/receipts/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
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
    return requestJson<{ item: ShoppingListItem; merged: boolean }>(
      "/api/v1/shopping-list",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
  },

  async updateShoppingListItem(
    id: string,
    input: UpdateShoppingListItemInput,
  ): Promise<ShoppingListItem> {
    const res = await requestJson<{ item: ShoppingListItem }>(
      `/api/v1/shopping-list/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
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
    const res = await requestJson<{ settings: ReminderSettingsView }>(
      "/api/v1/settings/reminders",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return res.settings;
  },

  sendTestReminder(): Promise<TestReminderOutput> {
    return requestJson<TestReminderOutput>("/api/v1/settings/reminders/test", {
      method: "POST",
    });
  },
};
