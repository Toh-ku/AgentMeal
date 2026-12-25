import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Coins,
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
  CreditAccountView,
  MealLog,
  MealSlot,
  ReceiptStorageStats,
  ReminderChannel,
  ReminderSettingsView,
  UserProfile,
} from "@agent-meal/protocol";
import { MobileSectionNav } from "../components/MobileSectionNav";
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
import { useToast } from "../lib/use-toast";

interface ProfileSettingsViewProps {
  onReplayOnboarding?: () => Promise<void>;
}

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
  onReplayOnboarding,
}: ProfileSettingsViewProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { toastMsg, showToast } = useToast();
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

  // Account token credits state
  const [creditView, setCreditView] = useState<CreditAccountView | null>(null);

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
      setMealLogs(logs);
      setCreditView(credits);
      setReceiptStats(stats);
      setReminderView(reminders);
      setReminderEnabled(reminders.enabled);
      setReminderChannel(reminders.channel);
      setReminderWithinDays(reminders.withinDays);
      setReminderHour(reminders.remindHour);
      setReminderTimezone(reminders.timezone);
      setClearSigningSecret(false);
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
    setProfile({
      ...profile,
      pantryStaples: togglePantryStaple(profile.pantryStaples, name),
    });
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
      const isFeishu = reminderChannel === "feishu";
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
            <h2 className="page-title">我的画像、餐史与偏好设置</h2>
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

        <MobileSectionNav
          items={[
            { id: "section-profile", label: "饮食画像" },
            { id: "section-meals", label: "餐食记录" },
            { id: "section-credits", label: "账号额度" },
            { id: "section-reminders", label: "临期提醒" },
            { id: "section-privacy", label: "原图清理" },
          ]}
        />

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
                    new Set([...COMMON_APPLIANCES, ...profile.appliances]),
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

          {/* Section 3: Account Token Credits & Recent Ledger */}
          <section
            id="section-credits"
            data-testid="profile-credits-section"
            className="card card-pad scroll-mt-14 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Coins className="h-4 w-4 text-ink-3" strokeWidth={1.75} />
                <h3 className="section-title">账号 Token 额度与消费流水</h3>
              </div>
              {creditView ? (
                <span className="badge badge-accent tabular-nums">
                  可用 {formatCredits(getAvailableCredits(creditView.account))}{" "}
                  Credits
                </span>
              ) : null}
            </div>

            {creditView ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-lg border border-line bg-subtle px-3.5 py-2.5">
                    <p className="text-[11px] text-ink-3">可用余额</p>
                    <p
                      data-testid="credits-available"
                      className="mt-1 text-base font-semibold text-ink tabular-nums"
                    >
                      {formatCredits(getAvailableCredits(creditView.account))}
                    </p>
                  </div>
                  <div className="rounded-lg border border-line bg-subtle px-3.5 py-2.5">
                    <p className="text-[11px] text-ink-3">当前冻结中</p>
                    <p
                      data-testid="credits-frozen"
                      className="mt-1 text-base font-semibold text-warn tabular-nums"
                    >
                      {formatCredits(creditView.account.frozenCredits)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-line bg-subtle px-3.5 py-2.5">
                    <p className="text-[11px] text-ink-3">累计已消耗</p>
                    <p
                      data-testid="credits-consumed"
                      className="mt-1 text-base font-semibold text-ink tabular-nums"
                    >
                      {formatCredits(creditView.account.totalConsumedCredits)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-line bg-subtle px-3.5 py-2.5">
                    <p className="text-[11px] text-ink-3">账户总额度</p>
                    <p
                      data-testid="credits-balance"
                      className="mt-1 text-base font-semibold text-ink tabular-nums"
                    >
                      {formatCredits(creditView.account.balanceCredits)}
                    </p>
                  </div>
                </div>

                <p className="text-[11px] text-ink-3">
                  每次发起对话或小票识别会先预冻结少量额度，任务完成后按真实 LLM Token 成本多退少补；失败、取消或缓存命中将全额退还冻结额度。
                </p>

                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-ink-2">
                    近期额度流水
                  </h4>
                  {creditView.recentLedger.length === 0 ? (
                    <p className="rounded-lg border border-line bg-subtle py-4 text-center text-xs text-ink-3">
                      暂无额度变动记录
                    </p>
                  ) : (
                    <div className="divide-y divide-line rounded-lg border border-line">
                      {creditView.recentLedger.map((entry) => (
                        <div
                          key={entry.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                        >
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
                              {formatCredits(entry.balanceAfter)}（冻结{" "}
                              {formatCredits(entry.frozenAfter)}）
                            </p>
                          </div>
                          <span
                            className={`font-mono font-semibold tabular-nums ${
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
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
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
                    onChange={(e) => {
                      const nextChannel = e.target.value as ReminderChannel;
                      setReminderChannel(nextChannel);
                      if (nextChannel !== "feishu") {
                        setClearSigningSecret(false);
                      }
                    }}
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

              {reminderChannel === "feishu" ? (
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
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
                        className="text-[11px] font-medium text-ink-3 underline underline-offset-2 hover:text-ink"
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
                      if (e.target.value.trim().length > 0 && clearSigningSecret) {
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
                    className="input h-9 font-mono text-xs"
                  />
                  <p className="mt-1 text-[11px] text-ink-3">
                    若飞书自定义机器人启用了「签名校验」，填写密钥后推送将自动附带{" "}
                    <code>timestamp</code> 与 HmacSHA256 <code>sign</code>；未开启请留空。
                  </p>
                </div>
              ) : null}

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
