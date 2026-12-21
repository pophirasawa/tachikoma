import { useState } from "react";
import {
  ArrowDownLeft, ArrowUpDown, ArrowUpRight, BookOpen, FilePenLine, LockKeyhole,
  Mail, Plus, Radio, ShieldCheck, SlidersHorizontal, Terminal, Trash2, UserPlus, Users,
} from "lucide-react";
import {
  api, ApiError, type BindingPermissions, type SpaceDetailResponse, type SpaceItem,
} from "../api";
import { setMemberRole } from "../lib/membership";
import { detectPreset, ROLE_PRESETS, type RolePresetId } from "../lib/permissions-meta";
import { AgentIdentity } from "./AgentIdentity";
import { PermissionInspectorDrawer } from "./PermissionInspectorDrawer";
import { SpaceAgentSetupSheet } from "./SpaceAgentSetupSheet";
import {
  DawnBadge, DawnButton, DawnCard, DawnConfirmDialog, DawnEmptyState, DawnSelect,
  DawnSwitch, useI18n, type ToastPayload,
} from "./dawn";

function RoleSelect({ value, label, disabled, onChange }: {
  value: RolePresetId | "custom";
  label: string;
  disabled: boolean;
  onChange: (role: RolePresetId) => void;
}) {
  const { lang } = useI18n();
  return (
    <DawnSelect aria-label={label} value={value} disabled={disabled}
      className="h-9 w-full px-2.5 py-1 text-xs sm:w-36 sm:text-xs"
      onChange={(event) => onChange(event.target.value as RolePresetId)}>
      {value === "custom" && <option value="custom" disabled>{lang === "zh" ? "自定义" : "Custom"}</option>}
      {ROLE_PRESETS.map((role) => <option key={role.id} value={role.id}>{role.label[lang]}</option>)}
    </DawnSelect>
  );
}

function Capabilities({ permissions: p }: { permissions: BindingPermissions }) {
  const zh = useI18n().lang === "zh";
  const write = p.write_docs || p.handoff;
  const Peer = p.ask_peer && p.accept_peer ? ArrowUpDown : p.ask_peer ? ArrowUpRight : ArrowDownLeft;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--dawn-text-muted)] [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1 [&_svg]:size-3.5">
      <span>{write ? <FilePenLine /> : <BookOpen />}
        {write ? (zh ? "读写" : "Read/write") : p.read ? (zh ? "只读" : "Read-only") : (zh ? "不可读取" : "No read access")}
      </span>
      {p.mail && <span><Mail />{zh ? "邮件" : "Mail"}</span>}
      {p.lease && <span><LockKeyhole />{zh ? "租约" : "Lease"}</span>}
      {(p.ask_peer || p.accept_peer) && <span><Peer />
        {p.ask_peer && p.accept_peer ? (zh ? "双向互问" : "Ask & answer")
          : p.ask_peer ? (zh ? "可提问" : "Ask") : (zh ? "可答疑" : "Answer")}
      </span>}
    </div>
  );
}

