import { useState } from "react";
import { AlertTriangle, ChefHat, Loader2, Lock } from "lucide-react";
import { api } from "../lib/api";

interface LanAuthGateProps {
  onUnlocked: () => void;
}

export function LanAuthGate({ onUnlocked }: LanAuthGateProps) {
  const [passphrase, setPassphrase] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = passphrase.trim();
    if (!trimmed) {
      setErrorMsg("请输入局域网访问口令。");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      await api.loginWithPassphrase(trimmed);
      setPassphrase("");
      onUnlocked();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "访问口令校验失败，请重试。",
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
              局域网访问已锁定
            </h1>
            <p className="text-xs text-stone-500">AgentMeal · LAN 安全门禁</p>
          </div>
        </div>

        <p className="mb-4 text-xs leading-relaxed text-stone-600">
          当前服务以 <code className="rounded bg-stone-100 px-1 py-0.5">--lan</code>{" "}
          局域网模式运行，请输入访问口令解锁。口令仅用于签发 HttpOnly 会话 Cookie，不会保存在浏览器本地存储。
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <div>
            <label
              htmlFor="lan-passphrase-input"
              className="mb-1 block text-xs font-medium text-stone-700"
            >
              访问口令
            </label>
            <input
              id="lan-passphrase-input"
              type="password"
              autoFocus
              autoComplete="current-password"
              value={passphrase}
              disabled={submitting}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="请输入局域网访问口令"
              className="w-full rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm text-stone-900 focus:border-amber-500 focus:bg-white focus:outline-none disabled:opacity-60"
            />
          </div>

          {errorMsg ? (
            <div className="flex items-start gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || passphrase.trim().length === 0}
            className="inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-amber-700 disabled:bg-stone-300"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Lock className="h-4 w-4" />
            )}
            解锁进入
          </button>
        </form>
      </div>
    </div>
  );
}
