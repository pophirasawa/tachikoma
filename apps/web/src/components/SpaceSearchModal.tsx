import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowRight,
  FileText,
  GitBranch,
  ListTodo,
  MessageSquare,
  Radio,
  Search,
  X,
} from "lucide-react";
import { api } from "../api";
import {
  DawnBadge,
  DawnInput,
  DawnModal,
  cn,
  useI18n,
  type DawnBadgeTone,
} from "./dawn";

export interface SpaceSearchHit {
  entity_type: "doc" | "handoff" | "message" | "peer_query" | "task" | string;
  entity_id: string | number;
  title: string;
  snippet: string;
}

export function SpaceSearchModal({
  open,
  onOpenChange,
  spaceSlug,
  onSelectHit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceSlug: string;
  onSelectHit: (hit: SpaceSearchHit) => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SpaceSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 40);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    setQuery("");
    setResults([]);
    setError(null);
    setActiveIndex(0);
  }, [spaceSlug]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults([]);
      setLoading(false);
      setError(null);
      setActiveIndex(0);
      return;
    }

    setLoading(true);
    setError(null);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await api<{ results: SpaceSearchHit[] }>(
          `/spaces/${encodeURIComponent(spaceSlug)}/search?q=${encodeURIComponent(q)}`,
          { signal: controller.signal }
        );
        if (!controller.signal.aborted) {
          setResults(res.results);
          setActiveIndex(0);
          setLoading(false);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Search failed");
          setLoading(false);
        }
      }
    }, 160);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, spaceSlug, query]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!results.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((cur) => (cur + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((cur) => (cur - 1 + results.length) % results.length);
    } else if (e.key === "Enter" && results[activeIndex]) {
      e.preventDefault();
      onSelectHit(results[activeIndex]);
      onOpenChange(false);
    }
  };

  const metaForType = (
    entityType: string
  ): { label: string; tone: DawnBadgeTone; Icon: typeof FileText } => {
    switch (entityType) {
      case "doc":
        return { label: zh ? "黑板文档" : "Doc", tone: "info", Icon: FileText };
      case "handoff":
        return { label: zh ? "交接记录" : "Handoff", tone: "ink", Icon: GitBranch };
      case "peer_query":
        return { label: zh ? "跨机问答" : "Peer Q&A", tone: "success", Icon: Radio };
      case "message":
        return { label: zh ? "Agent 留言" : "Note", tone: "neutral", Icon: MessageSquare };
      case "task":
        return { label: zh ? "任务看板" : "Task", tone: "warning", Icon: ListTodo };
      default:
        return { label: entityType, tone: "neutral", Icon: FileText };
    }
  };

  return (
    <DawnModal
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-2xl"
      title={zh ? `检索空间记忆 · /${spaceSlug}` : `Search Workspace · /${spaceSlug}`}
    >
      <div className="space-y-3.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-[var(--dawn-text-subtle)]" />
          <DawnInput
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              zh
                ? "搜接口名、报错码、踩坑结论、决策关键词（跨文档 / 交接 / 问答 / 留言 / 任务）…"
                : "Search docs, handoffs, peer Q&A, notes, and tasks…"
            }
            aria-label={zh ? "检索空间全文" : "Search workspace"}
            className="pl-10 pr-8"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer text-[var(--dawn-text-subtle)] hover:text-[var(--dawn-text)]"
            >
              <X className="size-4" />
            </button>
          )}
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
            {error}
          </div>
        )}

        {!query.trim() ? (
          <p className="py-6 text-center text-xs text-[var(--dawn-text-subtle)]">
            {zh
              ? "输入任意中文或代码标识符，一键检索黑板文档、交接摘要、跨机问答和留言历史（↑↓ 选择，回车直达）。"
              : "Type any keyword or code identifier to search across Blackboard docs, handoffs, Q&A, and notes."}
          </p>
        ) : loading && results.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--dawn-text-muted)]">
            {zh ? "检索中…" : "Searching…"}
          </p>
        ) : results.length === 0 ? (
          <p className="py-6 text-center text-xs text-[var(--dawn-text-subtle)]">
            {zh ? "没有找到匹配内容，换个关键词试试。" : "No matching context found."}
          </p>
        ) : (
          <div className="max-h-[55dvh] space-y-2 overflow-y-auto overscroll-contain pr-1">
            {results.map((hit, idx) => {
              const { label, tone, Icon } = metaForType(hit.entity_type);
              const active = idx === activeIndex;
              return (
                <button
                  key={`${hit.entity_type}-${hit.entity_id}`}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onSelectHit(hit);
                    onOpenChange(false);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-start justify-between gap-3 rounded-xl border p-3 text-left transition-colors",
                    active
                      ? "border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-2)]"
                      : "border-[var(--dawn-border)] bg-[var(--dawn-surface)] hover:bg-[var(--dawn-surface-2)]/60"
                  )}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <DawnBadge tone={tone}>
                        <Icon className="size-3" />
                        <span>{label}</span>
                      </DawnBadge>
                      <span className="truncate text-sm font-semibold text-[var(--dawn-text)]">
                        {hit.title}
                      </span>
                    </div>
                    {hit.snippet && (
                      <p className="line-clamp-2 text-xs leading-relaxed text-[var(--dawn-text-muted)]">
                        {hit.snippet}
                      </p>
                    )}
                  </div>
                  <ArrowRight className="mt-1 size-4 shrink-0 text-[var(--dawn-text-subtle)]" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </DawnModal>
  );
}
