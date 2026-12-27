import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChefHat,
  Loader2,
  MessageSquareHeart,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UtensilsCrossed,
} from "lucide-react";
import type {
  PantryStaple,
  UpdateUserProfileInput,
  UserProfile,
} from "@agent-meal/protocol";
import {
  COMMON_APPLIANCES,
  COMMON_STAPLES,
  togglePantryStaple,
} from "../lib/format";

const COMMON_ALLERGENS = [
  "花生",
  "海鲜",
  "虾蟹",
  "牛奶",
  "鸡蛋",
  "坚果",
  "小麦",
  "大豆",
];

const COMMON_DISLIKES = ["香菜", "葱", "姜", "蒜", "辣", "内脏", "肥肉"];

const SERVINGS_OPTIONS = [1, 2, 3, 4, 5, 6];

const PREP_MINUTE_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: "15 分钟", value: 15 },
  { label: "30 分钟", value: 30 },
  { label: "45 分钟", value: 45 },
  { label: "60 分钟", value: 60 },
  { label: "不限", value: null },
];

export type OnboardingFinishAction = "chat" | "receipt" | "admin";

interface OnboardingGuideProps {
  profile: UserProfile;
  username?: string;
  isAdmin: boolean;
  apiKeyConfigured: boolean;
  onComplete: (
    patch: UpdateUserProfileInput,
    action: OnboardingFinishAction,
  ) => Promise<void>;
  onSkip: () => Promise<void>;
}

function getPillClass(active: boolean, variant: "default" | "danger" = "default") {
  const base =
    "inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors select-none focus-visible:ring-2 focus-visible:ring-ink/20 focus-visible:outline-none md:h-8";
  if (!active) {
    return `${base} border-transparent bg-surface text-ink-2 hover:bg-hover hover:text-ink`;
  }
  if (variant === "danger") {
    return `${base} border-danger-strong/35 bg-danger-soft font-semibold text-danger-strong`;
  }
  return `${base} border-chip-active-border bg-chip-active-bg font-semibold text-chip-active-text`;
}

