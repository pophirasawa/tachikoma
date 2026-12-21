import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  ChevronUp,
  KeyRound,
  RotateCcw,
  ShieldBan,
  Sparkles,
  Terminal,
  Trash2,
  UserPlus,
} from "lucide-react";
import { api, formatExpiry, type SpaceInviteItem, type SpaceItem } from "../api";
import {
  DawnBadge,
  DawnButton,
  DawnCopyButton,
  DawnInput,
  DawnLabel,
  DawnModal,
  DawnSelect,
  DawnTabs,
  useI18n,
  type ToastPayload,
} from "./dawn";
import { PRESET_MAP, ROLE_PRESETS, type RolePresetId } from "../lib/permissions-meta";

interface SpaceOnboardingResponse {
  space: { slug: string; name: string };
  hub_url: string;
  mcp_url: string;
  token: string;
  invite: SpaceInviteItem;
  install_skill_prompt: string;
  install_skill_sh: string;
  install_skill_ps1: string;
  onboard_agent_prompt: string;
  onboard_agent_cmd: string;
}

interface CreatedInviteResult {
  invite: SpaceInviteItem;
  token: string;
  hub_url: string;
  mcp_url: string;
  join_cmd: string;
  join_prompt: string;
}

export function SpaceInviteModal({
  open,
  onOpenChange,
  spaces,
  fixedSpaceSlug,
  defaultSpaceSlug,
  onToast,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaces: SpaceItem[];
  fixedSpaceSlug?: string;
  defaultSpaceSlug?: string;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const initialSlug = fixedSpaceSlug ?? defaultSpaceSlug ?? spaces[0]?.slug ?? "";
  const [spaceSlug, setSpaceSlug] = useState(initialSlug);
  const [quickRole, setQuickRole] = useState<RolePresetId>("dev");
  const [onboarding, setOnboarding] = useState<SpaceOnboardingResponse | null>(null);
  const [loadingOnboarding, setLoadingOnboarding] = useState(false);
  const [rotating, setRotating] = useState(false);

  const [installMode, setInstallMode] = useState<"prompt" | "sh" | "ps1">("prompt");
  const [onboardMode, setOnboardMode] = useState<"prompt" | "cmd">("prompt");

  // Advanced custom invites & history
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [preset, setPreset] = useState<RolePresetId>("no_peer");
  const [ttlHours, setTtlHours] = useState("24");
  const [maxUses, setMaxUses] = useState("5");
  const [label, setLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdCustom, setCreatedCustom] = useState<CreatedInviteResult | null>(null);

  const [invites, setInvites] = useState<SpaceInviteItem[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [busyInviteId, setBusyInviteId] = useState<number | null>(null);

  const latestOnboardingReq = useRef(0);

  useEffect(() => {
    if (!open) {
      setCreatedCustom(null);
      setFormError(null);
      return;
    }
    const target = fixedSpaceSlug ?? defaultSpaceSlug;
    if (target && spaces.some((s) => s.slug === target)) {
      setSpaceSlug(target);
    } else if (!spaceSlug || !spaces.some((s) => s.slug === spaceSlug)) {
      setSpaceSlug(spaces[0]?.slug ?? "");
    }
  }, [open, fixedSpaceSlug, defaultSpaceSlug, spaces]);

  const loadInvites = useCallback(async () => {
    if (!open || !spaceSlug) return;
    setLoadingList(true);
    try {
      const res = await api<{ invites: SpaceInviteItem[] }>(
        `/spaces/${encodeURIComponent(spaceSlug)}/invites`
      );
      setInvites(res.invites);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load invites", "error");
    } finally {
      setLoadingList(false);
    }
  }, [open, spaceSlug, onToast]);

  const loadOnboarding = useCallback(
    async (slugArg: string, roleArg: RolePresetId) => {
      if (!open || !slugArg) return;
      const reqId = ++latestOnboardingReq.current;
      setLoadingOnboarding(true);
      try {
        const presetParam = roleArg === "no_peer" ? "contributor_no_peer" : roleArg;
        const qs = new URLSearchParams({
          preset: presetParam,
          base_url: window.location.origin,
          lang,
        });
        const res = await api<SpaceOnboardingResponse>(
          `/spaces/${encodeURIComponent(slugArg)}/onboarding?${qs.toString()}`
        );
        if (reqId !== latestOnboardingReq.current) return;
        setOnboarding(res);
      } catch (err) {
        if (reqId === latestOnboardingReq.current) {
          onToast(err instanceof Error ? err.message : "Failed to load onboarding prompt", "error");
        }
      } finally {
        if (reqId === latestOnboardingReq.current) {
          setLoadingOnboarding(false);
        }
      }
    },
    [open, lang, onToast]
  );

  useEffect(() => {
    if (!open || !spaceSlug) return;
    void loadOnboarding(spaceSlug, quickRole);
    void loadInvites();
  }, [open, spaceSlug, quickRole, loadOnboarding, loadInvites]);

  const handleRotateQuickToken = async () => {
    if (!spaceSlug) return;
    setRotating(true);
    try {
      const presetParam = quickRole === "no_peer" ? "contributor_no_peer" : quickRole;
      const res = await api<SpaceOnboardingResponse>(
        `/spaces/${encodeURIComponent(spaceSlug)}/onboarding/rotate`,
        {
          method: "POST",
          body: JSON.stringify({
            preset: presetParam,
            base_url: window.location.origin,
            lang,
          }),
        }
      );
      setOnboarding(res);
      await loadInvites();
      onToast(
        zh ? `已为 /${spaceSlug} 轮换新的接入 Token` : `Rotated onboarding token for /${spaceSlug}`,
        "success"
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Rotate failed", "error");
    } finally {
      setRotating(false);
    }
  };

  const handleCreateCustom = async (e: FormEvent) => {
    e.preventDefault();
    if (!spaceSlug) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await api<CreatedInviteResult>(
        `/spaces/${encodeURIComponent(spaceSlug)}/invites`,
        {
          method: "POST",
          body: JSON.stringify({
            label: label.trim(),
            preset: preset === "no_peer" ? "contributor_no_peer" : preset,
            ttl_hours: Number(ttlHours) || 24,
            max_uses: Number(maxUses) || 5,
            base_url: window.location.origin,
          }),
        }
      );
      setCreatedCustom(res);
      setLabel("");
      await loadInvites();
      onToast(zh ? "已生成自定义邀请码" : "Custom invite created", "success");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to create invite");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (id: number) => {
    if (!spaceSlug) return;
    setBusyInviteId(id);
    try {
      await api(`/spaces/${encodeURIComponent(spaceSlug)}/invites/${id}/revoke`, {
        method: "POST",
      });
      await Promise.all([loadInvites(), loadOnboarding(spaceSlug, quickRole)]);
      onToast(zh ? "已吊销邀请码" : "Invite revoked", "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Revoke failed", "error");
    } finally {
      setBusyInviteId(null);
    }
  };

  const handleDelete = async (id: number) => {
    if (!spaceSlug) return;
    setBusyInviteId(id);
    try {
      await api(`/spaces/${encodeURIComponent(spaceSlug)}/invites/${id}`, {
        method: "DELETE",
      });
      setInvites((prev) => prev.filter((x) => x.id !== id));
      if (onboarding?.invite.id === id) {
        await loadOnboarding(spaceSlug, quickRole);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Delete failed", "error");
    } finally {
      setBusyInviteId(null);
    }
  };

  const presetLabel = (key: string) => {
    const normalized = key === "contributor_no_peer" ? "no_peer" : key;
    const found = PRESET_MAP[normalized as RolePresetId];
    return found ? found.shortLabel[lang] : key;
  };

  const githubSkillBase =
    "https://raw.githubusercontent.com/pophirasawa/tachikoma/main/skills/tachikoma";
  const installText =
    installMode === "prompt"
      ? onboarding?.install_skill_prompt ??
        (zh
          ? `请先从 GitHub (github.com/pophirasawa/tachikoma) 为当前机器安装（或更新）全局 tachikoma skill 与本地节点工具：\n- Linux / macOS / WSL / Git Bash 执行：curl -fsSL '${githubSkillBase}/install.sh' | bash\n- Windows 原生 PowerShell 执行：irm '${githubSkillBase}/install.ps1' | iex`
          : `Please install (or update) the global tachikoma skill and local responder CLI from GitHub (github.com/pophirasawa/tachikoma):\n- Linux / macOS / WSL / Git Bash: curl -fsSL '${githubSkillBase}/install.sh' | bash\n- Windows PowerShell: irm '${githubSkillBase}/install.ps1' | iex`)
      : installMode === "sh"
        ? onboarding?.install_skill_sh ?? `curl -fsSL '${githubSkillBase}/install.sh' | bash`
        : onboarding?.install_skill_ps1 ?? `irm '${githubSkillBase}/install.ps1' | iex`;

  const isStaleOnboarding = !onboarding || onboarding.space.slug !== spaceSlug || loadingOnboarding;
  const onboardText = isStaleOnboarding
    ? ""
    : onboardMode === "prompt"
      ? onboarding.onboard_agent_prompt
      : onboarding.onboard_agent_cmd;

  return (
    <DawnModal
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-2xl"
      title={
        zh
          ? `接入 Agent${spaceSlug ? ` · /${spaceSlug}` : ""}`
          : `Onboard Agent${spaceSlug ? ` · /${spaceSlug}` : ""}`
      }
    >
      <div className="space-y-4">
        {/* Space & Default Role Switcher (Token updates automatically per Space & Role!) */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {!fixedSpaceSlug && spaces.length > 1 ? (
            <div>
              <DawnLabel htmlFor="onboard-space">
                {zh ? "目标空间（切换后 Token 自动变化）" : "Workspace (auto-switches token)"}
              </DawnLabel>
              <DawnSelect
                id="onboard-space"
                mono
                value={spaceSlug}
                onChange={(e) => {
                  setSpaceSlug(e.target.value);
                  setCreatedCustom(null);
                }}
              >
                {spaces.map((s) => (
                  <option key={s.slug} value={s.slug}>
                    /{s.slug} — {s.name}
                  </option>
                ))}
              </DawnSelect>
            </div>
          ) : (
            <div>
              <DawnLabel>{zh ? "当前空间" : "Target Workspace"}</DawnLabel>
              <div className="dawn-surface-muted flex h-10 items-center gap-2 rounded-xl px-3 text-xs">
                <DawnBadge tone="info" mono>
                  /{spaceSlug}
                </DawnBadge>
                <span className="truncate font-medium text-[var(--dawn-text)]">
                  {spaces.find((s) => s.slug === spaceSlug)?.name ?? ""}
                </span>
              </div>
            </div>
          )}

          <div>
            <DawnLabel htmlFor="onboard-role">
              {zh ? "载入后默认权限角色" : "Default Role"}
            </DawnLabel>
            <DawnSelect
              id="onboard-role"
              value={quickRole}
              onChange={(e) => setQuickRole(e.target.value as RolePresetId)}
            >
              {ROLE_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label[lang]}
                </option>
              ))}
            </DawnSelect>
          </div>
        </div>

        {/* BLOCK 1: Install Global Skill */}
        <div className="dawn-surface-muted space-y-2.5 rounded-xl p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-[var(--dawn-text)]">
                {zh ? "1. 安装全局 Skill（每台机器装一次）" : "1. Install Global Skill (once per machine)"}
              </div>
              <div className="text-[11px] text-[var(--dawn-text-muted)]">
                {zh
                  ? "本机已装过可直接跳过，只复制下方第 2 步发给各个 Agent 即可。"
                  : "Skip if already installed on that machine; go straight to Step 2."}
              </div>
            </div>
            <DawnCopyButton text={installText} />
          </div>

          <DawnTabs
            layoutId="onboard-install-mode"
            value={installMode}
            onChange={setInstallMode}
            items={[
              {
                id: "prompt",
                label: zh ? "发给 AI 安装" : "Send to AI",
                icon: <Sparkles className="h-3 w-3" />,
              },
              {
                id: "sh",
                label: "Linux / macOS / WSL",
                icon: <Terminal className="h-3 w-3" />,
              },
              {
                id: "ps1",
                label: "Windows PowerShell",
                icon: <Terminal className="h-3 w-3" />,
              },
            ]}
          />

          <pre className="dawn-code overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl p-3 font-mono text-xs leading-relaxed text-[var(--dawn-text)]">
            {installText}
          </pre>
        </div>

        {/* BLOCK 2: Onboard Agent into Selected Space */}
        <div className="dawn-surface-muted space-y-2.5 rounded-xl p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-[var(--dawn-text)]">
                {zh
                  ? `2. 载入 Agent 到 /${spaceSlug}（直接复制给负责各模块的 Agent）`
                  : `2. Load Agent into /${spaceSlug} (copy to any agent)`}
              </div>
              <div className="text-[11px] text-[var(--dawn-text-muted)]">
                {zh
                  ? "Agent 会自己按负责模块起名、生成独立策略、后台上线并发模块说明到黑板（同仓库多 Agent 互不冲突）。"
                  : "Agents self-name by module, isolate per-agent policies, start background responders, and post a module brief."}
              </div>
            </div>
            <DawnCopyButton text={onboardText} />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <DawnTabs
              layoutId="onboard-agent-mode"
              value={onboardMode}
              onChange={setOnboardMode}
              items={[
                {
                  id: "prompt",
                  label: zh ? "发给 AI 注册" : "Agent Prompt",
                  icon: <Sparkles className="h-3 w-3" />,
                },
                {
                  id: "cmd",
                  label: zh ? "终端命令" : "CLI Command",
                  icon: <Terminal className="h-3 w-3" />,
                },
              ]}
            />

            <DawnButton
              type="button"
              variant="ghost"
              size="xs"
              loading={rotating}
              disabled={isStaleOnboarding}
              onClick={handleRotateQuickToken}
              title={
                zh
                  ? "吊销当前快捷 Token 并为此空间重新生成新 Token"
                  : "Revoke current quick token and mint a fresh one"
              }
            >
              <RotateCcw className="h-3 w-3" />
              <span>{zh ? "轮换 Token" : "Rotate Token"}</span>
            </DawnButton>
          </div>

          <pre className="dawn-code overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl p-3 font-mono text-xs leading-relaxed text-[var(--dawn-text)]">
            {isStaleOnboarding
              ? zh
                ? "正在同步该空间的专属 Token…"
                : "Loading workspace token…"
              : onboardText}
          </pre>

          {onboarding && !isStaleOnboarding && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--dawn-text-muted)]">
              <DawnBadge tone="info" mono>
                /{onboarding.space.slug}
              </DawnBadge>
              <DawnBadge tone="neutral">{presetLabel(onboarding.invite.preset)}</DawnBadge>
              <span className="tabular-nums">
                {zh
                  ? `已用 ${onboarding.invite.used_count}/${onboarding.invite.max_uses} 次`
                  : `${onboarding.invite.used_count}/${onboarding.invite.max_uses} used`}
              </span>
              <span>·</span>
              <span>{formatExpiry(onboarding.invite.expires_at, lang)}</span>
            </div>
          )}
        </div>

        {/* Collapsible Advanced Custom Invites & History */}
        <div className="border-t border-[var(--dawn-border)] pt-3">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between text-left text-xs font-medium text-[var(--dawn-text-muted)] hover:text-[var(--dawn-text)]"
          >
            <span>
              {zh
                ? `高级：自定义一次性邀请码与管理记录（${invites.filter((i) => i.active).length} 个有效）`
                : `Advanced: Custom one-off invites & history (${invites.filter((i) => i.active).length} active)`}
            </span>
            {showAdvanced ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>

          {showAdvanced && (
            <div className="mt-3.5 space-y-4">
              <form onSubmit={handleCreateCustom} className="space-y-3">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div>
                    <DawnLabel htmlFor="invite-preset">
                      {zh ? "角色" : "Role"}
                    </DawnLabel>
                    <DawnSelect
                      id="invite-preset"
                      value={preset}
                      onChange={(e) => setPreset(e.target.value as RolePresetId)}
                    >
                      {ROLE_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label[lang]}
                        </option>
                      ))}
                    </DawnSelect>
                  </div>
                  <div>
                    <DawnLabel htmlFor="invite-ttl">
                      {zh ? "有效期" : "Expires In"}
                    </DawnLabel>
                    <DawnSelect
                      id="invite-ttl"
                      value={ttlHours}
                      onChange={(e) => setTtlHours(e.target.value)}
                    >
                      <option value="1">{zh ? "1 小时" : "1 hour"}</option>
                      <option value="24">{zh ? "24 小时" : "24 hours"}</option>
                      <option value="168">{zh ? "7 天" : "7 days"}</option>
                      <option value="720">{zh ? "30 天" : "30 days"}</option>
                    </DawnSelect>
                  </div>
                  <div>
                    <DawnLabel htmlFor="invite-uses">
                      {zh ? "可用次数" : "Max Uses"}
                    </DawnLabel>
                    <DawnSelect
                      id="invite-uses"
                      value={maxUses}
                      onChange={(e) => setMaxUses(e.target.value)}
                    >
                      <option value="1">{zh ? "1 次（一次性）" : "1 (one-time)"}</option>
                      <option value="5">{zh ? "5 次" : "5 uses"}</option>
                      <option value="20">{zh ? "20 次（多 Agent）" : "20 uses"}</option>
                      <option value="50">{zh ? "50 次" : "50 uses"}</option>
                    </DawnSelect>
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="flex-1">
                    <DawnLabel htmlFor="invite-label">
                      {zh ? "备注（可选）" : "Note (optional)"}
                    </DawnLabel>
                    <DawnInput
                      id="invite-label"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder={zh ? "例如：R9KP 临时联调" : "e.g. R9KP one-off"}
                    />
                  </div>
                  <DawnButton
                    type="submit"
                    variant="secondary"
                    size="md"
                    loading={submitting}
                    disabled={!spaceSlug}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    <span>{zh ? "生成自定义码" : "Create Custom"}</span>
                  </DawnButton>
                </div>

                {formError && (
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
                    {formError}
                  </div>
                )}
              </form>

              {createdCustom && (
                <div className="dawn-surface-muted space-y-2 rounded-xl p-3">
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--dawn-text)]">
                    <span>{zh ? "新生成的自定义邀请 Prompt" : "New Custom Invite Prompt"}</span>
                    <DawnCopyButton text={createdCustom.join_prompt} />
                  </div>
                  <pre className="dawn-code overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg p-2.5 font-mono text-xs text-[var(--dawn-text)]">
                    {createdCustom.join_prompt}
                  </pre>
                </div>
              )}

              {loadingList ? (
                <div className="py-3 text-center text-xs text-[var(--dawn-text-subtle)]">
                  {zh ? "加载中…" : "Loading…"}
                </div>
              ) : invites.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--dawn-border)] py-4 text-center text-xs text-[var(--dawn-text-subtle)]">
                  {zh ? "暂无邀请码记录" : "No invites yet"}
                </div>
              ) : (
                <div className="max-h-48 space-y-2 overflow-y-auto overscroll-contain pr-1">
                  {invites.map((inv) => (
                    <div
                      key={inv.id}
                      className="dawn-surface-muted flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <KeyRound className="h-3 w-3 shrink-0 text-[var(--dawn-text-subtle)]" />
                          <span className="font-mono font-medium text-[var(--dawn-text)]">
                            {inv.token_prefix}…
                          </span>
                          {inv.label && (
                            <span className="truncate text-[var(--dawn-text-muted)]">
                              {inv.label}
                            </span>
                          )}
                          <DawnBadge
                            tone={
                              inv.status === "active"
                                ? "success"
                                : inv.status === "revoked"
                                  ? "danger"
                                  : "neutral"
                            }
                          >
                            {inv.status === "active"
                              ? zh
                                ? "有效"
                                : "Active"
                              : inv.status === "revoked"
                                ? zh
                                  ? "已吊销"
                                  : "Revoked"
                                : inv.status === "exhausted"
                                  ? zh
                                    ? "已用完"
                                    : "Used up"
                                  : zh
                                    ? "已过期"
                                    : "Expired"}
                          </DawnBadge>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--dawn-text-subtle)]">
                          <span>{presetLabel(inv.preset)}</span>
                          <span>·</span>
                          <span className="tabular-nums">
                            {inv.used_count}/{inv.max_uses} {zh ? "次" : "used"}
                          </span>
                          <span>·</span>
                          <span>{formatExpiry(inv.expires_at, lang)}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        {inv.active && (
                          <DawnButton
                            type="button"
                            variant="ghost"
                            size="xs"
                            iconOnly
                            loading={busyInviteId === inv.id}
                            aria-label={zh ? "吊销邀请码" : "Revoke invite"}
                            title={zh ? "吊销邀请码" : "Revoke invite"}
                            onClick={() => handleRevoke(inv.id)}
                          >
                            <ShieldBan className="h-3.5 w-3.5 text-amber-500" />
                          </DawnButton>
                        )}
                        <DawnButton
                          type="button"
                          variant="ghost"
                          size="xs"
                          iconOnly
                          loading={busyInviteId === inv.id}
                          aria-label={zh ? "删除记录" : "Delete invite"}
                          title={zh ? "删除记录" : "Delete invite"}
                          onClick={() => handleDelete(inv.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                        </DawnButton>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </DawnModal>
  );
}
