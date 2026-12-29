import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Loader2,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Conversation } from "@agent-meal/protocol";
import { useChatRunStore } from "../lib/chat-run-store";

interface SidebarConversationsProps {
  /** 控制是否展示搜索输入框（由侧栏顶部搜索图标触发） */
  searchOpen: boolean;
  /** 关闭搜索输入框 */
  onCloseSearch?: () => void;
  /** 选中某会话时的回调（例如关闭移动端抽屉或关闭模态面板） */
  onAfterSelect?: () => void;
}

interface ConversationGroup {
  label: string;
  items: Conversation[];
}

function groupByRecency(list: Conversation[]): ConversationGroup[] {
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const dayMs = 86_400_000;
  const startOfYesterday = startOfToday - dayMs;
  const startOfWeek = startOfToday - 6 * dayMs;
  const startOfMonth = startOfToday - 29 * dayMs;

  const today: Conversation[] = [];
  const yesterday: Conversation[] = [];
  const week: Conversation[] = [];
  const month: Conversation[] = [];
  const older: Conversation[] = [];

  for (const conv of list) {
    const ts = Date.parse(conv.updatedAt || conv.createdAt);
    if (!Number.isFinite(ts) || ts >= startOfToday) {
      today.push(conv);
    } else if (ts >= startOfYesterday) {
      yesterday.push(conv);
    } else if (ts >= startOfWeek) {
      week.push(conv);
    } else if (ts >= startOfMonth) {
      month.push(conv);
    } else {
      older.push(conv);
    }
  }

  const groups: ConversationGroup[] = [];
  if (today.length > 0) groups.push({ label: "今天", items: today });
  if (yesterday.length > 0) groups.push({ label: "昨天", items: yesterday });
  if (week.length > 0) groups.push({ label: "近 7 天", items: week });
  if (month.length > 0) groups.push({ label: "30 天内", items: month });
  if (older.length > 0) groups.push({ label: "更早", items: older });
  return groups;
}