export function SpaceMembersPanel({
  detail, spaces, emergencyReadOnly, onInvite, onOpenAgents, onRefresh, onToast,
}: {
  detail: SpaceDetailResponse;
  spaces: SpaceItem[];
  emergencyReadOnly: boolean;
  onInvite: () => void;
  onOpenAgents: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { lang, t } = useI18n();
  const zh = lang === "zh";
  const { space, bindings, all_agents: agents, online_responders, active_invites_count } = detail;
  const [selectedUid, setSelectedUid] = useState("");
  const [role, setRole] = useState<RolePresetId>("no_peer");
  const [busy, setBusy] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: number; action: "setup" | "inspect" | "remove" } | null>(null);
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const online = new Map(online_responders.map((item) => [item.agent_uid, item]));
  const bound = new Set(bindings.map((b) => b.agent_id));
  const available = agents.filter((a) => !a.revoked_at && !bound.has(a.id));
  const selected = available.find((a) => a.agent_uid === selectedUid) ?? available[0];
  const binding = bindings.find((b) => b.id === target?.id);
  const agent = binding && agentsById.get(binding.agent_id);
  const close = () => setTarget(null);

  async function refresh() {
    try {
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Refresh failed", "error");
    }
  }

  async function update(uid: string, save: () => Promise<unknown>, success: string) {
    setBusy(uid);
    try {
      await save();
      await onRefresh();
      onToast(success, "success");
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) await refresh();
      onToast(err instanceof Error ? err.message : "Update failed", "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {selected ? (
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-1">
            <DawnSelect aria-label={zh ? "选择节点" : "Choose node"} value={selected.agent_uid}
              disabled={Boolean(busy)} onChange={(e) => setSelectedUid(e.target.value)}
              className="h-9 min-w-0 py-1 text-sm sm:max-w-xs sm:min-w-48 sm:flex-1">
              {available.map((a) => (
                <option key={a.id} value={a.agent_uid}>{a.display_name} (@{a.name} · {a.tool_type})</option>
              ))}
            </DawnSelect>
            <div className="min-w-0 flex-1 sm:flex-none">
              <RoleSelect label={zh ? "初始角色" : "Initial role"} value={role}
                disabled={Boolean(busy)} onChange={setRole} />
            </div>
            <DawnButton variant="primary" disabled={Boolean(busy)} loading={busy === selected.agent_uid}
              onClick={() => update(selected.agent_uid, async () => {
                await setMemberRole(space.slug, selected.id, role);
                setSelectedUid("");
                setRole("no_peer");
              }, zh ? `已将 @${selected.name} 加入空间` : `Added @${selected.name}`)}>
              <Plus className="size-4" />{zh ? "加入空间" : "Add Member"}
            </DawnButton>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <Users className="size-4" />
            {zh ? `${bindings.length} 位成员` : `${bindings.length} ${bindings.length === 1 ? "member" : "members"}`}
            <DawnButton variant="ghost" size="sm" onClick={onOpenAgents}>
              {t("nav.agents")}<ArrowUpRight className="size-3.5" />
            </DawnButton>
          </div>
        )}
        <DawnButton variant={selected ? "secondary" : "primary"} onClick={onInvite}>
          <UserPlus className="size-4" />{zh ? "接入 Agent" : "Onboard Agent"}
          {active_invites_count > 0 && <DawnBadge tone="neutral" mono>{active_invites_count}</DawnBadge>}
        </DawnButton>
      </div>
      {bindings.length === 0 ? (
        <DawnEmptyState icon={<Users className="size-5" />} title={zh ? "空间还没有成员" : "No members yet"}
          description={selected
            ? (zh ? "选择已注册的节点和初始角色，即可加入空间。" : "Choose a registered node and its initial role above.")
            : (zh ? "邀请新机器，或前往 Agent 节点手动注册。" : "Invite a machine or register one in Agent Nodes.")} />
      ) : (
        <DawnCard className="max-h-[560px] divide-y divide-[var(--dawn-border)] overflow-y-auto overscroll-contain py-0 sm:py-0">
          {bindings.map((b) => {
            const member = agentsById.get(b.agent_id);
            if (!member) return null;
            const live = online.get(member.agent_uid);
            const removeLabel = zh ? `移除 @${member.name}` : `Remove @${member.name}`;
            return (
              <div key={b.id} className="flex flex-col gap-3 py-4 xl:flex-row xl:items-center xl:justify-between">
                <div className="min-w-0 space-y-2">
                  <AgentIdentity agent={member} status={!b.enabled
                    ? <DawnBadge>{zh ? "已暂停" : "Paused"}</DawnBadge>
                    : live && <DawnBadge tone="success" className="flex-wrap"><Radio className="size-3.5" />
                      {t("common.online")} · {live.backend} · {b.auto_approve_peer && live.reply_mode === "web_approve" ? (zh ? "空间自动审批" : "auto-approved") : live.reply_mode}
                    </DawnBadge>} />
                  <Capabilities permissions={b.permissions} />
                </div>
                <div className="flex flex-wrap items-center gap-2 xl:shrink-0">
                  {b.permissions.accept_peer && live?.reply_mode !== "manual_approve" && live?.reply_mode !== "auto_reply" && (
                    <DawnButton
                      size="sm"
                      variant={b.auto_approve_peer ? "primary" : "subtle"}
                      disabled={Boolean(busy)}
                      title={
                        b.auto_approve_peer
                          ? zh
                            ? "点击关闭空间内被问自动审批（恢复网页审批）"
                            : "Click to require manual Web approval"
                          : zh
                            ? "点击开启：此空间内其他 Agent 向该节点提问时自动放行"
                            : "Click to auto-approve peer queries in this space"
                      }
                      onClick={() =>
                        update(
                          member.agent_uid,
                          () =>
                            api(`/bindings/${b.id}/auto-approve`, {
                              method: "PATCH",
                              body: JSON.stringify({
                                auto_approve_peer: !b.auto_approve_peer,
                                expected_updated_at: b.updated_at,
                              }),
                            }),
                          !b.auto_approve_peer
                            ? zh
                              ? `已为 @${member.name} 开启空间自动审批`
                              : `Enabled auto-approval for @${member.name}`
                            : zh
                              ? `已恢复 @${member.name} 为网页手动审批`
                              : `Switched @${member.name} back to Web approval`
                        )
                      }
                    >
                      <ShieldCheck className="size-3.5" />
                      {b.auto_approve_peer
                        ? zh
                          ? "自动审批: 开"
                          : "Auto-Approve: ON"
                        : zh
                          ? "自动审批: 关"
                          : "Auto-Approve: OFF"}
                    </DawnButton>
                  )}
                  <RoleSelect label={zh ? `@${member.name} 的角色` : `Role for @${member.name}`}
                    value={detectPreset(b.permissions)} disabled={Boolean(busy)}
                    onChange={(next) => update(member.agent_uid, () => setMemberRole(space.slug, member.id, next, b),
                      zh ? "已更新角色" : "Role updated")} />
                  <DawnButton size="sm" disabled={Boolean(busy)} onClick={() => setTarget({ id: b.id, action: "inspect" })}>
                    <SlidersHorizontal className="size-3.5" />{zh ? "细调权限" : "Permissions"}
                  </DawnButton>
                  <DawnButton size="sm" variant="subtle" onClick={() => setTarget({ id: b.id, action: "setup" })}>
                    <Terminal className="size-3.5" />{zh ? "接入配置" : "Setup"}
                  </DawnButton>
                  <DawnSwitch ariaLabel={zh ? `启用 @${member.name}` : `Enable @${member.name}`}
                    checked={b.enabled} disabled={Boolean(busy)}
                    onCheckedChange={(enabled) => update(member.agent_uid, () => api(`/bindings/${b.id}/enabled`, {
                      method: "PATCH", body: JSON.stringify({ enabled, expected_updated_at: b.updated_at }),
                    }), enabled ? (zh ? "已启用成员" : "Member enabled") : (zh ? "已暂停成员" : "Member paused"))} />
                  <DawnButton variant="ghost" size="sm" iconOnly aria-label={removeLabel} title={removeLabel}
                    disabled={Boolean(busy)} onClick={() => setTarget({ id: b.id, action: "remove" })}>
                    <Trash2 className="size-4 text-rose-500" />
                  </DawnButton>
                </div>
              </div>
            );
          })}
        </DawnCard>
      )}
      {binding && agent && (
        <>
          <PermissionInspectorDrawer open={target?.action === "inspect"} agent={agent} space={space}
            binding={binding} spaces={spaces} emergencyReadOnly={emergencyReadOnly}
            isResponderOnline={online.has(agent.agent_uid)} onToast={onToast} onClose={close}
            onSaved={refresh} onDeleted={refresh}
            onOpenSetup={() => setTarget({ id: binding.id, action: "setup" })} />
          {target?.action === "setup" && (
            <SpaceAgentSetupSheet open onClose={close} space={space} agent={agent} onToast={onToast}
              peerAgentsInSpace={agents.filter((a) => a.id !== agent.id && bound.has(a.id) && !a.revoked_at)} />
          )}
          <DawnConfirmDialog open={target?.action === "remove"} onOpenChange={(open) => !open && close()}
            title={zh ? `从 /${space.slug} 移除 @${agent.name}？` : `Remove @${agent.name} from /${space.slug}?`}
            description={zh ? "该节点将立即失去此空间的访问权限，其他空间不受影响。" :
              "This node will immediately lose access to this space. Other memberships stay intact."}
            confirmLabel={zh ? "移除成员" : "Remove Member"}
            onConfirm={async () => {
              await api(`/bindings/${binding.id}`, { method: "DELETE" });
              await refresh();
              onToast(zh ? "已移除成员" : "Member removed", "success");
            }} />
        </>
      )}
    </div>
  );
}
