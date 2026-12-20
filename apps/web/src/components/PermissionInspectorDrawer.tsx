import { AgentUidBadge } from "./AgentUidBadge";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CopyPlus,
  Terminal,
  Info,
  Lock,
  Minus,
  PauseCircle,
  Radio,
  ShieldAlert,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  type AgentItem,
  type BindingItem,
  type BindingPermissions,
  type SpaceItem,
} from "../api";
import {
  DawnBadge,
  DawnButton,
  DawnConfirmDialog,
  DawnSelect,
  DawnSideSheet,
  DawnSwitch,
  cn,
  useI18n,
  type ToastPayload,
} from "./dawn";
import {
  PERMISSION_GROUPS,
  PRESET_MAP,
  ROLE_PRESETS,
  applyPermissionToggle,
  countEnabledPerms,
  detectPreset,
  diffPermCount,
  evaluateEffectiveTools,
  permsEqual,
  type PermissionKey,
  type RolePresetId,
} from "../lib/permissions-meta";

const ROLE_CARD_ACCENT: Record<RolePresetId, { active: string; dot: string }> = {
  dev: {
    active: "border-emerald-500/60 bg-emerald-500/8 ring-1 ring-emerald-500/30",
    dot: "bg-emerald-500",
  },
  no_peer: {
    active: "border-blue-500/60 bg-blue-500/8 ring-1 ring-blue-500/30",
    dot: "bg-blue-500",
  },
  reviewer: {
    active: "border-violet-500/60 bg-violet-500/8 ring-1 ring-violet-500/30",
    dot: "bg-violet-500",
  },
  readonly: {
    active: "border-[var(--dawn-ink)] bg-[var(--dawn-surface-2)] ring-1 ring-[var(--dawn-ink)]/20",
    dot: "bg-zinc-400",
  },
};

