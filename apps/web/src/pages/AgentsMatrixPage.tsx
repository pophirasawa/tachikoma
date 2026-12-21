import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Bot,
  KeyRound,
  Plus,
  Pencil,
  Radio,
  Search,
  ShieldBan,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  timeAgo,
  type AgentItem,
  type AgentTokenResponse,
  type BindingItem,
  type OnlineResponderItem,
  type SpaceItem,
} from "../api";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnConfirmDialog,
  DawnCopyButton,
  DawnEmptyState,
  DawnInput,
  DawnLabel,
  DawnModal,
  DawnSelect,
  DawnTabs,
  useI18n,
  type ToastPayload,
} from "../components/dawn";
import { agentSlugSchema } from "@tachikoma/shared";
import { AgentUidBadge } from "../components/AgentUidBadge";
import { AgentIdentity } from "../components/AgentIdentity";
import { setMemberRole } from "../lib/membership";
import { detectPreset, PRESET_MAP } from "../lib/permissions-meta";

type Filter = "all" | "online" | "unbound" | "revoked";

function SkillInstaller({ onClose }: { onClose: () => void }) {
  const { t, lang } = useI18n();
  const command =
    "curl -fsSL 'https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma/install.sh' | bash";
  return (
    <DawnModal open onOpenChange={(open) => !open && onClose()} title={t("setup.installSkill")} maxWidth="max-w-2xl">
      <div className="space-y-4">
        <p className="text-sm text-[var(--dawn-text-muted)]">
          {lang === "zh"
            ? "从 GitHub (pophirasawa/tachikoma) 在每台机器上运行一次，即可安装全局 Skill 与独立 Responder（Windows PowerShell 可用 install.ps1）。"
            : "Run once per machine from GitHub (pophirasawa/tachikoma) to install the global Skill and standalone Responder (use install.ps1 on Windows PowerShell)."}
        </p>
        <pre className="dawn-code whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl p-3 text-xs leading-5">
          {command}
        </pre>
        <div className="flex justify-end gap-2">
          <DawnCopyButton text={command} />
        </div>
      </div>
    </DawnModal>
  );
}

