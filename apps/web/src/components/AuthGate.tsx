import { useState } from "react";
import { AlertTriangle, ChefHat, Loader2, LogIn, UserPlus } from "lucide-react";
import type { AuthStatusView } from "@agent-meal/protocol";
import { api } from "../lib/api";

interface AuthGateProps {
  bootstrapRequired: boolean;
  onAuthenticated: (status: AuthStatusView) => void;
}

function readInviteParamFromUrl(): string {
  if (typeof window === "undefined") return "";
  const params = new URLSearchParams(window.location.search);
  return params.get("invite")?.trim() ?? "";
}

function clearInviteParamFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (url.searchParams.has("invite")) {
    url.searchParams.delete("invite");
    const nextSearch = url.searchParams.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
    window.history.replaceState({}, "", nextUrl);
  }
}

export function AuthGate({
  bootstrapRequired,
  onAuthenticated,
}: AuthGateProps) {
  const initialInvite = readInviteParamFromUrl();
  const [mode, setMode] = useState<"login" | "register">(
    !bootstrapRequired && initialInvite ? "register" : "login",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState(initialInvite);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      let status: AuthStatusView;
      if (bootstrapRequired) {
        status = await api.bootstrapAdmin({
          username: username.trim(),
          password,
        });
      } else if (mode === "register") {
        status = await api.registerWithInvite({
          username: username.trim(),
          password,
          inviteCode: inviteCode.trim(),
        });
      } else {
        status = await api.login({
          username: username.trim(),
          password,
        });
      }
      setPassword("");
      clearInviteParamFromUrl();
      onAuthenticated(status);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "认证失败，请检查输入后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-canvas px-5 py-10">
      <div className="w-full max-w-[360px]">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-5 flex h-11 w-11 items-center justify-center rounded-full bg-ink text-white">
            <ChefHat className="h-5 w-5" strokeWidth={1.9} />
          </div>
          <h1 className="text-[26px] font-semibold tracking-[-0.025em] text-ink">
            {bootstrapRequired
              ? "初始化管理员账号"
              : mode === "register"
                ? "使用邀请码注册"
                : "登录 AgentMeal"}
          </h1>
          <p className="mt-1.5 text-sm text-ink-2">
            拍小票管库存，聊两句定三餐
          </p>
        </div>

        <div className="space-y-4">
          {bootstrapRequired ? (
            <p className="notice mb-5 text-xs leading-relaxed">
              首次启动需要创建首位管理员账号，完成后可在后台生成邀请码邀请亲友注册。
            </p>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div>
              <label htmlFor="auth-username" className="label">
                用户名
              </label>
              <input
                id="auth-username"
                type="text"
                autoFocus
                autoComplete="username"
                value={username}
                disabled={submitting}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="3–32 位字母、数字或下划线"
                className="input"
              />
            </div>

            <div>
              <label htmlFor="auth-password" className="label">
                密码
              </label>
              <input
                id="auth-password"
                type="password"
                autoComplete={
                  bootstrapRequired || mode === "register"
                    ? "new-password"
                    : "current-password"
                }
                value={password}
                disabled={submitting}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="至少 8 位字符"
                className="input"
              />
            </div>

            {!bootstrapRequired && mode === "register" ? (
              <div>
                <label htmlFor="auth-invite-code" className="label">
                  邀请码
                </label>
                <input
                  id="auth-invite-code"
                  type="text"
                  value={inviteCode}
                  disabled={submitting}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="例如：INV-XXXXXXXXXXXX"
                  className="input font-mono"
                />
              </div>
            ) : null}

            {errorMsg ? (
              <div className="notice notice-danger">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : null}

            <button
              type="submit"
              disabled={submitting || !username.trim() || !password}
              className="btn btn-primary btn-lg w-full"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : bootstrapRequired || mode === "register" ? (
                <UserPlus className="h-4 w-4" />
              ) : (
                <LogIn className="h-4 w-4" />
              )}
              {bootstrapRequired
                ? "创建管理员并进入"
                : mode === "register"
                  ? "注册并进入"
                  : "登录"}
            </button>
          </form>

          {!bootstrapRequired ? (
            <div className="mt-5 flex items-center justify-center gap-1 border-t border-line pt-4">
              <button
                type="button"
                aria-pressed={mode === "login"}
                onClick={() => {
                  setMode("login");
                  setErrorMsg(null);
                }}
                className={`btn btn-ghost btn-sm ${
                  mode === "login" ? "bg-muted text-ink" : ""
                }`}
              >
                已有账号登录
              </button>
              <span className="text-ink-3" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                aria-pressed={mode === "register"}
                onClick={() => {
                  setMode("register");
                  setErrorMsg(null);
                }}
                className={`btn btn-ghost btn-sm ${
                  mode === "register" ? "bg-muted text-ink" : ""
                }`}
              >
                邀请码注册
              </button>
            </div>
          ) : null}
        </div>

        <p className="mt-6 text-center text-xs text-ink-3">
          AgentMeal · 本地优先的家庭饮食助手
        </p>
      </div>
    </div>
  );
}