export function PermissionInspectorDrawer({
  open,
  agent,
  space,
  binding,
  spaces,
  emergencyReadOnly,
  isResponderOnline,
  onClose,
  onSaved,
  onDeleted,
  onOpenSetup,
  onToast,
}: {
  open: boolean;
  agent: AgentItem | null;
  space: SpaceItem | null;
  binding: BindingItem;
  spaces: SpaceItem[];
  emergencyReadOnly: boolean;
  isResponderOnline: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onDeleted: (bindingId: number) => void;
  onOpenSetup?: (spaceSlug: string, agentUid: string) => void;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { lang } = useI18n();

  const [draftEnabled, setDraftEnabled] = useState(binding.enabled);
  const [draftPerms, setDraftPerms] = useState<BindingPermissions>(() => ({
    ...binding.permissions,
  }));
  const [dependencyNote, setDependencyNote] = useState<string | null>(null);
  const [showTools, setShowTools] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cloneTargetSlug, setCloneTargetSlug] = useState("");
  const [cloning, setCloning] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [confirmCloneOverwrite, setConfirmCloneOverwrite] = useState(false);
  const [unsavedAction, setUnsavedAction] = useState<"close" | "setup" | null>(null);

  // Initialize draft strictly when drawer opens or target (agent, space) changes.
  // Never wipe in-progress edits when `spaces` or SSE ticks refresh in the background.
  // Keep the revision the user actually edited, even if SSE refreshes props mid-draft.
  const revision = useRef<string | null>(null);
  const cloneRevision = useRef<string | null>(null);
  const initKeyRef = useRef<string | null>(null);
  const currentTargetKey = open && agent && space ? `${agent.id}::${space.slug}` : null;

  useEffect(() => {
    if (!currentTargetKey) {
      initKeyRef.current = null;
      setConfirmUnbind(false);
      setConfirmCloneOverwrite(false);
      setUnsavedAction(null);
      return;
    }
    if (initKeyRef.current === currentTargetKey) {
      return;
    }
    initKeyRef.current = currentTargetKey;
    revision.current = binding.updated_at;
    setDraftEnabled(binding.enabled);
    setDraftPerms({ ...binding.permissions });
    setDependencyNote(null);
    setUnsavedAction(null);
    setConfirmUnbind(false);
    setConfirmCloneOverwrite(false);
  }, [currentTargetKey, binding]);

  const otherSpaces = useMemo(
    () => spaces.filter((s) => s.slug !== space?.slug),
    [spaces, space?.slug]
  );

  // Preserve chosen clone target across background refreshes; only initialize/fallback when invalid
  useEffect(() => {
    if (!open || !space) return;
    setCloneTargetSlug((prev) =>
      prev && otherSpaces.some((s) => s.slug === prev) ? prev : (otherSpaces[0]?.slug ?? "")
    );
  }, [open, space?.slug, otherSpaces]);

  const isDirty = useMemo(() => {
    return (
      draftEnabled !== binding.enabled || !permsEqual(draftPerms, binding.permissions)
    );
  }, [binding, draftEnabled, draftPerms]);

  const changeCount = useMemo(() => {
    return (
      (draftEnabled !== binding.enabled ? 1 : 0) +
      diffPermCount(draftPerms, binding.permissions)
    );
  }, [binding, draftEnabled, draftPerms]);

  const matchedPreset = useMemo(() => detectPreset(draftPerms), [draftPerms]);
  const enabledPermCount = useMemo(() => countEnabledPerms(draftPerms), [draftPerms]);

  const effective = useMemo(
    () =>
      evaluateEffectiveTools(draftPerms, {
        enabled: draftEnabled,
        revoked: Boolean(agent?.revoked_at),
        emergencyReadOnly,
      }),
    [draftPerms, draftEnabled, agent?.revoked_at, emergencyReadOnly]
  );

  const handleRequestClose = () => {
    if (confirmUnbind || confirmCloneOverwrite) return;
    if (isDirty && unsavedAction !== "close") {
      setUnsavedAction("close");
      return;
    }
    setUnsavedAction(null);
    onClose();
  };

  const handleRequestSetup = () => {
    if (!agent || !space || !onOpenSetup) return;
    if (isDirty && unsavedAction !== "setup") {
      setUnsavedAction("setup");
      return;
    }
    setUnsavedAction(null);
    onClose();
    onOpenSetup(space.slug, agent.agent_uid);
  };

  const handleConfirmDiscard = () => {
    const action = unsavedAction;
    setUnsavedAction(null);
    onClose();
    if (action === "setup" && agent && space && onOpenSetup) {
      onOpenSetup(space.slug, agent.agent_uid);
    }
  };

  const handleResetDraft = () => {
    revision.current = binding.updated_at;
    setDraftEnabled(binding.enabled);
    setDraftPerms({ ...binding.permissions });
    setDependencyNote(null);
    setUnsavedAction(null);
  };

  const handleSelectPreset = (presetId: RolePresetId) => {
    setDraftPerms({ ...PRESET_MAP[presetId].permissions });
    setDependencyNote(null);
    setUnsavedAction(null);
  };

  const handleTogglePerm = (key: PermissionKey, nextVal: boolean) => {
    const { next, note } = applyPermissionToggle(draftPerms, key, nextVal, lang);
    setDraftPerms(next);
    setDependencyNote(note);
    setUnsavedAction(null);
  };

  const handleSave = async () => {
    if (!agent || !space) return;
    setSaving(true);
    try {
      await api("/bindings", {
        method: "PUT",
        body: JSON.stringify({
          space_slug: space.slug,
          agent_id: agent.id,
          expected_updated_at: revision.current,
          enabled: draftEnabled,
          permissions: draftPerms,
        }),
      });
      await onSaved();
      setUnsavedAction(null);
      onToast(
        lang === "zh"
          ? `已更新 ${agent.name} 在 /${space.slug} 的权限`
          : `Updated permissions for ${agent.name} in /${space.slug}`,
        "success"
      );
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save binding", "error");
      if (err instanceof ApiError && err.status === 409) {
        initKeyRef.current = null;
        await onSaved();
      }
    } finally {
      setSaving(false);
    }
  };

  const executeCloneToSpace = async () => {
    if (!agent || !cloneTargetSlug) return;
    setCloning(true);
    try {
      await api("/bindings", {
        method: "PUT",
        body: JSON.stringify({
          space_slug: cloneTargetSlug,
          agent_id: agent.id,
          expected_updated_at: cloneRevision.current,
          enabled: binding.enabled,
          permissions: binding.permissions,
        }),
      });
      await onSaved();
      onToast(
        lang === "zh"
          ? `已将权限配置复制到 /${cloneTargetSlug}`
          : `Copied permission profile to /${cloneTargetSlug}`,
        "success"
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Clone failed", "error");
      if (err instanceof ApiError && err.status === 409) {
        setConfirmCloneOverwrite(false);
        await onSaved();
      }
      throw err;
    } finally {
      setCloning(false);
    }
  };

  const handleCloneClick = async () => {
    if (!agent || !cloneTargetSlug || isDirty) return;
    // Cross-space bindings are only needed when copying a profile.
    setCloning(true);
    let target: BindingItem | undefined;
    try {
      const { bindings } = await api<{ bindings: BindingItem[] }>("/bindings");
      target = bindings.find((b) => b.agent_id === agent.id && b.space_slug === cloneTargetSlug);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to check permissions", "error");
      return;
    } finally {
      setCloning(false);
    }
    cloneRevision.current = target?.updated_at ?? null;
    if (target) {
      setConfirmCloneOverwrite(true);
    } else {
      executeCloneToSpace().catch(() => {});
    }
  };

  const titleNode =
    agent && space ? (
      <span className="flex items-center gap-2">
        <span className="truncate font-mono">{agent.name}</span>
        <ArrowRight aria-hidden className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]" />
        <span className="truncate font-mono text-blue-600 dark:text-blue-400">/{space.slug}</span>
      </span>
    ) : (
      ""
    );

  const subtitleNode =
    agent && space ? (
      <div className="flex flex-wrap items-center gap-1.5">
        <AgentUidBadge uid={agent.agent_uid} />
        <DawnBadge tone="neutral" mono>
          {agent.tool_type}
        </DawnBadge>
        {agent.machine_label && (
          <span className="text-[11px] text-[var(--dawn-text-subtle)]">
            {agent.machine_label}
          </span>
        )}
        <span className="text-[var(--dawn-border-strong)]">·</span>
        <span className="truncate text-[11px] text-[var(--dawn-text-muted)]">
          {space.name}
        </span>
        {isResponderOnline && (
          <DawnBadge tone="success" pulse>
            <Radio className="h-2.5 w-2.5" />
            {lang === "zh" ? "在线节点" : "Online Node"}
          </DawnBadge>
        )}
      </div>
    ) : null;

  const headerExtra =
    agent && space && onOpenSetup ? (
      <DawnButton
        type="button"
        variant="subtle"
        size="xs"
        onClick={handleRequestSetup}
        title={lang === "zh" ? "接入配置" : "Open Setup"}
      >
        <Terminal className="h-3 w-3" />
        <span className="hidden sm:inline">{lang === "zh" ? "接入配置" : "Setup"}</span>
      </DawnButton>
    ) : null;

  const footerNode = (
    <div className="space-y-2.5">
      {/* Sticky unsaved-changes guard (always visible regardless of scroll position) */}
      {unsavedAction && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <span className="font-medium">
            {unsavedAction === "setup"
              ? lang === "zh"
                ? "有未保存修改，确定放弃并前往接入配置吗？"
                : "Discard unsaved edits and jump to Setup?"
              : lang === "zh"
                ? "有未保存修改，确定要放弃并关闭吗？"
                : "You have unsaved changes. Discard and close?"}
          </span>
          <div className="flex items-center gap-1.5">
            <DawnButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setUnsavedAction(null)}
            >
              {lang === "zh" ? "继续编辑" : "Keep editing"}
            </DawnButton>
            <DawnButton
              type="button"
              variant="danger"
              size="xs"
              onClick={handleConfirmDiscard}
            >
              {unsavedAction === "setup"
                ? lang === "zh"
                  ? "放弃并跳转"
                  : "Discard & Go"
                : lang === "zh"
                  ? "放弃并关闭"
                  : "Discard & Close"}
            </DawnButton>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-[var(--dawn-text-muted)]">
          {isDirty ? (
            <span className="font-medium text-amber-600 dark:text-amber-400">
              {lang === "zh"
                ? `${changeCount} 项未保存`
                : `${changeCount} unsaved`}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {isDirty ? (
            <>
              <DawnButton
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={handleResetDraft}
              >
                {lang === "zh" ? "还原" : "Discard"}
              </DawnButton>
              <DawnButton
                type="button"
                variant="primary"
                size="sm"
                loading={saving}
                onClick={handleSave}
              >
                <Check className="h-3.5 w-3.5" />
                <span>{lang === "zh" ? "保存并生效" : "Save Changes"}</span>
              </DawnButton>
            </>
          ) : (
            <DawnButton type="button" variant="secondary" size="sm" onClick={onClose}>
              {lang === "zh" ? "关闭" : "Close"}
            </DawnButton>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      <DawnSideSheet
        open={open && Boolean(agent && space)}
        onRequestClose={handleRequestClose}
        title={titleNode}
        subtitle={subtitleNode}
        headerExtra={headerExtra}
        footer={footerNode}
      >
        {agent && space && (
          <div className="space-y-5">
            {/* Agent revoked warning */}
            {agent.revoked_at && (
              <div className="flex items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>
                  {lang === "zh"
                    ? "Agent 已吊销，需先轮换 Token 才可生效。"
                    : "Agent revoked. Rotate its token to restore access."}
                </span>
              </div>
            )}

            {/* Emergency Read-Only Fuse override banner */}
            {emergencyReadOnly && (
              <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {lang === "zh"
                    ? "全局只读熔断中：写入与提问暂时被拦截。"
                    : "Global read-only fuse active: writes & peer queries blocked."}
                </span>
              </div>
            )}

            {/* Binding status switch */}
            <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)]/70 px-3.5 py-2.5">
              <span className="text-xs font-semibold text-[var(--dawn-text)]">
                {draftEnabled
                  ? lang === "zh"
                    ? "访问已启用"
                    : "Access Enabled"
                  : lang === "zh"
                    ? "访问已暂停"
                    : "Access Paused"}
              </span>
              <DawnSwitch
                checked={draftEnabled}
                onCheckedChange={(v) => {
                  setDraftEnabled(v);
                  setUnsavedAction(null);
                }}
                variant="accent"
                ariaLabel="Enable binding"
              />
            </div>

            {/* Role Presets */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[var(--dawn-text)]">
                  {lang === "zh" ? "角色模板" : "Role"}
                </h3>
                {matchedPreset === "custom" && (
                  <DawnBadge tone="warning">
                    {lang === "zh"
                      ? `自定义 · ${enabledPermCount}/7`
                      : `Custom · ${enabledPermCount}/7`}
                  </DawnBadge>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                {ROLE_PRESETS.map((preset) => {
                  const active = matchedPreset === preset.id;
                  const style = ROLE_CARD_ACCENT[preset.id];
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleSelectPreset(preset.id)}
                      className={cn(
                        "flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-all cursor-pointer",
                        active
                          ? style.active
                          : "border-[var(--dawn-border)] bg-[var(--dawn-surface)] hover:border-[var(--dawn-border-strong)] hover:bg-[var(--dawn-surface-2)]/50"
                      )}
                    >
                      <div className="flex w-full items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--dawn-text)]">
                          <span className={cn("h-2 w-2 rounded-full", style.dot)} />
                          {preset.label[lang]}
                        </span>
                        {active && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--dawn-text)]" />
                        )}
                      </div>
                      <span className="mt-0.5 text-[11px] text-[var(--dawn-text-muted)]">
                        {preset.hint[lang]}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Dependency auto-adjust banner */}
            {dependencyNote && (
              <div className="flex items-start justify-between gap-2 rounded-xl border border-blue-500/30 bg-blue-500/8 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
                <div className="flex items-start gap-2">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{dependencyNote}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setDependencyNote(null)}
                  className="rounded p-0.5 hover:bg-blue-500/15 cursor-pointer"
                  aria-label="Dismiss"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Zero-permission hint */}
            {enabledPermCount === 0 && draftEnabled && (
              <div className="flex items-center gap-2 rounded-xl border border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-2)]/70 px-3 py-2 text-xs text-[var(--dawn-text-muted)]">
                <PauseCircle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {lang === "zh"
                    ? "已关闭全部权限，建议改用「暂停」或解除绑定。"
                    : "All permissions off. Consider pausing or unbinding."}
                </span>
              </div>
            )}

            {/* 3 Semantic Permission Groups */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-[var(--dawn-text)]">
                  {lang === "zh" ? "细粒度权限" : "Permissions"}
                </h3>
                <span className="font-mono text-[11px] text-[var(--dawn-text-subtle)]">
                  {enabledPermCount} / 7
                </span>
              </div>

              {PERMISSION_GROUPS.map((group) => (
                <div
                  key={group.id}
                  className={cn(
                    "overflow-hidden rounded-2xl border",
                    group.highRisk
                      ? "border-amber-500/35 bg-amber-500/[0.03]"
                      : "border-[var(--dawn-border)] bg-[var(--dawn-surface)]"
                  )}
                >
                  <div
                    className={cn(
                      "flex items-center gap-1.5 border-b px-3.5 py-2 text-xs font-semibold text-[var(--dawn-text)]",
                      group.highRisk
                        ? "border-amber-500/25 bg-amber-500/8"
                        : "border-[var(--dawn-border)] bg-[var(--dawn-surface-2)]/60"
                    )}
                  >
                    {group.highRisk && (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                    )}
                    <span>{group.title[lang]}</span>
                  </div>

                  <div className="divide-y divide-[var(--dawn-border)]">
                    {group.items.map((item) => {
                      const on = Boolean(draftPerms[item.key]);
                      const fuseSuppressed =
                        draftEnabled &&
                        !agent.revoked_at &&
                        emergencyReadOnly &&
                        item.mutating &&
                        on;
                      return (
                        <div
                          key={item.key}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-medium text-[var(--dawn-text)]">
                                {item.label[lang]}
                              </span>
                              {fuseSuppressed && (
                                <DawnBadge tone="warning">
                                  <Lock className="h-2.5 w-2.5" />
                                  {lang === "zh" ? "熔断中" : "Fuse"}
                                </DawnBadge>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--dawn-text-muted)]">
                              {item.hint[lang]}
                            </div>
                          </div>
                          <DawnSwitch
                            checked={on}
                            onCheckedChange={(v) => handleTogglePerm(item.key, v)}
                            variant={item.highRisk ? "danger" : "default"}
                            ariaLabel={item.label[lang]}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </section>

            {/* Live Effective MCP Tools Preview */}
            <section className="overflow-hidden rounded-2xl border border-[var(--dawn-border)] bg-[var(--dawn-surface)]">
              <button
                type="button"
                onClick={() => setShowTools((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--dawn-surface-2)]/60 cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <Wrench className="h-3.5 w-3.5 text-[var(--dawn-text-muted)]" />
                  <span className="text-xs font-semibold text-[var(--dawn-text)]">
                    {lang === "zh" ? "生效 MCP 工具" : "Effective MCP Tools"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <DawnBadge tone={effective.allowedCount > 0 ? "success" : "neutral"} mono>
                    {effective.allowedCount} / {effective.totalCount}
                  </DawnBadge>
                  {effective.fuseBlockedCount > 0 && (
                    <DawnBadge tone="danger" mono>
                      -{effective.fuseBlockedCount} {lang === "zh" ? "熔断" : "fuse"}
                    </DawnBadge>
                  )}
                  {showTools ? (
                    <ChevronDown className="h-4 w-4 text-[var(--dawn-text-subtle)]" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-[var(--dawn-text-subtle)]" />
                  )}
                </div>
              </button>

              {showTools && (
                <div className="space-y-3 border-t border-[var(--dawn-border)] bg-[var(--dawn-surface-2)]/35 px-3.5 py-3">
                  {agent.revoked_at ? (
                    <div className="rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-600 dark:text-rose-300">
                      {lang === "zh"
                        ? "Agent 已被吊销：以下所有工具均被拦截。"
                        : "Agent revoked: all tools are blocked."}
                    </div>
                  ) : !draftEnabled ? (
                    <div className="rounded-lg bg-zinc-500/12 px-2.5 py-1.5 text-[11px] font-medium text-[var(--dawn-text-muted)]">
                      {lang === "zh"
                        ? "绑定已暂停：恢复启用后，已勾选权限对应的工具将立即恢复可见。"
                        : "Binding paused: checked permissions will become visible once resumed."}
                    </div>
                  ) : null}

                  {(["read", "write", "peer"] as const).map((cat) => {
                    const items = effective.tools.filter((t) => t.category === cat);
                    const catTitle =
                      cat === "read"
                        ? lang === "zh"
                          ? "只读查询类工具"
                          : "Read-Only Tools"
                        : cat === "write"
                          ? lang === "zh"
                            ? "写入与协作类工具"
                            : "Write & Collaboration Tools"
                          : lang === "zh"
                            ? "跨机发问工具"
                            : "Peer Query Tool";

                    return (
                      <div key={cat} className="space-y-1">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                          {catTitle}
                        </div>
                        <div className="grid grid-cols-1 gap-1">
                          {items.map((tool) => (
                            <div
                              key={tool.name}
                              className={cn(
                                "flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11px]",
                                tool.status === "allowed"
                                  ? "bg-[var(--dawn-surface)] text-[var(--dawn-text)]"
                                  : "text-[var(--dawn-text-subtle)] opacity-75"
                              )}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                {tool.status === "allowed" ? (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                                ) : tool.status === "blocked_by_fuse" ? (
                                  <Lock className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                                ) : tool.status === "blocked_by_paused" ? (
                                  <PauseCircle className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                                ) : tool.status === "blocked_by_revoked" ? (
                                  <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                ) : (
                                  <Minus className="h-3.5 w-3.5 shrink-0 opacity-50" />
                                )}
                                <span className="truncate font-mono font-medium">
                                  {tool.name}
                                </span>
                                <span className="hidden truncate text-[10px] text-[var(--dawn-text-muted)] sm:inline">
                                  {tool.label[lang]}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {tool.humanGated && tool.status === "allowed" && (
                                  <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                    {lang === "zh" ? "人工触发" : "Human-gated"}
                                  </span>
                                )}
                                {tool.status === "blocked_by_fuse" && (
                                  <span className="rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                                    {lang === "zh" ? "熔断拦截" : "Fuse blocked"}
                                  </span>
                                )}
                                {tool.status === "blocked_by_paused" && (
                                  <span className="rounded bg-zinc-500/15 px-1.5 py-0.5 text-[10px] font-medium text-[var(--dawn-text-subtle)]">
                                    {lang === "zh" ? "已暂停" : "Paused"}
                                  </span>
                                )}
                                {tool.status === "blocked_by_revoked" && (
                                  <span className="rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-medium text-rose-500">
                                    {lang === "zh" ? "已吊销" : "Revoked"}
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Quick Utilities (Clone & Unbind) */}
            <section className="space-y-3 border-t border-[var(--dawn-border)] pt-4">
              {otherSpaces.length > 0 && (
                <div className="rounded-xl border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)]/50 p-3">
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--dawn-text)]">
                    <CopyPlus className="h-3.5 w-3.5 text-[var(--dawn-text-muted)]" />
                    <span>
                      {lang === "zh" ? "复制到其他空间" : "Copy to another space"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <DawnSelect
                      value={cloneTargetSlug}
                      onChange={(e) => setCloneTargetSlug(e.target.value)}
                      className="flex-1"
                      disabled={isDirty || cloning}
                    >
                      {otherSpaces.map((s) => (
                        <option key={s.slug} value={s.slug}>/{s.slug} · {s.name}</option>
                      ))}
                    </DawnSelect>
                    <DawnButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={cloning}
                      disabled={!cloneTargetSlug || isDirty}
                      onClick={handleCloneClick}
                    >
                      {lang === "zh" ? "复制" : "Copy"}
                    </DawnButton>
                  </div>
                  {isDirty && (
                    <p className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                      {lang === "zh"
                        ? "请先保存修改后再复制。"
                        : "Save changes before copying."}
                    </p>
                  )}
                </div>
              )}

              <div className="flex items-center justify-between rounded-xl border border-rose-500/25 bg-rose-500/[0.04] px-3.5 py-2.5">
                <span className="text-xs font-medium text-rose-600 dark:text-rose-400">
                  {lang === "zh" ? "解除此空间授权" : "Remove Space Binding"}
                </span>
                <DawnButton
                  type="button"
                  variant="danger"
                  size="xs"
                  onClick={() => setConfirmUnbind(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{lang === "zh" ? "解除绑定" : "Unbind"}</span>
                </DawnButton>
              </div>
            </section>
          </div>
        )}
      </DawnSideSheet>

      <DawnConfirmDialog
        open={confirmCloneOverwrite}
        onOpenChange={setConfirmCloneOverwrite}
        danger={false}
        title={
          lang === "zh"
            ? `覆盖 /${cloneTargetSlug} 的现有权限？`
            : `Overwrite permissions for /${cloneTargetSlug}?`
        }
        description={
          agent
            ? lang === "zh"
              ? `${agent.name} 在 /${cloneTargetSlug} 已有权限配置，继续复制将用当前配置覆盖原有权限。`
              : `${agent.name} already has a binding in /${cloneTargetSlug}. Copying will overwrite its existing permissions.`
            : ""
        }
        onConfirm={executeCloneToSpace}
      />

      <DawnConfirmDialog
        open={confirmUnbind}
        onOpenChange={setConfirmUnbind}
        title={lang === "zh" ? "确认解除空间授权？" : "Remove Space Binding?"}
        description={
          agent && space
            ? lang === "zh"
              ? `解除 ${agent.name} 对 /${space.slug} 的绑定后，该 Agent 的 MCP 工具调用将被立即拒绝。`
              : `Removing ${agent.name} from /${space.slug} will immediately block all MCP calls for this space.`
            : ""
        }
        onConfirm={async () => {
          try {
            await api(`/bindings/${binding.id}`, { method: "DELETE" });
            onDeleted(binding.id);
            setConfirmUnbind(false);
            onClose();
            onToast(lang === "zh" ? "已解除空间授权" : "Binding removed", "success");
          } catch (err) {
            onToast(err instanceof Error ? err.message : "Unbind failed", "error");
            throw err;
          }
        }}
      />
    </>
  );
}
