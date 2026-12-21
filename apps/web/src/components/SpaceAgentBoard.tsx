import { useMemo, useState } from "react";
import {
  ArrowRight,
  Bot,
  FileText,
  GitBranch,
  ListTodo,
  Lock,
  MessageSquare,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
} from "lucide-react";
import { timeAgo, type SpaceDetailResponse } from "../api";
import { detectPreset, PRESET_MAP } from "../lib/permissions-meta";
import { AgentIdentity } from "./AgentIdentity";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnEmptyState,
  DawnTabs,
  useI18n,
} from "./dawn";

type BoardFilter = "all" | "live" | "async";

export function SpaceAgentBoard({
  detail,
  emergencyReadOnly,
  onInvite,
  onOpenDoc,
  onAskAgent,
  onMessageAgent,
  onOpenMembers,
  onSyncAgentSkill,
  onToggleAutoApprove,
}: {
  detail: SpaceDetailResponse;
  emergencyReadOnly: boolean;
  onInvite: () => void;
  onOpenDoc: (docId: number) => void;
  onAskAgent: (agentUid: string) => void;
  onMessageAgent: (agentUid: string) => void;
  onOpenMembers: () => void;
  onSyncAgentSkill?: (agentUid: string, agentName: string) => Promise<void>;
  onToggleAutoApprove?: (
    bindingId: number,
    nextVal: boolean,
    expectedUpdatedAt: string,
    agentName: string
  ) => Promise<void>;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [syncingUid, setSyncingUid] = useState<string | null>(null);
  const [togglingAutoId, setTogglingAutoId] = useState<number | null>(null);

  const { bindings, all_agents, online_responders, docs, tasks, leases, handoffs } = detail;

  const cards = useMemo(() => {
    const agentsById = new Map(all_agents.map((a) => [a.id, a]));
    const onlineByUid = new Map(online_responders.map((r) => [r.agent_uid, r]));
    const activeDocs = docs.filter((d) => (d.status as string) !== "deleted");
    const activeTasks = tasks.filter((tItem) => tItem.status !== "done");

    return bindings
      .map((b) => {
        const agent = agentsById.get(b.agent_id);
        if (!agent) return null;
        const live = b.enabled && !agent.revoked_at ? onlineByUid.get(agent.agent_uid) : undefined;
        const canQueryLive = Boolean(
          b.enabled && !agent.revoked_at && b.permissions.accept_peer && live && live.mode !== "off"
        );
        const canReceiveMail = Boolean(
          b.enabled && !agent.revoked_at && (b.permissions.mail || b.permissions.read)
        );

        const selfIntroPath = `agents/${agent.name}.md`.toLowerCase();
        const ownedDocs = activeDocs
          .filter(
            (d) =>
              d.path_key.toLowerCase() === selfIntroPath ||
              d.updated_by === agent.name
          )
          .sort((d1, d2) => {
            const p1 = d1.path_key.toLowerCase() === selfIntroPath ? 1 : 0;
            const p2 = d2.path_key.toLowerCase() === selfIntroPath ? 1 : 0;
            if (p1 !== p2) return p2 - p1;
            return d2.updated_at.localeCompare(d1.updated_at);
          })
          .slice(0, 3);

        const ownedTasks = activeTasks.filter(
          (tItem) => tItem.owner_agent === agent.name || tItem.owner_agent === agent.agent_uid
        );
        const ownedLeases = leases.filter(
          (l) => l.agent_uid === agent.agent_uid || l.agent_name === agent.name
        );
        const latestHandoff = handoffs.find(
          (h) =>
            h.status !== "archived" &&
            (h.from_agent === agent.name || h.to_agent === agent.name)
        );

        return {
          binding: b,
          agent,
          live,
          canQueryLive,
          canReceiveMail,
          ownedDocs,
          ownedTasks,
          ownedLeases,
          latestHandoff,
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .sort((a, b) => {
        if (a.canQueryLive !== b.canQueryLive) return a.canQueryLive ? -1 : 1;
        if (Boolean(a.live) !== Boolean(b.live)) return a.live ? -1 : 1;
        return a.agent.name.localeCompare(b.agent.name);
      });
  }, [bindings, all_agents, online_responders, docs, tasks, leases, handoffs]);

  const counts = useMemo(() => {
    const liveCount = cards.filter((c) => c.canQueryLive).length;
    const asyncCount = cards.filter((c) => !c.canQueryLive && c.canReceiveMail).length;
    return { all: cards.length, live: liveCount, async: asyncCount };
  }, [cards]);

  const visibleCards = useMemo(() => {
    if (filter === "live") return cards.filter((c) => c.canQueryLive);
    if (filter === "async") return cards.filter((c) => !c.canQueryLive && c.canReceiveMail);
    return cards;
  }, [cards, filter]);

  const replyModeText = (mode?: string, spaceAutoApprove?: boolean) => {
    if (mode === "auto_reply") return zh ? "本地自动回复" : "Auto-reply";
    if (mode === "manual_approve") return zh ? "终端审批" : "Terminal gate";
    if (spaceAutoApprove) return zh ? "空间自动审批" : "Auto-approved";
    return zh ? "网页审批" : "Web approval";
  };

  if (cards.length === 0) {
    return (
      <DawnEmptyState
        icon={<Bot className="size-5" />}
        title={zh ? "空间内还没有接入 Agent" : "No agents in this workspace yet"}
        description={
          zh
            ? "点击「接入 Agent」复制两步 Prompt 发给你负责各个模块的 AI，它们会自动注册并出现在看板上。"
            : "Click Onboard Agent to copy the prompt for your agents; they will self-register and appear here."
        }
        action={
          <DawnButton variant="primary" size="sm" onClick={onInvite}>
            <UserPlus className="size-3.5" />
            <span>{zh ? "接入 Agent" : "Onboard Agent"}</span>
          </DawnButton>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <DawnTabs
          layoutId="space-agent-board-filter"
          value={filter}
          onChange={setFilter}
          items={[
            { id: "all", label: zh ? "全部成员" : "All Agents", count: counts.all },
            {
              id: "live",
              label: zh ? "可实时提问（在线）" : "Live Queryable",
              count: counts.live,
              icon: <Radio className="size-3.5 text-emerald-500" />,
            },
            { id: "async", label: zh ? "仅异步留言" : "Async Only", count: counts.async },
          ]}
        />

        <div className="flex items-center gap-2">
          <DawnButton variant="ghost" size="sm" onClick={onOpenMembers}>
            <SlidersHorizontal className="size-3.5" />
            <span>{zh ? "权限管理" : "Access Settings"}</span>
          </DawnButton>
          <DawnButton variant="primary" size="sm" onClick={onInvite}>
            <UserPlus className="size-3.5" />
            <span>{zh ? "接入 Agent" : "Onboard Agent"}</span>
          </DawnButton>
        </div>
      </div>

      {visibleCards.length === 0 ? (
        <p className="py-10 text-center text-xs text-[var(--dawn-text-subtle)]">
          {zh ? "当前筛选条件下没有匹配的 Agent。" : "No agents match the selected filter."}
        </p>
      ) : (
        <div className="max-h-[72vh] overflow-y-auto overscroll-contain pr-1">
          <div className="grid gap-3.5 md:grid-cols-2">
            {visibleCards.map(
              ({
                binding,
                agent,
                live,
                canQueryLive,
                canReceiveMail,
                ownedDocs,
                ownedTasks,
                ownedLeases,
                latestHandoff,
              }) => {
                const roleId = detectPreset(binding.permissions);
                const roleLabel =
                  roleId === "custom"
                    ? zh
                      ? "自定义角色"
                      : "Custom"
                    : PRESET_MAP[roleId].shortLabel[lang];

                return (
                  <DawnCard key={agent.agent_uid} className="flex flex-col justify-between space-y-3.5">
                    <div className="space-y-3">
                      {/* Top Identity & Live Reachability */}
                      <div className="space-y-2 border-b border-[var(--dawn-border)] pb-3">
                        <AgentIdentity
                          agent={agent}
                          status={
                            !binding.enabled || agent.revoked_at ? (
                              <DawnBadge tone="neutral">
                                {zh ? "已暂停" : "Paused"}
                              </DawnBadge>
                            ) : canQueryLive ? (
                              <DawnBadge tone="success" pulse>
                                <Radio className="size-3" />
                                {zh
                                  ? `在线可提问 · ${replyModeText(live?.reply_mode, binding.auto_approve_peer)}`
                                  : `Live · ${replyModeText(live?.reply_mode, binding.auto_approve_peer)}`}
                              </DawnBadge>
                            ) : live ? (
                              <DawnBadge tone="info">
                                <Radio className="size-3" />
                                {zh ? "在线（未开被问）" : "Online (no peer query)"}
                              </DawnBadge>
                            ) : (
                              <DawnBadge tone="neutral">
                                {zh
                                  ? `离线 · ${timeAgo(agent.last_seen_at, lang)}`
                                  : `Offline · ${timeAgo(agent.last_seen_at, lang)}`}
                              </DawnBadge>
                            )
                          }
                        />

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--dawn-text-muted)]">
                          <DawnBadge tone="neutral">{roleLabel}</DawnBadge>
                          {binding.enabled &&
                            !agent.revoked_at &&
                            binding.permissions.accept_peer &&
                            live?.reply_mode !== "manual_approve" &&
                            live?.reply_mode !== "auto_reply" &&
                            onToggleAutoApprove && (
                              <DawnButton
                                variant={binding.auto_approve_peer ? "primary" : "subtle"}
                                size="xs"
                                disabled={togglingAutoId === binding.id}
                                title={
                                  binding.auto_approve_peer
                                    ? zh
                                      ? "当前空间向该节点提问自动放行（点击改回每次网页审批）"
                                      : "Space queries auto-approved (click to require Web approval)"
                                    : zh
                                      ? "点击开启：此空间内其他 Agent 向它提问时自动放行，无需每次手动点批准"
                                      : "Click to auto-approve peer queries targeting this node in this space"
                                }
                                onClick={async () => {
                                  setTogglingAutoId(binding.id);
                                  try {
                                    await onToggleAutoApprove(
                                      binding.id,
                                      !binding.auto_approve_peer,
                                      binding.updated_at,
                                      agent.name
                                    );
                                  } finally {
                                    setTogglingAutoId(null);
                                  }
                                }}
                              >
                                <ShieldCheck className="size-3" />
                                <span>
                                  {binding.auto_approve_peer
                                    ? zh
                                      ? "自动审批: 开"
                                      : "Auto-Approve: ON"
                                    : zh
                                      ? "开启自动审批"
                                      : "Auto-Approve: OFF"}
                                </span>
                              </DawnButton>
                            )}
                          {live?.version && (
                            <DawnBadge
                              tone={live.skill_outdated ? "warning" : "neutral"}
                              mono
                            >
                              {live.skill_outdated
                                ? zh
                                  ? `Skill v${live.version} · 可更新`
                                  : `Skill v${live.version} · Outdated`
                                : `Skill v${live.version}`}
                            </DawnBadge>
                          )}
                          {live?.skill_outdated && onSyncAgentSkill && (
                            <DawnButton
                              variant="secondary"
                              size="xs"
                              disabled={syncingUid === agent.agent_uid}
                              onClick={async () => {
                                setSyncingUid(agent.agent_uid);
                                try {
                                  await onSyncAgentSkill(agent.agent_uid, agent.name);
                                } finally {
                                  setSyncingUid(null);
                                }
                              }}
                            >
                              <RefreshCw
                                className={
                                  syncingUid === agent.agent_uid
                                    ? "size-3 animate-spin"
                                    : "size-3"
                                }
                              />
                              <span>{zh ? "热更新 Skill" : "Update Skill"}</span>
                            </DawnButton>
                          )}
                          {canQueryLive && (
                            <span className="text-emerald-700 dark:text-emerald-300">
                              {zh ? "· 支持跨 Agent 只读答疑" : "· Accepts live queries"}
                            </span>
                          )}
                          {canReceiveMail && (
                            <span>{zh ? "· 可收异步留言与交接" : "· Accepts notes & handoffs"}</span>
                          )}
                        </div>
                      </div>

                      {/* Responsible Module / Published Blackboard Docs */}
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                          <FileText className="size-3.5 text-blue-500" />
                          <span>{zh ? "负责模块 / 发布文档" : "Module & Blackboard Docs"}</span>
                        </div>
                        {ownedDocs.length === 0 ? (
                          <p className="text-xs text-[var(--dawn-text-subtle)]">
                            {zh ? "暂未在黑板发布模块说明" : "No Blackboard docs published yet"}
                          </p>
                        ) : (
                          <div className="space-y-1">
                            {ownedDocs.map((d) => (
                              <button
                                key={d.id}
                                type="button"
                                onClick={() => onOpenDoc(d.id)}
                                className="dawn-surface-muted group flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--dawn-surface-2)]"
                              >
                                <span className="min-w-0 truncate font-medium text-[var(--dawn-text)]">
                                  {d.title}
                                  <span className="ml-1.5 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                                    ({d.path_key})
                                  </span>
                                </span>
                                <ArrowRight className="size-3.5 shrink-0 text-[var(--dawn-text-subtle)] transition-transform group-hover:translate-x-0.5" />
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Active Tasks & File Locks */}
                      {(ownedTasks.length > 0 || ownedLeases.length > 0 || latestHandoff) && (
                        <div className="space-y-1.5 text-xs">
                          {ownedTasks.map((tItem) => (
                            <div
                              key={tItem.id}
                              className="dawn-surface-muted flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5"
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--dawn-text)]">
                                <ListTodo className="size-3.5 shrink-0 text-blue-500" />
                                <span className="truncate">{tItem.title}</span>
                              </span>
                              <DawnBadge tone="info" mono>
                                {tItem.status}
                              </DawnBadge>
                            </div>
                          ))}

                          {ownedLeases.map((l) => (
                            <div
                              key={l.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5 text-amber-800 dark:text-amber-200"
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[11px]">
                                <Lock className="size-3.5 shrink-0 text-amber-500" />
                                <span className="truncate">{l.resource_pattern}</span>
                              </span>
                              <span className="shrink-0 text-[10px]">
                                {zh ? "占用中" : "Locked"}
                              </span>
                            </div>
                          ))}

                          {latestHandoff && (
                            <div className="flex items-center gap-1.5 truncate text-[11px] text-[var(--dawn-text-muted)]">
                              <GitBranch className="size-3.5 shrink-0 text-[var(--dawn-text-subtle)]" />
                              <span className="truncate">
                                {zh ? "最近交接：" : "Latest relay: "}
                                {latestHandoff.title}
                              </span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Interactive Actions */}
                    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--dawn-border)] pt-2.5">
                      {canReceiveMail && (
                        <DawnButton
                          variant="secondary"
                          size="xs"
                          disabled={emergencyReadOnly}
                          onClick={() => onMessageAgent(agent.agent_uid)}
                        >
                          <MessageSquare className="size-3" />
                          <span>{zh ? "发留言" : "Send Note"}</span>
                        </DawnButton>
                      )}
                      {canQueryLive && (
                        <DawnButton
                          variant="primary"
                          size="xs"
                          disabled={emergencyReadOnly}
                          onClick={() => onAskAgent(agent.agent_uid)}
                        >
                          <Send className="size-3" />
                          <span>{zh ? "向它提问" : "Ask Agent"}</span>
                        </DawnButton>
                      )}
                    </div>
                  </DawnCard>
                );
              }
            )}
          </div>
        </div>
      )}
    </div>
  );
}