export function AgentsMatrixPage({
  spaces, agents, onlineResponders, sseTick, onToast, onGlobalRefresh, onOpenSpace,
}: {
  spaces: SpaceItem[];
  agents: AgentItem[];
  onlineResponders: OnlineResponderItem[];
  sseTick: number;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
  onGlobalRefresh: () => Promise<void>;
  onOpenSpace: (slug: string, tab: "members") => void;
}) {
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const [bindings, setBindings] = useState<BindingItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [agentForm, setAgentForm] = useState<AgentItem | "create" | null>(null);
  const editing = agentForm === "create" ? null : agentForm;
  const editLabel = lang === "zh" ? "编辑 / 改名" : "Edit / Rename";
  const [submitting, setSubmitting] = useState(false);
  const [agentFormError, setAgentFormError] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<AgentTokenResponse & { agent: string } | null>(
    null
  );
  const [tokenCopied, setTokenCopied] = useState(false);
  const [warnCloseToken, setWarnCloseToken] = useState(false);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    danger?: boolean;
    onConfirm: () => Promise<void>;
  } | null>(null);

  const [agentName, setAgentName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [toolType, setToolType] = useState("codex");
  const [machineLabel, setMachineLabel] = useState("");

  const [installing, setInstalling] = useState(false);
  const [joining, setJoining] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const latest = useRef(0);
  const loadData = useCallback(async () => {
    const request = ++latest.current;
    try {
      const res = await api<{ bindings: BindingItem[] }>("/bindings");
      if (request !== latest.current) return;
      setBindings(res.bindings);
      setLoadError(null);
    } catch (err) {
      if (request === latest.current) setLoadError(err instanceof Error ? err.message : "Failed to load memberships");
    }
  }, []);

  useEffect(() => { void loadData(); }, [loadData, sseTick]);

  const { rows, counts } = useMemo(() => {
    const joined = new Map<number, BindingItem[]>();
    for (const binding of bindings ?? []) {
      if (!joined.has(binding.agent_id)) joined.set(binding.agent_id, []);
      joined.get(binding.agent_id)!.push(binding);
    }
    const live = new Map<string, Set<string>>();
    for (const r of onlineResponders) {
      if (!live.has(r.agent_uid)) live.set(r.agent_uid, new Set());
      live.get(r.agent_uid)!.add(r.space_slug);
    }
    const query = search.trim().replace(/^@/, "").toLowerCase();
    const counts = { all: 0, online: 0, unbound: 0, revoked: 0 };
    const rows = agents.flatMap((agent) => {
      if (query && ![agent.name, agent.display_name, agent.agent_uid, agent.tool_type, agent.machine_label]
        .some((value) => value.toLowerCase().includes(query))) return [];
      const memberships = joined.get(agent.id) ?? [];
      const online = [...(live.get(agent.agent_uid) ?? [])];
      const state = agent.revoked_at ? "revoked" : online.length ? "online" : !memberships.length ? "unbound" : null;
      counts.all++;
      if (state) counts[state]++;
      return filter === "all" || filter === state ? [{ agent, memberships, online }] : [];
    });
    return { rows, counts };
  }, [agents, bindings, onlineResponders, search, filter]);

  const openAgentForm = (agent?: AgentItem) => {
    setAgentFormError(null);
    setAgentName(agent?.name ?? "");
    setDisplayName(agent?.display_name ?? "");
    setMachineLabel(agent?.machine_label ?? "");
    setToolType(agent?.tool_type ?? "codex");
    setAgentForm(agent ?? "create");
  };

  const revealToken = (agent: string, { token, env_var }: AgentTokenResponse) => {
    setTokenCopied(false);
    setWarnCloseToken(false);
    setRevealedToken({ agent, token, env_var });
  };

  const handleSaveAgent = async (e: FormEvent) => {
    e.preventDefault();
    const name = agentName.trim().toLowerCase();
    if (!agentSlugSchema.safeParse(name).success) {
      setAgentFormError(lang === "zh" ? "别名无效或已被系统保留。" : "This alias is invalid or reserved.");
      return;
    }
    const fields = {
      name,
      display_name: displayName.trim() || name,
      machine_label: machineLabel.trim(),
    };
    setSubmitting(true);
    setAgentFormError(null);
    try {
      if (editing) {
        await api(`/agents/${editing.id}`, { method: "PATCH", body: JSON.stringify(fields) });
        onToast(lang === "zh" ? "Agent 信息已更新" : "Agent updated", "success");
      } else {
        const res = await api<AgentTokenResponse & { agent: AgentItem }>("/agents", {
          method: "POST", body: JSON.stringify({ ...fields, tool_type: toolType }),
        });
        revealToken(res.agent.name, res);
      }
      setAgentForm(null);
      await Promise.all([loadData(), onGlobalRefresh()]);
    } catch (err) {
      setAgentFormError(err instanceof ApiError && err.status === 409
        ? (lang === "zh" ? "这个别名已被其他 Agent 使用。" : "Another agent already uses this alias.")
        : err instanceof Error ? err.message : "Failed to save agent");
    } finally {
      setSubmitting(false);
    }
  };

  const tokenExportLine = revealedToken
    ? `export ${revealedToken.env_var}="${revealedToken.token}"`
    : "";

  const join = async (agent: AgentItem, slug: string) => {
    if (!slug) return;
    setBusy(true);
    try {
      await setMemberRole(slug, agent.id, "no_peer");
      setJoining(null);
      onToast(zh ? `已将 @${agent.name} 加入 /${slug}` : `Added @${agent.name} to /${slug}`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to join space", "error");
    } finally {
      await loadData();
      setBusy(false);
    }
  };

  const confirmAction = (a: AgentItem, action: "rotate" | "revoke" | "delete") => {
    const labels = {
      rotate: [t("agents.rotate"), a.revoked_at
        ? (zh ? "新 Token 将恢复该节点对已启用空间的访问权限。" : "A new token restores access to enabled spaces.")
        : (zh ? "旧 Token 将立即失效，请在对应机器上更新环境变量。" : "The previous token will stop working immediately. Update the variable on this machine.")],
      revoke: [t("agents.revoke"), zh ? "该节点将立即失去所有空间的访问权限，轮换 Token 后可恢复。"
        : "Block this node from all spaces until its token is rotated."],
      delete: [t("common.delete"), zh ? "将永久删除该节点及所有空间权限绑定，操作不可撤销。"
        : "Permanently remove this node and all its workspace memberships."],
    };
    setConfirmState({
      title: `${labels[action][0]} · @${a.name}`,
      description: labels[action][1],
      danger: action !== "rotate",
      onConfirm: async () => {
        const path = `/agents/${a.id}`;
        if (action === "rotate") {
          const res = await api<AgentTokenResponse>(`${path}/rotate-token`, { method: "POST" });
          revealToken(a.name, res);
        } else if (action === "revoke") {
          await api(`${path}/revoke`, { method: "POST" });
        } else {
          await api(path, { method: "DELETE" });
        }
        await Promise.all([loadData(), onGlobalRefresh()]);
        const message = action === "rotate" ? (zh ? "已轮换 Token" : "Token rotated")
          : action === "revoke" ? (zh ? "已吊销节点" : "Node revoked") : (zh ? "已删除节点" : "Node deleted");
        onToast(message, "success");
      },
    });
  };

  const searchLabel = zh ? "搜索节点、UID、机器或客户端" : "Search name, UID, machine or tool";
  const joinLabel = zh ? "加入空间" : "Join Space";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:min-w-60 sm:flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--dawn-text-muted)]" />
          <DawnInput type="search" value={search} onChange={(e) => setSearch(e.target.value)}
            className="h-9 py-1 pl-9" placeholder={zh ? "搜索节点、UID 或机器" : "Search nodes, UIDs or machines"} aria-label={searchLabel} />
        </div>
        <DawnButton className="flex-1 px-2 sm:flex-none sm:px-3" onClick={() => setInstalling(true)}>
          <Terminal className="size-4" />{t("setup.installSkill")}
        </DawnButton>
        <DawnButton variant="primary" className="flex-1 px-2 sm:flex-none sm:px-3" onClick={() => openAgentForm()}>
          <Plus className="size-4" />{t("agents.register")}
        </DawnButton>
      </div>
      <DawnTabs layoutId="node-filters" className="w-fit max-w-full max-sm:[&>button]:px-2 max-sm:[&>button>span]:gap-1" value={filter} onChange={setFilter} items={[
        { id: "all", label: zh ? "全部" : "All", count: counts.all },
        { id: "online", label: zh ? "在线节点" : "Online", count: counts.online },
        { id: "unbound", label: zh ? "未进空间" : "Unbound", count: counts.unbound },
        { id: "revoked", label: zh ? "已吊销" : "Revoked", count: counts.revoked },
      ]} />
      {loadError ? (
        <DawnEmptyState icon={<AlertTriangle />} title={zh ? "加载失败" : "Could not load nodes"} description={loadError}
          action={<DawnButton onClick={loadData}>{t("common.refresh")}</DawnButton>} />
      ) : !bindings ? (
        <div className="dawn-surface h-36 animate-pulse rounded-2xl" />
      ) : !rows.length ? (
        <DawnEmptyState icon={<Bot />} title={agents.length ? (zh ? "没有匹配的节点" : "No matching nodes")
          : (zh ? "尚未注册节点" : "No registered nodes")}
          description={agents.length ? (zh ? "试试其他关键词或筛选条件。" : "Try another search or filter.")
            : (zh ? "从项目空间邀请新机器，或在这里手动注册节点。" : "Invite a machine from a workspace or register a node here.")}
          action={agents.length ? <DawnButton onClick={() => { setFilter("all"); setSearch(""); }}>
            {zh ? "清除筛选" : "Clear filters"}</DawnButton> : undefined} />
      ) : (
        <DawnCard className="max-h-[600px] divide-y divide-[var(--dawn-border)] overflow-y-auto overscroll-contain py-0 sm:py-0">
          {rows.map(({ agent: a, memberships, online }) => {
            const canJoin = !a.revoked_at && memberships.length < spaces.length;
            const joined = new Set(memberships.map((b) => b.space_slug));
            return (
              <div key={a.agent_uid} className="grid min-w-0 items-center gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:gap-5">
                <div className="min-w-0 space-y-2">
                  <AgentIdentity agent={a} showVariable />
                  {online.length && !a.revoked_at ? (
                    <DawnBadge tone="success" className="max-w-full break-all">
                      <Radio className="size-3.5 shrink-0" />
                      {t("common.online")} · {online.map((slug) => `/${slug}`).join(", ")}
                    </DawnBadge>
                  ) : (
                    <p className="text-xs text-[var(--dawn-text-muted)]">
                      {zh ? "最近活跃" : "Last seen"} · {timeAgo(a.last_seen_at, lang)}
                    </p>
                  )}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {memberships.map((b) => {
                    const role = detectPreset(b.permissions);
                    const label = role === "custom" ? (zh ? "自定义" : "Custom") : PRESET_MAP[role].shortLabel[lang];
                    return (
                      <DawnButton key={b.id} variant="subtle" size="sm" className="h-auto max-w-full rounded-full py-1.5"
                        onClick={() => onOpenSpace(b.space_slug, "members")} title={t("space.tabMembers")}>
                        <span className="break-all">/{b.space_slug} · {label}{!b.enabled && (zh ? " · 已暂停" : " · Paused")}</span>
                      </DawnButton>
                    );
                  })}
                  {!memberships.length && <span className="text-xs text-[var(--dawn-text-muted)]">{zh ? "未进空间" : "Unbound"}</span>}
                  {canJoin && (joining === a.id ? (
                    <div className="flex w-full items-center gap-1">
                      <DawnSelect value="" aria-label={joinLabel} className="h-8 min-w-0 py-1 text-xs sm:text-xs"
                        disabled={busy} onChange={(e) => join(a, e.target.value)}>
                        <option value="" disabled>{joinLabel} · {PRESET_MAP.no_peer.shortLabel[lang]}</option>
                        {spaces.filter((s) => !joined.has(s.slug)).map((s) =>
                          <option key={s.id} value={s.slug}>/{s.slug} · {PRESET_MAP.no_peer.shortLabel[lang]}</option>)}
                      </DawnSelect>
                      <DawnButton size="sm" iconOnly variant="ghost" disabled={busy} aria-label={t("common.cancel")}
                        onClick={() => setJoining(null)}><X className="size-4" /></DawnButton>
                    </div>
                  ) : (
                    <DawnButton size="sm" variant="ghost" disabled={busy} onClick={() => setJoining(a.id)}>
                      <Plus className="size-3.5" />{joinLabel}
                    </DawnButton>
                  ))}
                </div>
                <div className="flex items-center justify-end gap-1">
                  <DawnButton size="sm" variant="ghost" iconOnly title={editLabel} aria-label={`${editLabel} ${a.name}`}
                    onClick={() => openAgentForm(a)}><Pencil className="size-4" /></DawnButton>
                  <DawnButton size="sm" variant="ghost" iconOnly title={t("agents.rotate")} aria-label={`${t("agents.rotate")} ${a.name}`}
                    onClick={() => confirmAction(a, "rotate")}><KeyRound className="size-4" /></DawnButton>
                  {!a.revoked_at && <DawnButton size="sm" variant="ghost" iconOnly title={t("agents.revoke")}
                    aria-label={`${t("agents.revoke")} ${a.name}`} onClick={() => confirmAction(a, "revoke")}>
                    <ShieldBan className="size-4" /></DawnButton>}
                  <DawnButton size="sm" variant="ghost" iconOnly title={t("common.delete")} aria-label={`${t("common.delete")} ${a.name}`}
                    onClick={() => confirmAction(a, "delete")}><Trash2 className="size-4 text-rose-500" /></DawnButton>
                </div>
              </div>
            );
          })}
        </DawnCard>
      )}
      {installing && <SkillInstaller onClose={() => setInstalling(false)} />}
      <DawnModal
        open={agentForm !== null}
        onOpenChange={(open) => { if (!open && !submitting) setAgentForm(null); }}
        title={editing ? editLabel : t("agents.modalRegisterTitle")}
      >
        <form onSubmit={handleSaveAgent} className="space-y-4">
          {editing && (
            <div className="space-y-1.5 rounded-xl bg-[var(--dawn-surface-2)] p-3 text-xs text-[var(--dawn-text-muted)]">
              <p>{lang === "zh"
                ? "改名后 UID 和令牌环境变量保持不变，无需修改本机 MCP 配置。"
                : "The UID and token variable stay the same. Your MCP configuration keeps working."}</p>
              <AgentUidBadge uid={editing.agent_uid} />
              <code className="block break-all text-[11px]">{editing.env_var}</code>
            </div>
          )}
          <div>
            <DawnLabel htmlFor="reg-agent-id">{t("agents.agentId")}</DawnLabel>
            <DawnInput
              id="reg-agent-id"
              mono
              value={agentName}
              onChange={(e) => setAgentName(e.target.value.toLowerCase())}
              placeholder="e.g. mac-codex"
              minLength={2}
              maxLength={48}
              pattern="[a-z0-9][a-z0-9\-_]*"
              required
            />
            <p className="mt-1 text-[11px] text-[var(--dawn-text-subtle)]">
              {lang === "zh"
                ? "2–48 位小写字母、数字、- 或 _，不能以 agt_ 开头。"
                : "Use 2–48 lowercase letters, digits, - or _. The prefix agt_ is reserved."}
            </p>
          </div>
          <div>
            <DawnLabel htmlFor="reg-agent-name">{t("overview.nameLabel")}</DawnLabel>
            <DawnInput
              id="reg-agent-name"
              maxLength={80}
              required={Boolean(editing)}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="MacBook Codex CLI"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <DawnLabel htmlFor="reg-agent-tool">{t("agents.clientTool")}</DawnLabel>
              <DawnSelect
                id="reg-agent-tool"
                disabled={Boolean(editing)}
                value={toolType}
                onChange={(e) => setToolType(e.target.value)}
              >
                <option value="codex">Codex CLI</option>
                <option value="gemini-cli">Gemini CLI</option>
                <option value="claude-code">Claude Code</option>
                <option value="cursor">Cursor</option>
                <option value="custom">
                  {lang === "zh" ? "自定义 MCP" : "Custom MCP"}
                </option>
              </DawnSelect>
            </div>
            <div>
              <DawnLabel htmlFor="reg-agent-machine">{t("agents.machine")}</DawnLabel>
              <DawnInput
                id="reg-agent-machine"
                maxLength={80}
                value={machineLabel}
                onChange={(e) => setMachineLabel(e.target.value)}
                placeholder="MacBook / Linux-Box"
              />
            </div>
          </div>
          {agentFormError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
              {agentFormError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <DawnButton type="button" variant="ghost" disabled={submitting} onClick={() => setAgentForm(null)}>
              {t("common.cancel")}
            </DawnButton>
            <DawnButton type="submit" variant="primary" loading={submitting}>
              {editing ? t("common.save") : t("agents.register")}
            </DawnButton>
          </div>
        </form>
      </DawnModal>

      <DawnModal
        open={Boolean(revealedToken)}
        onOpenChange={(open) => !open && setRevealedToken(null)}
        dismissible={false}
        title={`Token · ${revealedToken?.agent ?? ""}`}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t("agents.tokenWarning")}</span>
          </div>
          <pre className="dawn-code overflow-x-auto whitespace-pre-wrap break-all rounded-xl p-3 font-mono text-xs text-[var(--dawn-text)]">
            {tokenExportLine}
          </pre>
          {warnCloseToken && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
              {lang === "zh"
                ? "你还没有点击「复制」，关闭后将无法再次查看此 Token。再次点击按钮将确认关闭。"
                : "You haven't copied this token yet. Click Done again to close anyway."}
            </div>
          )}
          <div className="flex items-center justify-between pt-1">
            <DawnCopyButton
              text={tokenExportLine}
              onCopied={() => {
                setTokenCopied(true);
                setWarnCloseToken(false);
              }}
            />
            <DawnButton
              variant={warnCloseToken ? "danger" : "primary"}
              size="sm"
              onClick={() => {
                if (!tokenCopied && !warnCloseToken) {
                  setWarnCloseToken(true);
                  return;
                }
                setRevealedToken(null);
                setWarnCloseToken(false);
              }}
            >
              {warnCloseToken ? (lang === "zh" ? "确认关闭" : "Close Anyway") : t("common.done")}
            </DawnButton>
          </div>
        </div>
      </DawnModal>

      <DawnConfirmDialog
        open={Boolean(confirmState)}
        onOpenChange={(open) => !open && setConfirmState(null)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        danger={confirmState?.danger ?? true}
        onConfirm={async () => {
          if (confirmState) await confirmState.onConfirm();
        }}
      />
    </div>
  );
}
