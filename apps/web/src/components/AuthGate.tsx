import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChefHat,
  Eye,
  EyeOff,
  Loader2,
  Mail,
  Monitor,
  Moon,
  Sun,
} from "lucide-react";
import type { AuthStatusView } from "@agent-meal/protocol";
import { api } from "../lib/api";
import { type ThemePreference, useThemePreference } from "../lib/theme";

interface AuthGateProps {
  registrationEnabled: boolean;
  emailVerificationRequired: boolean;
  onAuthenticated: (status: AuthStatusView) => void;
}

const THEME_CYCLE: ReadonlyArray<{
  value: ThemePreference;
  label: string;
}> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色模式" },
  { value: "dark", label: "深色模式" },
];

export function AuthGate({
  registrationEnabled,
  emailVerificationRequired,
  onAuthenticated,
}: AuthGateProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const effectiveMode = registrationEnabled ? mode : "login";
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [themePref, setThemePref] = useThemePreference();

  const currentThemeIndex = THEME_CYCLE.findIndex((t) => t.value === themePref);
  const currentThemeMeta =
    THEME_CYCLE[currentThemeIndex >= 0 ? currentThemeIndex : 0]!;

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  function handleCycleTheme() {
    const next = THEME_CYCLE[(currentThemeIndex + 1) % THEME_CYCLE.length]!;
    setThemePref(next.value);
  }

  async function handleSendEmailCode() {
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setErrorMsg("请先输入有效的邮箱地址。");
      return;
    }
    setSendingCode(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await api.sendRegistrationEmailCode({ email: trimmedEmail });
      setCooldownSeconds(res.cooldownSeconds);
      const minutes = Math.max(1, Math.round(res.expiresInSeconds / 60));
      setInfoMsg(`验证码已发送至邮箱，${minutes} 分钟内有效，请查收。`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "验证码发送失败，请稍后重试。",
      );
    } finally {
      setSendingCode(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const status =
        effectiveMode === "register"
          ? await api.register({
              username: username.trim(),
              password,
              ...(emailVerificationRequired
                ? {
                    email: email.trim(),
                    verificationCode: verificationCode.trim(),
                  }
                : {}),
            })
          : await api.login({
              username: username.trim(),
              password,
            });
      setPassword("");
      setVerificationCode("");
      onAuthenticated(status);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "认证失败，请检查输入后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const canSubmit =
    !submitting &&
    username.trim().length > 0 &&
    password.length > 0 &&
    (effectiveMode !== "register" ||
      !emailVerificationRequired ||
      (email.trim().length > 0 && /^\d{6}$/.test(verificationCode.trim())));

  return (
    <div className="relative flex min-h-[100dvh] flex-col items-center justify-center bg-canvas px-5 py-12">
      {/* Subtle top-right theme toggle */}
      <div className="absolute top-4 right-4">
        <button
          type="button"
          onClick={handleCycleTheme}
          title={`切换主题（当前：${currentThemeMeta.label}）`}
          aria-label={`切换主题（当前：${currentThemeMeta.label}）`}
          className="icon-btn rounded-full bg-surface/80"
        >
          {themePref === "light" ? (
            <Sun className="h-4 w-4" aria-hidden="true" />
          ) : themePref === "dark" ? (
            <Moon className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Monitor className="h-4 w-4" aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="w-full max-w-[380px] animate-fade-in">
        {/* Brand header */}
        <div className="mb-8 text-center">
          <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-ink text-on-ink">
            <ChefHat
              className="h-6 w-6"
              strokeWidth={1.85}
              aria-hidden="true"
            />
          </div>
          <h1 className="text-[26px] font-semibold tracking-[-0.025em] text-ink">
            {effectiveMode === "register"
              ? "注册 AgentMeal 账号"
              : "登录 AgentMeal"}
          </h1>
          <p className="mt-1.5 text-sm text-ink-2">
            拍小票管库存，聊两句定三餐
          </p>
        </div>

        {/* Clean borderless elevated surface */}
        <div className="rounded-3xl bg-subtle p-6">
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div>
              <label htmlFor="auth-username" className="label">
                {effectiveMode === "register" ? "用户名" : "用户名或邮箱"}
              </label>
              <input
                id="auth-username"
                type="text"
                autoFocus
                autoComplete="username"
                value={username}
                disabled={submitting}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={
                  effectiveMode === "register"
                    ? "3–32 位字母、数字或下划线"
                    : "输入用户名或已验证邮箱"
                }
                className="input input-on-subtle"
              />
            </div>

            {effectiveMode === "register" && emailVerificationRequired ? (
              <>
                <div>
                  <label htmlFor="auth-email" className="label">
                    邮箱
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    disabled={submitting || sendingCode}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="input input-on-subtle"
                  />
                </div>

                <div>
                  <label htmlFor="auth-email-code" className="label">
                    邮箱验证码
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="auth-email-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={verificationCode}
                      disabled={submitting}
                      onChange={(e) =>
                        setVerificationCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      placeholder="6 位数字验证码"
                      className="input input-on-subtle flex-1 tabular-nums tracking-[0.18em]"
                    />
                    <button
                      type="button"
                      disabled={
                        submitting ||
                        sendingCode ||
                        cooldownSeconds > 0 ||
                        !email.trim()
                      }
                      onClick={() => void handleSendEmailCode()}
                      className="btn btn-secondary h-[42px] shrink-0 px-3.5 text-xs whitespace-nowrap"
                    >
                      {sendingCode ? (
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {cooldownSeconds > 0
                        ? `${cooldownSeconds}s 后重发`
                        : "获取验证码"}
                    </button>
                  </div>
                </div>
              </>
            ) : null}

            <div>
              <label htmlFor="auth-password" className="label">
                密码
              </label>
              <div className="relative">
                <input
                  id="auth-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={
                    effectiveMode === "register"
                      ? "new-password"
                      : "current-password"
                  }
                  value={password}
                  disabled={submitting}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    effectiveMode === "register" ? "至少 8 位字符" : "输入密码"
                  }
                  className="input input-on-subtle pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  className="icon-btn icon-btn-sm absolute top-1/2 right-1.5 -translate-y-1/2 text-ink-3 hover:text-ink"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {infoMsg ? (
              <div
                role="status"
                aria-live="polite"
                className="notice notice-ok text-xs"
              >
                <CheckCircle2
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{infoMsg}</span>
              </div>
            ) : null}

            {errorMsg ? (
              <div role="alert" className="notice notice-danger text-xs">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{errorMsg}</span>
              </div>
            ) : null}

            <button
              type="submit"
              disabled={!canSubmit}
              className="btn btn-primary btn-lg mt-1 w-full"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : null}
              {effectiveMode === "register" ? "注册并进入" : "登录"}
            </button>
          </form>

          {registrationEnabled ? (
            <div className="mt-5 flex items-center justify-center gap-1 pt-1 text-xs text-ink-2">
              {effectiveMode === "login" ? (
                <>
                  <span>还没有账号？</span>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("register");
                      setErrorMsg(null);
                      setInfoMsg(null);
                    }}
                    className="cursor-pointer rounded-lg px-2 py-1 font-medium text-ink transition-colors hover:bg-hover"
                  >
                    注册新账号
                  </button>
                </>
              ) : (
                <>
                  <span>已有账号？</span>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("login");
                      setErrorMsg(null);
                      setInfoMsg(null);
                    }}
                    className="cursor-pointer rounded-lg px-2 py-1 font-medium text-ink transition-colors hover:bg-hover"
                  >
                    已有账号登录
                  </button>
                </>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
