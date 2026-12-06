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
    <div className="flex min-h-full items-center justify-center bg-[#FAF8F5] p-4">
      <div className="w-full max-w-sm rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-600 text-white shadow-xs">
            <ChefHat className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-bold text-stone-900">
              {bootstrapRequired
                ? "初始化管理员账号"
                : mode === "register"
                  ? "使用邀请码注册"
                  : "登录 AgentMeal"}
            </h1>
            <p className="text-xs text-stone-500">
              拍小票管库存，聊两句定三餐
            </p>
          </div>
        </div>

        {!bootstrapRequired ? (
          <div className="mb-4 grid grid-cols-2 gap-1 rounded-xl bg-stone-100 p-1 text-xs font-medium">
            <button
              type="button"
              onClick={() => {
                setMode("login");
                setErrorMsg(null);
              }}
              className={`rounded-lg py-1.5 transition ${
                mode === "login"
                  ? "bg-white text-stone-900 shadow-2xs"
                  : "text-stone-500 hover:text-stone-800"
              }`}
            >
              已有账号登录
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("register");
                setErrorMsg(null);
              }}
              className={`rounded-lg py-1.5 transition ${
                mode === "register"
                  ? "bg-white text-stone-900 shadow-2xs"
                  : "text-stone-500 hover:text-stone-800"
              }`}
            >
              邀请码注册
            </button>
          </div>
        ) : (
          <p className="mb-4 text-xs leading-relaxed text-stone-600">
            首次启动需要创建首位管理员账号，完成后可在后台生成邀请码邀请亲友注册。
          </p>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <div>
            <label
              htmlFor="auth-username"
              className="mb-1 block text-xs font-medium text-stone-700"
            >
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
              className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm text-stone-900 focus:border-amber-500 focus:bg-white focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1 block text-xs font-medium text-stone-700"
            >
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
              className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm text-stone-900 focus:border-amber-500 focus:bg-white focus:outline-none"
            />
          </div>

          {!bootstrapRequired && mode === "register" ? (
            <div>
              <label
                htmlFor="auth-invite-code"
                className="mb-1 block text-xs font-medium text-stone-700"
              >
                邀请码
              </label>
              <input
                id="auth-invite-code"
                type="text"
                value={inviteCode}
                disabled={submitting}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="例如：INV-XXXXXXXXXXXX"
                className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm text-stone-900 focus:border-amber-500 focus:bg-white focus:outline-none"
              />
            </div>
          ) : null}

          {errorMsg ? (
            <div className="flex items-start gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || !username.trim() || !password}
            className="inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-700 disabled:bg-stone-300"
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
      </div>
    </div>
  );
}