export function OnboardingGuide({
  profile,
  username,
  isAdmin,
  apiKeyConfigured,
  onComplete,
  onSkip,
}: OnboardingGuideProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [allergens, setAllergens] = useState<string[]>(profile.allergens);
  const [dislikes, setDislikes] = useState<string[]>(profile.dislikes);
  const [defaultServings, setDefaultServings] = useState<number>(
    profile.defaultServings,
  );
  const [defaultMaxPrepMinutes, setDefaultMaxPrepMinutes] = useState<
    number | null
  >(profile.defaultMaxPrepMinutes);
  const [appliances, setAppliances] = useState<string[]>(profile.appliances);
  const [pantryStaples, setPantryStaples] = useState<PantryStaple[]>(
    profile.pantryStaples,
  );

  const [customAllergen, setCustomAllergen] = useState("");
  const [customDislike, setCustomDislike] = useState("");
  const [customAppliance, setCustomAppliance] = useState("");
  const [customStaple, setCustomStaple] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setAllergens(profile.allergens);
    setDislikes(profile.dislikes);
    setDefaultServings(profile.defaultServings);
    setDefaultMaxPrepMinutes(profile.defaultMaxPrepMinutes);
    setAppliances(profile.appliances);
    setPantryStaples(profile.pantryStaples);
  }, [profile]);

  function toggleString(
    list: string[],
    setter: (next: string[]) => void,
    value: string,
  ) {
    if (list.includes(value)) {
      setter(list.filter((item) => item !== value));
    } else {
      setter([...list, value]);
    }
  }

  function addCustomString(
    raw: string,
    clear: () => void,
    list: string[],
    setter: (next: string[]) => void,
  ) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (!list.includes(trimmed)) {
      setter([...list, trimmed]);
    }
    clear();
  }

  function isStapleEnabled(name: string): boolean {
    return pantryStaples.some((s) => s.name === name && s.available);
  }

  function toggleStaple(name: string) {
    setPantryStaples((prev) => togglePantryStaple(prev, name));
  }

  function selectAllBasicStaples() {
    const next = [...pantryStaples];
    for (const name of COMMON_STAPLES) {
      const idx = next.findIndex((s) => s.name === name);
      if (idx >= 0) {
        next[idx] = { name, available: true };
      } else {
        next.push({ name, available: true });
      }
    }
    setPantryStaples(next);
  }

  function addCustomStaple() {
    const trimmed = customStaple.trim();
    if (!trimmed) return;
    if (!pantryStaples.some((s) => s.name === trimmed)) {
      setPantryStaples([...pantryStaples, { name: trimmed, available: true }]);
    } else {
      setPantryStaples(
        pantryStaples.map((s) =>
          s.name === trimmed ? { ...s, available: true } : s,
        ),
      );
    }
    setCustomStaple("");
  }

  async function handleFinish(action: OnboardingFinishAction) {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onComplete(
        {
          allergens,
          dislikes,
          defaultServings,
          defaultMaxPrepMinutes,
          appliances,
          pantryStaples,
          completeOnboarding: true,
        },
        action,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存引导配置失败。");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSkipClick() {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onSkip();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "跳过引导失败。");
    } finally {
      setSubmitting(false);
    }
  }

  const extraAllergens = allergens.filter((a) => !COMMON_ALLERGENS.includes(a));
  const extraDislikes = dislikes.filter((d) => !COMMON_DISLIKES.includes(d));
  const extraAppliances = appliances.filter(
    (a) => !COMMON_APPLIANCES.includes(a),
  );
  const availableStaplesCount = pantryStaples.filter((s) => s.available).length;
  const extraStaples = pantryStaples.filter(
    (s) => s.available && !COMMON_STAPLES.includes(s.name),
  );

  const stepsMeta: Array<{ id: 1 | 2 | 3; title: string }> = [
    { id: 1, title: "安全与人数" },
    { id: 2, title: "厨具与调料" },
    { id: 3, title: "上手指南" },
  ];

  return (
    <section
      data-testid="onboarding-guide"
      aria-label="首次使用引导"
      className="my-auto py-4 md:py-8"
    >
      <div className="surface-card overflow-hidden animate-fade-in">
        {/* Header */}
        <div className="px-5 pt-5 pb-4 md:px-7 md:pt-6">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink text-on-ink">
                <Sparkles className="h-4 w-4" strokeWidth={1.85} />
              </span>
              <div className="min-w-0">
                <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-ink md:text-lg">
                  {username ? `欢迎，${username}` : "欢迎使用 AgentMeal"}
                </h2>
                <p className="mt-0.5 text-xs leading-relaxed text-ink-2">
                  花 30 秒告诉我你的饮食红线与厨房条件，以后问「今天吃什么」都不用重复交代。
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleSkipClick()}
              className="btn btn-ghost btn-sm text-ink-3 hover:text-ink"
            >
              跳过引导
            </button>
          </div>

          {/* Step progress bar */}
          <div className="mt-5 grid grid-cols-3 gap-2">
            {stepsMeta.map((item) => {
              const active = step === item.id;
              const completed = step > item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={submitting}
                  onClick={() => setStep(item.id)}
                  aria-current={active ? "step" : undefined}
                  className="group flex cursor-pointer flex-col gap-2 text-left focus-visible:outline-none"
                >
                  <span
                    className={`h-1 w-full rounded-full transition-colors ${
                      active
                        ? "bg-ink"
                        : completed
                          ? "bg-accent"
                          : "bg-line group-hover:bg-line-strong"
                    }`}
                  />
                  <span className="flex items-center gap-1.5 text-xs">
                    <span
                      className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums transition-colors ${
                        active
                          ? "bg-ink text-on-ink"
                          : completed
                            ? "bg-accent-soft text-accent"
                            : "bg-muted text-ink-3"
                      }`}
                    >
                      {completed ? (
                        <Check className="h-3 w-3" strokeWidth={2.25} />
                      ) : (
                        item.id
                      )}
                    </span>
                    <span
                      className={`truncate font-medium transition-colors ${
                        active
                          ? "text-ink"
                          : completed
                            ? "text-ink-2"
                            : "text-ink-3 group-hover:text-ink-2"
                      }`}
                    >
                      {item.title}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="divider" />

        {/* Body */}
        <div className="space-y-6 px-5 py-5 md:px-7 md:py-6">
          {errorMsg ? (
            <div className="notice notice-danger text-xs">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {step === 1 ? (
            <div className="space-y-6">
              {/* Allergens */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <ShieldAlert className="h-4 w-4 text-danger-strong" />
                    <h3 className="text-sm font-semibold text-ink">
                      过敏原（硬约束，可留空）
                    </h3>
                  </div>
                  {allergens.length > 0 ? (
                    <span className="badge badge-danger tabular-nums">
                      已选 {allergens.length} 项
                    </span>
                  ) : null}
                </div>
                <p className="text-xs leading-relaxed text-ink-2">
                  勾选的过敏原会由后端核心层强制拦截，避免推荐或落库含过敏原的菜品。
                </p>
                <div className="flex flex-wrap gap-2">
                  {[...COMMON_ALLERGENS, ...extraAllergens].map((item) => {
                    const active = allergens.includes(item);
                    return (
                      <button
                        key={item}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          toggleString(allergens, setAllergens, item)
                        }
                        className={getPillClass(active, "danger")}
                      >
                        {active ? <Check className="h-3 w-3" /> : null}
                        {item}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customAllergen}
                    onChange={(e) => setCustomAllergen(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomString(
                          customAllergen,
                          () => setCustomAllergen(""),
                          allergens,
                          setAllergens,
                        );
                      }
                    }}
                    placeholder="其他过敏原，如：芒果、荞麦"
                    aria-label="自定义过敏原"
                    className="input h-10 flex-1 text-base md:h-9 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      addCustomString(
                        customAllergen,
                        () => setCustomAllergen(""),
                        allergens,
                        setAllergens,
                      )
                    }
                    className="btn btn-secondary btn-sm h-10 md:h-9"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加过敏原
                  </button>
                </div>
              </div>

              <div className="divider" />

              {/* Dislikes */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-ink">
                    平时不吃 / 忌口（可选）
                  </h3>
                  {dislikes.length > 0 ? (
                    <span className="badge tabular-nums">
                      已选 {dislikes.length} 项
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {[...COMMON_DISLIKES, ...extraDislikes].map((item) => {
                    const active = dislikes.includes(item);
                    return (
                      <button
                        key={item}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          toggleString(dislikes, setDislikes, item)
                        }
                        className={getPillClass(active)}
                      >
                        {active ? <Check className="h-3 w-3" /> : null}
                        {item}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customDislike}
                    onChange={(e) => setCustomDislike(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomString(
                          customDislike,
                          () => setCustomDislike(""),
                          dislikes,
                          setDislikes,
                        );
                      }
                    }}
                    placeholder="其他忌口，如：苦瓜、折耳根"
                    aria-label="自定义忌口"
                    className="input h-10 flex-1 text-base md:h-9 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      addCustomString(
                        customDislike,
                        () => setCustomDislike(""),
                        dislikes,
                        setDislikes,
                      )
                    }
                    className="btn btn-secondary btn-sm h-10 md:h-9"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加忌口
                  </button>
                </div>
              </div>

              <div className="divider" />

              {/* Servings & Prep Minutes */}
              <div className="grid gap-5 sm:grid-cols-2">
                <div className="space-y-2.5">
                  <h3 className="text-sm font-semibold text-ink">
                    日常用餐人数
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {SERVINGS_OPTIONS.map((count) => {
                      const active = defaultServings === count;
                      return (
                        <button
                          key={count}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setDefaultServings(count)}
                          className={`${getPillClass(active)} tabular-nums`}
                        >
                          {count} 人
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5">
                  <h3 className="text-sm font-semibold text-ink">
                    平时做饭耗时偏好
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {PREP_MINUTE_OPTIONS.map((opt) => {
                      const active = defaultMaxPrepMinutes === opt.value;
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setDefaultMaxPrepMinutes(opt.value)}
                          className={getPillClass(active)}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <div className="space-y-6">
              {/* Appliances */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <UtensilsCrossed className="h-4 w-4 text-ink-2" />
                    <h3 className="text-sm font-semibold text-ink">
                      家里有哪些厨具？
                    </h3>
                  </div>
                  {appliances.length > 0 ? (
                    <span className="badge tabular-nums">
                      已选 {appliances.length} 项
                    </span>
                  ) : null}
                </div>
                <p className="text-xs leading-relaxed text-ink-2">
                  勾选现有厨具后，推荐菜谱会避开你家里没有的设备。
                </p>
                <div className="flex flex-wrap gap-2">
                  {[...COMMON_APPLIANCES, ...extraAppliances].map((item) => {
                    const active = appliances.includes(item);
                    return (
                      <button
                        key={item}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          toggleString(appliances, setAppliances, item)
                        }
                        className={getPillClass(active)}
                      >
                        {active ? <Check className="h-3 w-3" /> : null}
                        {item}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customAppliance}
                    onChange={(e) => setCustomAppliance(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomString(
                          customAppliance,
                          () => setCustomAppliance(""),
                          appliances,
                          setAppliances,
                        );
                      }
                    }}
                    placeholder="其他厨具，如：蒸锅、铸铁锅"
                    aria-label="自定义厨具"
                    className="input h-10 flex-1 text-base md:h-9 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      addCustomString(
                        customAppliance,
                        () => setCustomAppliance(""),
                        appliances,
                        setAppliances,
                      )
                    }
                    className="btn btn-secondary btn-sm h-10 md:h-9"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加厨具
                  </button>
                </div>
              </div>

              <div className="divider" />

              {/* Pantry Staples */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-ink">
                        常备基础调料
                      </h3>
                      {availableStaplesCount > 0 ? (
                        <span className="badge tabular-nums">
                          已选 {availableStaplesCount} 项
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs text-ink-2">
                      勾上的基础调料默认手头常备，无需每次买菜录小票。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={selectAllBasicStaples}
                    className="btn btn-secondary btn-sm"
                  >
                    一键全选基础调料
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  {[
                    ...COMMON_STAPLES,
                    ...extraStaples.map((s) => s.name),
                  ].map((name) => {
                    const active = isStapleEnabled(name);
                    return (
                      <button
                        key={name}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleStaple(name)}
                        className={getPillClass(active)}
                      >
                        {active ? <Check className="h-3 w-3" /> : null}
                        {name}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customStaple}
                    onChange={(e) => setCustomStaple(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addCustomStaple();
                      }
                    }}
                    placeholder="其他常备调料，如：豆瓣酱、黑胡椒、大米"
                    aria-label="自定义常备调料"
                    className="input h-10 flex-1 text-base md:h-9 md:text-xs"
                  />
                  <button
                    type="button"
                    onClick={addCustomStaple}
                    className="btn btn-secondary btn-sm h-10 md:h-9"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加调料
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {step === 3 ? (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-2xl border border-line bg-subtle/60 p-4">
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-line bg-canvas text-ink">
                    <Camera className="h-4 w-4" strokeWidth={1.75} />
                  </span>
                  <h3 className="mt-3 text-sm font-semibold text-ink">
                    1. 拍小票 / 传截图
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-ink-2">
                    超市小票或买菜 App 订单截图一键识别为草稿，核对勾选后按批次入库，优先提醒消耗临期食材。
                  </p>
                </div>

                <div className="rounded-2xl border border-line bg-subtle/60 p-4">
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-line bg-canvas text-ink">
                    <MessageSquareHeart
                      className="h-4 w-4"
                      strokeWidth={1.75}
                    />
                  </span>
                  <h3 className="mt-3 text-sm font-semibold text-ink">
                    2. 没小票也能直接说
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-ink-2">
                    对话里随口说「刚买了两斤排骨放冷冻」或「今晚 20 分钟不要辣」，Agent 会查真实库存给建议。
                  </p>
                </div>

                <div className="rounded-2xl border border-line bg-subtle/60 p-4">
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-line bg-canvas text-accent">
                    <ShieldCheck className="h-4 w-4" strokeWidth={1.75} />
                  </span>
                  <h3 className="mt-3 text-sm font-semibold text-ink">
                    3. 先确认，再动数据
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-ink-2">
                    扣库存、记餐史和改画像都会先弹待确认卡片，你点确认才会落库；含过敏原方案自动硬拦截。
                  </p>
                </div>
              </div>

              {/* Profile summary */}
              <div className="rounded-2xl border border-line bg-subtle/40 px-4 py-3 text-xs leading-relaxed text-ink-2">
                <span className="font-semibold text-ink">即将保存的画像：</span>
                <span>
                  {defaultServings} 人份
                  {defaultMaxPrepMinutes
                    ? ` · ≤ ${defaultMaxPrepMinutes} 分钟`
                    : " · 耗时不限"}
                  {allergens.length > 0
                    ? ` · 过敏原：${allergens.join("、")}`
                    : " · 无过敏原"}
                  {dislikes.length > 0
                    ? ` · 忌口：${dislikes.join("、")}`
                    : ""}
                  {appliances.length > 0
                    ? ` · ${appliances.length} 项厨具`
                    : ""}
                  {availableStaplesCount > 0
                    ? ` · ${availableStaplesCount} 项常备调料`
                    : ""}
                </span>
              </div>

              {isAdmin && !apiKeyConfigured ? (
                <div className="notice notice-warn flex-wrap items-center justify-between text-xs">
                  <div className="flex items-start gap-2">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      你是管理员且当前 LLM 网关尚未就绪，可以先去管理后台查看网关状态、管理用户额度并生成亲友邀请码。
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleFinish("admin")}
                    className="btn btn-secondary btn-sm"
                  >
                    保存并去管理后台
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-subtle/40 px-5 py-3.5 md:px-7">
          <div>
            {step > 1 ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                className="btn btn-ghost btn-sm"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                上一步
              </button>
            ) : (
              <span className="text-xs text-ink-3">
                之后随时可在「画像与设置」修改
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {step < 3 ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                className="btn btn-primary btn-sm px-4"
              >
                下一步
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleFinish("chat")}
                  className="btn btn-secondary btn-sm px-4"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ChefHat className="h-3.5 w-3.5" />
                  )}
                  保存并开始对话
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleFinish("receipt")}
                  className="btn btn-primary btn-sm px-4"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Camera className="h-3.5 w-3.5" />
                  )}
                  保存并去拍小票
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
