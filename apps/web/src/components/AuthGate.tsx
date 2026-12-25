import { useState } from "react";
import { AlertTriangle, ChefHat, Loader2, LogIn, UserPlus } from "lucide-react";
import type { AuthStatusView } from "@agent-meal/protocol";
import { api } from "../lib/api";

interface AuthGateProps {
  registrationEnabled: boolean;
  onAuthenticated: (status: AuthStatusView) => void;
}

export function AuthGate({
  registrationEnabled,
  onAuthenticated,
}: AuthGateProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const effectiveMode = registrationEnabled ? mode : "login";
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
            })
          : await api.login({
              username: username.trim(),
              password,
            });
      setPassword("");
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
            {effectiveMode === "register" ? "注册 AgentMeal 账号" : "登录 AgentMeal"}
          </h1>
          <p className="mt-1.5 text-sm text-ink-2">
            拍小票管库存，聊两句定三餐
          </p>
        </div>

        <div className="space-y-4">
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
                  effectiveMode === "register"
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
              ) : effectiveMode === "register" ? (
                <UserPlus className="h-4 w-4" />
              ) : (
                <LogIn className="h-4 w-4" />
              )}
              {effectiveMode === "register" ? "注册并进入" : "登录"}
            </button>
          </form>

          {registrationEnabled ? (
            <div className="mt-5 flex items-center justify-center gap-1 border-t border-line pt-4">
              <button
                type="button"
                aria-pressed={effectiveMode === "login"}
                onClick={() => {
                  setMode("login");
                  setErrorMsg(null);
                }}
                className={`btn btn-ghost btn-sm ${
                  effectiveMode === "login" ? "bg-muted text-ink" : ""
                }`}
              >
                已有账号登录
              </button>
              <span className="text-ink-3" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                aria-pressed={effectiveMode === "register"}
                onClick={() => {
                  setMode("register");
                  setErrorMsg(null);
                }}
                className={`btn btn-ghost btn-sm ${
                  effectiveMode === "register" ? "bg-muted text-ink" : ""
                }`}
              >
                注册新账号
              </button>
            </div>
          ) : null}
        </div>

        <p className="mt-6 text-center text-xs text-ink-3">
          AgentMeal · 智能食材管理与家庭饮食助手
        </p>
      </div>
    </div>
  );
}
