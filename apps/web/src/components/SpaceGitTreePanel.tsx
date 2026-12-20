import { useMemo, useState } from "react";
import {
  Eye,
  FilePlus2,
  FilePenLine,
  FileText,
  FileX2,
  GitBranch,
  GitCommitHorizontal,
  RotateCcw,
} from "lucide-react";
import { timeAgo, type DocItem, type GitCommitFileChange, type GitCommitInfo } from "../api";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnTabs,
  cn,
  useI18n,
} from "./dawn";

export interface AgentAccent {
  hex: string;
  pillClass: string;
  dotClass: string;
}

// Strictly cool/identity hues — NEVER red/rose, green/emerald, or amber/orange,
// which carry error/online/warning status semantics in DawnUI and Git diffs (+add/-del).
const AGENT_PALETTE: AgentAccent[] = [
  {
    hex: "#3b82f6",
    pillClass: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
    dotClass: "bg-blue-500",
  },
  {
    hex: "#8b5cf6",
    pillClass: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
    dotClass: "bg-violet-500",
  },
  {
    hex: "#06b6d4",
    pillClass: "border-cyan-500/30 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
    dotClass: "bg-cyan-500",
  },
  {
    hex: "#6366f1",
    pillClass: "border-indigo-500/30 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
    dotClass: "bg-indigo-500",
  },
  {
    hex: "#14b8a6",
    pillClass: "border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-300",
    dotClass: "bg-teal-500",
  },
  {
    hex: "#d946ef",
    pillClass: "border-fuchsia-500/30 bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300",
    dotClass: "bg-fuchsia-500",
  },
];

const SYSTEM_ACCENT: AgentAccent = {
  hex: "#71717a",
  pillClass: "border-zinc-500/30 bg-zinc-500/10 text-zinc-600 dark:text-zinc-300",
  dotClass: "bg-zinc-400",
};

const ADMIN_ACCENT: AgentAccent = {
  hex: "#64748b",
  pillClass: "border-slate-500/30 bg-slate-500/10 text-slate-700 dark:text-slate-300",
  dotClass: "bg-slate-500",
};

export function buildAgentAccentMap(authors: Iterable<string>): Map<string, AgentAccent> {
  const unique = [...new Set(authors)]
    .filter((a) => Boolean(a) && a !== "Tachikoma Hub" && a !== "admin")
    .sort((a, b) => a.localeCompare(b));
  const map = new Map<string, AgentAccent>();
  unique.forEach((author, idx) => {
    map.set(author, AGENT_PALETTE[idx % AGENT_PALETTE.length]!);
  });
  return map;
}

