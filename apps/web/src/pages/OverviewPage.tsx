import type { SpaceTab } from "../lib/routes";
import { AgentUidBadge } from "../components/AgentUidBadge";
import { useState, type FormEvent } from "react";
import {
  ArrowRight,
  Boxes,
  Radio,
  Lock,
  GitBranch,
  Plus,
  Activity,
  ArrowUpRight,
  CheckCircle2,
  XCircle,
  Sparkles,
  Trash2,
  ZapOff,
  Bell,
  ShieldAlert,
  UserPlus,
} from "lucide-react";
import { SpaceInviteModal } from "../components/SpaceInviteModal";
import { api, formatExpiry, timeAgo, type OverviewResponse } from "../api";
import { describeAuditLog } from "../lib/audit-humanize";
import { PRESET_MAP, ROLE_PRESETS, type RolePresetId } from "../lib/permissions-meta";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnConfirmDialog,
  DawnEmptyState,
  DawnInput,
  DawnLabel,
  DawnModal,
  DawnSelect,
  DawnTextarea,
  useI18n,
  type ToastPayload,
} from "../components/dawn";

export function OverviewPage({
  data,
  onOpenSpace,
  onOpenAgents,
  onOpenSecurity,
  browserNotifSupported = false,
  browserNotifEnabled = false,
  onToggleBrowserNotif,
  onRefresh,
  onToast,
}: {
  data: OverviewResponse;
  onOpenSpace: (slug: string, tab?: SpaceTab) => void;
  onOpenAgents: () => void;
  onOpenSecurity: () => void;
  browserNotifSupported?: boolean;
  browserNotifEnabled?: boolean;
  onToggleBrowserNotif?: () => void;
  onRefresh: () => void;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { t, lang } = useI18n();
  const [showNewSpace, setShowNewSpace] = useState(false);
  const [showOnboardModal, setShowOnboardModal] = useState(false);
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyPairingId, setBusyPairingId] = useState<number | null>(null);
  const [busyApproval, setBusyApproval] = useState<{
    id: string;
    action: "approve" | "reject";
  } | null>(null);
  const [confirmLease, setConfirmLease] = useState<{
    spaceSlug: string;
    leaseId: number;
    pattern: string;
  } | null>(null);

  // Per-pairing target space & preset selection
  const [pairChoice, setPairChoice] = useState<
    Record<number, { space: string; preset: string }>
  >({});

  const handleCreateSpace = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFormError(null);
    try {
      const cleanSlug = slug.trim().toLowerCase();
      await api("/spaces", {
        method: "POST",
        body: JSON.stringify({
          slug: cleanSlug,
          name: name.trim(),
          description: description.trim(),
          git_remote_url: remoteUrl.trim(),
        }),
      });
      setShowNewSpace(false);
      setSlug("");
      setName("");
      setDescription("");
      setRemoteUrl("");
      onToast(
        lang === "zh"
          ? `已创建空间 /${cleanSlug}`
          : `Workspace '/${cleanSlug}' created`,
        "success"
      );
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create workspace";
      setFormError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprovePairing = async (id: number, defaultSpace: string) => {
    const choice = pairChoice[id] ?? {
      space: defaultSpace || data.spaces[0]?.slug || "",
      preset: "no_peer",
    };
    const backendPreset = choice.preset === "no_peer" ? "contributor_no_peer" : choice.preset;
    setBusyPairingId(id);
    try {
      await api(`/pair/requests/${id}/approve`, {
        method: "POST",
        body: JSON.stringify({ space_slug: choice.space, preset: backendPreset }),
      });
      onToast(
        lang === "zh" ? "已批准设备配对" : "Device pairing approved",
        "success"
      );
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to approve pairing", "error");
    } finally {
      setBusyPairingId(null);
    }
  };

  const handleRejectPairing = async (id: number) => {
    setBusyPairingId(id);
    try {
      await api(`/pair/requests/${id}/reject`, { method: "POST" });
      onToast(lang === "zh" ? "已拒绝配对请求" : "Pairing rejected");
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to reject pairing", "error");
    } finally {
      setBusyPairingId(null);
    }
  };

  const handleResetBreaker = async (spaceSlug: string, agentUid: string, agentName: string) => {
    try {
      await api("/circuit-breaker/reset", {
        method: "POST",
        body: JSON.stringify({ space_slug: spaceSlug, agent_uid: agentUid }),
      });
      onToast(
        lang === "zh" ? `已复位 ${agentName} 的发问熔断` : `Reset circuit breaker for ${agentName}`,
        "success"
      );
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Reset failed", "error");
    }
  };

  const handlePeerApproval = async (
    spaceSlug: string,
    queryId: string,
    approved: boolean
  ) => {
    setBusyApproval({ id: queryId, action: approved ? "approve" : "reject" });
    try {
      await api(
        `/spaces/${encodeURIComponent(spaceSlug)}/peer-queries/${encodeURIComponent(queryId)}/${approved ? "approve" : "reject"}`,
        { method: "POST" }
      );
      onToast(
        approved
          ? lang === "zh"
            ? "已批准只读查询，节点正在生成回复"
            : "Approved read-only query; node is answering"
          : lang === "zh"
            ? "已拒绝该跨机提问"
            : "Peer query rejected",
        approved ? "success" : "info"
      );
      onRefresh();
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : "Failed to process approval",
        "error"
      );
      onRefresh();
    } finally {
      setBusyApproval(null);
    }
  };

  const tripped = data.circuit_breaker?.tripped ?? [];
  const pendingApprovals = data.pending_peer_approvals ?? [];

  const firstLeaseSpace =
    data.active_leases.find((l) => Boolean(l.space_slug))?.space_slug ??
    data.spaces.find((s) => (s.active_leases ?? 0) > 0)?.slug ??
    null;

  const latestHandoffSpace =
    data.recent_handoffs.find((h) => Boolean(h.space_slug))?.space_slug ??
    data.spaces.find((s) => (s.handoff_count ?? 0) > 0)?.slug ??
    data.spaces[0]?.slug ??
    null;

  return (
    <div className="space-y-6">
      {/* Pending Web Console Peer Query Approvals */}
      {pendingApprovals.length > 0 && (
        <DawnCard className="border-amber-500/45 bg-amber-500/[0.07]">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-amber-700 dark:text-amber-200">
              <ShieldAlert className="h-4 w-4 text-amber-500" />
              <span>{t("overview.pendingPeerApprovals")}</span>
              <DawnBadge tone="warning" pulse mono>
                {pendingApprovals.length}
              </DawnBadge>
            </div>
            {browserNotifSupported && !browserNotifEnabled && onToggleBrowserNotif && (
              <DawnButton
                variant="secondary"
                size="xs"
                onClick={onToggleBrowserNotif}
              >
                <Bell className="h-3 w-3" />
                <span>{lang === "zh" ? "开启桌面提醒" : "Desktop Alerts"}</span>
              </DawnButton>
            )}
          </div>
          <div className="max-h-[340px] space-y-2.5 overflow-y-auto overscroll-contain pr-1">
            {pendingApprovals.map((item) => {
              const isBusy = busyApproval?.id === item.id;
              return (
                <div
                  key={item.id}
                  className="dawn-surface rounded-xl border border-amber-500/25 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono font-semibold text-[var(--dawn-text)]">
                        {item.from_agent}
                      </span>
                      {item.from_agent_uid && <AgentUidBadge uid={item.from_agent_uid} />}
                      <ArrowRight aria-hidden className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]" />
                      <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                        {item.target_agent}
                      </span>
                      <button
                        type="button"
                        onClick={() => onOpenSpace(item.space_slug, "comms")}
                        className="cursor-pointer rounded-md bg-blue-500/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
                      >
                        /{item.space_slug}
                      </button>
                    </div>
                    <span className="font-mono text-[10px] text-[var(--dawn-text-subtle)]">
                      {timeAgo(item.created_at, lang)}
                    </span>
                  </div>

                  <p className="mt-2 whitespace-pre-wrap text-xs font-medium leading-relaxed text-[var(--dawn-text)] sm:text-sm">
                    {item.question}
                  </p>
                  {item.context_hint && (
                    <p className="mt-1.5 rounded-lg bg-[var(--dawn-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                      {item.context_hint}
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                    <DawnButton
                      variant="danger"
                      size="xs"
                      disabled={isBusy}
                      loading={isBusy && busyApproval?.action === "reject"}
                      onClick={() => handlePeerApproval(item.space_slug, item.id, false)}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>{t("common.reject")}</span>
                    </DawnButton>
                    <DawnButton
                      variant="primary"
                      size="xs"
                      disabled={isBusy}
                      loading={isBusy && busyApproval?.action === "approve"}
                      onClick={() => handlePeerApproval(item.space_slug, item.id, true)}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>
                        {lang === "zh" ? "批准查询（只读）" : "Approve Query (Read-Only)"}
                      </span>
                    </DawnButton>
                  </div>
                </div>
              );
            })}
          </div>
        </DawnCard>
      )}
      {/* Tripped Peer Query Circuit Breaker Banner */}
      {tripped.length > 0 && (
        <DawnCard className="border-rose-500/40 bg-rose-500/8">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-rose-600 dark:text-rose-300">
              <ZapOff className="h-4 w-4" />
              <span>{t("breaker.trippedAlert", { n: tripped.length })}</span>
            </div>
            <DawnButton variant="secondary" size="xs" onClick={onOpenSecurity}>
              {t("nav.security")}
            </DawnButton>
          </div>
          <div className="space-y-2">
            {tripped.map((item) => (
              <div
                key={`${item.space_slug}-${item.agent_uid}`}
                className="dawn-surface flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono font-semibold text-[var(--dawn-text)]">
                    {item.agent_name}
                  </span>{" "}
                  <span className="font-mono text-blue-600 dark:text-blue-400">
                    /{item.space_slug}
                  </span>
                  <div className="mt-0.5 text-[11px] text-[var(--dawn-text-muted)]">
                    {item.reason} · {Math.ceil(item.remaining_seconds / 60)}
                    {lang === "zh" ? " 分钟" : "m"}
                  </div>
                </div>
                <DawnButton
                  variant="secondary"
                  size="xs"
                  onClick={() => handleResetBreaker(item.space_slug, item.agent_uid, item.agent_name)}
                >
                  {t("common.reset")}
                </DawnButton>
              </div>
            ))}
          </div>
        </DawnCard>
      )}

      {/* Pending Headless Pairing Requests */}
      {data.pending_pairings.length > 0 && (
        <DawnCard className="border-blue-500/35 bg-blue-500/5">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
            <Sparkles className="h-4 w-4 text-blue-500" />
            <span>
              {t("overview.pendingPairings")} ({data.pending_pairings.length})
            </span>
          </div>
          <div className="grid max-h-[340px] gap-3 overflow-y-auto overscroll-contain pr-1 md:grid-cols-2">
            {data.pending_pairings.map((pr) => {
              const chosen = pairChoice[pr.id] ?? {
                space: pr.space_slug || data.spaces[0]?.slug || "",
                preset: "no_peer",
              };
              const presetMeta =
                PRESET_MAP[(chosen.preset as RolePresetId)] ?? PRESET_MAP.no_peer;
              return (
                <div key={pr.id} className="dawn-surface space-y-2.5 rounded-xl p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <DawnBadge tone="info" mono>
                        {pr.code}
                      </DawnBadge>
                      <span className="font-mono text-sm font-semibold text-[var(--dawn-text)]">
                        {pr.agent_name}
                      </span>
                      <DawnBadge tone="neutral" mono>
                        {pr.tool_type}
                      </DawnBadge>
                    </div>
                    <span className="text-[11px] text-[var(--dawn-text-subtle)]">
                      {pr.machine_label || "—"}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <DawnSelect
                      mono
                      value={chosen.space}
                      onChange={(e) =>
                        setPairChoice((prev) => ({
                          ...prev,
                          [pr.id]: { ...chosen, space: e.target.value },
                        }))
                      }
                      className="py-1.5 text-xs"
                    >
                      <option value="">{lang === "zh" ? "（暂不绑定空间）" : "(no space)"}</option>
                      {data.spaces.map((s) => (
                        <option key={s.slug} value={s.slug}>
                          /{s.slug}
                        </option>
                      ))}
                    </DawnSelect>
                    <DawnSelect
                      value={chosen.preset}
                      onChange={(e) =>
                        setPairChoice((prev) => ({
                          ...prev,
                          [pr.id]: { ...chosen, preset: e.target.value },
                        }))
                      }
                      className="py-1.5 text-xs"
                    >
                      {ROLE_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label[lang]}
                        </option>
                      ))}
                    </DawnSelect>
                  </div>
                  <div className="text-[11px] text-[var(--dawn-text-muted)]">
                    {presetMeta.hint[lang]}
                  </div>
                  <div className="flex justify-end gap-2">
                    <DawnButton
                      variant="danger"
                      size="xs"
                      disabled={busyPairingId === pr.id}
                      onClick={() => handleRejectPairing(pr.id)}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      {t("common.reject")}
                    </DawnButton>
                    <DawnButton
                      variant="primary"
                      size="xs"
                      loading={busyPairingId === pr.id}
                      onClick={() => handleApprovePairing(pr.id, pr.space_slug)}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {t("common.approve")}
                    </DawnButton>
                  </div>
                </div>
              );
            })}
          </div>
        </DawnCard>
      )}

      {/* Accurate Interactive KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <DawnCard
          interactive
          onClick={() =>
            data.spaces.length > 0
              ? onOpenSpace(data.spaces[0].slug)
              : setShowNewSpace(true)
          }
          className="group p-4"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--dawn-text-subtle)]">
            <span>{t("overview.kpiSpaces")}</span>
            <span className="flex items-center gap-1">
              <Boxes className="h-4 w-4 text-blue-500" />
              <ArrowUpRight className="h-3 w-3 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" />
            </span>
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--dawn-text)] sm:text-3xl">
            {data.spaces.length}
          </div>
          <div className="mt-1 text-[11px] text-[var(--dawn-text-muted)]">
            {t("overview.kpiDocsSub", { n: data.total_docs ?? 0 })}
          </div>
        </DawnCard>

        <DawnCard
          interactive
          onClick={onOpenAgents}
          className="group p-4"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--dawn-text-subtle)]">
            <span>{t("overview.kpiOnline")}</span>
            <span className="flex items-center gap-1">
              <Radio className="h-4 w-4 text-emerald-500" />
              <ArrowUpRight className="h-3 w-3 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" />
            </span>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 font-mono tabular-nums">
            <span className="text-2xl font-bold text-[var(--dawn-text)] sm:text-3xl">
              {data.online_responders.length}
            </span>
            <span className="text-xs text-[var(--dawn-text-subtle)]">
              / {data.agents.length}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[var(--dawn-text-muted)]">
            {lang === "zh" ? `${data.agents.length} 个已注册 Agent` : `${data.agents.length} registered`}
          </div>
        </DawnCard>

        <DawnCard
          interactive
          onClick={() => {
            if (firstLeaseSpace) {
              onOpenSpace(firstLeaseSpace, "leases_git");
            }
          }}
          className="group p-4"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--dawn-text-subtle)]">
            <span>{t("overview.kpiLeases")}</span>
            <span className="flex items-center gap-1">
              <Lock className="h-4 w-4 text-amber-500" />
              {firstLeaseSpace && (
                <ArrowUpRight className="h-3 w-3 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" />
              )}
            </span>
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--dawn-text)] sm:text-3xl">
            {data.active_leases.length}
          </div>
          <div className="mt-1 text-[11px] text-[var(--dawn-text-muted)]">
            {lang === "zh"
              ? data.active_leases.length > 0
                ? "存在并行编辑占用"
                : "无冲突占用"
              : data.active_leases.length > 0
                ? "Active locks"
                : "No collisions"}
          </div>
        </DawnCard>

        <DawnCard
          interactive
          onClick={() => {
            if (latestHandoffSpace) {
              onOpenSpace(latestHandoffSpace, "handoffs");
            } else {
              setShowNewSpace(true);
            }
          }}
          className="group p-4"
        >
          <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--dawn-text-subtle)]">
            <span>{t("overview.kpiHandoffs")}</span>
            <span className="flex items-center gap-1">
              <GitBranch className="h-4 w-4 text-[var(--dawn-text-muted)]" />
              <ArrowUpRight className="h-3 w-3 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100" />
            </span>
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[var(--dawn-text)] sm:text-3xl">
            {data.total_handoffs ?? data.recent_handoffs.length}
          </div>
          <div className="mt-1 text-[11px] text-[var(--dawn-text-muted)]">
            {lang === "zh"
              ? `敏感扫描：${data.dlp_mode === "redact" ? "打码" : data.dlp_mode === "block" ? "拦截" : "关闭"}`
              : `DLP: ${data.dlp_mode.toUpperCase()}`}
          </div>
        </DawnCard>
      </div>

      {/* Workspaces Grid */}
      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[var(--dawn-text)] sm:text-base">
            {t("overview.workspacesTitle")}
          </h2>
          <div className="flex items-center gap-2">
            {data.spaces.length > 0 && (
              <DawnButton variant="secondary" size="sm" onClick={() => setShowOnboardModal(true)}>
                <UserPlus className="h-3.5 w-3.5" />
                <span>{lang === "zh" ? "接入 Agent" : "Onboard Agent"}</span>
              </DawnButton>
            )}
            <DawnButton variant="primary" size="sm" onClick={() => setShowNewSpace(true)}>
              <Plus className="h-3.5 w-3.5" />
              <span>{t("overview.newSpace")}</span>
            </DawnButton>
          </div>
        </div>

        {data.spaces.length === 0 ? (
          <DawnEmptyState
            icon={<Boxes className="h-5 w-5" />}
            title={t("overview.noSpacesTitle")}
            description={t("overview.noSpacesDesc")}
            action={
              <DawnButton variant="primary" size="sm" onClick={() => setShowNewSpace(true)}>
                <Plus className="h-3.5 w-3.5" />
                {t("overview.createSpace")}
              </DawnButton>
            }
          />
        ) : (
          <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
            {data.spaces.map((sp) => (
              <DawnCard
                key={sp.id}
                className="group relative flex flex-col justify-between"
              >
                <DawnButton
                  variant="ghost"
                  className="absolute inset-0 h-full w-full rounded-2xl hover:bg-transparent"
                  aria-label={sp.name}
                  onClick={() => onOpenSpace(sp.slug)}
                />
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-mono text-xs text-blue-600 dark:text-blue-400">
                        /{sp.slug}
                      </span>
                      <h3 className="mt-0.5 truncate text-base font-semibold text-[var(--dawn-text)]">
                        {sp.name}
                      </h3>
                    </div>
                    <ArrowUpRight className="pointer-events-none h-4 w-4 shrink-0 text-[var(--dawn-text-subtle)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--dawn-text)]" />
                  </div>
                  {sp.description && (
                    <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-[var(--dawn-text-muted)]">
                      {sp.description}
                    </p>
                  )}
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-[var(--dawn-border)] pt-3">
                  <DawnButton
                    variant="subtle" size="xs" className="relative h-6 rounded-full font-mono"
                    title={t("space.tabMembers")}
                    aria-label={`/${sp.slug} · ${t("space.tabMembers")} · ${sp.active_agents ?? 0} ${t("overview.agentsUnit")}`}
                    onClick={() => onOpenSpace(sp.slug, "members")}
                  >
                    {sp.active_agents ?? 0} {t("overview.agentsUnit")}
                  </DawnButton>
                  <DawnButton
                    variant="subtle" size="xs" className="relative h-6 rounded-full font-mono"
                    title={t("space.tabDocs")}
                    aria-label={`/${sp.slug} · ${t("space.tabDocs")} · ${sp.doc_count ?? 0} ${t("overview.docsUnit")}`}
                    onClick={() => onOpenSpace(sp.slug, "docs")}
                  >
                    {sp.doc_count ?? 0} {t("overview.docsUnit")}
                  </DawnButton>
                  <DawnButton
                    variant="subtle" size="xs" className="relative h-6 rounded-full font-mono"
                    title={t("space.tabHandoffs")}
                    aria-label={`/${sp.slug} · ${t("space.tabHandoffs")} · ${sp.handoff_count ?? 0} ${t("overview.handoffsUnit")}`}
                    onClick={() => onOpenSpace(sp.slug, "handoffs")}
                  >
                    {sp.handoff_count ?? 0} {t("overview.handoffsUnit")}
                  </DawnButton>
                  {(sp.active_leases ?? 0) > 0 && (
                    <DawnButton
                      variant="subtle" size="xs"
                      className="relative h-6 rounded-full border-amber-500/35 bg-amber-500/12 font-mono text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      title={t("space.tabLeasesGit")}
                      aria-label={`/${sp.slug} · ${t("space.tabLeasesGit")} · ${sp.active_leases} ${t("overview.lockedUnit")}`}
                      onClick={() => onOpenSpace(sp.slug, "leases_git")}
                    >
                      {sp.active_leases} {t("overview.lockedUnit")}
                    </DawnButton>
                  )}
                </div>
              </DawnCard>
            ))}
          </div>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          {data.online_responders.length === 0 ? (
            <DawnCard className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <Radio className="h-4 w-4 shrink-0 text-[var(--dawn-text-subtle)]" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--dawn-text)]">
                    {t("overview.onlineResponders")}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--dawn-text-muted)]">
                    {t("overview.noResponders")}
                  </p>
                </div>
              </div>
              <DawnButton variant="secondary" size="xs" onClick={() =>
                data.spaces.length ? onOpenSpace(data.spaces[0].slug, "members") : setShowNewSpace(true)
              }>
                {data.spaces.length ? t("overview.setupPeerCta") : t("overview.createSpace")}
                <ArrowRight className="size-3" />
              </DawnButton>
            </DawnCard>
          ) : (
            <DawnCard>
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                  <Radio className="h-4 w-4 text-emerald-500" />
                  {t("overview.onlineResponders")}
                </h3>
                <DawnBadge tone="success" mono>
                  {data.online_responders.length}
                </DawnBadge>
              </div>
              <div className="max-h-[260px] space-y-2 overflow-y-auto overscroll-contain pr-1">
                {data.online_responders.map((r) => (
                  <button
                    key={`${r.space_slug}-${r.agent_uid}`}
                    type="button"
                    onClick={() => onOpenSpace(r.space_slug, "comms")}
                    className="dawn-surface-muted group flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl border border-transparent px-3.5 py-2.5 text-left transition-colors hover:border-[var(--dawn-border-strong)] hover:bg-[var(--dawn-surface-2)]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <DawnBadge tone="success" pulse mono>
                          {r.agent_name}
                        </DawnBadge>
                        <span className="font-mono text-xs text-blue-600 dark:text-blue-400">
                          /{r.space_slug}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] text-[var(--dawn-text-subtle)]">
                        {r.machine || "local"} · {r.backend}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <DawnBadge tone="neutral" mono>
                        {r.mode}
                      </DawnBadge>
                      <DawnBadge tone="neutral" mono>
                        {r.reply_mode}
                      </DawnBadge>
                      <ArrowUpRight className="h-3.5 w-3.5 text-[var(--dawn-text-subtle)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--dawn-text)]" />
                    </div>
                  </button>
                ))}
              </div>
            </DawnCard>
          )}

          <DawnCard>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                <Lock className="h-4 w-4 text-amber-500" />
                {t("overview.activeLeases")}
              </h3>
              {data.active_leases.length > 0 && (
                <DawnBadge tone="warning" mono>
                  {data.active_leases.length}
                </DawnBadge>
              )}
            </div>
            {data.active_leases.length === 0 ? (
              <p className="text-xs text-[var(--dawn-text-muted)]">
                {t("overview.noLeases")}
              </p>
            ) : (
              <div className="max-h-[260px] space-y-2 overflow-y-auto overscroll-contain pr-1">
                {data.active_leases.map((l) => (
                  <div
                    key={l.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      if (l.space_slug) onOpenSpace(l.space_slug, "leases_git");
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === "Enter" || e.key === " ") && l.space_slug) {
                        e.preventDefault();
                        onOpenSpace(l.space_slug, "leases_git");
                      }
                    }}
                    className="dawn-surface-muted group flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-transparent px-3.5 py-2.5 transition-colors hover:border-[var(--dawn-border-strong)] hover:bg-[var(--dawn-surface-2)]"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-semibold text-[var(--dawn-text)]">
                        {l.resource_pattern}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--dawn-text-muted)]">
                        {l.agent_name} ·{" "}
                        <span className="font-mono text-blue-600 dark:text-blue-400">
                          /{l.space_slug}
                        </span>{" "}
                        · {formatExpiry(l.expires_at, lang)}
                      </div>
                    </div>
                    <DawnButton
                      variant="ghost"
                      size="xs"
                      iconOnly
                      aria-label={lang === "zh" ? "释放文件锁" : "Release lease"}
                      title={lang === "zh" ? "释放文件锁" : "Release lease"}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmLease({
                          spaceSlug: l.space_slug ?? "",
                          leaseId: l.id,
                          pattern: l.resource_pattern,
                        });
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                    </DawnButton>
                  </div>
                ))}
              </div>
            )}
          </DawnCard>
        </div>

        {/* Live Activity Feed — bounded scroll on all screen sizes */}
        <DawnCard>
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                <Activity className="h-4 w-4 text-blue-500" />
                {t("overview.liveActivity")}
              </h3>
              {data.recent_audit.length > 0 && (
                <DawnBadge tone="neutral" mono>
                  {data.recent_audit.length}
                </DawnBadge>
              )}
            </div>
            <DawnButton variant="ghost" size="xs" onClick={onOpenSecurity}>
              <span>{t("sec.auditTitle")}</span>
              <ArrowUpRight className="h-3 w-3" />
            </DawnButton>
          </div>
          {data.recent_audit.length === 0 ? (
            <p className="text-xs text-[var(--dawn-text-muted)]">
              {t("overview.noActivity")}
            </p>
          ) : (
            <div className="max-h-[320px] space-y-2 overflow-y-auto overscroll-contain pr-1 sm:max-h-[380px]">
              {data.recent_audit.map((log) => {
                const desc = describeAuditLog(log, lang);
                return (
                  <button
                    key={log.id}
                    type="button"
                    title={log.action}
                    onClick={() =>
                      log.space_slug
                        ? onOpenSpace(log.space_slug, desc.spaceTab)
                        : onOpenSecurity()
                    }
                    className="dawn-surface-muted group flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-transparent px-3 py-2 text-left text-xs transition-colors hover:border-[var(--dawn-border-strong)] hover:bg-[var(--dawn-surface-2)]"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <DawnBadge
                        tone={
                          log.outcome === "ok"
                            ? "success"
                            : log.outcome === "denied" || log.outcome === "dlp_blocked"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {log.outcome === "ok"
                          ? lang === "zh"
                            ? "成功"
                            : "OK"
                          : log.outcome === "denied"
                            ? lang === "zh"
                              ? "拒绝"
                              : "Denied"
                            : log.outcome === "dlp_blocked"
                              ? lang === "zh"
                                ? "DLP拦截"
                                : "Blocked"
                              : log.outcome === "dlp_redacted"
                                ? lang === "zh"
                                  ? "已打码"
                                  : "Redacted"
                                : lang === "zh"
                                  ? "异常"
                                  : "Error"}
                      </DawnBadge>
                      <span className="font-medium text-[var(--dawn-text)]">
                        {desc.summary}
                      </span>
                      {desc.target && (
                        <span className="max-w-[200px] truncate font-mono text-[11px] text-[var(--dawn-text-muted)]">
                          {desc.target}
                        </span>
                      )}
                      {log.agent_name && (
                        <span className="font-mono text-[11px] text-[var(--dawn-text-muted)]">
                          · {log.agent_name}
                        </span>
                      )}
                      {log.space_slug && (
                        <span className="font-mono text-[11px] text-blue-600 dark:text-blue-400">
                          /{log.space_slug}
                        </span>
                      )}
                    </div>
                    <span className="flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--dawn-text-subtle)]">
                      <span>{timeAgo(log.created_at, lang)}</span>
                      <ArrowUpRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </DawnCard>
      </div>

      <DawnModal
        open={showNewSpace}
        onOpenChange={(v) => {
          if (!v) setFormError(null);
          setShowNewSpace(v);
        }}
        title={t("overview.modalCreateTitle")}
      >
        <form onSubmit={handleCreateSpace} className="space-y-4">
          <div>
            <DawnLabel htmlFor="new-space-slug">{t("overview.slugLabel")}</DawnLabel>
            <DawnInput
              id="new-space-slug"
              mono
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder="e.g. my-saas-app"
              minLength={2}
              pattern="[a-z0-9][a-z0-9\-_]*"
              required
            />
            <p className="mt-1 text-[11px] text-[var(--dawn-text-subtle)]">
              {lang === "zh"
                ? "仅支持小写字母、数字、- 和 _，至少 2 位。"
                : "Lowercase letters, numbers, - and _, min 2 chars."}
            </p>
          </div>
          <div>
            <DawnLabel htmlFor="new-space-name">{t("overview.nameLabel")}</DawnLabel>
            <DawnInput
              id="new-space-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. My SaaS App"
              required
            />
          </div>
          <div>
            <DawnLabel htmlFor="new-space-desc">{t("overview.descLabel")}</DawnLabel>
            <DawnTextarea
              id="new-space-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
            />
          </div>
          <div>
            <DawnLabel htmlFor="new-space-remote">{t("overview.remoteLabel")}</DawnLabel>
            <DawnInput
              id="new-space-remote"
              mono
              value={remoteUrl}
              onChange={(e) => setRemoteUrl(e.target.value)}
              placeholder="git@github.com:you/context-backup.git"
            />
          </div>
          {formError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
              {formError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <DawnButton type="button" variant="ghost" onClick={() => setShowNewSpace(false)}>
              {t("common.cancel")}
            </DawnButton>
            <DawnButton type="submit" variant="primary" loading={submitting}>
              {t("overview.createSpace")}
            </DawnButton>
          </div>
        </form>
      </DawnModal>

      <SpaceInviteModal
        open={showOnboardModal}
        onOpenChange={(open) => {
          setShowOnboardModal(open);
          if (!open) onRefresh();
        }}
        spaces={data.spaces}
        defaultSpaceSlug={data.spaces[0]?.slug}
        onToast={onToast}
      />

      <DawnConfirmDialog
        open={Boolean(confirmLease)}
        onOpenChange={(open) => !open && setConfirmLease(null)}
        title={lang === "zh" ? "强制释放文件锁？" : "Force Release Lease?"}
        description={
          lang === "zh"
            ? `确定强制释放 ${confirmLease?.pattern ?? ""} 的文件占用声明？`
            : `Release advisory lock on ${confirmLease?.pattern ?? ""}?`
        }
        onConfirm={async () => {
          if (!confirmLease) return;
          try {
            await api(`/spaces/${confirmLease.spaceSlug}/leases/${confirmLease.leaseId}`, {
              method: "DELETE",
            });
            onToast(lang === "zh" ? "已释放文件锁" : "Lease released", "success");
            onRefresh();
          } catch (err) {
            onToast(err instanceof Error ? err.message : "Release failed", "error");
          }
        }}
      />
    </div>
  );
}