export function SidebarConversations({
  searchOpen,
  onCloseSearch,
  onAfterSelect,
}: SidebarConversationsProps) {
  const {
    conversations,
    activeId,
    activeStreamingIds,
    loadingList,
    initIfNeeded,
    selectConversation,
    renameConversation,
    deleteConversation,
  } = useChatRunStore();

  const [query, setQuery] = useState("");
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void initIfNeeded();
  }, [initIfNeeded]);

  useEffect(() => {
    if (!searchOpen && query) {
      setQuery("");
    }
  }, [searchOpen, query]);

  useEffect(() => {
    if (!menuOpenId) return;
    function onPointerDown(e: MouseEvent) {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setMenuOpenId(null);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpenId(null);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpenId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => c.title.toLowerCase().includes(q));
  }, [conversations, query]);

  const groups = useMemo(() => groupByRecency(filtered), [filtered]);

  async function handleSelect(id: string) {
    setMenuOpenId(null);
    await selectConversation(id);
    onAfterSelect?.();
  }

  async function handleCommitRename(id: string) {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    setMutatingId(id);
    try {
      await renameConversation(id, trimmed);
      setRenamingId(null);
    } finally {
      setMutatingId(null);
    }
  }

  async function handleDelete(id: string) {
    if (activeStreamingIds.includes(id)) return;
    setMutatingId(id);
    try {
      await deleteConversation(id);
      setConfirmDeleteId(null);
      setMenuOpenId(null);
    } finally {
      setMutatingId(null);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Inline search input triggered from sidebar header */}
      {searchOpen ? (
        <div className="px-2.5 pt-1 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setQuery("");
                  onCloseSearch?.();
                }
              }}
              placeholder="搜索历史对话…"
              aria-label="筛选对话标题"
              className="h-8 w-full rounded-lg bg-surface pr-7 pl-8 text-base text-ink outline-none placeholder:text-ink-3 focus:bg-canvas focus:ring-1 focus:ring-line-strong md:text-[12.5px]"
            />
            {query ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-ink-3 hover:text-ink"
              >
                <X className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Scrollable conversation groups */}
      <div
        role="list"
        aria-label="历史对话列表"
        className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-3"
      >
        {loadingList && conversations.length === 0 ? (
          <div className="space-y-1.5 px-1.5 pt-2">
            <div className="skeleton h-8 w-full" />
            <div className="skeleton h-8 w-4/5" />
            <div className="skeleton h-8 w-3/4" />
          </div>
        ) : groups.length === 0 ? (
          <p className="px-3 py-8 text-center text-xs text-ink-3">
            {query.trim() ? "没有匹配的对话" : "开始聊两句，历史会留在这里"}
          </p>
        ) : (
          <div className="space-y-3.5">
            {groups.map((group) => (
              <div key={group.label}>
                <p className="px-2.5 pt-0.5 pb-1 text-[11px] font-medium text-ink-3">
                  {group.label}
                </p>
                <ul className="space-y-0.5">
                  {group.items.map((conv) => {
                    const selected = conv.id === activeId;
                    const isStreaming = activeStreamingIds.includes(conv.id);
                    const isRenaming = renamingId === conv.id;
                    const isConfirming = confirmDeleteId === conv.id;
                    const isBusy = mutatingId === conv.id;
                    const isMenuOpen = menuOpenId === conv.id;

                    if (isRenaming) {
                      return (
                        <li key={conv.id}>
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleCommitRename(conv.id);
                            }}
                            className="flex items-center gap-1 rounded-xl bg-muted px-2 py-1"
                          >
                            <input
                              type="text"
                              autoFocus
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") setRenamingId(null);
                              }}
                              maxLength={160}
                              aria-label="修改会话标题"
                              className="min-w-0 flex-1 rounded-md border border-line bg-canvas px-2 py-1 text-base text-ink outline-none focus:border-ink/40 md:text-[13px]"
                            />
                            <button
                              type="submit"
                              disabled={isBusy}
                              aria-label="确认修改标题"
                              className="icon-btn icon-btn-sm text-ink"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="放弃修改标题"
                              onClick={() => setRenamingId(null)}
                              className="icon-btn icon-btn-sm"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </form>
                        </li>
                      );
                    }

                    if (isConfirming) {
                      return (
                        <li
                          key={conv.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-danger-strong/25 bg-danger-soft px-2.5 py-1.5 text-xs"
                        >
                          <span className="truncate font-medium text-danger-strong">
                            彻底删除？
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={isBusy || isStreaming}
                              onClick={() => void handleDelete(conv.id)}
                              className="cursor-pointer rounded-md bg-danger-strong px-2 py-0.5 text-[11.5px] font-medium text-white hover:opacity-90 disabled:opacity-40"
                            >
                              删除
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:bg-canvas"
                            >
                              取消
                            </button>
                          </div>
                        </li>
                      );
                    }

                    return (
                      <li
                        key={conv.id}
                        data-conversation-id={conv.id}
                        data-selected={selected ? "true" : "false"}
                        className={`group relative flex items-center rounded-xl transition-colors ${
                          selected
                            ? "bg-hover text-ink"
                            : "text-ink-2 hover:bg-hover/60 hover:text-ink"
                        }`}
                      >
                        <button
                          type="button"
                          aria-current={selected ? "true" : undefined}
                          onClick={() => void handleSelect(conv.id)}
                          className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl py-2 pr-1 pl-2.5 text-left text-[13.5px] ${
                            selected ? "font-medium text-ink" : ""
                          }`}
                        >
                          {isStreaming ? (
                            <Loader2
                              aria-label="生成中"
                              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                            />
                          ) : null}
                          <span className="truncate">{conv.title}</span>
                        </button>

                        <div
                          ref={isMenuOpen ? menuContainerRef : undefined}
                          className="relative shrink-0 pr-1"
                        >
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label={`更多操作：${conv.title}`}
                            aria-expanded={isMenuOpen}
                            aria-haspopup="menu"
                            onClick={(e) => {
                              e.stopPropagation();
                              setMenuOpenId((prev) =>
                                prev === conv.id ? null : conv.id,
                              );
                            }}
                            className={`icon-btn icon-btn-sm transition-opacity ${
                              isMenuOpen || selected
                                ? "opacity-100"
                                : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                            }`}
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>

                          {isMenuOpen ? (
                            <div
                              role="menu"
                              className="popover absolute top-full right-0 mt-1 w-32"
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setMenuOpenId(null);
                                  setConfirmDeleteId(null);
                                  setRenamingId(conv.id);
                                  setRenameDraft(conv.title);
                                }}
                                className="menu-item text-[13px]"
                              >
                                <Pencil className="h-3.5 w-3.5 text-ink-2" />
                                <span>重命名</span>
                              </button>
                              <div className="menu-sep" />
                              <button
                                type="button"
                                role="menuitem"
                                disabled={isStreaming}
                                onClick={() => {
                                  setMenuOpenId(null);
                                  setRenamingId(null);
                                  setConfirmDeleteId(conv.id);
                                }}
                                className="menu-item menu-item-danger text-[13px]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>删除</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
