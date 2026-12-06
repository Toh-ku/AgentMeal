import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Loader2,
  Plus,
  Save,
  ShieldAlert,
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
  UserProfile,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import { formatDateShort, MEAL_SLOT_LABELS } from "../lib/format";

interface ProfileSettingsViewProps {
  onSettingsUpdated: () => void;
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
  tone?: "danger" | "neutral" | "warm";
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
      ? "border-rose-300 bg-rose-100 text-rose-900"
      : tone === "warm"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-stone-200 bg-stone-100 text-stone-800";

  return (
    <div className="space-y-2">
      <div>
        <label className="text-xs font-semibold text-stone-800">{label}</label>
        {hint ? <p className="text-[11px] text-stone-500">{hint}</p> : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {values.map((val) => (
          <span
            key={val}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${chipStyle}`}
          >
            {val}
            <button
              type="button"
              onClick={() => onChange(values.filter((v) => v !== val))}
              aria-label={`移除 ${val}`}
              className="rounded-full p-0.5 hover:bg-black/10"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {values.length === 0 ? (
          <span className="text-xs text-stone-400">暂无</span>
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
          className="flex-1 rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={addValue}
          className="inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-stone-700 hover:bg-stone-50"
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
}: ProfileSettingsViewProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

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
      const [p, logs, settings, stats] = await Promise.all([
        api.getProfile(),
        api.listMealLogs(14, 50),
        api.getProviderSettings(),
        api.getReceiptStorageStats(),
      ]);
      setProfile(p);
      setMealLogs(logs);
      setProviderView(settings);
      setReceiptStats(stats);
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
        visionProvider: showVisionOverride
          ? visionProvider || null
          : null,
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

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-stone-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载画像与设置...
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-[#FAF8F5]">
      <div className="mx-auto max-w-4xl space-y-5 p-4 sm:p-6">
        <div>
          <h2 className="text-lg font-bold text-stone-900">
            我的画像、餐史与模型设置
          </h2>
          <p className="text-xs text-stone-500">
            长期饮食画像与近 5 天餐史会自动参与每轮推荐，过敏原由核心层强制拦截。
          </p>
        </div>

        {toastMsg ? (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* Section 1: User Profile & Allergen Redline */}
        {profile ? (
          <section className="space-y-5 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-stone-900">
                饮食画像与安全红线
              </h3>
              <button
                type="button"
                disabled={savingProfile}
                onClick={() => void handleSaveProfile()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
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
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-4">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-bold text-rose-800">
                <ShieldAlert className="h-4 w-4 text-rose-600" />
                过敏原红线（硬性禁止推荐与拦截）
              </div>
              <TagEditor
                label=""
                hint="例如：花生、虾、牛奶、麸质。系统核心层会对已知过敏原执行确定性拦截。"
                values={profile.allergens}
                placeholder="输入过敏原后回车添加"
                tone="danger"
                onChange={(allergens) => setProfile({ ...profile, allergens })}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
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
                tone="warm"
                onChange={(tastes) => setProfile({ ...profile, tastes })}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-stone-800">
                  默认用餐人数
                </label>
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
                  className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-stone-800">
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
                  className="w-full rounded-xl border border-stone-200 px-3 py-2 text-sm focus:border-amber-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Appliances */}
            <div className="space-y-2">
              <label className="block text-xs font-semibold text-stone-800">
                可用厨具
              </label>
              <div className="flex flex-wrap gap-1.5">
                {QUICK_APPLIANCES.map((app) => {
                  const active = profile.appliances.includes(app);
                  return (
                    <button
                      key={app}
                      type="button"
                      onClick={() =>
                        setProfile({
                          ...profile,
                          appliances: active
                            ? profile.appliances.filter((a) => a !== app)
                            : [...profile.appliances, app],
                        })
                      }
                      className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                        active
                          ? "border-amber-400 bg-amber-50 text-amber-900"
                          : "border-stone-200 bg-white text-stone-600 hover:bg-stone-50"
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
              <label className="block text-xs font-semibold text-stone-800">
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
                      className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                        active
                          ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                          : "border-stone-200 bg-white text-stone-500 hover:bg-stone-50"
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
                  className="flex-1 rounded-xl border border-stone-200 px-3 py-1.5 text-xs focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={addCustomStaple}
                  className="rounded-xl border border-stone-200 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50"
                >
                  添加调料
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {/* Section 2: Recent Meal Logs */}
        <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex items-center gap-2">
            <Utensils className="h-4 w-4 text-amber-600" />
            <h3 className="text-sm font-bold text-stone-900">
              近 14 天餐食记录
            </h3>
          </div>

          <form
            onSubmit={(e) => void handleAddMealLog(e)}
            className="grid gap-2 sm:grid-cols-6"
          >
            <input
              type="text"
              value={mealTitle}
              onChange={(e) => setMealTitle(e.target.value)}
              placeholder="补录一餐菜名（如：番茄炒蛋）"
              className="rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none sm:col-span-2"
            />
            <select
              value={mealSlot}
              onChange={(e) => setMealSlot(e.target.value as MealSlot)}
              className="rounded-xl border border-stone-200 bg-white px-2.5 py-2 text-xs focus:border-amber-500 focus:outline-none"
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
              className="rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none sm:col-span-2"
            />
            <button
              type="submit"
              disabled={addingMeal || !mealTitle.trim()}
              className="inline-flex min-h-[38px] items-center justify-center gap-1 rounded-xl bg-stone-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-stone-800 disabled:bg-stone-300"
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
            <p className="py-3 text-center text-xs text-stone-400">
              近 14 天暂无餐食记录
            </p>
          ) : (
            <ul className="divide-y divide-stone-100">
              {mealLogs.map((log) => (
                <li
                  key={log.id}
                  className="flex items-center justify-between gap-2 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-stone-900">
                        {log.title}
                      </span>
                      <span className="rounded bg-stone-100 px-2 py-0.5 text-[11px] text-stone-600">
                        {MEAL_SLOT_LABELS[log.mealSlot]}
                      </span>
                      <span className="text-[11px] text-stone-400">
                        {formatDateShort(log.mealDate)}
                      </span>
                    </div>
                    {log.notes ? (
                      <p className="mt-0.5 text-stone-500">{log.notes}</p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteMealLog(log.id)}
                    aria-label={`删除餐食记录 ${log.title}`}
                    className="rounded-lg p-1.5 text-stone-400 transition hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Section 3: Model Quota & Optional Personal BYOK Provider Settings */}
        <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-amber-600" />
              <h3 className="text-sm font-bold text-stone-900">
                模型额度与个人 Key 设置
              </h3>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                providerView?.quota?.source === "personal_key"
                  ? "bg-emerald-100 text-emerald-800"
                  : providerView?.quota?.source === "shared_quota"
                    ? "bg-amber-100 text-amber-900"
                    : "bg-stone-100 text-stone-700"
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
              className={`rounded-xl border p-3.5 text-xs ${
                providerView.quota.source === "personal_key"
                  ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                  : providerView.quota.source === "shared_quota"
                    ? "border-amber-200 bg-amber-50/70 text-amber-950"
                    : "border-stone-200 bg-stone-50 text-stone-700"
              }`}
            >
              {providerView.quota.source === "personal_key" ? (
                <p className="font-medium">
                  当前优先使用你的个人自带 API Key（BYOK），对话与小票识别不消耗系统共享配额。
                </p>
              ) : providerView.quota.source === "shared_quota" ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">
                      正在使用系统共享配额（免填 API Key 即可直接使用）
                    </span>
                    <span className="text-[11px] opacity-80">
                      按 UTC 日期重置：{providerView.quota.resetDate}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="rounded-lg bg-white/80 px-3 py-2">
                      <div className="flex items-center justify-between text-[11px] text-stone-600">
                        <span>今日对话额度</span>
                        <span className="font-bold text-stone-900">
                          {providerView.quota.dailyChatUsed} /{" "}
                          {providerView.quota.dailyChatLimit}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-amber-100">
                        <div
                          className="h-full rounded-full bg-amber-600 transition-all"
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
                    <div className="rounded-lg bg-white/80 px-3 py-2">
                      <div className="flex items-center justify-between text-[11px] text-stone-600">
                        <span>今日小票识别额度</span>
                        <span className="font-bold text-stone-900">
                          {providerView.quota.dailyVisionUsed} /{" "}
                          {providerView.quota.dailyVisionLimit}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-amber-100">
                        <div
                          className="h-full rounded-full bg-amber-600 transition-all"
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

          <p className="text-xs text-stone-500">
            下方为可选的个人 BYOK 配置：填入个人 API Key 后仅保存在你的独立隔离目录中（secrets.json），浏览器不保存也不回显明文密钥。
          </p>

          <form
            onSubmit={(e) => void handleSaveProvider(e)}
            className="space-y-3.5"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  Provider
                </label>
                <select
                  value={providerKind}
                  onChange={(e) =>
                    setProviderKind(e.target.value as ProviderKind)
                  }
                  className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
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
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  自定义 Base URL（可选，DeepSeek 留空默认官方端点）
                </label>
                <input
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.deepseek.com"
                  className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  对话模型（chatModel）
                </label>
                <input
                  type="text"
                  required
                  value={chatModel}
                  onChange={(e) => setChatModel(e.target.value)}
                  placeholder="deepseek-chat"
                  className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  小票视觉模型（visionModel）
                </label>
                <input
                  type="text"
                  required
                  value={visionModel}
                  onChange={(e) => setVisionModel(e.target.value)}
                  placeholder="deepseek-flash"
                  className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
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
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
              />
            </div>

            {/* Optional vision provider override */}
            <div className="rounded-xl border border-stone-200/80 bg-stone-50/70 p-3">
              <button
                type="button"
                onClick={() => setShowVisionOverride((v) => !v)}
                className="flex w-full items-center justify-between text-xs font-medium text-stone-700"
              >
                <span>高级：为小票视觉识别单独指定不同 Provider（可选）</span>
                {showVisionOverride ? (
                  <ChevronUp className="h-4 w-4 text-stone-400" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-stone-400" />
                )}
              </button>

              {showVisionOverride ? (
                <div className="mt-3 grid gap-3 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-[11px] text-stone-600">
                      视觉 Provider
                    </label>
                    <select
                      value={visionProvider}
                      onChange={(e) =>
                        setVisionProvider(
                          e.target.value as ProviderKind | "",
                        )
                      }
                      className="w-full rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs"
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
                    <label className="mb-1 block text-[11px] text-stone-600">
                      视觉 Base URL
                    </label>
                    <input
                      type="url"
                      value={visionBaseUrl}
                      onChange={(e) => setVisionBaseUrl(e.target.value)}
                      placeholder="留空跟随默认"
                      className="w-full rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-stone-600">
                      独立视觉 API Key（可选）
                    </label>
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
                      className="w-full rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingProvider}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:opacity-50"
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

        {/* Section 4: Privacy & Receipt Image Purge */}
        <section className="space-y-3 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-stone-900">
                隐私与小票原图清理
              </h3>
              <p className="mt-0.5 text-xs text-stone-500">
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
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-stone-700 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-45"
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
            <div className="grid grid-cols-3 gap-2.5 rounded-xl bg-stone-50 p-3 text-center text-xs">
              <div>
                <p className="text-stone-500">本地留存原图</p>
                <p className="mt-0.5 text-sm font-bold text-stone-900">
                  {receiptStats.unpurgedCount} 张
                </p>
                <p className="text-[11px] text-stone-400">
                  {formatBytes(receiptStats.unpurgedBytes)}
                </p>
              </div>
              <div>
                <p className="text-stone-500">当前可安全清理</p>
                <p className="mt-0.5 text-sm font-bold text-amber-700">
                  {receiptStats.purgeableCount} 张
                </p>
                <p className="text-[11px] text-stone-400">
                  {formatBytes(receiptStats.purgeableBytes)}
                </p>
              </div>
              <div>
                <p className="text-stone-500">累计已清理</p>
                <p className="mt-0.5 text-sm font-bold text-emerald-700">
                  {receiptStats.purgedCount} 张
                </p>
                <p className="text-[11px] text-stone-400">元数据已保留</p>
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
