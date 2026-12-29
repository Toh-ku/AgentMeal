import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Coins,
  Eye,
  EyeOff,
  Loader2,
  Monitor,
  Moon,
  Plus,
  Save,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Utensils,
  X,
} from "lucide-react";
import type {
  CreditAccountView,
  MealLog,
  MealSlot,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderSettingsView,
  UserProfile,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import {
  CREDIT_LEDGER_TYPE_LABELS,
  formatCreditDelta,
  formatCredits,
  getAvailableCredits,
  getCreditLedgerBadgeClass,
} from "../lib/credits";
import {
  COMMON_APPLIANCES,
  COMMON_STAPLES,
  formatBytes,
  formatDateShort,
  formatTimeShort,
  MEAL_SLOT_LABELS,
  REMINDER_CHANNEL_LABELS,
  togglePantryStaple,
} from "../lib/format";
import { type ThemePreference, useThemePreference } from "../lib/theme";
import { useToast } from "../lib/use-toast";

export type SettingsTabId = "profile" | "meals" | "account" | "reminders";

interface ProfileSettingsViewProps {
  initialTab?: SettingsTabId;
  onClose?: () => void;
  onReplayOnboarding?: () => Promise<void>;
}

const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  icon: typeof SlidersHorizontal;
}> = [
  { id: "profile", label: "饮食画像", icon: SlidersHorizontal },
  { id: "meals", label: "餐食记录", icon: Utensils },
  { id: "account", label: "账号与通用", icon: Coins },
  { id: "reminders", label: "提醒与隐私", icon: Bell },
];

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  icon: typeof Sun;
}> = [
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
  { value: "system", label: "跟随系统", icon: Monitor },
];

function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim().length > 0) {
      return tz;
    }
  } catch {
    // ignore Intl errors
  }
  return "Asia/Shanghai";
}

function TagEditor({
  values,
  placeholder,
  tone = "neutral",
  onChange,
}: {
  values: string[];
  placeholder: string;
  tone?: "danger" | "neutral" | "accent";
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");

  function addValue() {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!values.includes(trimmed)) {
      onChange([...values, trimmed]);
    }
    setDraft("");
  }

  const chipStyle =
    tone === "danger"
      ? "border-danger-strong/25 bg-danger-soft text-danger-strong"
      : tone === "accent"
        ? "border-accent/25 bg-accent-soft text-accent"
        : "border-line bg-subtle text-ink";

  return (
    <div className="space-y-2.5">
      <div className="flex min-h-[28px] flex-wrap items-center gap-1.5">
        {values.map((val) => (
          <span key={val} className={`chip font-medium ${chipStyle}`}>
            {val}
            <button
              type="button"
              onClick={() => onChange(values.filter((v) => v !== val))}
              aria-label={`移除 ${val}`}
              className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-ink/10 md:h-4 md:w-4"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        ))}
        {values.length === 0 ? (
          <span className="text-xs text-ink-3">未设置</span>
        ) : null}
      </div>
      <div className="flex gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addValue();
            }
          }}
          placeholder={placeholder}
          className="input input-on-subtle h-10 flex-1 text-base md:h-9 md:text-xs"
        />
        <button
          type="button"
          onClick={addValue}
          disabled={!draft.trim()}
          className="btn btn-secondary btn-sm h-10 md:h-9"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          添加
        </button>
      </div>
    </div>
  );
}

