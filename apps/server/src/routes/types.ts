import type { Hono } from "hono";
import type { UserAccount } from "@agent-meal/protocol";
import type {
  AdminService,
  AuthService,
  Clock,
  ConversationService,
  CreditService,
  EventBus,
  IdGenerator,
  IntakeService,
  InventoryService,
  MealLogService,
  ObjectStorage,
  PendingActionService,
  ProfileService,
  ReminderService,
  ShoppingListService,
} from "@agent-meal/core";
import type {
  ConversationCoordinator,
  ConversationRunRedisStore,
  RunEventPubSub,
} from "../conversation-coordinator.js";
import type { RateLimitConfig, ServerTenantRepos } from "../app.js";

export type ServerAppEnv = { Variables: { user: UserAccount } };
export type ServerHonoApp = Hono<ServerAppEnv>;

export interface TenantServices {
  repos: ServerTenantRepos;
  inventoryService: InventoryService;
  shoppingListService: ShoppingListService;
  profileService: ProfileService;
  mealLogService: MealLogService;
  conversationService: ConversationService;
  pendingActionService: PendingActionService;
  intakeService: IntakeService;
  reminderService: ReminderService;
}

export interface ServerRouteDeps {
  trustProxy: boolean;
  sseKeepaliveMs: number;
  maxUserReceiptBytes: number;
  presignExpiresSeconds: number;
  authService: AuthService;
  adminService: AdminService;
  creditService: CreditService;
  coordinator: ConversationCoordinator;
  conversationRunStore: ConversationRunRedisStore;
  objectStorage: ObjectStorage;
  eventBus: EventBus;
  pubSub: RunEventPubSub;
  clock: Clock;
  ids: IdGenerator;
  activeSseControllers: Set<AbortController>;
  authRateLimitCfg: RateLimitConfig;
  emailCodeRateLimitCfg: RateLimitConfig;
  reminderTestRateLimitCfg: RateLimitConfig;
  enforceRateLimit: (key: string, cfg: RateLimitConfig) => Promise<void>;
  buildTenantServices: (userId: string) => TenantServices;
}
