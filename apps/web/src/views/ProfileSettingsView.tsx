import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Loader2,
  Plus,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Utensils,
  X,
} from "lucide-react";
import type {
  MealLog,
  MealSlot,
  PantryStaple,
  ProviderKind,
  ProviderSettingsView,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderSettingsView,
  UserProfile,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import {
  formatDateShort,
  MEAL_SLOT_LABELS,
  REMINDER_CHANNEL_LABELS,
} from "../lib/format";

interface ProfileSettingsViewProps {
  onSettingsUpdated: () => void;
  onReplayOnboarding?: () => Promise<void>;
}

const PROVIDER_LABELS: Record<ProviderKind, string> = {
  deepseek: "DeepSeek（默认推荐）",
  openai_compatible: "OpenAI 兼容接口",
  gemini: "Google Gemini",
  anthropic: "Anthropic Claude",
};

const QUICK_APPLIANCES = [
  "燃气灶",
  "电饭煲",
  "空气炸锅",
  "微波炉",
  "烤箱",
  "电磁炉",
  "电压力锅",
  "破壁机",
];

const QUICK_STAPLES = [
  "盐",
  "食用油",
  "生抽",
  "老抽",
  "蚝油",
  "料酒",
  "醋",
  "白糖",
  "淀粉",
  "蒜",
  "姜",
  "葱",
];

function TagEditor({
  label,
  hint,
  values,
  placeholder,
  tone = "neutral",
  onChange,
}: {
  label: string;
  hint?: string;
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
    <div className="space-y-2">
      {label || hint ? (
        <div>
          {label ? <label className="label mb-0.5">{label}</label> : null}
          {hint ? <p className="hint mt-0">{hint}</p> : null}
        </div>
      ) : null}
      <div className="flex min-h-[28px] flex-wrap items-center gap-1.5">
        {values.map((val) => (
          <span
            key={val}
            className={`chip font-medium ${chipStyle}`}
          >
            {val}
            <button
              type="button"
              onClick={() => onChange(values.filter((v) => v !== val))}
              aria-label={`移除 ${val}`}
              className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-black/10"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {values.length === 0 ? (
          <span className="text-xs text-ink-3">暂无</span>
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
          className="input h-10 flex-1 text-base md:h-8 md:text-xs"
        />
        <button
          type="button"
          onClick={addValue}
          className="btn btn-secondary"
        >
          <Plus className="h-3.5 w-3.5" />
          添加
        </button>
      </div>
    </div>
  );
}

export function ProfileSettingsView({
  onSettingsUpdated,
  onReplayOnboarding,
}: ProfileSettingsViewProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [replayingOnboarding, setReplayingOnboarding] = useState(false);

  // Profile state
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [newStapleName, setNewStapleName] = useState("");

  // Meal logs state
  const [mealLogs, setMealLogs] = useState<MealLog[]>([]);
  const [mealTitle, setMealTitle] = useState("");
  const [mealSlot, setMealSlot] = useState<MealSlot>("dinner");
  const [mealNotes, setMealNotes] = useState("");
  const [addingMeal, setAddingMeal] = useState(false);

  // Provider settings state (write-only API key inputs; never stored in browser storage)
  const [providerView, setProviderView] =
    useState<ProviderSettingsView | null>(null);
  const [providerKind, setProviderKind] = useState<ProviderKind>("deepseek");
  const [baseUrl, setBaseUrl] = useState("");
  const [chatModel, setChatModel] = useState("deepseek-chat");
  const [visionModel, setVisionModel] = useState("deepseek-flash");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showVisionOverride, setShowVisionOverride] = useState(false);
  const [visionProvider, setVisionProvider] = useState<ProviderKind | "">("");
  const [visionBaseUrl, setVisionBaseUrl] = useState("");
  const [visionApiKeyInput, setVisionApiKeyInput] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);

  // Privacy / receipt storage state
  const [receiptStats, setReceiptStats] = useState<ReceiptStorageStats | null>(
    null,
  );
  const [purgingReceipts, setPurgingReceipts] = useState(false);

  // Expiring Webhook reminder state (write-only URL/Secret inputs)
  const [reminderView, setReminderView] =
    useState<ReminderSettingsView | null>(null);
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderChannel, setReminderChannel] =
    useState<ReminderChannel>("generic_json");
  const [reminderWithinDays, setReminderWithinDays] = useState(3);
  const [reminderHour, setReminderHour] = useState(18);
  const [reminderTimezone, setReminderTimezone] = useState("Asia/Shanghai");
  const [webhookUrlInput, setWebhookUrlInput] = useState("");
  const [webhookAuthSecretInput, setWebhookAuthSecretInput] = useState("");
  const [savingReminder, setSavingReminder] = useState(false);
  const [testingReminder, setTestingReminder] = useState(false);

  function showToast(msg: string) {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? null : cur));
    }, 3500);
  }

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [p, logs, settings, stats, reminders] = await Promise.all([
        api.getProfile(),
        api.listMealLogs(14, 50),
        api.getProviderSettings(),
        api.getReceiptStorageStats(),
        api.getReminderSettings(),
      ]);
      setProfile(p);
      setMealLogs(logs);
      setProviderView(settings);
      setReceiptStats(stats);
      setReminderView(reminders);
      setReminderEnabled(reminders.enabled);
      setReminderChannel(reminders.channel);
      setReminderWithinDays(reminders.withinDays);
      setReminderHour(reminders.remindHour);
      setReminderTimezone(reminders.timezone);
      setProviderKind(settings.provider);
      setBaseUrl(settings.baseUrl ?? "");
      setChatModel(settings.chatModel);
      setVisionModel(settings.visionModel);
      setVisionProvider(settings.visionProvider ?? "");
      setVisionBaseUrl(settings.visionBaseUrl ?? "");
      setShowVisionOverride(
        Boolean(
          settings.visionProvider ||
            settings.visionBaseUrl ||
            settings.visionApiKeyConfigured,
        ),
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "加载画像与设置失败。",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveProfile() {
    if (!profile) return;
    setSavingProfile(true);
    setErrorMsg(null);
    try {
      const updated = await api.updateProfile({
        allergens: profile.allergens,
        dislikes: profile.dislikes,
        tastes: profile.tastes,
        defaultServings: profile.defaultServings,
        appliances: profile.appliances,
        pantryStaples: profile.pantryStaples,
        defaultMaxPrepMinutes: profile.defaultMaxPrepMinutes,
      });
      setProfile(updated);
      showToast("饮食画像已保存");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存画像失败。");
    } finally {
      setSavingProfile(false);
    }
  }

  function toggleStaple(name: string) {
    if (!profile) return;
    const existing = profile.pantryStaples.find((s) => s.name === name);
    let next: PantryStaple[];
    if (existing) {
      next = profile.pantryStaples.map((s) =>
        s.name === name ? { ...s, available: !s.available } : s,
      );
    } else {
      next = [...profile.pantryStaples, { name, available: true }];
    }
    setProfile({ ...profile, pantryStaples: next });
  }

  function addCustomStaple() {
    if (!profile) return;
    const trimmed = newStapleName.trim();
    if (!trimmed) return;
    if (!profile.pantryStaples.some((s) => s.name === trimmed)) {
      setProfile({
        ...profile,
        pantryStaples: [
          ...profile.pantryStaples,
          { name: trimmed, available: true },
        ],
      });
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

  async function handleSaveProvider(e: React.FormEvent) {
    e.preventDefault();
    setSavingProvider(true);
    setErrorMsg(null);
    try {
      const updated = await api.updateProviderSettings({
        provider: providerKind,
        baseUrl: baseUrl.trim() || undefined,
        chatModel: chatModel.trim() || "deepseek-chat",
        visionModel: visionModel.trim() || "deepseek-flash",
        apiKey: apiKeyInput.trim() || undefined,
        visionProvider: showVisionOverride ? visionProvider || null : null,
        visionBaseUrl: showVisionOverride
          ? visionBaseUrl.trim() || null
          : null,
        visionApiKey:
          showVisionOverride && visionApiKeyInput.trim()
            ? visionApiKeyInput.trim()
            : undefined,
      });
      setProviderView(updated);
      setApiKeyInput("");
      setVisionApiKeyInput("");
      onSettingsUpdated();
      showToast("模型 Provider 配置已安全保存至本地 secrets.json");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存模型设置失败。");
    } finally {
      setSavingProvider(false);
    }
  }

  async function handlePurgeReceipts() {
    setPurgingReceipts(true);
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
    setSavingReminder(true);
    setErrorMsg(null);
    try {
      const saved = await api.updateReminderSettings({
        enabled: reminderEnabled,
        channel: reminderChannel,
        withinDays: reminderWithinDays,
        remindHour: reminderHour,
        timezone: reminderTimezone.trim() || "Asia/Shanghai",
        ...(webhookUrlInput.trim()
          ? { webhookUrl: webhookUrlInput.trim() }
          : {}),
        ...(webhookAuthSecretInput.trim()
          ? { authSecret: webhookAuthSecretInput.trim() }
          : {}),
      });
      setReminderView(saved);
      setWebhookUrlInput("");
      setWebhookAuthSecretInput("");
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

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-canvas text-[13px] text-ink-3">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载画像与设置...
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-canvas">
      <div className="page">
        <div className="page-header">
          <div>
            <h2 className="page-title">我的画像、餐史与模型设置</h2>
            <p className="page-desc">
              长期饮食画像与近 5 天餐史会自动参与每轮推荐，过敏原由核心层强制拦截。
            </p>
          </div>
          {onReplayOnboarding ? (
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
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-accent" />
              )}
              重新查看新手引导
            </button>
          ) : null}
        </div>

        {/* Mobile quick-jump anchor bar */}
        <div className="no-scrollbar sticky top-0 z-20 -mx-4 mb-5 flex items-center gap-1.5 overflow-x-auto border-y border-line bg-canvas/95 px-4 py-2 backdrop-blur-md md:hidden">
          {[
            { id: "section-profile", label: "饮食画像" },
            { id: "section-meals", label: "餐食记录" },
            { id: "section-provider", label: "额度与 Key" },
            { id: "section-reminders", label: "临期提醒" },
            { id: "section-privacy", label: "原图清理" },
          ].map((nav) => (
            <button
              key={nav.id}
              type="button"
              onClick={() =>
                document
                  .getElementById(nav.id)
                  ?.scrollIntoView({ behavior: "smooth", block: "start" })
              }
              className="h-8 shrink-0 cursor-pointer rounded-full border border-line bg-subtle px-3 text-xs font-medium text-ink-2 transition-colors active:bg-muted"
            >
              {nav.label}
            </button>
          ))}
        </div>

        {toastMsg ? (
          <div className="notice notice-ok mb-5 text-xs font-medium">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div className="notice notice-danger mb-5 text-xs">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        <div className="space-y-6">
          {/* Section 1: User Profile & Allergen Redline */}
          {profile ? (
            <section id="section-profile" className="card card-pad scroll-mt-14 space-y-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="section-title">饮食画像与安全红线</h3>
                  <p className="section-desc">
                    过敏原、忌口、厨具与常备调料会在推荐时自动生效。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={savingProfile}
                  onClick={() => void handleSaveProfile()}
                  className="btn btn-primary"
                >
                  {savingProfile ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  保存画像
                </button>
              </div>

              {/* Allergen redline box */}
              <div className="rounded-lg border border-danger-strong/20 bg-danger-soft/60 p-4">
                <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-danger-strong">
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                  过敏原红线（硬性禁止推荐与拦截）
                </div>
                <TagEditor
                  label=""
                  hint="例如：花生、虾、牛奶、麸质。系统核心层会对已知过敏原执行确定性拦截。"
                  values={profile.allergens}
                  placeholder="输入过敏原后回车添加"
                  tone="danger"
                  onChange={(allergens) =>
                    setProfile({ ...profile, allergens })
                  }
                />
              </div>

              <div className="grid gap-5 sm:grid-cols-2">
                <TagEditor
                  label="长期忌口"
                  values={profile.dislikes}
                  placeholder="例如：香菜、内脏、苦瓜"
                  onChange={(dislikes) => setProfile({ ...profile, dislikes })}
                />
                <TagEditor
                  label="口味偏好"
                  values={profile.tastes}
                  placeholder="例如：清淡、微辣、家常、低脂"
                  tone="accent"
                  onChange={(tastes) => setProfile({ ...profile, tastes })}
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label">默认用餐人数</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={profile.defaultServings}
                    onChange={(e) =>
                      setProfile({
                        ...profile,
                        defaultServings: Math.max(
                          1,
                          Math.min(20, Number(e.target.value) || 1),
                        ),
                      })
                    }
                    className="input tabular-nums"
                  />
                </div>
                <div>
                  <label className="label">
                    默认烹饪耗时上限（分钟，留空不限）
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={240}
                    value={profile.defaultMaxPrepMinutes ?? ""}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      setProfile({
                        ...profile,
                        defaultMaxPrepMinutes: val ? Number(val) : null,
                      });
                    }}
                    placeholder="例如：30"
                    className="input tabular-nums"
                  />
                </div>
              </div>

              {/* Appliances */}
              <div className="space-y-2">
                <label className="label mb-0">可用厨具</label>
                <div className="flex flex-wrap gap-1.5">
                  {Array.from(
                    new Set([...QUICK_APPLIANCES, ...profile.appliances]),
                  ).map((app) => {
                    const active = profile.appliances.includes(app);
                    return (
                      <button
                        key={app}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          setProfile({
                            ...profile,
                            appliances: active
                              ? profile.appliances.filter((a) => a !== app)
                              : [...profile.appliances, app],
                          })
                        }
                        className={`h-9 cursor-pointer rounded-full border px-3.5 text-xs font-medium transition-colors active:scale-95 md:h-7 md:px-3 ${
                          active
                            ? "border-ink bg-ink text-white"
                            : "border-line bg-canvas text-ink-2 hover:border-line-strong hover:text-ink"
                        }`}
                      >
                        {app}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Pantry staples */}
              <div className="space-y-2">
                <label className="label mb-0">
                  常备基础调料（点选标记家里是否有）
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {Array.from(
                    new Set([
                      ...QUICK_STAPLES,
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
                        onClick={() => toggleStaple(stapleName)}
                        className={`h-9 cursor-pointer rounded-full border px-3.5 text-xs font-medium transition-colors active:scale-95 md:h-7 md:px-3 ${
                          active
                            ? "border-accent/30 bg-accent-soft text-accent"
                            : "border-line bg-canvas text-ink-3 hover:border-line-strong hover:text-ink-2"
                        }`}
                      >
                        {active ? "✓ " : ""}
                        {stapleName}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2 pt-1">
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
                    className="input h-10 flex-1 text-base md:h-8 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={addCustomStaple}
                    className="btn btn-secondary"
                  >
                    添加调料
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {/* Section 2: Recent Meal Logs */}
          <section id="section-meals" className="card card-pad scroll-mt-14 space-y-4">
            <div className="flex items-center gap-2">
              <Utensils className="h-4 w-4 text-ink-3" strokeWidth={1.75} />
              <h3 className="section-title">近 14 天餐食记录</h3>
            </div>

            <form
              onSubmit={(e) => void handleAddMealLog(e)}
              className="grid gap-2.5 sm:grid-cols-6 md:gap-2"
            >
              <input
                type="text"
                value={mealTitle}
                onChange={(e) => setMealTitle(e.target.value)}
                placeholder="补录一餐菜名（如：番茄炒蛋）"
                className="input h-10 text-base sm:col-span-2 md:h-8 md:text-xs"
              />
              <select
                value={mealSlot}
                onChange={(e) => setMealSlot(e.target.value as MealSlot)}
                className="input h-10 px-3 text-base md:h-8 md:px-2.5 md:text-xs"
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
                className="input h-10 text-base sm:col-span-2 md:h-8 md:text-xs"
              />
              <button
                type="submit"
                disabled={addingMeal || !mealTitle.trim()}
                className="btn btn-primary w-full"
              >
                {addingMeal ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                补录
              </button>
            </form>

            {mealLogs.length === 0 ? (
              <p className="py-4 text-center text-xs text-ink-3">
                近 14 天暂无餐食记录
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {mealLogs.map((log) => (
                  <li
                    key={log.id}
                    className="flex items-center justify-between gap-2 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">
                          {log.title}
                        </span>
                        <span className="badge">
                          {MEAL_SLOT_LABELS[log.mealSlot]}
                        </span>
                        <span className="text-[11px] text-ink-3 tabular-nums">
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
                      className="btn btn-ghost btn-icon text-ink-3 hover:bg-danger-soft hover:text-danger-strong"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Section 3: Model Quota & Optional Personal BYOK Provider Settings */}
          <section id="section-provider" className="card card-pad scroll-mt-14 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-ink-3" strokeWidth={1.75} />
                <h3 className="section-title">模型额度与个人 Key 设置</h3>
              </div>
              <span
                className={`badge ${
                  providerView?.quota?.source === "personal_key"
                    ? "badge-ok"
                    : providerView?.quota?.source === "shared_quota"
                      ? "badge-accent"
                      : ""
                }`}
              >
                {providerView?.quota?.source === "personal_key"
                  ? `个人 BYOK Key (${providerView.apiKeyMasked ?? "***"})`
                  : providerView?.quota?.source === "shared_quota"
                    ? "系统共享配额"
                    : "未配置模型 Key"}
              </span>
            </div>

            {providerView?.quota ? (
              <div
                className={`rounded-lg border p-3.5 text-xs ${
                  providerView.quota.source === "personal_key"
                    ? "border-ok/20 bg-ok-soft text-ok"
                    : providerView.quota.source === "shared_quota"
                      ? "border-line bg-subtle text-ink"
                      : "border-line bg-subtle text-ink-2"
                }`}
              >
                {providerView.quota.source === "personal_key" ? (
                  <p className="font-medium">
                    当前优先使用你的个人自带 API Key（BYOK），对话与小票识别不消耗系统共享配额。
                  </p>
                ) : providerView.quota.source === "shared_quota" ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-ink">
                        正在使用系统共享配额（免填 API Key 即可直接使用）
                      </span>
                      <span className="text-[11px] text-ink-3 tabular-nums">
                        每日 00:00（{providerView.quota.timezone}）重置 ·{" "}
                        {providerView.quota.resetDate}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="rounded-md border border-line bg-canvas px-3 py-2.5">
                        <div className="flex items-center justify-between text-[11px] text-ink-2">
                          <span>今日对话额度</span>
                          <span className="font-semibold text-ink tabular-nums">
                            {providerView.quota.dailyChatUsed} /{" "}
                            {providerView.quota.dailyChatLimit}
                          </span>
                        </div>
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-accent transition-all"
                            style={{
                              width: `${Math.min(
                                100,
                                providerView.quota.dailyChatLimit > 0
                                  ? (providerView.quota.dailyChatUsed /
                                      providerView.quota.dailyChatLimit) *
                                      100
                                  : 100,
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                      <div className="rounded-md border border-line bg-canvas px-3 py-2.5">
                        <div className="flex items-center justify-between text-[11px] text-ink-2">
                          <span>今日小票识别额度</span>
                          <span className="font-semibold text-ink tabular-nums">
                            {providerView.quota.dailyVisionUsed} /{" "}
                            {providerView.quota.dailyVisionLimit}
                          </span>
                        </div>
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-accent transition-all"
                            style={{
                              width: `${Math.min(
                                100,
                                providerView.quota.dailyVisionLimit > 0
                                  ? (providerView.quota.dailyVisionUsed /
                                      providerView.quota.dailyVisionLimit) *
                                      100
                                  : 100,
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p>
                    系统管理员尚未配置共享模型 Key。你可以联系管理员，或在下方填写个人 API Key（BYOK）直接使用。
                  </p>
                )}
              </div>
            ) : null}

            <p className="text-xs text-ink-3">
              下方为可选的个人 BYOK 配置：填入个人 API Key 后仅保存在你的独立隔离目录中（secrets.json），浏览器不保存也不回显明文密钥。
            </p>

            <form
              onSubmit={(e) => void handleSaveProvider(e)}
              className="space-y-4"
            >
              <div className="grid gap-3.5 sm:grid-cols-2">
                <div>
                  <label className="label">Provider</label>
                  <select
                    value={providerKind}
                    onChange={(e) =>
                      setProviderKind(e.target.value as ProviderKind)
                    }
                    className="input text-base md:text-xs"
                  >
                    {(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map(
                      (kind) => (
                        <option key={kind} value={kind}>
                          {PROVIDER_LABELS[kind]}
                        </option>
                      ),
                    )}
                  </select>
                </div>
                <div>
                  <label className="label">
                    自定义 Base URL（可选，DeepSeek 留空默认官方端点）
                  </label>
                  <input
                    type="url"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.deepseek.com"
                    className="input text-base md:text-xs"
                  />
                </div>
              </div>

              <div className="grid gap-3.5 sm:grid-cols-2">
                <div>
                  <label className="label">对话模型（chatModel）</label>
                  <input
                    type="text"
                    required
                    value={chatModel}
                    onChange={(e) => setChatModel(e.target.value)}
                    placeholder="deepseek-chat"
                    className="input font-mono text-base md:text-xs"
                  />
                </div>
                <div>
                  <label className="label">小票视觉模型（visionModel）</label>
                  <input
                    type="text"
                    required
                    value={visionModel}
                    onChange={(e) => setVisionModel(e.target.value)}
                    placeholder="deepseek-flash"
                    className="input font-mono text-base md:text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="label">
                  API Key（只写提交；留空表示保持当前密钥不变）
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    providerView?.apiKeyConfigured
                      ? `当前已保存：${providerView.apiKeyMasked ?? "***"}（留空不修改）`
                      : "sk-..."
                  }
                  className="input font-mono text-base md:text-xs"
                />
              </div>

              {/* Optional vision provider override */}
              <div className="rounded-lg border border-line bg-subtle p-3.5">
                <button
                  type="button"
                  onClick={() => setShowVisionOverride((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between text-xs font-medium text-ink-2 hover:text-ink"
                >
                  <span>高级：为小票视觉识别单独指定不同 Provider（可选）</span>
                  {showVisionOverride ? (
                    <ChevronUp className="h-4 w-4 text-ink-3" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-ink-3" />
                  )}
                </button>

                {showVisionOverride ? (
                  <div className="mt-3.5 grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className="label">视觉 Provider</label>
                      <select
                        value={visionProvider}
                        onChange={(e) =>
                          setVisionProvider(
                            e.target.value as ProviderKind | "",
                          )
                        }
                        className="input h-8 text-xs"
                      >
                        <option value="">跟随主 Provider</option>
                        {(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map(
                          (kind) => (
                            <option key={kind} value={kind}>
                              {PROVIDER_LABELS[kind]}
                            </option>
                          ),
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="label">视觉 Base URL</label>
                      <input
                        type="url"
                        value={visionBaseUrl}
                        onChange={(e) => setVisionBaseUrl(e.target.value)}
                        placeholder="留空跟随默认"
                        className="input h-8 text-xs"
                      />
                    </div>
                    <div>
                      <label className="label">独立视觉 API Key（可选）</label>
                      <input
                        type="password"
                        autoComplete="off"
                        value={visionApiKeyInput}
                        onChange={(e) => setVisionApiKeyInput(e.target.value)}
                        placeholder={
                          providerView?.visionApiKeyConfigured
                            ? `已保存 ${providerView.visionApiKeyMasked ?? "***"}`
                            : "留空复用主 Key"
                        }
                        className="input h-8 font-mono text-xs"
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingProvider}
                  className="btn btn-primary w-full sm:w-auto"
                >
                  {savingProvider ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  保存模型配置
                </button>
              </div>
            </form>
          </section>

          {/* Section 4: Expiring Webhook Reminders */}
          <section
            id="section-reminders"
            className="card card-pad scroll-mt-14 space-y-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="section-title flex items-center gap-2">
                  <Bell className="h-4 w-4 text-accent" />
                  临期食材提醒（Webhook 轻推送）
                </h3>
                <p className="section-desc">
                  仅当冰箱存在临期食材时，在设定整点每日主动推送 1 次极简摘要（零后台模型消耗）。Webhook 地址与密钥独立存于服务端，仅支持公网 HTTPS 地址并启用 SSRF 防护。
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
                <input
                  type="checkbox"
                  checked={reminderEnabled}
                  onChange={(e) => setReminderEnabled(e.target.checked)}
                  className="h-4 w-4 accent-accent"
                />
                启用每日临期提醒
              </label>
            </div>

            <form
              onSubmit={(e) => void handleSaveReminders(e)}
              className="space-y-4"
            >
              <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="label" htmlFor="reminder-channel">
                    推送通道格式
                  </label>
                  <select
                    id="reminder-channel"
                    value={reminderChannel}
                    onChange={(e) =>
                      setReminderChannel(e.target.value as ReminderChannel)
                    }
                    className="input h-9 text-xs"
                  >
                    {(
                      Object.keys(REMINDER_CHANNEL_LABELS) as ReminderChannel[]
                    ).map((ch) => (
                      <option key={ch} value={ch}>
                        {REMINDER_CHANNEL_LABELS[ch]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="label" htmlFor="reminder-within-days">
                    提前提醒天数
                  </label>
                  <input
                    id="reminder-within-days"
                    type="number"
                    min={1}
                    max={14}
                    value={reminderWithinDays}
                    onChange={(e) =>
                      setReminderWithinDays(
                        Math.max(1, Math.min(14, Number(e.target.value) || 3)),
                      )
                    }
                    className="input h-9 text-xs tabular-nums"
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
                    value={reminderHour}
                    onChange={(e) =>
                      setReminderHour(
                        Math.max(0, Math.min(23, Number(e.target.value) || 0)),
                      )
                    }
                    className="input h-9 text-xs tabular-nums"
                  />
                </div>

                <div>
                  <label className="label" htmlFor="reminder-timezone">
                    时区（IANA）
                  </label>
                  <input
                    id="reminder-timezone"
                    type="text"
                    value={reminderTimezone}
                    onChange={(e) => setReminderTimezone(e.target.value)}
                    placeholder="Asia/Shanghai"
                    className="input h-9 font-mono text-xs"
                  />
                </div>
              </div>

              <div className="grid gap-3.5 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="reminder-webhook-url">
                    Webhook HTTPS 地址（只写不回传）
                  </label>
                  <input
                    id="reminder-webhook-url"
                    type="password"
                    autoComplete="off"
                    value={webhookUrlInput}
                    onChange={(e) => setWebhookUrlInput(e.target.value)}
                    placeholder={
                      reminderView?.webhookUrlConfigured
                        ? `已保存 ${reminderView.webhookUrlMasked ?? "HTTPS"}（留空保持不变）`
                        : "https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    }
                    className="input h-9 font-mono text-xs"
                  />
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
                    onChange={(e) => setWebhookAuthSecretInput(e.target.value)}
                    placeholder={
                      reminderView?.authSecretConfigured
                        ? "已保存鉴权密钥（留空保持不变）"
                        : "如目标 Webhook 需要 Authorization Bearer"
                    }
                    className="input h-9 font-mono text-xs"
                  />
                </div>
              </div>

              {reminderView && reminderView.lastStatus !== "never" ? (
                <div className="rounded-lg border border-line bg-subtle px-3.5 py-2.5 text-xs text-ink-2">
                  <span>
                    最近状态：
                    <strong className="text-ink">
                      {reminderView.lastStatus === "sent"
                        ? "已送达"
                        : reminderView.lastStatus === "skipped_empty"
                          ? "无临期食材（已跳过）"
                          : "发送失败"}
                    </strong>
                  </span>
                  {reminderView.lastSentLocalDate ? (
                    <span className="ml-3 text-ink-3 tabular-nums">
                      最近送达日期：{reminderView.lastSentLocalDate}
                    </span>
                  ) : null}
                  {reminderView.lastError ? (
                    <p className="mt-1 text-danger-strong">
                      错误摘要：{reminderView.lastError}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={
                    testingReminder || !reminderView?.webhookUrlConfigured
                  }
                  onClick={() => void handleSendTestReminder()}
                  className="btn btn-secondary"
                >
                  {testingReminder ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  发送测试提醒
                </button>
                <button
                  type="submit"
                  disabled={savingReminder}
                  className="btn btn-primary"
                >
                  {savingReminder ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  保存提醒设置
                </button>
              </div>
            </form>
          </section>

          {/* Section 5: Privacy & Receipt Image Purge */}
          <section id="section-privacy" className="card card-pad scroll-mt-14 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="section-title">隐私与小票原图清理</h3>
                <p className="section-desc">
                  清理已确认或失败草稿对应的本地小票原图文件（待核对中的草稿受保护，已入库食材与历史记录不受影响）。
                </p>
              </div>
              <button
                type="button"
                disabled={
                  purgingReceipts ||
                  !receiptStats ||
                  receiptStats.purgeableCount === 0
                }
                onClick={() => void handlePurgeReceipts()}
                className="btn btn-danger"
              >
                {purgingReceipts ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                一键清理已确认原图
              </button>
            </div>

            {receiptStats ? (
              <div className="grid grid-cols-3 divide-x divide-line rounded-lg border border-line bg-subtle text-center text-xs">
                <div className="px-3 py-3">
                  <p className="text-ink-3">本地留存原图</p>
                  <p className="stat-value mt-1 text-base">
                    {receiptStats.unpurgedCount} 张
                  </p>
                  <p className="mt-0.5 text-[11px] text-ink-3 tabular-nums">
                    {formatBytes(receiptStats.unpurgedBytes)}
                  </p>
                </div>
                <div className="px-3 py-3">
                  <p className="text-ink-3">当前可安全清理</p>
                  <p className="stat-value mt-1 text-base text-warn">
                    {receiptStats.purgeableCount} 张
                  </p>
                  <p className="mt-0.5 text-[11px] text-ink-3 tabular-nums">
                    {formatBytes(receiptStats.purgeableBytes)}
                  </p>
                </div>
                <div className="px-3 py-3">
                  <p className="text-ink-3">累计已清理</p>
                  <p className="stat-value mt-1 text-base text-ok">
                    {receiptStats.purgedCount} 张
                  </p>
                  <p className="mt-0.5 text-[11px] text-ink-3">元数据已保留</p>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