export function ProfileSettingsView({
  initialTab = "profile",
  onClose,
  onReplayOnboarding,
}: ProfileSettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [themePref, setThemePref] = useThemePreference();

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { toastMsg, showToast } = useToast();
  const [replayingOnboarding, setReplayingOnboarding] = useState(false);

  // Profile state + debounced auto-save + raw string drafts for numeric inputs so Backspace works smoothly
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [servingsDraft, setServingsDraft] = useState("2");
  const [maxPrepDraft, setMaxPrepDraft] = useState("");
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [newStapleName, setNewStapleName] = useState("");
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Meal logs state
  const [mealLogs, setMealLogs] = useState<MealLog[]>([]);
  const [mealTitle, setMealTitle] = useState("");
  const [mealSlot, setMealSlot] = useState<MealSlot>("dinner");
  const [mealNotes, setMealNotes] = useState("");
  const [addingMeal, setAddingMeal] = useState(false);

  // Account token credits state
  const [creditView, setCreditView] = useState<CreditAccountView | null>(null);

  // Privacy / receipt storage state
  const [receiptStats, setReceiptStats] = useState<ReceiptStorageStats | null>(
    null,
  );
  const [purgingReceipts, setPurgingReceipts] = useState(false);
  const [confirmingPurge, setConfirmingPurge] = useState(false);

  // Expiring Webhook reminder state (string drafts for numeric fields + toggleable URL visibility)
  const [reminderView, setReminderView] =
    useState<ReminderSettingsView | null>(null);
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderChannel, setReminderChannel] =
    useState<ReminderChannel>("generic_json");
  const [reminderWithinDaysDraft, setReminderWithinDaysDraft] = useState("3");
  const [reminderHourDraft, setReminderHourDraft] = useState("18");
  const [reminderTimezone, setReminderTimezone] = useState(() =>
    detectBrowserTimezone(),
  );
  const [webhookUrlInput, setWebhookUrlInput] = useState("");
  const [showWebhookUrl, setShowWebhookUrl] = useState(false);
  const [webhookAuthSecretInput, setWebhookAuthSecretInput] = useState("");
  const [webhookSigningSecretInput, setWebhookSigningSecretInput] =
    useState("");
  const [clearSigningSecret, setClearSigningSecret] = useState(false);
  const [savingReminder, setSavingReminder] = useState(false);
  const [testingReminder, setTestingReminder] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [p, logs, credits, stats, reminders] = await Promise.all([
        api.getProfile(),
        api.listMealLogs(14, 50),
        api.getCredits(),
        api.getReceiptStorageStats(),
        api.getReminderSettings(),
      ]);
      setProfile(p);
      setServingsDraft(String(p.defaultServings));
      setMaxPrepDraft(
        p.defaultMaxPrepMinutes !== null ? String(p.defaultMaxPrepMinutes) : "",
      );
      setMealLogs(logs);
      setCreditView(credits);
      setReceiptStats(stats);
      setReminderView(reminders);
      setReminderEnabled(reminders.enabled);
      setReminderChannel(reminders.channel);
      setReminderWithinDaysDraft(String(reminders.withinDays));
      setReminderHourDraft(String(reminders.remindHour));
      setReminderTimezone(
        reminders.updatedAt ? reminders.timezone : detectBrowserTimezone(),
      );
      setClearSigningSecret(false);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "加载系统设置失败。",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      if (savedBadgeTimerRef.current) clearTimeout(savedBadgeTimerRef.current);
    };
  }, [loadAll]);

  const persistProfile = useCallback(async (next: UserProfile) => {
    setSaveState("saving");
    setErrorMsg(null);
    try {
      await api.updateProfile({
        allergens: next.allergens,
        dislikes: next.dislikes,
        tastes: next.tastes,
        defaultServings: next.defaultServings,
        appliances: next.appliances,
        pantryStaples: next.pantryStaples,
        defaultMaxPrepMinutes: next.defaultMaxPrepMinutes,
      });
      setSaveState("saved");
      if (savedBadgeTimerRef.current) clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = setTimeout(() => setSaveState("idle"), 2500);
    } catch (err) {
      setSaveState("error");
      setErrorMsg(err instanceof Error ? err.message : "自动保存画像失败。");
    }
  }, []);

  function updateProfileField(next: UserProfile, immediate = false) {
    setProfile(next);
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    if (immediate) {
      void persistProfile(next);
      return;
    }
    autoSaveTimerRef.current = setTimeout(() => {
      void persistProfile(next);
    }, 600);
  }

  function handleServingsChange(raw: string) {
    setServingsDraft(raw);
    if (!profile) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Math.trunc(Number(trimmed));
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
      updateProfileField({ ...profile, defaultServings: parsed });
    }
  }

  function handleServingsBlur() {
    if (!profile) return;
    const trimmed = servingsDraft.trim();
    const parsed = Math.trunc(Number(trimmed));
    const clamped =
      trimmed && Number.isFinite(parsed)
        ? Math.max(1, Math.min(20, parsed))
        : profile.defaultServings;
    setServingsDraft(String(clamped));
    if (clamped !== profile.defaultServings) {
      updateProfileField({ ...profile, defaultServings: clamped }, true);
    }
  }

  function handleMaxPrepChange(raw: string) {
    setMaxPrepDraft(raw);
    if (!profile) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      updateProfileField({ ...profile, defaultMaxPrepMinutes: null });
      return;
    }
    const parsed = Math.trunc(Number(trimmed));
    if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 240) {
      updateProfileField({ ...profile, defaultMaxPrepMinutes: parsed });
    }
  }

  function handleMaxPrepBlur() {
    if (!profile) return;
    const trimmed = maxPrepDraft.trim();
    if (!trimmed) {
      setMaxPrepDraft("");
      if (profile.defaultMaxPrepMinutes !== null) {
        updateProfileField({ ...profile, defaultMaxPrepMinutes: null }, true);
      }
      return;
    }
    const parsed = Math.trunc(Number(trimmed));
    const clamped = Number.isFinite(parsed)
      ? Math.max(5, Math.min(240, parsed))
      : 30;
    setMaxPrepDraft(String(clamped));
    if (clamped !== profile.defaultMaxPrepMinutes) {
      updateProfileField({ ...profile, defaultMaxPrepMinutes: clamped }, true);
    }
  }

  function toggleStaple(name: string) {
    if (!profile) return;
    updateProfileField(
      {
        ...profile,
        pantryStaples: togglePantryStaple(profile.pantryStaples, name),
      },
      true,
    );
  }

  function addCustomStaple() {
    if (!profile) return;
    const trimmed = newStapleName.trim();
    if (!trimmed) return;
    if (!profile.pantryStaples.some((s) => s.name === trimmed)) {
      updateProfileField(
        {
          ...profile,
          pantryStaples: [
            ...profile.pantryStaples,
            { name: trimmed, available: true },
          ],
        },
        true,
      );
    }
    setNewStapleName("");
  }

  async function handleAddMealLog(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = mealTitle.trim();
    if (!trimmed) return;
    setAddingMeal(true);
    setErrorMsg(null);
    try {
      const created = await api.createMealLog({
        title: trimmed,
        mealSlot,
        usedItems: [],
        notes: mealNotes.trim() || null,
      });
      setMealLogs((prev) => [created, ...prev]);
      setMealTitle("");
      setMealNotes("");
      showToast("已记录餐食");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "记录餐食失败。");
    } finally {
      setAddingMeal(false);
    }
  }

  async function handleDeleteMealLog(id: string) {
    setErrorMsg(null);
    try {
      await api.deleteMealLog(id);
      setMealLogs((prev) => prev.filter((log) => log.id !== id));
      showToast("已删除该餐食记录");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "删除餐食记录失败。");
    }
  }

  async function handlePurgeReceipts() {
    setPurgingReceipts(true);
    setConfirmingPurge(false);
    setErrorMsg(null);
    try {
      const res = await api.purgeReceiptImages({ includeFailed: true });
      const refreshed = await api.getReceiptStorageStats();
      setReceiptStats(refreshed);
      showToast(
        res.purgedCount > 0
          ? `已清理 ${res.purgedCount} 张原图（释放 ${formatBytes(res.freedBytes)}），食材库存与记录保持不变`
          : "当前没有可清理的已确认原图",
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "清理原图失败。");
    } finally {
      setPurgingReceipts(false);
    }
  }

  async function handleSaveReminders(e: React.FormEvent) {
    e.preventDefault();
    const parsedDays = Math.trunc(Number(reminderWithinDaysDraft.trim()));
    const withinDays =
      reminderWithinDaysDraft.trim() && Number.isFinite(parsedDays)
        ? Math.max(1, Math.min(14, parsedDays))
        : 3;
    const parsedHour = Math.trunc(Number(reminderHourDraft.trim()));
    const remindHour =
      reminderHourDraft.trim() && Number.isFinite(parsedHour)
        ? Math.max(0, Math.min(23, parsedHour))
        : 18;
    setReminderWithinDaysDraft(String(withinDays));
    setReminderHourDraft(String(remindHour));

    setSavingReminder(true);
    setErrorMsg(null);
    try {
      const isFeishu = reminderChannel === "feishu";
      const saved = await api.updateReminderSettings({
        enabled: reminderEnabled,
        channel: reminderChannel,
        withinDays,
        remindHour,
        timezone: reminderTimezone.trim() || detectBrowserTimezone(),
        ...(webhookUrlInput.trim()
          ? { webhookUrl: webhookUrlInput.trim() }
          : {}),
        ...(webhookAuthSecretInput.trim()
          ? { authSecret: webhookAuthSecretInput.trim() }
          : {}),
        ...(isFeishu && webhookSigningSecretInput.trim()
          ? { signingSecret: webhookSigningSecretInput.trim() }
          : isFeishu && clearSigningSecret
            ? { clearSigningSecret: true }
            : {}),
      });
      setReminderView(saved);
      setWebhookUrlInput("");
      setWebhookAuthSecretInput("");
      setWebhookSigningSecretInput("");
      setClearSigningSecret(false);
      showToast("临期 Webhook 提醒设置已保存（地址与密钥仅加密存服务端）");
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "保存临期提醒配置失败。",
      );
    } finally {
      setSavingReminder(false);
    }
  }

  async function handleSendTestReminder() {
    setTestingReminder(true);
    setErrorMsg(null);
    try {
      const res = await api.sendTestReminder();
      setReminderView(res.settings);
      showToast(res.message);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "测试提醒发送失败。");
    } finally {
      setTestingReminder(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-elevated">
      {/* DeepSeek-style modal header */}
      <div className="modal-header shrink-0 border-b-0 pb-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-ink">
            系统设置
          </h2>
          {activeTab === "profile" && saveState === "saving" ? (
            <span className="badge text-ink-2">
              <Loader2 className="h-3 w-3 animate-spin" />
              保存中…
            </span>
          ) : activeTab === "profile" && saveState === "saved" ? (
            <span className="badge badge-ok">
              <Check className="h-3 w-3" />
              已自动保存
            </span>
          ) : activeTab === "profile" && saveState === "error" && profile ? (
            <button
              type="button"
              onClick={() => void persistProfile(profile)}
              className="btn btn-danger btn-sm h-6 px-2.5 text-[11px]"
            >
              重试保存
            </button>
          ) : null}
        </div>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="icon-btn -mt-1 -mr-1.5"
          >
            <X className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      {/* Horizontal pill tab bar (DeepSeek style) */}
      <div className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line/70 px-5 pb-3">
        <div role="tablist" aria-label="系统设置分组" className="flex items-center gap-1">
          {SETTINGS_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                  active
                    ? "bg-chip-active-bg text-chip-active-text"
                    : "text-ink-2 hover:bg-surface hover:text-ink"
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable modal body */}
      <div className="modal-body space-y-5">
        {toastMsg ? (
          <div className="notice notice-ok text-xs font-medium animate-fade-in">
            <CheckCircle2
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div role="alert" className="notice notice-danger text-xs animate-fade-in">
            <AlertTriangle
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {loading ? (
          /* Single-column skeleton matching modal body (zero CLS jump!) */
          <div className="space-y-4">
            <div className="skeleton h-28 w-full rounded-2xl" />
            <div className="skeleton h-40 w-full rounded-2xl" />
            <div className="skeleton h-32 w-full rounded-2xl" />
          </div>
        ) : activeTab === "profile" && profile ? (
          <div className="space-y-4">
            {/* Allergen redline */}
            <div className="rounded-2xl bg-danger-soft/80 p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-danger-strong">
                  <ShieldAlert
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>过敏原红线</span>
                </div>
                <span className="text-[11px] text-danger-strong/80">
                  严格拦截，绝不推荐
                </span>
              </div>
              <TagEditor
                values={profile.allergens}
                placeholder="输入过敏原（如花生、虾、牛奶、麸质）后回车"
                tone="danger"
                onChange={(allergens) =>
                  updateProfileField({ ...profile, allergens }, true)
                }
              />
            </div>

            <div className="list-group">
              {/* Dislikes & Tastes */}
              <div className="grid divide-y divide-line/70 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                <div className="space-y-2.5 px-4 py-4">
                  <p className="text-sm font-medium text-ink">长期忌口</p>
                  <TagEditor
                    values={profile.dislikes}
                    placeholder="如：香菜、内脏、苦瓜"
                    onChange={(dislikes) =>
                      updateProfileField({ ...profile, dislikes }, true)
                    }
                  />
                </div>
                <div className="space-y-2.5 px-4 py-4">
                  <p className="text-sm font-medium text-ink">口味偏好</p>
                  <TagEditor
                    values={profile.tastes}
                    placeholder="如：清淡、微辣、家常、低脂"
                    tone="accent"
                    onChange={(tastes) =>
                      updateProfileField({ ...profile, tastes }, true)
                    }
                  />
                </div>
              </div>

              {/* Default servings */}
              <div className="list-row flex-wrap">
                <div>
                  <label
                    htmlFor="profile-default-servings"
                    className="text-sm font-medium text-ink"
                  >
                    默认用餐人数
                  </label>
                  <p className="text-xs text-ink-3">1–20 人</p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    id="profile-default-servings"
                    type="number"
                    min={1}
                    max={20}
                    value={servingsDraft}
                    onChange={(e) => handleServingsChange(e.target.value)}
                    onBlur={handleServingsBlur}
                    className="input input-on-subtle h-10 w-24 text-center tabular-nums md:h-9"
                  />
                  <span className="text-xs text-ink-2">人</span>
                </div>
              </div>

              {/* Max prep minutes */}
              <div className="list-row flex-wrap">
                <div>
                  <label
                    htmlFor="profile-max-prep"
                    className="text-sm font-medium text-ink"
                  >
                    默认烹饪耗时上限
                  </label>
                  <p className="text-xs text-ink-3">留空表示不限制（5–240 分钟）</p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    id="profile-max-prep"
                    type="number"
                    min={5}
                    max={240}
                    value={maxPrepDraft}
                    onChange={(e) => handleMaxPrepChange(e.target.value)}
                    onBlur={handleMaxPrepBlur}
                    placeholder="不限"
                    className="input input-on-subtle h-10 w-24 text-center tabular-nums md:h-9"
                  />
                  <span className="text-xs text-ink-2">分钟</span>
                </div>
              </div>

              {/* Appliances */}
              <div className="space-y-3 px-4 py-4">
                <p className="text-sm font-medium text-ink">可用厨具</p>
                <div className="flex flex-wrap gap-1.5">
                  {Array.from(
                    new Set([...COMMON_APPLIANCES, ...profile.appliances]),
                  ).map((app) => {
                    const active = profile.appliances.includes(app);
                    return (
                      <button
                        key={app}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          updateProfileField(
                            {
                              ...profile,
                              appliances: active
                                ? profile.appliances.filter((a) => a !== app)
                                : [...profile.appliances, app],
                            },
                            true,
                          )
                        }
                        className="pill h-9 px-3.5 md:h-8 md:px-3"
                      >
                        {active ? (
                          <Check
                            className="h-3 w-3 text-accent"
                            aria-hidden="true"
                          />
                        ) : null}
                        {app}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Pantry staples */}
              <div className="space-y-3 px-4 py-4">
                <div>
                  <p className="text-sm font-medium text-ink">常备基础调料</p>
                  <p className="mt-0.5 text-xs text-ink-3">
                    点选家中常备调料，不占用冰箱库存列表
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {Array.from(
                    new Set([
                      ...COMMON_STAPLES,
                      ...profile.pantryStaples.map((s) => s.name),
                    ]),
                  ).map((stapleName) => {
                    const found = profile.pantryStaples.find(
                      (s) => s.name === stapleName,
                    );
                    const active = found?.available === true;
                    return (
                      <button
                        key={stapleName}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleStaple(stapleName)}
                        className={`inline-flex h-9 cursor-pointer items-center gap-1 rounded-full px-3.5 text-xs font-medium transition-colors active:scale-95 md:h-8 md:px-3 ${
                          active
                            ? "bg-accent-soft text-accent"
                            : "bg-canvas text-ink-2 hover:bg-hover hover:text-ink"
                        }`}
                      >
                        {active ? (
                          <Check className="h-3 w-3" aria-hidden="true" />
                        ) : null}
                        {stapleName}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2 pt-0.5">
                  <input
                    type="text"
                    value={newStapleName}
                    onChange={(e) => setNewStapleName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomStaple();
                      }
                    }}
                    placeholder="补充其他常备调料（如豆瓣酱、黑胡椒）"
                    className="input input-on-subtle h-10 flex-1 text-base md:h-8 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={addCustomStaple}
                    disabled={!newStapleName.trim()}
                    className="btn btn-secondary btn-sm h-10 md:h-8"
                  >
                    添加调料
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : activeTab === "meals" ? (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="section-title">近 14 天餐食记录</h3>
                <p className="section-desc">
                  最近 5 天吃过的菜会自动参与去重，减少连续重样推荐。
                </p>
              </div>
              <span className="badge tabular-nums">{mealLogs.length} 条</span>
            </div>

            <div className="list-group">
              <form
                onSubmit={(e) => void handleAddMealLog(e)}
                className="grid gap-2 bg-subtle/50 px-4 py-3.5 sm:grid-cols-6"
              >
                <input
                  type="text"
                  value={mealTitle}
                  onChange={(e) => setMealTitle(e.target.value)}
                  placeholder="补录菜名（如：番茄炒蛋）"
                  className="input input-on-subtle h-10 text-base sm:col-span-2 md:h-8 md:text-xs"
                />
                <select
                  aria-label="餐次"
                  value={mealSlot}
                  onChange={(e) => setMealSlot(e.target.value as MealSlot)}
                  className="input input-on-subtle h-10 px-3 text-base md:h-8 md:px-2.5 md:text-xs"
                >
                  {(Object.keys(MEAL_SLOT_LABELS) as MealSlot[]).map((slot) => (
                    <option key={slot} value={slot}>
                      {MEAL_SLOT_LABELS[slot]}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={mealNotes}
                  onChange={(e) => setMealNotes(e.target.value)}
                  placeholder="备注（可选）"
                  className="input input-on-subtle h-10 text-base sm:col-span-2 md:h-8 md:text-xs"
                />
                <button
                  type="submit"
                  disabled={addingMeal || !mealTitle.trim()}
                  className="btn btn-primary btn-sm h-10 w-full md:h-8"
                >
                  {addingMeal ? (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  补录
                </button>
              </form>

              {mealLogs.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-ink-3">
                  近 14 天暂无餐食记录
                </div>
              ) : (
                mealLogs.map((log) => (
                  <div key={log.id} className="list-row py-3 text-xs">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13.5px] font-medium text-ink">
                          {log.title}
                        </span>
                        <span className="badge">
                          {MEAL_SLOT_LABELS[log.mealSlot]}
                        </span>
                        <span className="text-[11.5px] text-ink-3 tabular-nums">
                          {formatDateShort(log.mealDate)}
                        </span>
                      </div>
                      {log.notes ? (
                        <p className="mt-0.5 text-ink-2">{log.notes}</p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteMealLog(log.id)}
                      aria-label={`删除餐食记录 ${log.title}`}
                      className="icon-btn text-ink-3 hover:bg-danger-soft hover:text-danger-strong"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : activeTab === "account" ? (
          <div className="space-y-6">
            {/* DeepSeek-style 3-card Theme Selector */}
            <section className="space-y-2.5">
              <h3 className="section-title">主题</h3>
              <div
                role="group"
                aria-label="界面主题选择"
                className="grid grid-cols-3 gap-2.5"
              >
                {THEME_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  const selected = themePref === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setThemePref(opt.value)}
                      className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border px-3 py-4 text-xs font-medium transition-colors ${
                        selected
                          ? "border-accent bg-accent-soft/60 text-accent"
                          : "border-line bg-subtle text-ink-2 hover:bg-surface hover:text-ink"
                      }`}
                    >
                      <Icon className="h-5 w-5" strokeWidth={1.75} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Onboarding replay */}
            {onReplayOnboarding ? (
              <section className="list-group">
                <div className="list-row flex-wrap">
                  <div>
                    <p className="text-sm font-medium text-ink">新手引导</p>
                    <p className="text-xs text-ink-3">
                      重新通过 3 步卡片核对过敏原、厨具与常备调料
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={replayingOnboarding}
                    onClick={() => {
                      setReplayingOnboarding(true);
                      void onReplayOnboarding().finally(() =>
                        setReplayingOnboarding(false),
                      );
                    }}
                    className="btn btn-secondary btn-sm"
                  >
                    {replayingOnboarding ? (
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Sparkles
                        className="h-3.5 w-3.5 text-accent"
                        aria-hidden="true"
                      />
                    )}
                    重新查看新手引导
                  </button>
                </div>
              </section>
            ) : null}

            {/* Account Token Credits */}
            <section
              data-testid="profile-credits-section"
              className="space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="section-title">账号额度</h3>
                  <p className="section-desc">
                    按实际对话与识图用量扣减，失败、取消或缓存命中自动全额退还。
                  </p>
                </div>
                {creditView ? (
                  <span className="badge badge-accent tabular-nums">
                    可用 {formatCredits(getAvailableCredits(creditView.account))}
                  </span>
                ) : null}
              </div>

              {creditView ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="surface-card p-3.5">
                      <p className="text-xs text-ink-3">可用余额</p>
                      <p
                        data-testid="credits-available"
                        className="stat-value mt-1 text-xl text-accent"
                      >
                        {formatCredits(getAvailableCredits(creditView.account))}
                      </p>
                    </div>
                    <div className="surface-card p-3.5">
                      <p className="text-xs text-ink-3">当前冻结中</p>
                      <p
                        data-testid="credits-frozen"
                        className={`stat-value mt-1 text-xl ${
                          creditView.account.frozenCredits > 0
                            ? "text-warn"
                            : "text-ink-2"
                        }`}
                      >
                        {formatCredits(creditView.account.frozenCredits)}
                      </p>
                    </div>
                    <div className="surface-card p-3.5">
                      <p className="text-xs text-ink-3">累计已消耗</p>
                      <p
                        data-testid="credits-consumed"
                        className="stat-value mt-1 text-xl"
                      >
                        {formatCredits(creditView.account.totalConsumedCredits)}
                      </p>
                    </div>
                    <div className="surface-card p-3.5">
                      <p className="text-xs text-ink-3">账户总额度</p>
                      <p
                        data-testid="credits-balance"
                        className="stat-value mt-1 text-xl"
                      >
                        {formatCredits(creditView.account.balanceCredits)}
                      </p>
                    </div>
                  </div>

                  <div className="list-group">
                    <div className="flex items-center justify-between bg-subtle/60 px-4 py-2.5">
                      <span className="text-xs font-medium text-ink-2">
                        近期额度流水
                      </span>
                      <span className="text-[11px] text-ink-3 tabular-nums">
                        最近 {creditView.recentLedger.length} 条
                      </span>
                    </div>

                    {creditView.recentLedger.length === 0 ? (
                      <div className="px-4 py-6 text-center text-xs text-ink-3">
                        暂无额度变动记录
                      </div>
                    ) : (
                      creditView.recentLedger.map((entry) => (
                        <div key={entry.id} className="list-row py-2.5 text-xs">
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`badge ${getCreditLedgerBadgeClass(entry.type)}`}
                              >
                                {CREDIT_LEDGER_TYPE_LABELS[entry.type]}
                              </span>
                              <span className="font-medium text-ink">
                                {entry.reason || "系统额度变更"}
                              </span>
                            </div>
                            <p className="text-[11px] text-ink-3 tabular-nums">
                              {formatDateShort(entry.createdAt)}{" "}
                              {formatTimeShort(entry.createdAt)} · 变动后余额{" "}
                              {formatCredits(entry.balanceAfter)}
                            </p>
                          </div>
                          <span
                            className={`shrink-0 font-mono text-[13px] font-semibold tabular-nums ${
                              entry.amountCredits > 0
                                ? "text-ok"
                                : entry.amountCredits < 0
                                  ? "text-ink"
                                  : "text-ink-3"
                            }`}
                          >
                            {formatCreditDelta(entry.amountCredits)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </section>
          </div>
        ) : (
          /* Reminders & Privacy tab */
          <div className="space-y-6">
            <section className="space-y-3">
              <div>
                <h3 className="section-title">临期食材提醒（Webhook 轻推送）</h3>
                <p className="section-desc">
                  有食材快过期时每天按设定时间提醒 1 次，仅支持公网 HTTPS 地址，地址与密钥加密存服务端。
                </p>
              </div>

              <form
                onSubmit={(e) => void handleSaveReminders(e)}
                className="list-group"
              >
                <div className="list-row">
                  <label
                    htmlFor="reminder-enabled"
                    className="cursor-pointer text-sm font-medium text-ink"
                  >
                    启用每日临期提醒
                  </label>
                  <input
                    id="reminder-enabled"
                    type="checkbox"
                    checked={reminderEnabled}
                    onChange={(e) => setReminderEnabled(e.target.checked)}
                    className="checkbox accent-accent"
                  />
                </div>

                <div className="grid gap-3.5 px-4 py-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className="label" htmlFor="reminder-channel">
                      推送通道格式
                    </label>
                    <select
                      id="reminder-channel"
                      value={reminderChannel}
                      onChange={(e) => {
                        const nextChannel = e.target.value as ReminderChannel;
                        setReminderChannel(nextChannel);
                        if (nextChannel !== "feishu") {
                          setClearSigningSecret(false);
                        }
                      }}
                      className="input input-on-subtle h-10 text-base md:h-9 md:text-xs"
                    >
                      {(
                        Object.keys(
                          REMINDER_CHANNEL_LABELS,
                        ) as ReminderChannel[]
                      ).map((ch) => (
                        <option key={ch} value={ch}>
                          {REMINDER_CHANNEL_LABELS[ch]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="label" htmlFor="reminder-within-days">
                      提前提醒天数（1–14）
                    </label>
                    <input
                      id="reminder-within-days"
                      type="number"
                      min={1}
                      max={14}
                      value={reminderWithinDaysDraft}
                      onChange={(e) =>
                        setReminderWithinDaysDraft(e.target.value)
                      }
                      onBlur={() => {
                        const parsed = Math.trunc(
                          Number(reminderWithinDaysDraft.trim()),
                        );
                        const clamped =
                          reminderWithinDaysDraft.trim() &&
                          Number.isFinite(parsed)
                            ? Math.max(1, Math.min(14, parsed))
                            : 3;
                        setReminderWithinDaysDraft(String(clamped));
                      }}
                      className="input input-on-subtle h-10 text-base tabular-nums md:h-9 md:text-xs"
                    />
                  </div>

                  <div>
                    <label className="label" htmlFor="reminder-hour">
                      每日提醒整点（0–23）
                    </label>
                    <input
                      id="reminder-hour"
                      type="number"
                      min={0}
                      max={23}
                      value={reminderHourDraft}
                      onChange={(e) => setReminderHourDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = Math.trunc(
                          Number(reminderHourDraft.trim()),
                        );
                        const clamped =
                          reminderHourDraft.trim() && Number.isFinite(parsed)
                            ? Math.max(0, Math.min(23, parsed))
                            : 18;
                        setReminderHourDraft(String(clamped));
                      }}
                      className="input input-on-subtle h-10 text-base tabular-nums md:h-9 md:text-xs"
                    />
                  </div>

                  <div>
                    <label className="label" htmlFor="reminder-timezone">
                      时区
                    </label>
                    <input
                      id="reminder-timezone"
                      type="text"
                      value={reminderTimezone}
                      onChange={(e) => setReminderTimezone(e.target.value)}
                      placeholder={detectBrowserTimezone()}
                      className="input input-on-subtle h-10 font-mono text-base md:h-9 md:text-xs"
                    />
                  </div>
                </div>

                <div className="space-y-3.5 px-4 py-4">
                  <div className="grid gap-3.5 sm:grid-cols-2">
                    <div>
                      <label className="label" htmlFor="reminder-webhook-url">
                        Webhook HTTPS 地址
                      </label>
                      <div className="relative">
                        <input
                          id="reminder-webhook-url"
                          type={showWebhookUrl ? "text" : "password"}
                          autoComplete="off"
                          value={webhookUrlInput}
                          onChange={(e) => setWebhookUrlInput(e.target.value)}
                          placeholder={
                            reminderView?.webhookUrlConfigured
                              ? `已保存 ${reminderView.webhookUrlMasked ?? "HTTPS"}（留空保持不变）`
                              : "https://open.feishu.cn/open-apis/bot/v2/hook/..."
                          }
                          className="input input-on-subtle h-10 pr-9 font-mono text-base md:h-9 md:text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => setShowWebhookUrl((v) => !v)}
                          aria-label={showWebhookUrl ? "隐藏地址" : "显示地址"}
                          className="icon-btn icon-btn-sm absolute top-1/2 right-1.5 -translate-y-1/2 text-ink-3 hover:text-ink"
                        >
                          {showWebhookUrl ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="label" htmlFor="reminder-auth-secret">
                        Bearer 鉴权密钥（可选）
                      </label>
                      <input
                        id="reminder-auth-secret"
                        type="password"
                        autoComplete="off"
                        value={webhookAuthSecretInput}
                        onChange={(e) =>
                          setWebhookAuthSecretInput(e.target.value)
                        }
                        placeholder={
                          reminderView?.authSecretConfigured
                            ? "已保存鉴权密钥（留空保持不变）"
                            : "如目标 Webhook 需要 Authorization Bearer"
                        }
                        className="input input-on-subtle h-10 font-mono text-base md:h-9 md:text-xs"
                      />
                    </div>
                  </div>

                  {reminderChannel === "feishu" ? (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <label
                          className="label !mb-0"
                          htmlFor="reminder-signing-secret"
                        >
                          签名校验密钥（可选）
                        </label>
                        {reminderView?.signingSecretConfigured ? (
                          <button
                            type="button"
                            onClick={() => {
                              setClearSigningSecret((prev) => !prev);
                              setWebhookSigningSecretInput("");
                            }}
                            className="cursor-pointer text-xs font-medium text-ink-3 underline underline-offset-2 hover:text-ink"
                          >
                            {clearSigningSecret ? "取消清空" : "清空已存密钥"}
                          </button>
                        ) : null}
                      </div>
                      <input
                        id="reminder-signing-secret"
                        type="password"
                        autoComplete="off"
                        value={webhookSigningSecretInput}
                        onChange={(e) => {
                          setWebhookSigningSecretInput(e.target.value);
                          if (
                            e.target.value.trim().length > 0 &&
                            clearSigningSecret
                          ) {
                            setClearSigningSecret(false);
                          }
                        }}
                        placeholder={
                          clearSigningSecret
                            ? "保存后将清空已存签名校验密钥"
                            : reminderView?.signingSecretConfigured
                              ? "已保存签名校验密钥（留空保持不变）"
                              : "在飞书机器人安全设置开启「签名校验」后复制密钥"
                        }
                        className="input input-on-subtle h-10 font-mono text-base md:h-9 md:text-xs"
                      />
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 bg-subtle/60 px-4 py-3">
                  <div className="min-w-0 text-xs text-ink-2">
                    {reminderView && reminderView.lastStatus !== "never" ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`badge ${
                            reminderView.lastStatus === "sent"
                              ? "badge-ok"
                              : reminderView.lastStatus === "skipped_empty"
                                ? ""
                                : "badge-danger"
                          }`}
                        >
                          {reminderView.lastStatus === "sent"
                            ? "已送达"
                            : reminderView.lastStatus === "skipped_empty"
                              ? "无临期食材（已跳过）"
                              : "发送失败"}
                        </span>
                        {reminderView.lastSentLocalDate ? (
                          <span className="text-ink-3 tabular-nums">
                            {reminderView.lastSentLocalDate}
                          </span>
                        ) : null}
                        {reminderView.lastError ? (
                          <span className="text-danger-strong">
                            {reminderView.lastError}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="text-ink-3">尚未触发推送</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={
                        testingReminder || !reminderView?.webhookUrlConfigured
                      }
                      onClick={() => void handleSendTestReminder()}
                      className="btn btn-secondary btn-sm"
                    >
                      {testingReminder ? (
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      发送测试提醒
                    </button>
                    <button
                      type="submit"
                      disabled={savingReminder}
                      className="btn btn-primary btn-sm"
                    >
                      {savingReminder ? (
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Save className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      保存提醒设置
                    </button>
                  </div>
                </div>
              </form>
            </section>

            <section className="space-y-3">
              <div>
                <h3 className="section-title">数据与隐私</h3>
                <p className="section-desc">
                  可随时清理已入库或失败的小票原图释放空间，已有食材与餐食记录不受影响。
                </p>
              </div>

              <div className="list-group">
                <div className="list-row flex-wrap">
                  <p className="text-sm font-medium text-ink">
                    清理已确认小票原图
                  </p>
                  {confirmingPurge ? (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-danger-strong">
                        确认清理？
                      </span>
                      <button
                        type="button"
                        disabled={purgingReceipts}
                        onClick={() => void handlePurgeReceipts()}
                        className="btn btn-danger btn-sm"
                      >
                        {purgingReceipts ? (
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        确认清理
                      </button>
                      <button
                        type="button"
                        disabled={purgingReceipts}
                        onClick={() => setConfirmingPurge(false)}
                        className="btn btn-secondary btn-sm"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={
                        purgingReceipts ||
                        !receiptStats ||
                        receiptStats.purgeableCount === 0
                      }
                      onClick={() => setConfirmingPurge(true)}
                      className="btn btn-danger btn-sm"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      一键清理已确认原图
                    </button>
                  )}
                </div>

                {receiptStats ? (
                  <div className="grid grid-cols-3 divide-x divide-line bg-subtle/50 text-center text-xs">
                    <div className="px-3 py-3.5">
                      <p className="text-ink-3">云端留存原图</p>
                      <p className="stat-value mt-1 text-base">
                        {receiptStats.unpurgedCount} 张
                      </p>
                      <p className="mt-0.5 text-[11px] text-ink-3 tabular-nums">
                        {formatBytes(receiptStats.unpurgedBytes)}
                      </p>
                    </div>
                    <div className="px-3 py-3.5">
                      <p className="text-ink-3">当前可安全清理</p>
                      <p className="stat-value mt-1 text-base text-warn">
                        {receiptStats.purgeableCount} 张
                      </p>
                      <p className="mt-0.5 text-[11px] text-ink-3 tabular-nums">
                        {formatBytes(receiptStats.purgeableBytes)}
                      </p>
                    </div>
                    <div className="px-3 py-3.5">
                      <p className="text-ink-3">累计已清理</p>
                      <p className="stat-value mt-1 text-base text-ok">
                        {receiptStats.purgedCount} 张
                      </p>
                      <p className="mt-0.5 text-[11px] text-ink-3">
                        元数据已保留
                      </p>
                    </div>
                  </div>
                ) : null}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
