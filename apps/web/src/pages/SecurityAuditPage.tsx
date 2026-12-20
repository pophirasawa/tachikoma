import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ArrowRight,
  Activity,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
  ZapOff,
} from "lucide-react";
import {
  api,
  timeAgo,
  type AuditLogItem,
  type CircuitBreakerStatus,
  type SpaceItem,
} from "../api";
import { describeAuditLog } from "../lib/audit-humanize";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnConfirmDialog,
  DawnCopyButton,
  DawnInput,
  DawnLabel,
  DawnSelect,
  DawnSwitch,
  DawnTextarea,
  useI18n,
  type ToastPayload,
} from "../components/dawn";

export function SecurityAuditPage({
  spaces,
  sseTick,
  emergencyReadOnly,
  onToast,
  onGlobalRefresh,
}: {
  spaces: SpaceItem[];
  sseTick: number;
  emergencyReadOnly: boolean;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
  onGlobalRefresh: () => void;
}) {
  const { t, lang } = useI18n();
  const [dlpMode, setDlpMode] = useState<"redact" | "block" | "off">("redact");
  const [customRules, setCustomRules] = useState("");
  const [maxPerWindow, setMaxPerWindow] = useState("3");
  const [windowMinutes, setWindowMinutes] = useState("10");
  const [maxFailures, setMaxFailures] = useState("2");
  const [cooldownMinutes, setCooldownMinutes] = useState("15");
  const [breakerStatus, setBreakerStatus] = useState<CircuitBreakerStatus | null>(null);
  const [savingBreaker, setSavingBreaker] = useState(false);
  const [savingDlp, setSavingDlp] = useState(false);
  const [confirmFuseNext, setConfirmFuseNext] = useState<boolean | null>(null);

  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loadingMoreLogs, setLoadingMoreLogs] = useState(false);
  const [filterSpace, setFilterSpace] = useState("");
  const [filterOutcome, setFilterOutcome] = useState("");
  const [logSearch, setLogSearch] = useState("");
  const [expandedLogId, setExpandedLogId] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [curPass, setCurPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [passError, setPassError] = useState<string | null>(null);
  const [savingPass, setSavingPass] = useState(false);

  const loadSettings = useCallback(async () => {
    try {
      const [s, cb] = await Promise.all([
        api<{
          dlp_mode: "redact" | "block" | "off";
          custom_dlp_rules: string[];
          circuit_breaker: CircuitBreakerStatus["config"];
        }>("/settings"),
        api<CircuitBreakerStatus>("/circuit-breaker"),
      ]);
      setDlpMode(s.dlp_mode);
      setCustomRules(s.custom_dlp_rules.join("\n"));
      if (s.circuit_breaker) {
        setMaxPerWindow(String(s.circuit_breaker.max_per_window));
        setWindowMinutes(String(s.circuit_breaker.window_minutes));
        setMaxFailures(String(s.circuit_breaker.max_consecutive_failures));
        setCooldownMinutes(String(s.circuit_breaker.cooldown_minutes));
      }
      setBreakerStatus(cb);
      setLoadError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load settings";
      setLoadError(msg);
      onToast(msg, "error");
    }
  }, [onToast]);

  const loadLogs = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (filterSpace) qs.set("space", filterSpace);
      if (filterOutcome) qs.set("outcome", filterOutcome);
      qs.set("limit", "100");
      const r = await api<{ logs: AuditLogItem[]; has_more?: boolean }>(`/audit?${qs.toString()}`);
      setLogs(r.logs);
      setHasMoreLogs(Boolean(r.has_more));
      setLoadError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load audit logs";
      setLoadError(msg);
      onToast(msg, "error");
    }
  }, [filterSpace, filterOutcome, onToast]);

  const handleLoadMoreLogs = async () => {
    const oldest = logs[logs.length - 1];
    if (!oldest || loadingMoreLogs) return;
    setLoadingMoreLogs(true);
    try {
      const qs = new URLSearchParams();
      if (filterSpace) qs.set("space", filterSpace);
      if (filterOutcome) qs.set("outcome", filterOutcome);
      qs.set("before_id", String(oldest.id));
      qs.set("limit", "100");
      const r = await api<{ logs: AuditLogItem[]; has_more?: boolean }>(`/audit?${qs.toString()}`);
      setLogs((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const next = [...prev];
        for (const item of r.logs) {
          if (!seen.has(item.id)) next.push(item);
        }
        return next;
      });
      setHasMoreLogs(Boolean(r.has_more));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load older logs", "error");
    } finally {
      setLoadingMoreLogs(false);
    }
  };

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    loadLogs();
    if (sseTick > 0) {
      api<CircuitBreakerStatus>("/circuit-breaker").then(setBreakerStatus).catch(() => {});
    }
  }, [loadLogs, sseTick]);

  // Real-time regex validation for custom DLP rules
  const regexError = useMemo(() => {
    const lines = customRules.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        new RegExp(line);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Invalid regex";
        return lang === "zh" ? `第 ${i + 1} 行正则语法错误：${msg}` : `Line ${i + 1} invalid regex: ${msg}`;
      }
    }
    return null;
  }, [customRules, lang]);

  // Independent save for Circuit Breaker only (never clobbers unsaved DLP draft!)
  const handleSaveBreaker = async (e: FormEvent) => {
    e.preventDefault();
    setSavingBreaker(true);
    try {
      const saved = await api<{ circuit_breaker: CircuitBreakerStatus["config"] }>("/settings", {
        method: "PUT",
        body: JSON.stringify({
          circuit_breaker: {
            max_per_window: Math.min(100, Math.max(1, Number(maxPerWindow) || 3)),
            window_minutes: Math.min(1440, Math.max(1, Number(windowMinutes) || 10)),
            max_consecutive_failures: Math.min(20, Math.max(1, Number(maxFailures) || 2)),
            cooldown_minutes: Math.min(1440, Math.max(1, Number(cooldownMinutes) || 15)),
          },
        }),
      });
      if (saved.circuit_breaker) {
        setMaxPerWindow(String(saved.circuit_breaker.max_per_window));
        setWindowMinutes(String(saved.circuit_breaker.window_minutes));
        setMaxFailures(String(saved.circuit_breaker.max_consecutive_failures));
        setCooldownMinutes(String(saved.circuit_breaker.cooldown_minutes));
      }
      const cb = await api<CircuitBreakerStatus>("/circuit-breaker");
      setBreakerStatus(cb);
      onGlobalRefresh();
      onToast(lang === "zh" ? "发问熔断参数已保存" : "Breaker thresholds saved", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Save failed", "error");
    } finally {
      setSavingBreaker(false);
    }
  };

  // Independent save for DLP only (never clobbers unsaved Breaker draft!)
  const handleSaveDlp = async (e: FormEvent) => {
    e.preventDefault();
    if (regexError) return;
    setSavingDlp(true);
    try {
      const rules = customRules
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await api<{
        dlp_mode: "redact" | "block" | "off";
        custom_dlp_rules: string[];
      }>("/settings", {
        method: "PUT",
        body: JSON.stringify({
          dlp_mode: dlpMode,
          custom_dlp_rules: rules,
        }),
      });
      setDlpMode(saved.dlp_mode);
      setCustomRules(saved.custom_dlp_rules.join("\n"));
      onGlobalRefresh();
      onToast(lang === "zh" ? "敏感信息扫描策略已保存" : "DLP policy saved", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Save failed", "error");
    } finally {
      setSavingDlp(false);
    }
  };

  const handleToggleEmergencyInstant = async (next: boolean) => {
    try {
      await api("/settings", {
        method: "PUT",
        body: JSON.stringify({ emergency_read_only: next }),
      });
      onGlobalRefresh();
      onToast(
        next
          ? lang === "zh"
            ? "已开启全局只读熔断"
            : "Emergency Read-Only Fuse ENGAGED"
          : lang === "zh"
            ? "已解除全局只读熔断"
            : "Read-Only Fuse released",
        next ? "error" : "success"
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Toggle failed", "error");
      throw err;
    }
  };

  const handleResetBreaker = async (spaceSlug?: string, agentUid?: string) => {
    try {
      const res = await api<{ status: CircuitBreakerStatus }>("/circuit-breaker/reset", {
        method: "POST",
        body: JSON.stringify(
          spaceSlug && agentUid ? { space_slug: spaceSlug, agent_uid: agentUid } : {}
        ),
      });
      setBreakerStatus(res.status);
      onGlobalRefresh();
      onToast(lang === "zh" ? "已复位发问熔断状态" : "Circuit breaker reset", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Reset failed", "error");
    }
  };

  const passwordMismatch = confirmPass.length > 0 && newPass !== confirmPass;

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPassError(null);
    if (newPass.length < 8) {
      setPassError(lang === "zh" ? "新密码至少需要 8 位字符。" : "New password must be at least 8 characters.");
      return;
    }
    if (newPass !== confirmPass) {
      setPassError(lang === "zh" ? "两次输入的新密码不一致。" : "New passwords do not match.");
      return;
    }
    setSavingPass(true);
    try {
      await api("/auth/password", {
        method: "POST",
        body: JSON.stringify({
          current_password: curPass,
          new_password: newPass,
        }),
      });
      setCurPass("");
      setNewPass("");
      setConfirmPass("");
      onToast(lang === "zh" ? "管理员密码已更新" : "Admin password updated", "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to change password";
      setPassError(msg);
    } finally {
      setSavingPass(false);
    }
  };

  const outcomeTone = (outcome: string) =>
    outcome === "ok"
      ? "success"
      : outcome === "denied" || outcome === "dlp_blocked"
        ? "danger"
        : "warning";

  const outcomeLabel = (outcome: string) => {
    if (outcome === "ok") return lang === "zh" ? "成功" : "OK";
    if (outcome === "denied") return lang === "zh" ? "已拒绝" : "Denied";
    if (outcome === "dlp_blocked") return lang === "zh" ? "DLP拦截" : "Blocked";
    if (outcome === "dlp_redacted") return lang === "zh" ? "已打码" : "Redacted";
    return lang === "zh" ? "异常" : "Error";
  };

  const formatJsonPretty = (raw: string) => {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  };

  const visibleLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((l) => {
      const desc = describeAuditLog(l, lang);
      return (
        l.action.toLowerCase().includes(q) ||
        desc.summary.toLowerCase().includes(q) ||
        (desc.target?.toLowerCase().includes(q) ?? false) ||
        l.agent_name.toLowerCase().includes(q) ||
        l.space_slug.toLowerCase().includes(q) ||
        l.detail_json.toLowerCase().includes(q)
      );
    });
  }, [logs, logSearch, lang]);

  const tripped = breakerStatus?.tripped ?? [];

  return (
    <div className="space-y-5">
      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-600 dark:text-rose-300">
          <span>{loadError}</span>
          <DawnButton
            variant="secondary"
            size="xs"
            onClick={() => {
              loadSettings();
              loadLogs();
            }}
          >
            {lang === "zh" ? "重试" : "Retry"}
          </DawnButton>
        </div>
      )}

      {/* Peer Query Auto Circuit Breaker Card */}
      <DawnCard>
        <form onSubmit={handleSaveBreaker} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                <ZapOff className="h-4 w-4 text-amber-500" />
                {t("breaker.title")}
              </h3>
              {tripped.length === 0 && (
                <DawnBadge tone="success">
                  {lang === "zh" ? "正常" : "Healthy"}
                </DawnBadge>
              )}
            </div>
            {tripped.length > 0 && (
              <DawnButton
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => handleResetBreaker()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("breaker.resetAll")}
              </DawnButton>
            )}
          </div>

          {tripped.length > 0 && (
            <div className="space-y-2">
              {tripped.map((item) => (
                <div
                  key={`${item.space_slug}-${item.agent_uid}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/8 px-3.5 py-2.5 text-xs"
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
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => handleResetBreaker(item.space_slug, item.agent_uid)}
                  >
                    {t("common.reset")}
                  </DawnButton>
                </div>
              ))}
            </div>
          )}

          {(breakerStatus?.in_flight?.length ?? 0) > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                {t("breaker.inFlight")} ({breakerStatus!.in_flight.length})
              </div>
              {breakerStatus!.in_flight.map((q) => (
                <div
                  key={`${q.space_slug}-${q.target_agent}`}
                  className="dawn-surface-muted flex items-center justify-between gap-2 rounded-xl px-3 py-2 font-mono text-xs"
                >
                  <span>
                    {q.from_agent} <ArrowRight aria-hidden className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]" /> {q.target_agent}{" "}
                    <span className="text-blue-600 dark:text-blue-400">/{q.space_slug}</span>
                  </span>
                  <DawnBadge tone="info" pulse mono>
                    {timeAgo(q.started_at, lang)}
                  </DawnBadge>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div>
              <DawnLabel htmlFor="cb-max">{t("breaker.maxPerWindow")}</DawnLabel>
              <DawnInput
                id="cb-max"
                mono
                type="number"
                min={1}
                max={100}
                required
                value={maxPerWindow}
                onChange={(e) => setMaxPerWindow(e.target.value)}
              />
            </div>
            <div>
              <DawnLabel htmlFor="cb-window">{t("breaker.windowMinutes")}</DawnLabel>
              <DawnInput
                id="cb-window"
                mono
                type="number"
                min={1}
                max={1440}
                required
                value={windowMinutes}
                onChange={(e) => setWindowMinutes(e.target.value)}
              />
            </div>
            <div>
              <DawnLabel htmlFor="cb-fail">{t("breaker.maxFailures")}</DawnLabel>
              <DawnInput
                id="cb-fail"
                mono
                type="number"
                min={1}
                max={20}
                required
                value={maxFailures}
                onChange={(e) => setMaxFailures(e.target.value)}
              />
            </div>
            <div>
              <DawnLabel htmlFor="cb-cool">{t("breaker.cooldownMinutes")}</DawnLabel>
              <DawnInput
                id="cb-cool"
                mono
                type="number"
                min={1}
                max={1440}
                required
                value={cooldownMinutes}
                onChange={(e) => setCooldownMinutes(e.target.value)}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-[var(--dawn-text-muted)]">
              {lang === "zh"
                ? `每 ${windowMinutes || 10} 分钟最多提问 ${maxPerWindow || 3} 次，连续失败 ${maxFailures || 2} 次自动冷却 ${cooldownMinutes || 15} 分钟。`
                : `Max ${maxPerWindow || 3} queries per ${windowMinutes || 10}m; trips for ${cooldownMinutes || 15}m after ${maxFailures || 2} consecutive failures.`}
            </p>
            <DawnButton type="submit" variant="primary" size="sm" loading={savingBreaker}>
              <ShieldCheck className="h-3.5 w-3.5" />
              {lang === "zh" ? "保存熔断参数" : "Save Breaker"}
            </DawnButton>
          </div>
        </form>
      </DawnCard>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Global Guardrails + DLP */}
        <DawnCard>
          <form onSubmit={handleSaveDlp} className="space-y-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
              <ShieldAlert className="h-4 w-4 text-rose-500" />
              {t("sec.guardrails")}
            </h3>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/8 p-3.5">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-rose-600 dark:text-rose-300">
                  {t("sec.fuseTitle")}
                </div>
                <div className="mt-0.5 text-xs leading-relaxed text-[var(--dawn-text-muted)]">
                  {t("sec.fuseDesc")}
                </div>
              </div>
              <DawnSwitch
                checked={emergencyReadOnly}
                onCheckedChange={(val) => setConfirmFuseNext(val)}
                variant="danger"
                ariaLabel={t("sec.fuseTitle")}
              />
            </div>

            <div>
              <DawnLabel htmlFor="sec-dlp-mode">{t("sec.dlpMode")}</DawnLabel>
              <DawnSelect
                id="sec-dlp-mode"
                value={dlpMode}
                onChange={(e) => setDlpMode(e.target.value as typeof dlpMode)}
              >
                <option value="redact">{t("sec.dlpRedact")}</option>
                <option value="block">{t("sec.dlpBlock")}</option>
                <option value="off">{t("sec.dlpOff")}</option>
              </DawnSelect>
              <p className="mt-1 text-[11px] text-[var(--dawn-text-subtle)]">
                {dlpMode === "redact"
                  ? lang === "zh"
                    ? "检测到密钥或私钥时自动替换为 [REDACTED] 后保存。"
                    : "Masks detected keys as [REDACTED] before saving."
                  : dlpMode === "block"
                    ? lang === "zh"
                      ? "检测到敏感凭据时直接拒绝写入并返回报错。"
                      : "Rejects any write containing detected credentials."
                    : lang === "zh"
                      ? "已关闭敏感内容扫描。"
                      : "Secret scanning disabled."}
              </p>
            </div>

            <div>
              <DawnLabel htmlFor="sec-dlp-rules">{t("sec.customDlp")}</DawnLabel>
              <DawnTextarea
                id="sec-dlp-rules"
                mono
                value={customRules}
                onChange={(e) => setCustomRules(e.target.value)}
                rows={3}
                placeholder="INTERNAL_SECRET_[A-Z0-9]{16}"
              />
              {regexError && (
                <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">{regexError}</p>
              )}
            </div>

            <DawnButton
              type="submit"
              variant="primary"
              size="sm"
              loading={savingDlp}
              disabled={Boolean(regexError)}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {lang === "zh" ? "保存 DLP 策略" : "Save DLP Policy"}
            </DawnButton>
          </form>
        </DawnCard>

        {/* Single Admin Password with Confirm & Visibility Toggle */}
        <DawnCard>
          <form
            onSubmit={handleChangePassword}
            className="flex h-full flex-col justify-between space-y-4"
          >
            <div className="space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                  <KeyRound className="h-4 w-4 text-blue-500" />
                  {t("sec.adminCreds")}
                </h3>
                <DawnButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setShowPass((v) => !v)}
                  aria-label={showPass ? "Hide passwords" : "Show passwords"}
                >
                  {showPass ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  <span>{showPass ? (lang === "zh" ? "隐藏" : "Hide") : (lang === "zh" ? "显示" : "Show")}</span>
                </DawnButton>
              </div>
              <div>
                <DawnLabel htmlFor="sec-cur-pass">{t("sec.curPass")}</DawnLabel>
                <DawnInput
                  id="sec-cur-pass"
                  type={showPass ? "text" : "password"}
                  autoComplete="current-password"
                  value={curPass}
                  onChange={(e) => {
                    setCurPass(e.target.value);
                    setPassError(null);
                  }}
                  required
                />
              </div>
              <div>
                <DawnLabel htmlFor="sec-new-pass">{t("sec.newPass")}</DawnLabel>
                <DawnInput
                  id="sec-new-pass"
                  type={showPass ? "text" : "password"}
                  autoComplete="new-password"
                  value={newPass}
                  onChange={(e) => {
                    setNewPass(e.target.value);
                    setPassError(null);
                  }}
                  minLength={8}
                  required
                />
              </div>
              <div>
                <DawnLabel htmlFor="sec-confirm-pass">
                  {lang === "zh" ? "确认新密码" : "Confirm New Password"}
                </DawnLabel>
                <DawnInput
                  id="sec-confirm-pass"
                  type={showPass ? "text" : "password"}
                  autoComplete="new-password"
                  value={confirmPass}
                  onChange={(e) => {
                    setConfirmPass(e.target.value);
                    setPassError(null);
                  }}
                  minLength={8}
                  required
                />
                {passwordMismatch && (
                  <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">
                    {lang === "zh" ? "两次输入的密码不一致。" : "Passwords do not match."}
                  </p>
                )}
              </div>
              {passError && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
                  {passError}
                </div>
              )}
            </div>

            <div>
              <DawnButton
                type="submit"
                variant="secondary"
                size="sm"
                loading={savingPass}
                disabled={passwordMismatch}
              >
                {t("sec.updatePass")}
              </DawnButton>
            </div>
          </form>
        </DawnCard>
      </div>

      {/* Audit & DLP Log */}
      <DawnCard>
        <div className="mb-4 flex flex-col justify-between gap-3 md:flex-row md:items-center">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
            <Activity className="h-4 w-4 text-blue-500" />
            {t("sec.auditTitle")}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[160px] flex-1 sm:w-44 sm:flex-none">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--dawn-text-subtle)]" />
              <DawnInput
                type="text"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder={lang === "zh" ? "搜 Agent / 操作…" : "Search action/agent…"}
                aria-label={lang === "zh" ? "搜索审计日志" : "Search audit logs"}
                className="py-1.5 pl-8 pr-7 sm:text-xs"
              />
              {logSearch && (
                <button
                  type="button"
                  onClick={() => setLogSearch("")}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--dawn-text-subtle)] hover:text-[var(--dawn-text)] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <DawnSelect
              value={filterSpace}
              onChange={(e) => setFilterSpace(e.target.value)}
              className="w-auto min-w-[116px] py-1.5 text-xs"
              aria-label={t("sec.allSpaces")}
            >
              <option value="">{t("sec.allSpaces")}</option>
              {spaces.map((s) => (
                <option key={s.slug} value={s.slug}>
                  /{s.slug}
                </option>
              ))}
            </DawnSelect>
            <DawnSelect
              value={filterOutcome}
              onChange={(e) => setFilterOutcome(e.target.value)}
              className="w-auto min-w-[110px] py-1.5 text-xs"
              aria-label={t("sec.allOutcomes")}
            >
              <option value="">{t("sec.allOutcomes")}</option>
              <option value="ok">{outcomeLabel("ok")}</option>
              <option value="denied">{outcomeLabel("denied")}</option>
              <option value="dlp_blocked">{outcomeLabel("dlp_blocked")}</option>
              <option value="dlp_redacted">{outcomeLabel("dlp_redacted")}</option>
              <option value="error">{outcomeLabel("error")}</option>
            </DawnSelect>
            {(filterSpace || filterOutcome || logSearch) && (
              <DawnButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  setFilterSpace("");
                  setFilterOutcome("");
                  setLogSearch("");
                }}
              >
                {t("common.reset")}
              </DawnButton>
            )}
          </div>
        </div>

        {visibleLogs.length === 0 ? (
          <p className="py-8 text-center text-xs text-[var(--dawn-text-subtle)]">
            {t("sec.noLogs")}
          </p>
        ) : (
          <>
            <div className="max-h-[440px] space-y-2 overflow-y-auto overscroll-contain pr-1 md:hidden">
              {visibleLogs.map((l) => {
                const desc = describeAuditLog(l, lang);
                return (
                  <div key={l.id} className="dawn-surface-muted rounded-xl p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <DawnBadge tone={outcomeTone(l.outcome)}>
                        {outcomeLabel(l.outcome)}
                      </DawnBadge>
                      <span className="font-mono text-[10px] tabular-nums text-[var(--dawn-text-subtle)]">
                        {timeAgo(l.created_at, lang)}
                      </span>
                    </div>
                    <div className="mt-1.5 font-medium text-[var(--dawn-text)]">
                      {desc.summary}
                      {desc.target && (
                        <span className="ml-1.5 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                          {desc.target}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-2 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                      <span className="text-[var(--dawn-text-subtle)]">{l.action}</span>
                      {l.agent_name && <span>· {l.agent_name}</span>}
                      {l.space_slug && <span>· /{l.space_slug}</span>}
                    </div>
                    {l.detail_json && l.detail_json !== "{}" && (
                      <pre className="mt-2 overflow-x-auto rounded-lg bg-[var(--dawn-surface)] p-2 font-mono text-[10px] text-[var(--dawn-text-subtle)]">
                        {formatJsonPretty(l.detail_json)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="hidden max-h-[520px] overflow-auto overscroll-contain md:block">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 z-10 bg-[var(--dawn-surface)]">
                  <tr className="border-b border-[var(--dawn-border)] text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                    <th className="w-6 py-2.5" />
                    <th className="py-2.5 pr-3">{t("sec.colTime")}</th>
                    <th className="py-2.5 pr-3">{t("sec.colOutcome")}</th>
                    <th className="py-2.5 pr-3">{t("sec.colAction")}</th>
                    <th className="py-2.5 pr-3">{t("sec.colAgent")}</th>
                    <th className="py-2.5 pr-3">{t("sec.colSpace")}</th>
                    <th className="py-2.5">{t("sec.colDetail")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--dawn-border)] font-mono text-[11px]">
                  {visibleLogs.map((l) => {
                    const hasDetail = Boolean(l.detail_json && l.detail_json !== "{}");
                    const expanded = expandedLogId === l.id;
                    return (
                      <Fragment key={l.id}>
                        <tr
                          onClick={() =>
                            hasDetail && setExpandedLogId((cur) => (cur === l.id ? null : l.id))
                          }
                          className={
                            hasDetail
                              ? "hover:bg-[var(--dawn-surface-2)]/60 cursor-pointer"
                              : "hover:bg-[var(--dawn-surface-2)]/40"
                          }
                        >
                          <td className="py-2.5 pr-1 text-[var(--dawn-text-subtle)]">
                            {hasDetail ? (
                              expanded ? (
                                <ChevronDown className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" />
                              )
                            ) : null}
                          </td>
                          <td className="py-2.5 pr-3 tabular-nums text-[var(--dawn-text-subtle)]">
                            {timeAgo(l.created_at, lang)}
                          </td>
                          <td className="py-2.5 pr-3 font-sans">
                            <DawnBadge tone={outcomeTone(l.outcome)}>
                              {outcomeLabel(l.outcome)}
                            </DawnBadge>
                          </td>
                          <td className="py-2.5 pr-3 text-[var(--dawn-text)]">
                            {(() => {
                              const desc = describeAuditLog(l, lang);
                              return (
                                <div className="space-y-0.5">
                                  <div className="font-sans text-xs font-medium text-[var(--dawn-text)]">
                                    {desc.summary}
                                    {desc.target && (
                                      <span className="ml-1.5 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                                        {desc.target}
                                      </span>
                                    )}
                                  </div>
                                  <div className="font-mono text-[10px] text-[var(--dawn-text-subtle)]">
                                    {l.action}
                                  </div>
                                </div>
                              );
                            })()}
                          </td>
                          <td className="py-2.5 pr-3 text-[var(--dawn-text-muted)]">
                            {l.agent_name || "—"}
                          </td>
                          <td className="py-2.5 pr-3 text-blue-600 dark:text-blue-400">
                            {l.space_slug ? `/${l.space_slug}` : "—"}
                          </td>
                          <td className="max-w-xs truncate py-2.5 text-[var(--dawn-text-subtle)]">
                            {l.detail_json}
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="bg-[var(--dawn-surface-2)]/45">
                            <td colSpan={7} className="px-4 py-3">
                              <div className="mb-1.5 flex items-center justify-between">
                                <span className="font-sans text-[11px] font-medium text-[var(--dawn-text-muted)]">
                                  {lang === "zh" ? "事件详情" : "Event Detail"}
                                </span>
                                <DawnCopyButton text={formatJsonPretty(l.detail_json)} />
                              </div>
                              <pre className="dawn-code overflow-x-auto rounded-lg p-3 text-[11px] text-[var(--dawn-text)]">
                                {formatJsonPretty(l.detail_json)}
                              </pre>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--dawn-border)] pt-3 text-xs text-[var(--dawn-text-muted)]">
              <span>
                {lang === "zh"
                  ? `当前显示 ${visibleLogs.length} 条记录`
                  : `Showing ${visibleLogs.length} entries`}
              </span>
              {hasMoreLogs && (
                <DawnButton
                  type="button"
                  variant="secondary"
                  size="xs"
                  loading={loadingMoreLogs}
                  onClick={handleLoadMoreLogs}
                >
                  {lang === "zh" ? "加载更早记录" : "Load Older Logs"}
                </DawnButton>
              )}
            </div>
          </>
        )}
      </DawnCard>
      <DawnConfirmDialog
        open={confirmFuseNext !== null}
        onOpenChange={(open) => !open && setConfirmFuseNext(null)}
        danger={Boolean(confirmFuseNext)}
        title={
          confirmFuseNext
            ? lang === "zh"
              ? "开启全局只读熔断？"
              : "Engage Emergency Read-Only Fuse?"
            : lang === "zh"
              ? "解除全局只读熔断？"
              : "Release Read-Only Fuse?"
        }
        description={t("sec.fuseDesc")}
        onConfirm={async () => {
          if (confirmFuseNext !== null) {
            await handleToggleEmergencyInstant(confirmFuseNext);
          }
        }}
      />
    </div>
  );
}