export function agentGitAccent(
  author: string,
  accentMap?: ReadonlyMap<string, AgentAccent>
): AgentAccent {
  if (!author || author === "Tachikoma Hub") return SYSTEM_ACCENT;
  if (author === "admin") return ADMIN_ACCENT;
  const mapped = accentMap?.get(author);
  if (mapped) return mapped;
  let h = 2166136261;
  for (let i = 0; i < author.length; i++) {
    h ^= author.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AGENT_PALETTE[Math.abs(h) % AGENT_PALETTE.length]!;
}

type TreeScope = "all" | "docs" | "handoffs";

function describeCommitKind(c: GitCommitInfo, zh: boolean): string {
  const subj = c.subject.toLowerCase();
  if (subj.startsWith("revert:") || subj.includes("restore ")) {
    return zh ? "回滚版本" : "Rollback";
  }
  if (subj.startsWith("chore: initialize")) {
    return zh ? "初始化空间" : "Init Space";
  }
  if (subj.startsWith("handoff:") || c.files?.some((f) => f.path.startsWith("handoffs/"))) {
    return zh ? "提交交接" : "Handoff";
  }
  if (c.files?.some((f) => f.status === "D") || subj.includes("delete ")) {
    return zh ? "删除文档" : "Deleted Doc";
  }
  if (c.files?.some((f) => f.status === "A") || subj.includes("create ")) {
    return zh ? "新建文档" : "Created Doc";
  }
  return zh ? "更新文档" : "Updated Doc";
}

function cleanDisplayPath(relPath: string): { kind: "doc" | "handoff" | "other"; display: string } {
  if (relPath.startsWith("docs/")) {
    return { kind: "doc", display: relPath.slice(5) };
  }
  if (relPath.startsWith("handoffs/")) {
    return { kind: "handoff", display: relPath.slice(9) };
  }
  return { kind: "other", display: relPath };
}

export function SpaceGitTreePanel({
  commits,
  docs,
  accentMap: externalAccentMap,
  onOpenDiff,
  onOpenDoc,
}: {
  commits: GitCommitInfo[];
  docs: DocItem[];
  accentMap?: ReadonlyMap<string, AgentAccent>;
  onOpenDiff: (hash: string, title: string, relPath?: string) => void;
  onOpenDoc: (docId: number) => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const [scope, setScope] = useState<TreeScope>("all");
  const [authorFilter, setAuthorFilter] = useState<string>("");

  const accentMap = useMemo(
    () =>
      externalAccentMap ??
      buildAgentAccentMap([
        ...commits.map((c) => c.author),
        ...docs.map((d) => d.updated_by),
      ]),
    [externalAccentMap, commits, docs]
  );

  const docsByRelPath = useMemo(() => {
    const map = new Map<string, DocItem>();
    for (const d of docs) {
      if ((d.status as string) !== "deleted") {
        map.set(d.git_rel_path, d);
        map.set(`docs/${d.path_key}`, d);
      }
    }
    return map;
  }, [docs]);

  // Collect distinct non-system authors in commit recency order for swimlanes & filter chips
  const authorStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of commits) {
      counts.set(c.author, (counts.get(c.author) ?? 0) + 1);
    }
    return [...counts.entries()].map(([author, count]) => ({
      author,
      count,
      isSystem: author === "Tachikoma Hub",
      accent: agentGitAccent(author, accentMap),
    }));
  }, [commits, accentMap]);

  // Assign lane 0 to main trunk / system, lanes 1..4 to the top active agents
  const laneMap = useMemo(() => {
    const map = new Map<string, number>();
    let nextLane = 1;
    for (const item of authorStats) {
      if (item.isSystem) {
        map.set(item.author, 0);
      } else if (nextLane <= 4) {
        map.set(item.author, nextLane++);
      } else {
        map.set(item.author, ((nextLane++ - 1) % 4) + 1);
      }
    }
    return { map, laneCount: Math.max(1, Math.min(5, nextLane)) };
  }, [authorStats]);

  const scopeCounts = useMemo(() => {
    let docCount = 0;
    let hfCount = 0;
    for (const c of commits) {
      const files = c.files ?? [];
      if (files.some((f) => f.path.startsWith("docs/")) || c.subject.startsWith("docs(") || c.subject.startsWith("revert:")) {
        docCount++;
      }
      if (files.some((f) => f.path.startsWith("handoffs/")) || c.subject.startsWith("handoff:")) {
        hfCount++;
      }
    }
    return { all: commits.length, docs: docCount, handoffs: hfCount };
  }, [commits]);

  const filteredCommits = useMemo(() => {
    return commits.filter((c) => {
      if (authorFilter && c.author !== authorFilter) return false;
      if (scope === "docs") {
        const files = c.files ?? [];
        return (
          files.some((f) => f.path.startsWith("docs/")) ||
          c.subject.startsWith("docs(") ||
          c.subject.startsWith("revert:")
        );
      }
      if (scope === "handoffs") {
        const files = c.files ?? [];
        return (
          files.some((f) => f.path.startsWith("handoffs/")) ||
          c.subject.startsWith("handoff:")
        );
      }
      return true;
    });
  }, [commits, authorFilter, scope]);

  const laneSpacing = 14;
  const trunkX = 12;
  const svgWidth = trunkX + (laneMap.laneCount - 1) * laneSpacing + 14;

  return (
    <DawnCard className="space-y-4">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
            <GitBranch className="size-4 text-blue-500" />
            <span>{zh ? "空间 Git 变更树（按 Agent 归属追踪）" : "Workspace Git Commit Tree (by Agent)"}</span>
          </h3>
          <p className="mt-0.5 text-xs text-[var(--dawn-text-muted)]">
            {zh
              ? "每一次黑板文档的新建、修改、回滚与交接都会作为真实 Git Commit 记录具体操刀的 Agent。"
              : "Every Blackboard doc edit, rollback, and handoff is committed to Git under the acting Agent's identity."}
          </p>
        </div>

        <DawnTabs
          layoutId="git-tree-scope"
          value={scope}
          onChange={setScope}
          items={[
            { id: "all", label: zh ? "全部" : "All", count: scopeCounts.all },
            { id: "docs", label: zh ? "文档变更" : "Docs", count: scopeCounts.docs },
            { id: "handoffs", label: zh ? "交接记录" : "Handoffs", count: scopeCounts.handoffs },
          ]}
        />
      </div>

      {/* Per-Agent Swimlane Legend & Interactive Filter Chips */}
      {authorStats.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAuthorFilter("")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
              !authorFilter
                ? "border-[var(--dawn-ink)] bg-[var(--dawn-ink)] text-[var(--dawn-ink-fg)]"
                : "border-[var(--dawn-border)] bg-[var(--dawn-surface-2)] text-[var(--dawn-text-muted)] hover:text-[var(--dawn-text)]"
            )}
          >
            <span>{zh ? "全部提交者" : "All Authors"}</span>
          </button>

          {authorStats.map(({ author, count, isSystem, accent }) => {
            const active = authorFilter === author;
            return (
              <button
                key={author}
                type="button"
                onClick={() => setAuthorFilter((cur) => (cur === author ? "" : author))}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-xs transition-all",
                  active
                    ? cn(accent.pillClass, "ring-2 ring-current/25 font-semibold")
                    : "border-[var(--dawn-border)] bg-[var(--dawn-surface)] text-[var(--dawn-text-muted)] hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)]"
                )}
              >
                <span className={cn("size-2 rounded-full", accent.dotClass)} />
                <span>{isSystem ? "system" : `@${author}`}</span>
                <span className="text-[10px] opacity-75">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {filteredCommits.length === 0 ? (
        <p className="py-10 text-center text-xs text-[var(--dawn-text-subtle)]">
          {zh ? "没有匹配的 Git 变更记录。" : "No matching Git commits."}
        </p>
      ) : (
        <div className="max-h-[580px] overflow-y-auto overscroll-contain pr-1">
          {filteredCommits.map((c, idx) => {
            const isFirst = idx === 0;
            const isLast = idx === filteredCommits.length - 1;
            const isHead = Boolean(c.refs?.some((r) => r.includes("HEAD")));
            const accent = agentGitAccent(c.author, accentMap);
            const lane = laneMap.map.get(c.author) ?? 0;
            const nodeX = trunkX + lane * laneSpacing;
            const kindLabel = describeCommitKind(c, zh);
            const files: GitCommitFileChange[] = c.files ?? [];
            const isSystem = c.author === "Tachikoma Hub";

            const nodeY = 22;

            return (
              <div key={c.hash} className="group relative flex items-stretch gap-3">
                {/* Multi-Lane Pixel-Exact SVG Git Graph Gutter */}
                <svg
                  width={svgWidth}
                  className="h-auto shrink-0 select-none overflow-visible"
                  aria-hidden="true"
                >
                  {/* Subtle background swimlane guide tracks */}
                  {Array.from({ length: laneMap.laneCount - 1 }, (_, i) => {
                    const gx = trunkX + (i + 1) * laneSpacing;
                    return (
                      <line
                        key={i}
                        x1={gx}
                        y1={0}
                        x2={gx}
                        y2="100%"
                        stroke="var(--dawn-border)"
                        strokeWidth="1"
                        strokeDasharray="2 4"
                      />
                    );
                  })}

                  {/* Main branch vertical trunk spine */}
                  {!isFirst && (
                    <line
                      x1={trunkX}
                      y1={0}
                      x2={trunkX}
                      y2={nodeY}
                      stroke="var(--dawn-border-strong)"
                      strokeWidth="2"
                    />
                  )}
                  {!isLast && (
                    <line
                      x1={trunkX}
                      y1={nodeY}
                      x2={trunkX}
                      y2="100%"
                      stroke="var(--dawn-border-strong)"
                      strokeWidth="2"
                    />
                  )}

                  {/* Agent Swimlane Branch & Merge Curves */}
                  {lane > 0 && (
                    <>
                      {!isLast && (
                        <path
                          d={`M ${trunkX} ${nodeY + 24} C ${trunkX} ${nodeY + 10}, ${nodeX} ${nodeY + 12}, ${nodeX} ${nodeY}`}
                          fill="none"
                          stroke={accent.hex}
                          strokeWidth="2"
                          strokeOpacity="0.85"
                          strokeLinecap="round"
                        />
                      )}
                      {!isFirst && (
                        <path
                          d={`M ${nodeX} ${nodeY} C ${nodeX} ${nodeY - 11}, ${trunkX} ${nodeY - 10}, ${trunkX} 2`}
                          fill="none"
                          stroke={accent.hex}
                          strokeWidth="1.75"
                          strokeOpacity="0.65"
                          strokeLinecap="round"
                        />
                      )}
                    </>
                  )}

                  {/* Commit Node Circle */}
                  {isHead && (
                    <circle
                      cx={nodeX}
                      cy={nodeY}
                      r={9}
                      fill={accent.hex}
                      fillOpacity="0.22"
                    />
                  )}
                  <circle
                    cx={nodeX}
                    cy={nodeY}
                    r={isHead ? 5.5 : 4.5}
                    fill={accent.hex}
                    stroke="var(--dawn-surface)"
                    strokeWidth="2"
                  />
                </svg>

                {/* Commit Content Row */}
                <div className="mb-2.5 min-w-0 flex-1 rounded-xl border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)]/45 p-3 transition-colors hover:border-[var(--dawn-border-strong)] hover:bg-[var(--dawn-surface-2)]/80">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isHead && (
                        <DawnBadge tone="info" mono>
                          HEAD → main
                        </DawnBadge>
                      )}
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold",
                          accent.pillClass
                        )}
                      >
                        <span className={cn("size-1.5 rounded-full", accent.dotClass)} />
                        <span>{isSystem ? "Tachikoma Hub" : `@${c.author}`}</span>
                      </span>
                      <DawnBadge tone="neutral">{kindLabel}</DawnBadge>
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                        <GitCommitHorizontal className="size-3.5" />
                        {c.short_hash}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] tabular-nums text-[var(--dawn-text-subtle)]">
                        {timeAgo(c.date, lang)}
                      </span>
                      <DawnButton
                        variant="secondary"
                        size="xs"
                        onClick={() => openCommitDiff(c, onOpenDiff)}
                      >
                        <Eye className="size-3" />
                        <span>Diff</span>
                      </DawnButton>
                    </div>
                  </div>

                  <div className="mt-1.5 text-xs font-medium text-[var(--dawn-text)] sm:text-sm">
                    {c.subject}
                  </div>

                  {files.length > 0 && (
                    <div className="mt-2.5 space-y-1.5 border-t border-[var(--dawn-border)]/70 pt-2">
                      {files.map((f) => {
                        const parsed = cleanDisplayPath(f.path);
                        const activeDoc = docsByRelPath.get(f.path);
                        const StatusIcon =
                          f.status === "A"
                            ? FilePlus2
                            : f.status === "D"
                              ? FileX2
                              : c.subject.startsWith("revert:")
                                ? RotateCcw
                                : FilePenLine;
                        const statusColor =
                          f.status === "A"
                            ? "text-emerald-600 dark:text-emerald-400"
                            : f.status === "D"
                              ? "text-rose-600 dark:text-rose-400"
                              : "text-blue-600 dark:text-blue-400";
                        const statusTag =
                          f.status === "A"
                            ? zh
                              ? "新增"
                              : "Added"
                            : f.status === "D"
                              ? zh
                                ? "删除"
                                : "Deleted"
                              : zh
                                ? "修改"
                                : "Modified";

                        return (
                          <div
                            key={f.path}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--dawn-surface)] px-2.5 py-1.5 text-xs"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <StatusIcon className={cn("size-3.5 shrink-0", statusColor)} />
                              <span className={cn("shrink-0 text-[11px] font-semibold", statusColor)}>
                                {statusTag}
                              </span>
                              <span className="truncate font-mono text-[11px] text-[var(--dawn-text)]">
                                {parsed.display}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <span className="font-mono text-[11px] tabular-nums">
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  +{f.additions}
                                </span>{" "}
                                <span className="text-rose-600 dark:text-rose-400">
                                  -{f.deletions}
                                </span>
                              </span>
                              {activeDoc && f.status !== "D" && (
                                <DawnButton
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => onOpenDoc(activeDoc.id)}
                                >
                                  <FileText className="size-3" />
                                  <span>{zh ? "读文档" : "Open Doc"}</span>
                                </DawnButton>
                              )}
                              <DawnButton
                                variant="subtle"
                                size="xs"
                                onClick={() =>
                                  onOpenDiff(
                                    c.hash,
                                    `${parsed.display} @ ${c.short_hash} (@${c.author})`,
                                    f.path
                                  )
                                }
                              >
                                <span>{zh ? "文件 Diff" : "File Diff"}</span>
                              </DawnButton>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </DawnCard>
  );
}

function openCommitDiff(
  c: GitCommitInfo,
  onOpenDiff: (hash: string, title: string, relPath?: string) => void
) {
  onOpenDiff(c.hash, `${c.short_hash} (@${c.author}) — ${c.subject}`);
}
