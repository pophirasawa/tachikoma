import { useEffect, useState } from "react";
import { ArrowLeftRight, Check, Plus, Radio, Terminal } from "lucide-react";
import { api, type AgentItem, type SpaceItem } from "../api";
import {
  clients, clientFor, defaultPolicy, hubUrl, policyOutput, splitRules, toggleRequester,
  type Client, type Snippets,
} from "../lib/setup";
import { matchingSnippets } from "../lib/workspace-state";
import { AgentVariable } from "./AgentIdentity";
import { AgentUidBadge } from "./AgentUidBadge";
import {
  DawnButton, DawnCopyButton, DawnInput, DawnLabel, DawnSelect, DawnSideSheet,
  DawnSwitch, DawnTabs, DawnTextarea, useI18n, type ToastPayload,
} from "./dawn";

function Snippet({ title, text, pending }: { title: string; text: string; pending?: string }) {
  return (
    <section className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="break-all text-sm font-medium">{title}</h3>
        <DawnCopyButton text={pending ? "" : text} />
      </div>
      <pre className="dawn-code whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl p-3 text-xs leading-5">{pending || text}</pre>
    </section>
  );
}

export function SpaceAgentSetupSheet({ open, onClose, space, agent, peerAgentsInSpace, onToast }: {
  open: boolean;
  onClose: () => void;
  space: SpaceItem;
  agent: AgentItem;
  peerAgentsInSpace: Pick<AgentItem, "agent_uid" | "display_name" | "name">[];
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { lang, t } = useI18n();
  const zh = lang === "zh";
  const [tab, setTab] = useState<"mcp" | "policy">("mcp");
  const [client, setClient] = useState<Client>(() => clientFor(agent.tool_type));
  const [base, setBase] = useState(window.location.origin);
  const [fetched, setFetched] = useState<(Snippets & { forKey: string }) | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [policy, setPolicy] = useState(defaultPolicy);
  const { slug } = space;
  const { agent_uid, name, env_var } = agent;
  const hub = hubUrl(base);
  const key = JSON.stringify([slug, agent_uid, hub, env_var]);
  const snippets = matchingSnippets(fetched, key);
  const isSnippetsStale = !snippets;

  useEffect(() => {
    if (!open || !hub) return;
    setError("");
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await api<Snippets>("/setup/snippets", {
          method: "POST", signal: controller.signal,
          body: JSON.stringify({ space_slug: slug, agent_uid, agent_name: name, base_url: hub }),
        });
        if (result.env_var !== env_var) throw new Error("Token variable changed. Refresh the space.");
        if (!controller.signal.aborted) setFetched({ ...result, forKey: key });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : "Failed to load snippets";
        setError(message);
        onToast(message, "error");
      }
    }, 200);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, key, hub, slug, agent_uid, name, env_var, retry, onToast]);

  const invalid = !hub ? (zh ? "请输入有效的 Hub 地址" : "Enter a valid Hub URL") : "";
  const pending = isSnippetsStale ? invalid || error || (zh ? "正在生成…" : "Generating…") : "";
  const { command, yaml } = policyOutput(policy, hub, slug, env_var);
  const trusted = splitRules(policy.auto_approve_requesters);
  const responder = "node ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs";
  const fieldClass = "py-2 text-sm sm:text-xs";
  const hint = "text-xs leading-5 text-[var(--dawn-text-muted)]";

  return (
    <DawnSideSheet open={open} onRequestClose={onClose} maxWidth="sm:max-w-[620px]"
      title={<span className="flex items-center gap-2">
        <span className="truncate">/{slug}</span><ArrowLeftRight className="size-4 shrink-0" />
        <span className="truncate">@{name}</span>
      </span>}
      subtitle={<div className="flex flex-wrap gap-1.5">
        <AgentUidBadge uid={agent_uid} /><AgentVariable agent={agent} />
      </div>}>
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <DawnLabel className="mb-0 shrink-0" htmlFor="setup-url">{t("setup.hubUrl")}</DawnLabel>
          <DawnInput id="setup-url" type="url" mono className={fieldClass} value={base}
            onChange={(e) => setBase(e.target.value)} aria-invalid={!hub} />
        </div>
        {invalid && <p className="text-xs text-rose-600" role="alert">{invalid}</p>}
        <DawnTabs layoutId="member-setup" value={tab} onChange={setTab} items={[
          { id: "mcp", label: zh ? "MCP 接入" : "MCP Config", icon: <Terminal className="size-4" /> },
          { id: "policy", label: zh ? "在线节点与策略" : "Node & Policy", icon: <Radio className="size-4" /> },
        ]} />
        {tab === "mcp" ? (
          <div className="space-y-4">
            <DawnTabs layoutId="member-client" value={client} onChange={setClient} items={[
              { id: "codex", label: "Codex" }, { id: "gemini", label: "Gemini" },
              { id: "claude", label: "Claude" }, { id: "cursor", label: "Cursor" },
            ]} />
            {error && hub && <DawnButton size="sm" onClick={() => setRetry((n) => n + 1)}>{t("common.refresh")}</DawnButton>}
            <Snippet title={t("setup.linkRepo")} pending={pending}
              text={snippets ? `${snippets.repo_link_cmd} --clients ${client}` : ""} />
            <p className={hint}>{zh
              ? "在仓库根目录运行。脚本只更新 .git/info/exclude 中的本地排除规则，保留 .gitignore 原样。"
              : "Run at the repo root. Local exclusions go in .git/info/exclude. Your .gitignore stays unchanged."}</p>
            <Snippet title={clients[client].path} pending={pending} text={snippets?.[clients[client].key] ?? ""} />
            <Snippet title={t("setup.syncDocs")} pending={pending}
              text={`${responder} sync-docs --server "${hub}" --space "${slug}" --dir ./docs --type spec --token-env "${env_var}"`} />
          </div>
        ) : (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="sm:col-span-3">
                <DawnLabel htmlFor="setup-repo">{t("setup.repoRoot")}</DawnLabel>
                <DawnInput mono id="setup-repo" className={fieldClass} value={policy.repo}
                  onChange={(e) => setPolicy({ ...policy, repo: e.target.value })} />
              </div>
              <div>
                <DawnLabel htmlFor="setup-mode">{t("setup.mode")}</DawnLabel>
                <DawnSelect id="setup-mode" className={fieldClass} value={policy.mode}
                  onChange={(e) => setPolicy({ ...policy, mode: e.target.value })}>
                  <option value="read_only">{zh ? "只读" : "Read-only"}</option>
                  <option value="propose_only">{zh ? "仅建议" : "Propose only"}</option>
                  <option value="off">{zh ? "关闭" : "Off"}</option>
                </DawnSelect>
              </div>
              <div>
                <DawnLabel htmlFor="setup-reply">{t("setup.replyGate")}</DawnLabel>
                <DawnSelect id="setup-reply" className={fieldClass} value={policy.reply_mode}
                  onChange={(e) => setPolicy({ ...policy, reply_mode: e.target.value })}>
                  <option value="web_approve">{zh ? "网页审批" : "Web approval"}</option>
                  <option value="manual_approve">{zh ? "终端审批" : "Terminal approval"}</option>
                  <option value="auto_reply">{zh ? "自动回复" : "Auto-reply"}</option>
                </DawnSelect>
              </div>
              <div>
                <DawnLabel htmlFor="setup-backend">{t("setup.backend")}</DawnLabel>
                <DawnSelect id="setup-backend" className={fieldClass} value={policy.backend}
                  onChange={(e) => setPolicy({ ...policy, backend: e.target.value })}>
                  <option value="builtin_ro">{zh ? "内置只读检索" : "Built-in search"}</option>
                  <option value="codex">Codex</option><option value="gemini">Gemini</option><option value="claude">Claude</option>
                </DawnSelect>
              </div>
              {policy.backend !== "builtin_ro" && (
                <p className="text-xs leading-5 text-amber-700 sm:col-span-3 dark:text-amber-300">
                  {zh ? "外部 CLI 可将允许的内容发送给模型提供商，并可访问本机账户资源。"
                    : "External CLIs can send allowed content to a model provider and access local account resources."}
                </p>
              )}
              <div className="flex items-center justify-between gap-2 text-sm sm:col-span-3">
                {t("setup.notifyDesktop")}
                <DawnSwitch ariaLabel={t("setup.notifyDesktop")} checked={policy.notify_desktop}
                  onCheckedChange={(notify_desktop) => setPolicy({ ...policy, notify_desktop })} />
              </div>
            </div>
            <div className="space-y-3 border-t border-[var(--dawn-border)] pt-4">
              <p className={hint}>{zh ? "用逗号分隔别名、UID 或前缀。拒绝规则优先。"
                : "Separate aliases, UIDs or prefixes with commas. Deny rules take priority."}</p>
              {([
                ["allow_requesters", t("setup.allowRequesters")],
                ["deny_requesters", t("setup.denyRequesters")],
                ["auto_approve_requesters", t("setup.autoApproveRequesters")],
              ] as const).map(([field, label]) => (
                <div key={field}>
                  <DawnLabel htmlFor={field}>{label}</DawnLabel>
                  <DawnInput mono id={field} className={fieldClass} value={policy[field]}
                    onChange={(e) => setPolicy({ ...policy, [field]: e.target.value })} />
                </div>
              ))}
              {peerAgentsInSpace.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {peerAgentsInSpace.map((peer) => {
                    const active = trusted.includes(peer.agent_uid);
                    return (
                      <DawnButton key={peer.agent_uid} size="xs" variant={active ? "primary" : "subtle"}
                        className="max-w-full rounded-full" aria-pressed={active}
                        title={`${peer.display_name} · ${peer.agent_uid}`}
                        onClick={() => setPolicy({ ...policy,
                          auto_approve_requesters: toggleRequester(policy.auto_approve_requesters, peer.agent_uid),
                        })}>
                        {active ? <Check className="size-3" /> : <Plus className="size-3" />}
                        <span className="truncate">@{peer.name}</span>
                      </DawnButton>
                    );
                  })}
                </div>
              )}
              <p className={hint}>{zh ? "网页审批时，受信任成员可跳过审批。使用固定 UID，改名后信任仍然有效。"
                : "Trusted members skip web approval. Use immutable UIDs to keep trust through renames."}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {(["allow", "deny"] as const).map((field) => (
                <div key={field}>
                  <DawnLabel htmlFor={field}>{field === "allow" ? t("setup.allowGlobs") : t("setup.denyGlobs")}</DawnLabel>
                  <DawnTextarea mono id={field} rows={6} className={fieldClass} value={policy[field]}
                    onChange={(e) => setPolicy({ ...policy, [field]: e.target.value })} />
                </div>
              ))}
            </div>
            <p className={hint}>{zh ? "初始化命令将替换现有路径和提问者列表。请在仓库根目录运行。"
              : "Run at the repo root. Initialization replaces existing path and requester lists."}</p>
            <Snippet title={t("setup.initPolicy")} text={command} pending={invalid} />
            <Snippet title=".tachikoma-local/policy.yaml" text={yaml} pending={invalid} />
            <Snippet title={t("setup.runLocal")} text={`${responder} start --policy ./.tachikoma-local/policy.yaml --daemon`} />
            <p className={hint}>
              {zh
                ? "后台常驻运行（关闭终端也不掉线），且修改 policy.yaml 黑白名单后会自动热生效，无需重启。可用 status / stop 查看或停止。"
                : "Runs detached in the background and hot-reloads policy.yaml edits automatically. Use `status` or `stop` anytime."}
            </p>
          </div>
        )}
      </div>
    </DawnSideSheet>
  );
}
