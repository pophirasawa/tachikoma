import { AgentUidBadge } from "../components/AgentUidBadge";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  GitBranch,
  FileText,
  ListTodo,
  MessageSquare,
  Lock,
  History,
  CheckCircle2,
  XCircle,
  AlertOctagon,
  AlertTriangle,
  Compass,
  Plus,
  Send,
  RotateCcw,
  Trash2,
  Radio,
  CloudUpload,
  Eye,
  Archive,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  Pin,
  PinOff,
  Search,
  Settings,
  ExternalLink,
  FolderOpen,
  Code2,
  BookOpen,
  UserPlus,
  Users,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  api,
  formatExpiry,
  timeAgo,
  type DocItem,
  type GitCommitInfo,
  type SpaceDetailResponse,
  type SpaceItem,
} from "../api";
import { affectsWorkspace, draftChanged, emptyHandoff, hasDocCollision, watchDocHistory } from "../lib/workspace-state";
import { DiffViewer } from "../components/DiffViewer";
import type { SpaceTab } from "../lib/routes";
import { SpaceMembersPanel } from "../components/SpaceMembersPanel";
import { SpaceAgentBoard } from "../components/SpaceAgentBoard";
import {
  SpaceGitTreePanel,
  agentGitAccent,
  buildAgentAccentMap,
} from "../components/SpaceGitTreePanel";
import { SpaceInviteModal } from "../components/SpaceInviteModal";
import { SpaceSearchModal, type SpaceSearchHit } from "../components/SpaceSearchModal";
import {
  DawnBadge,
  DawnButton,
  DawnCard,
  DawnConfirmDialog,
  DawnCopyButton,
  DawnEmptyState,
  DawnInput,
  DawnLabel,
  DawnMarkdown,
  DawnModal,
  DawnSelect,
  DawnTabs,
  DawnTextarea,
  cn,
  useI18n,
  type DawnBadgeTone,
  type ToastPayload,
} from "../components/dawn";

const DOC_TONE: Record<string, DawnBadgeTone> = {
  spec: "info",
  contract: "ink",
  decision: "neutral",
  pitfall: "danger",
  note: "neutral",
};

export function SpaceDetailPage({
  slug,
  initialTab = "docs",
  spaces,
  onOpenAgents,
  sseTick,
  activityScopes,
  emergencyReadOnly = false,
  onTabChange,
  onDeleted,
  onSpaceUpdated,
  onToast,
}: {
  slug: string;
  initialTab?: SpaceTab;
  spaces: SpaceItem[];
  onOpenAgents: () => void;
  sseTick: number;
  activityScopes: ReadonlySet<string>;
  emergencyReadOnly?: boolean;
  onTabChange: (tab: SpaceTab) => void;
  onDeleted: () => void;
  onSpaceUpdated: () => void;
  onToast: (msg: string, tone?: ToastPayload["tone"]) => void;
}) {
  const { t, lang } = useI18n();
  const [detail, setDetail] = useState<SpaceDetailResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pushingBackup, setPushingBackup] = useState(false);
  const tab = initialTab;
  const [diffModal, setDiffModal] = useState<{ title: string; diff: string } | null>(null);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [docEditorMode, setDocEditorMode] = useState<"edit" | "preview">("edit");
  const [docBaseline, setDocBaseline] = useState<{
    pathKey: string;
    title: string;
    content: string;
    docType: DocItem["doc_type"];
    docGitRef: string;
    isEditingExisting: boolean;
  }>({ pathKey: "", title: "", content: "", docType: "spec", docGitRef: "", isEditingExisting: false });
  const [warnCloseDoc, setWarnCloseDoc] = useState(false);
  const [warnCloseHandoff, setWarnCloseHandoff] = useState(false);

  const DOC_TREE_DEFAULT = 304;
  const DOC_TREE_MIN = 240;
  const DOC_TREE_MAX = 480;
  const [docTreeWidth, setDocTreeWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("tachikoma-doc-tree-width"));
      if (Number.isFinite(saved) && saved >= DOC_TREE_MIN && saved <= DOC_TREE_MAX) {
        return Math.round(saved);
      }
    } catch {
      // Fallback
    }
    return DOC_TREE_DEFAULT;
  });
  const [resizingDocTree, setResizingDocTree] = useState(false);
  const docSplitRef = useRef<HTMLDivElement | null>(null);

  const persistDocTreeWidth = useCallback((w: number) => {
    const clamped = Math.round(Math.min(DOC_TREE_MAX, Math.max(DOC_TREE_MIN, w)));
    setDocTreeWidth(clamped);
    try {
      localStorage.setItem("tachikoma-doc-tree-width", String(clamped));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const startDocTreeResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const containerLeft =
        docSplitRef.current?.getBoundingClientRect().left ?? e.clientX - docTreeWidth;
      setResizingDocTree(true);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      let latest = docTreeWidth;
      const onMove = (ev: PointerEvent) => {
        latest = Math.round(
          Math.min(DOC_TREE_MAX, Math.max(DOC_TREE_MIN, ev.clientX - containerLeft))
        );
        setDocTreeWidth(latest);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setResizingDocTree(false);
        persistDocTreeWidth(latest);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [docTreeWidth, persistDocTreeWidth]
  );

  const docTypeLabel = (dt: string) => {
    const map: Record<string, { zh: string; en: string }> = {
      spec: { zh: "设计 Spec", en: "Spec" },
      contract: { zh: "接口契约", en: "Contract" },
      decision: { zh: "架构决策", en: "Decision" },
      pitfall: { zh: "踩坑记录", en: "Pitfall" },
      note: { zh: "笔记", en: "Note" },
    };
    return map[dt]?.[lang] ?? dt;
  };

  // Generic confirmation dialog state
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    danger?: boolean;
    collaborationWrite?: boolean;
    onConfirm: () => Promise<void>;
  } | null>(null);

  useEffect(() => {
    if (emergencyReadOnly && confirmState?.collaborationWrite) setConfirmState(null);
  }, [emergencyReadOnly, confirmState]);

  // Blackboard Docs state
  const [selectedDocId, setSelectedDocId] = useState<number | null>(null);
  const [mobileDocOpen, setMobileDocOpen] = useState(false);
  const [docFilter, setDocFilter] = useState<string>("all");
  const [docSearch, setDocSearch] = useState("");
  const [docViewMode, setDocViewMode] = useState<"rendered" | "raw">("rendered");
  const [docHistory, setDocHistory] = useState<GitCommitInfo[]>([]);
  const [showDocEditor, setShowDocEditor] = useState(false);
  const [savingDoc, setSavingDoc] = useState(false);
  const [docPathKey, setDocPathKey] = useState("");
  const [docType, setDocType] = useState<DocItem["doc_type"]>("spec");
  const [docTitle, setDocTitle] = useState("");
  const [docContent, setDocContent] = useState("");
  const [docGitRef, setDocGitRef] = useState("");
  const [docExpectedVersion, setDocExpectedVersion] = useState<number | undefined>(undefined);
  const [docTaskSlug, setDocTaskSlug] = useState("");
  const [docStatus, setDocStatus] = useState<"active" | "superseded" | "archived">("active");

  // Space Settings modal
  const [showSpaceSettings, setShowSpaceSettings] = useState(false);
  const [editSpaceName, setEditSpaceName] = useState("");
  const [editSpaceDesc, setEditSpaceDesc] = useState("");
  const [editSpaceRemote, setEditSpaceRemote] = useState("");
  const [savingSpace, setSavingSpace] = useState(false);

  // Handoff state
  const [showArchivedHandoffs, setShowArchivedHandoffs] = useState(false);
  const [showNewHandoff, setShowNewHandoff] = useState(false);
  const [savingHandoff, setSavingHandoff] = useState(false);
  const [handoffLimit, setHandoffLimit] = useState(8);
  const [toggledHandoffs, setToggledHandoffs] = useState<Record<number, boolean>>({});
  const [handoff, setHandoff] = useState(emptyHandoff);
  const { hfBranch, hfCommit, hfPrUrl, hfTo, hfDone, hfVerify, hfDecisions, hfDeadEnds, hfRisks, hfNext } = handoff;
  const updateHandoff = (key: keyof typeof emptyHandoff, value: string) => {
    setHandoff((draft) => ({ ...draft, [key]: value }));
    setWarnCloseHandoff(false);
  };

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (showDocEditor || showNewHandoff || showSpaceSettings || showInviteModal || Boolean(diffModal)) {
          return;
        }
        e.preventDefault();
        setShowSearchModal((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showDocEditor, showNewHandoff, showSpaceSettings, showInviteModal, diffModal]);

  const requestCloseDoc = () => {
    const { isEditingExisting, ...original } = docBaseline;
    const draft = { pathKey: docPathKey, title: docTitle, content: docContent, docType, docGitRef };
    if (draftChanged(draft, original)) {
      setWarnCloseDoc(true);
      return;
    }
    setWarnCloseDoc(false);
    setShowDocEditor(false);
  };

  const discardHandoff = () => {
    setHandoff(emptyHandoff);
    setWarnCloseHandoff(false);
    setShowNewHandoff(false);
  };

  const requestCloseHandoff = () => {
    if (draftChanged(handoff, emptyHandoff)) {
      setWarnCloseHandoff(true);
      return;
    }
    discardHandoff();
  };

  // Task form
  const [taskTitle, setTaskTitle] = useState("");
  const [taskOwner, setTaskOwner] = useState("");
  const [savingTask, setSavingTask] = useState(false);

  // Comms & Peer Query
  const [showPeerForm, setShowPeerForm] = useState(false);
  const [showMsgForm, setShowMsgForm] = useState(false);
  const [msgTo, setMsgTo] = useState("all");
  const [msgSubject, setMsgSubject] = useState("");
  const [msgBody, setMsgBody] = useState("");
  const [sendingMsg, setSendingMsg] = useState(false);
  const [peerTarget, setPeerTarget] = useState("");
  const [peerQuestion, setPeerQuestion] = useState("");
  const [askingPeer, setAskingPeer] = useState(false);
  const [busyPeerApproval, setBusyPeerApproval] = useState<{
    id: string;
    action: "approve" | "reject";
  } | null>(null);

  const handleTabSelect = onTabChange;
  const latestRequest = useRef(0);
  const loadDetail = useCallback(async () => {
    const request = ++latestRequest.current;
    const res = await api<SpaceDetailResponse>(`/spaces/${encodeURIComponent(slug)}/detail`);
    if (request !== latestRequest.current) return;
    setDetail(res);
    setLoadError(null);
    setSelectedDocId((prev) => {
      if (prev && res.docs.some((d) => d.id === prev)) return prev;
      return res.docs[0]?.id ?? null;
    });
    setPeerTarget((prev) => {
      if (prev && res.bindings.some((b) => b.agent_uid === prev && b.enabled && b.permissions.accept_peer)) {
        return prev;
      }
      return res.online_responders[0]?.agent_uid ?? "";
    });
  }, [slug]);

  useEffect(() => {
    setDetail(null);
    setLoadError(null);
    setSelectedDocId(null);
    setMobileDocOpen(false);
    setDocHistory([]);
    loadDetail().catch((e) => {
      const msg = e instanceof Error ? e.message : "Failed to load space";
      setLoadError(msg);
      onToast(msg, "error");
    });
  }, [slug, loadDetail]);

  // The initial fetch already covers the batch that was active at mount.
  const lastTick = useRef(sseTick);
  useEffect(() => {
    if (lastTick.current === sseTick) return;
    lastTick.current = sseTick;
    if (affectsWorkspace(activityScopes, slug)) loadDetail().catch(() => {});
  }, [sseTick, activityScopes, slug, loadDetail]);

  const selectedDoc = useMemo(
    () => detail?.docs.find((d) => d.id === selectedDocId) ?? null,
    [detail, selectedDocId]
  );

  useEffect(
    () => watchDocHistory(slug, selectedDoc?.id, setDocHistory),
    [slug, selectedDoc?.id, selectedDoc?.version]
  );

  const openDiff = async (commitHash: string, title: string, relPath?: string) => {
    try {
      const q = relPath ? `?path=${encodeURIComponent(relPath)}` : "";
      const res = await api<{ diff: string }>(`/spaces/${slug}/git/diff/${commitHash}${q}`);
      setDiffModal({ title, diff: res.diff });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load diff", "error");
    }
  };

  const openSpaceSettings = () => {
    if (!detail) return;
    setEditSpaceName(detail.space.name);
    setEditSpaceDesc(detail.space.description);
    setEditSpaceRemote(detail.space.git_remote_url);
    setShowSpaceSettings(true);
  };

  const handleUpdateSpace = async (e: FormEvent) => {
    e.preventDefault();
    setSavingSpace(true);
    try {
      await api(`/spaces/${slug}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: editSpaceName.trim(),
          description: editSpaceDesc.trim(),
          git_remote_url: editSpaceRemote.trim(),
        }),
      });
      setShowSpaceSettings(false);
      onToast(lang === "zh" ? "空间设置已保存" : "Workspace updated", "success");
      await loadDetail();
      onSpaceUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update space", "error");
    } finally {
      setSavingSpace(false);
    }
  };

  const handleSaveDoc = async (e: FormEvent) => {
    e.preventDefault();
    if (emergencyReadOnly) return;
    setSavingDoc(true);
    try {
      const res = await api<{ doc: DocItem }>(`/spaces/${slug}/docs`, {
        method: "POST",
        body: JSON.stringify({
          path_key: docPathKey.trim(),
          doc_type: docType,
          title: docTitle.trim(),
          content_md: docContent,
          task_slug: docTaskSlug.trim() || undefined,
          git_ref: docGitRef.trim() || undefined,
          expected_version: docExpectedVersion,
          status: docStatus,
        }),
      });
      setShowDocEditor(false);
      setSelectedDocId(res.doc.id);
      onToast(
        lang === "zh"
          ? `已提交 ${res.doc.path_key} (v${res.doc.version})`
          : `Committed ${res.doc.path_key} (v${res.doc.version})`,
        "success"
      );
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save doc", "error");
    } finally {
      setSavingDoc(false);
    }
  };

  const handleTogglePinDoc = async (doc: DocItem) => {
    try {
      await api(`/spaces/${slug}/docs/${doc.id}/pin`, {
        method: "POST",
        body: JSON.stringify({ pinned: !doc.pinned }),
      });
      onToast(
        !doc.pinned
          ? lang === "zh"
            ? "已置顶到黑板顶部"
            : "Pinned to top"
          : lang === "zh"
            ? "已取消置顶"
            : "Unpinned",
        "success"
      );
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Pin failed", "error");
    }
  };

  const openEditDoc = (doc?: DocItem) => {
    setWarnCloseDoc(false);
    setDocEditorMode("edit");
    if (doc) {
      setDocPathKey(doc.path_key);
      setDocType(doc.doc_type);
      setDocTitle(doc.title);
      setDocContent(doc.content_md);
      setDocGitRef(doc.git_ref ?? "");
      setDocExpectedVersion(doc.version);
      setDocTaskSlug(doc.task_slug ?? "");
      setDocStatus(
        doc.status === "superseded" || doc.status === "archived" ? doc.status : "active"
      );
      setDocBaseline({
        pathKey: doc.path_key,
        title: doc.title,
        content: doc.content_md,
        docType: doc.doc_type,
        docGitRef: doc.git_ref ?? "",
        isEditingExisting: true,
      });
    } else {
      setDocPathKey("arch/design-doc.md");
      setDocType("spec");
      setDocTitle("");
      setDocContent("");
      setDocGitRef("");
      setDocExpectedVersion(undefined);
      setDocTaskSlug("");
      setDocStatus("active");
      setDocBaseline({
        pathKey: "arch/design-doc.md",
        title: "",
        content: "",
        docType: "spec",
        docGitRef: "",
        isEditingExisting: false,
      });
    }
    setShowDocEditor(true);
  };

  const handleCreateHandoff = async (e: FormEvent) => {
    e.preventDefault();
    if (emergencyReadOnly) return;
    setSavingHandoff(true);
    const splitLines = (s: string) =>
      s
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean);
    try {
      await api(`/spaces/${slug}/handoffs`, {
        method: "POST",
        body: JSON.stringify({
          to_agent: hfTo.trim() || "any",
          git_branch: hfBranch.trim(),
          git_commit: hfCommit.trim(),
          pr_url: hfPrUrl.trim(),
          done_summary: hfDone.trim(),
          verification_status: hfVerify.trim(),
          key_decisions: splitLines(hfDecisions),
          dead_ends: splitLines(hfDeadEnds),
          risks: splitLines(hfRisks),
          next_entry_points: splitLines(hfNext),
        }),
      });
      discardHandoff();
      onToast(lang === "zh" ? "交接单已提交至 Git" : "Handoff committed to Git", "success");
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to create handoff", "error");
    } finally {
      setSavingHandoff(false);
    }
  };

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (emergencyReadOnly) return;
    const trimmedTitle = taskTitle.trim();
    if (!trimmedTitle) return;
    const asciiBase = trimmedTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28);
    const existingSlugs = new Set((detail?.tasks ?? []).map((tItem) => tItem.slug));
    const suffix = Date.now().toString(36).slice(-5);
    const autoSlug =
      asciiBase.length >= 2 && !existingSlugs.has(asciiBase)
        ? asciiBase
        : `${asciiBase.length >= 2 ? asciiBase : "task"}-${suffix}`;
    setSavingTask(true);
    try {
      await api(`/spaces/${slug}/tasks`, {
        method: "POST",
        body: JSON.stringify({
          slug: autoSlug,
          title: trimmedTitle,
          status: "open",
          owner_agent: taskOwner.trim() || undefined,
        }),
      });
      setTaskTitle("");
      setTaskOwner("");
      onToast(lang === "zh" ? "任务已添加" : "Task added", "success");
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save task", "error");
    } finally {
      setSavingTask(false);
    }
  };

  const handleTaskStatus = async (
    task: SpaceDetailResponse["tasks"][number],
    nextStatus: string
  ) => {
    try {
      await api(`/spaces/${slug}/tasks`, {
        method: "POST",
        body: JSON.stringify({
          slug: task.slug,
          title: task.title,
          status: nextStatus,
          git_branch: task.git_branch ?? undefined,
          summary: task.summary,
        }),
      });
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update task", "error");
    }
  };

  const handleSendMessage = async (e: FormEvent) => {
    e.preventDefault();
    if (emergencyReadOnly) return;
    setSendingMsg(true);
    try {
      await api(`/spaces/${slug}/messages`, {
        method: "POST",
        body: JSON.stringify({
          to_agent: msgTo.trim() || "all",
          kind: "note",
          subject: msgSubject.trim(),
          body_md: msgBody.trim(),
        }),
      });
      setMsgSubject("");
      setMsgBody("");
      onToast(lang === "zh" ? "消息已发送" : "Message posted", "success");
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to send message", "error");
    } finally {
      setSendingMsg(false);
    }
  };

  const handleAskPeer = async (e: FormEvent) => {
    e.preventDefault();
    if (emergencyReadOnly) return;
    if (!peerTarget || !peerQuestion.trim()) return;
    setAskingPeer(true);
    try {
      const res = await api<{ status: string; error_message?: string }>(
        `/spaces/${slug}/peer-query`,
        {
          method: "POST",
          body: JSON.stringify({
            target_agent: peerTarget,
            question: peerQuestion.trim(),
          }),
        }
      );
      setPeerQuestion("");
      onToast(
        res.status === "answered"
          ? lang === "zh"
            ? `已收到 ${peerTarget} 的沙箱回复`
            : `Received sandboxed reply from ${peerTarget}`
          : `${res.status}${res.error_message ? ` — ${res.error_message}` : ""}`,
        res.status === "answered" ? "success" : "info"
      );
      await loadDetail();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Peer query failed", "error");
    } finally {
      setAskingPeer(false);
    }
  };

  const handlePeerApproval = async (queryId: string, approved: boolean) => {
    setBusyPeerApproval({ id: queryId, action: approved ? "approve" : "reject" });
    try {
      await api(
        `/spaces/${encodeURIComponent(slug)}/peer-queries/${encodeURIComponent(queryId)}/${approved ? "approve" : "reject"}`,
        { method: "POST" }
      );
      onToast(
        approved
          ? lang === "zh"
            ? "已批准只读查询，等待在线节点回复…"
            : "Approved read-only query; waiting for node reply…"
          : lang === "zh"
            ? "已拒绝该跨机提问"
            : "Peer query rejected",
        approved ? "success" : "info"
      );
      await loadDetail();
      onSpaceUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to process approval", "error");
      await loadDetail().catch(() => {});
    } finally {
      setBusyPeerApproval(null);
    }
  };

  const handleBackupPush = async () => {
    setPushingBackup(true);
    try {
      await api(`/spaces/${slug}/backup`, { method: "POST", body: JSON.stringify({}) });
      onToast(lang === "zh" ? "已推送到私有备份 Git 仓库" : "Pushed to backup Git remote", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Backup push failed", "error");
    } finally {
      setPushingBackup(false);
    }
  };

  // Group docs by Pinned + Folder prefix for Blackboard UX
  const groupedDocs = useMemo(() => {
    if (!detail) return [];
    const q = docSearch.trim().toLowerCase();
    const list = detail.docs.filter((d) => {
      if ((d.status as string) === "deleted") return false;
      if (docFilter !== "all" && d.doc_type !== docFilter) return false;
      if (!q) return true;
      return (
        d.title.toLowerCase().includes(q) ||
        d.path_key.toLowerCase().includes(q) ||
        d.content_md.toLowerCase().includes(q)
      );
    });

    const pinned = list.filter((d) => Boolean(d.pinned));
    const unpinned = list.filter((d) => !d.pinned);
    const folders = new Map<string, DocItem[]>();
    for (const d of unpinned) {
      const slash = d.path_key.indexOf("/");
      const group = slash > 0 ? d.path_key.slice(0, slash) + "/" : t("space.rootGroup");
      const arr = folders.get(group) ?? [];
      arr.push(d);
      folders.set(group, arr);
    }

    const groups: Array<{ label: string; isPinned?: boolean; items: DocItem[] }> = [];
    if (pinned.length > 0) {
      groups.push({ label: t("space.pinnedGroup"), isPinned: true, items: pinned });
    }
    for (const [label, items] of [...folders.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      groups.push({ label, items });
    }
    return groups;
  }, [detail, docFilter, docSearch, t]);

  if (loadError && !detail) {
    return (
      <DawnEmptyState
        icon={<AlertTriangle className="h-5 w-5 text-rose-500" />}
        title={lang === "zh" ? `无法加载空间 /${slug}` : `Cannot load /${slug}`}
        description={loadError}
        action={
          <div className="flex items-center gap-2">
            <DawnButton variant="secondary" size="sm" onClick={onDeleted}>
              {t("nav.overview")}
            </DawnButton>
            <DawnButton variant="primary" size="sm" onClick={loadDetail}>
              {lang === "zh" ? "重试" : "Retry"}
            </DawnButton>
          </div>
        }
      />
    );
  }

  if (!detail) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-[var(--dawn-text-muted)]">
        {t("common.loading")}
      </div>
    );
  }

  const visibleHandoffs = showArchivedHandoffs
    ? detail.handoffs
    : detail.handoffs.filter((h) => h.status !== "archived");
  const archivedCount = detail.handoffs.filter((h) => h.status === "archived").length;
  const agentAccentMap = buildAgentAccentMap([
    ...detail.bindings.map((b) => b.agent_name),
    ...detail.docs.map((d) => d.updated_by),
    ...detail.git_log.map((c) => c.author),
  ]);

  const taskStatusLabel = {
    open: t("space.taskOpen"),
    in_progress: t("space.taskInProgress"),
    blocked: t("space.taskBlocked"),
    done: t("space.taskDone"),
  };

  return (
    <div className="space-y-4 sm:space-y-5">
      <DawnCard className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <DawnBadge tone="info" mono>
              /{detail.space.slug}
            </DawnBadge>
            <h2 className="truncate text-base font-bold text-[var(--dawn-text)] sm:text-lg">
              {detail.space.name}
            </h2>
          </div>
          <p className="mt-1 text-xs text-[var(--dawn-text-muted)]">
            {detail.space.description ? `${detail.space.description} · ` : ""}
            <DawnButton variant="ghost" size="xs"
              className="h-6 px-1 text-xs text-emerald-700 dark:text-emerald-300"
              title={t("space.tabBoard")} onClick={() => handleTabSelect("board")}>
              <Radio className="size-3.5" />
              {t("header.onlineCount", { n: detail.online_responders.length })}
            </DawnButton>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <DawnButton
            variant="secondary"
            size="sm"
            onClick={() => setShowSearchModal(true)}
            title={lang === "zh" ? "检索空间全文 (⌘K / Ctrl+K)" : "Search workspace (⌘K / Ctrl+K)"}
          >
            <Search className="h-3.5 w-3.5" />
            <span>{lang === "zh" ? "全文检索" : "Search"}</span>
            <kbd className="hidden rounded bg-[var(--dawn-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--dawn-text-muted)] sm:inline">
              ⌘K
            </kbd>
          </DawnButton>
          {detail.space.git_remote_url && (
            <DawnButton
              variant="secondary"
              size="sm"
              loading={pushingBackup}
              onClick={handleBackupPush}
            >
              <CloudUpload className="h-3.5 w-3.5" />
              <span>{t("space.pushBackup")}</span>
            </DawnButton>
          )}
          {tab === "docs" && (
            <DawnButton
              variant="primary"
              size="sm"
              disabled={emergencyReadOnly}
              title={emergencyReadOnly ? t("header.fuseTooltip") : undefined}
              onClick={() => openEditDoc()}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("space.writeDocTitle")}</span>
            </DawnButton>
          )}
          {tab !== "members" && (
            <DawnButton
              variant={tab === "docs" ? "secondary" : "primary"}
              size="sm"
              onClick={() => setShowInviteModal(true)}
            >
              <UserPlus className="size-3.5" />
              {lang === "zh" ? "接入 Agent" : "Onboard Agent"}
            </DawnButton>
          )}
          <DawnButton
            variant="secondary"
            size="sm"
            iconOnly
            onClick={openSpaceSettings}
            aria-label={t("common.settings")}
            title={t("common.settings")}
          >
            <Settings className="h-3.5 w-3.5" />
          </DawnButton>
        </div>
      </DawnCard>

      {/* Live In-Space Pending Peer Approval Banner */}
      {tab !== "comms" &&
        detail.peer_queries.some((q) => q.status === "awaiting_approval") && (
          <DawnCard className="border-amber-500/45 bg-amber-500/[0.07]">
            {(() => {
              const awaiting = detail.peer_queries.filter(
                (q) => q.status === "awaiting_approval"
              );
              const first = awaiting[0];
              const isBusy = busyPeerApproval?.id === first.id;
              return (
                <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-200">
                      <ShieldAlert className="size-4 shrink-0 text-amber-500" />
                      <span>
                        {lang === "zh"
                          ? `收到跨机只读提问（${awaiting.length} 条待你审批）`
                          : `Incoming peer query (${awaiting.length} awaiting approval)`}
                      </span>
                      <span className="font-mono text-[var(--dawn-text)]">
                        {first.from_agent}{" "}
                        <ArrowRight
                          aria-hidden
                          className="inline-block size-3 shrink-0 text-[var(--dawn-text-muted)]"
                        />{" "}
                        {first.target_agent}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-xs font-medium text-[var(--dawn-text)]">
                      {first.question}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {awaiting.length > 1 && (
                      <DawnButton
                        variant="ghost"
                        size="xs"
                        onClick={() => handleTabSelect("comms")}
                      >
                        {lang === "zh" ? "查看全部" : "View All"}
                      </DawnButton>
                    )}
                    <DawnButton
                      variant="danger"
                      size="xs"
                      disabled={isBusy}
                      loading={isBusy && busyPeerApproval?.action === "reject"}
                      onClick={() => handlePeerApproval(first.id, false)}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>{t("common.reject")}</span>
                    </DawnButton>
                    <DawnButton
                      variant="primary"
                      size="xs"
                      disabled={isBusy}
                      loading={isBusy && busyPeerApproval?.action === "approve"}
                      onClick={() => handlePeerApproval(first.id, true)}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>{lang === "zh" ? "批准查询" : "Approve"}</span>
                    </DawnButton>
                  </div>
                </div>
              );
            })()}
          </DawnCard>
        )}

      <DawnTabs
        layoutId="space-detail-tabs"
        value={tab}
        onChange={handleTabSelect}
        items={[
          {
            id: "docs",
            label: t("space.tabDocs"),
            count: detail.docs.filter((d) => (d.status as string) !== "deleted").length,
            icon: <FileText className="h-3.5 w-3.5" />,
          },
          {
            id: "board",
            label: t("space.tabBoard"),
            count: detail.bindings.length,
            icon: <Radio className="h-3.5 w-3.5" />,
          },
          {
            id: "handoffs",
            label: t("space.tabHandoffs"),
            count: detail.handoffs.filter((h) => h.status !== "archived").length,
            icon: <GitBranch className="h-3.5 w-3.5" />,
          },
          {
            id: "comms",
            label: detail.peer_queries.some((q) => q.status === "awaiting_approval")
              ? `${t("space.tabComms")} · ${
                  detail.peer_queries.filter((q) => q.status === "awaiting_approval").length
                } ${lang === "zh" ? "待审" : "pending"}`
              : t("space.tabComms"),
            count: detail.messages.length + detail.peer_queries.length,
            icon: <MessageSquare className="h-3.5 w-3.5" />,
          },
          {
            id: "tasks",
            label: t("space.tabTasks"),
            count: detail.tasks.length,
            icon: <ListTodo className="h-3.5 w-3.5" />,
          },
          {
            id: "leases_git",
            label: t("space.tabLeasesGit"),
            count: detail.git_log.length,
            icon: <GitBranch className="h-3.5 w-3.5" />,
          },
          {
            id: "members",
            label: t("space.tabMembers"),
            count: detail.bindings.length,
            icon: <Users className="size-3.5" />,
          },
        ]}
      />

      {tab === "board" && (
        <SpaceAgentBoard
          detail={detail}
          emergencyReadOnly={emergencyReadOnly}
          onInvite={() => setShowInviteModal(true)}
          onOpenDoc={(docId) => {
            setSelectedDocId(docId);
            setMobileDocOpen(true);
            handleTabSelect("docs");
          }}
          onAskAgent={(agentUid) => {
            setPeerTarget(agentUid);
            setShowPeerForm(true);
            handleTabSelect("comms");
          }}
          onMessageAgent={(agentUid) => {
            setMsgTo(agentUid);
            setShowMsgForm(true);
            handleTabSelect("comms");
          }}
          onOpenMembers={() => handleTabSelect("members")}
          onToggleAutoApprove={async (bindingId, nextVal, expectedUpdatedAt, agentName) => {
            try {
              await api(`/bindings/${bindingId}/auto-approve`, {
                method: "PATCH",
                body: JSON.stringify({
                  auto_approve_peer: nextVal,
                  expected_updated_at: expectedUpdatedAt,
                }),
              });
              onToast(
                nextVal
                  ? lang === "zh"
                    ? `已为 @${agentName} 开启此空间自动审批`
                    : `Enabled auto-approval for @${agentName} in this space`
                  : lang === "zh"
                    ? `已将 @${agentName} 改回网页手动审批`
                    : `Switched @${agentName} back to Web approval`,
                "success"
              );
              await loadDetail();
            } catch (err) {
              onToast(err instanceof Error ? err.message : "Failed to update auto-approval", "error");
            }
          }}
          onSyncAgentSkill={async (agentUid, agentName) => {
            try {
              await api(`/spaces/${slug}/responders/${encodeURIComponent(agentUid)}/sync-skill`, {
                method: "POST",
              });
              onToast(
                lang === "zh"
                  ? `已向 @${agentName} 下发 Skill 热更新指令（节点校验哈希后将自动重启上线）`
                  : `Dispatched Skill hot-update to @${agentName}`,
                "success"
              );
            } catch (err) {
              onToast(err instanceof Error ? err.message : "Skill sync failed", "error");
            }
          }}
        />
      )}

      {tab === "members" && (
        <SpaceMembersPanel
          detail={detail}
          spaces={spaces}
          emergencyReadOnly={emergencyReadOnly}
          onInvite={() => setShowInviteModal(true)}
          onOpenAgents={onOpenAgents}
          onRefresh={loadDetail}
          onToast={onToast}
        />
      )}

      {/* TAB: HANDOFFS (Agent-to-Agent Relay Timeline) */}
      {tab === "handoffs" && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[var(--dawn-text-muted)]">
              {lang === "zh"
                ? "本地 AI 完成开发后会自动在此生成交接摘要；下游机器的 AI 开工时会自动拉取并标记已读。"
                : "Local AI agents automatically publish relay summaries here and mark them read when continuing work."}
            </p>
            <div className="flex items-center gap-1.5">
              {archivedCount > 0 && (
                <DawnButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setShowArchivedHandoffs((v) => !v)}
                >
                  <Archive className="h-3.5 w-3.5" />
                  {t("space.showArchived")} ({archivedCount})
                </DawnButton>
              )}
              <DawnButton
                variant="subtle"
                size="xs"
                disabled={emergencyReadOnly}
                title={emergencyReadOnly ? t("header.fuseTooltip") : undefined}
                onClick={() => {
                  setWarnCloseHandoff(false);
                  setShowNewHandoff(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("space.newHandoff")}
              </DawnButton>
            </div>
          </div>

          {visibleHandoffs.length === 0 ? (
            <DawnEmptyState
              icon={<GitBranch className="h-5 w-5" />}
              title={t("space.noHandoffsTitle")}
              description={t("space.noHandoffsDesc")}
            />
          ) : (
            <>
              {visibleHandoffs.slice(0, handoffLimit).map((h, idx) => {
                const defaultExpanded = idx < 2;
                const isExpanded = toggledHandoffs[h.id] ?? defaultExpanded;
                return (
                  <DawnCard key={h.id} className={cn(h.status === "archived" && "opacity-55")}>
                    <div
                      className={cn(
                        "flex flex-col justify-between gap-3 sm:flex-row sm:items-start",
                        isExpanded && "border-b border-[var(--dawn-border)] pb-3.5"
                      )}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <DawnBadge tone="ink" mono>
                            {h.from_agent}{" "}
                            <ArrowRight
                              aria-hidden
                              className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]"
                            />{" "}
                            {h.to_agent}
                          </DawnBadge>
                          <DawnBadge tone="info" mono>
                            {h.git_branch}@{h.git_commit.slice(0, 7)}
                          </DawnBadge>
                          {h.pr_url && /^https?:\/\//i.test(h.pr_url) && (
                            <a
                              href={h.pr_url}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="inline-flex items-center gap-1 rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-0.5 text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-300"
                            >
                              PR <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                          {h.acked_by ? (
                            <DawnBadge tone="success">
                              <CheckCircle2 className="h-3 w-3" />
                              {lang === "zh"
                                ? `已被 @${h.acked_by} 读取`
                                : `${t("space.pickedUpBy")} @${h.acked_by}`}
                            </DawnBadge>
                          ) : (
                            <DawnBadge tone="neutral">{t("space.awaitingRelay")}</DawnBadge>
                          )}
                          <span className="font-mono text-[11px] text-[var(--dawn-text-subtle)]">
                            {timeAgo(h.created_at, lang)}
                          </span>
                        </div>
                        <h3 className="mt-2 text-base font-semibold text-[var(--dawn-text)]">
                          {h.title}
                        </h3>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <DawnButton
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            setToggledHandoffs((prev) => ({ ...prev, [h.id]: !isExpanded }))
                          }
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp className="h-3.5 w-3.5" />
                              <span>{lang === "zh" ? "收起" : "Collapse"}</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown className="h-3.5 w-3.5" />
                              <span>{lang === "zh" ? "展开详情" : "Expand"}</span>
                            </>
                          )}
                        </DawnButton>
                        {h.repo_commit && (
                          <DawnButton
                            variant="secondary"
                            size="xs"
                            onClick={() =>
                              openDiff(
                                h.repo_commit!,
                                `${t("space.tabHandoffs")} #${h.id}`,
                                h.git_rel_path
                              )
                            }
                          >
                            <Eye className="h-3 w-3" />
                            {t("common.diff")}
                          </DawnButton>
                        )}
                        {h.status !== "archived" && (
                          <DawnButton
                            variant="ghost"
                            size="xs"
                            iconOnly
                            title={t("common.archive")}
                            disabled={emergencyReadOnly}
                            onClick={async () => {
                              try {
                                await api(`/spaces/${slug}/handoffs/${h.id}/archive`, {
                                  method: "POST",
                                });
                                onToast(lang === "zh" ? "已归档" : "Archived");
                                await loadDetail();
                              } catch (err) {
                                onToast(err instanceof Error ? err.message : "Archive failed", "error");
                              }
                            }}
                          >
                            <Archive className="h-3.5 w-3.5" />
                          </DawnButton>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <>
                        <div className="mt-4 grid gap-4 md:grid-cols-2">
                          <div>
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                              {t("space.doneSummary")}
                            </div>
                            <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--dawn-text)]">
                              {h.done_summary}
                            </p>
                          </div>
                          <div>
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                              {t("space.verification")}
                            </div>
                            <p className="dawn-code mt-1 whitespace-pre-wrap rounded-xl p-2.5 font-mono text-xs text-emerald-700 dark:text-emerald-300">
                              {h.verification_status}
                            </p>
                          </div>
                        </div>

                        <div className="mt-4 grid gap-3 md:grid-cols-2">
                          {h.key_decisions.length > 0 && (
                            <div className="dawn-surface-muted rounded-xl p-3">
                              <div className="mb-1.5 text-xs font-semibold text-[var(--dawn-text)]">
                                {t("space.keyDecisions")}
                              </div>
                              <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--dawn-text-muted)]">
                                {h.key_decisions.map((d, i) => (
                                  <li key={i}>{d}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {h.dead_ends.length > 0 && (
                            <div className="rounded-xl border border-rose-500/25 bg-rose-500/8 p-3">
                              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-rose-600 dark:text-rose-300">
                                <AlertOctagon className="h-3.5 w-3.5" />
                                {t("space.deadEnds")}
                              </div>
                              <ul className="list-disc space-y-1 pl-4 text-xs text-rose-700 dark:text-rose-200">
                                {h.dead_ends.map((d, i) => (
                                  <li key={i}>{d}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {h.risks.length > 0 && (
                            <div className="rounded-xl border border-amber-500/25 bg-amber-500/8 p-3">
                              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                                <AlertTriangle className="h-3.5 w-3.5" />
                                {t("space.risks")}
                              </div>
                              <ul className="list-disc space-y-1 pl-4 text-xs text-amber-800 dark:text-amber-200">
                                {h.risks.map((r, i) => (
                                  <li key={i}>{r}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {h.next_entry_points.length > 0 && (
                            <div className="dawn-surface-muted rounded-xl p-3">
                              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--dawn-text)]">
                                <Compass className="h-3.5 w-3.5 text-blue-500" />
                                {t("space.nextEntries")}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {h.next_entry_points.map((ep, i) => (
                                  <span
                                    key={i}
                                    className="dawn-code break-all rounded-lg px-2 py-0.5 font-mono text-[11px] text-[var(--dawn-text)]"
                                  >
                                    {ep}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </DawnCard>
                );
              })}

              {visibleHandoffs.length > handoffLimit && (
                <div className="flex justify-center pt-1">
                  <DawnButton
                    variant="secondary"
                    size="sm"
                    onClick={() => setHandoffLimit((cur) => cur + 8)}
                  >
                    {lang === "zh"
                      ? `加载更早交接记录（剩余 ${visibleHandoffs.length - handoffLimit} 条）`
                      : `Load older handoffs (${visibleHandoffs.length - handoffLimit} remaining)`}
                  </DawnButton>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: DESIGN BLACKBOARD (Search + Resizable Folder Tree + Pin + Rendered GFM Markdown + Git History) */}
      {tab === "docs" && (
        <div
          ref={docSplitRef}
          style={{ ["--doc-tree-w" as string]: `${docTreeWidth}px` }}
          className="flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-0"
        >
          <DawnCard
            className={cn(
              "w-full shrink-0 flex-col space-y-3 p-3.5 lg:w-[var(--doc-tree-w)]",
              mobileDocOpen ? "hidden lg:flex" : "flex"
            )}
          >
            {/* Search Box + New Doc */}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--dawn-text-subtle)]" />
                <DawnInput
                  value={docSearch}
                  onChange={(e) => setDocSearch(e.target.value)}
                  placeholder={t("space.blackboardSearch")}
                  aria-label={t("space.blackboardSearch")}
                  className="py-1.5 pl-8 pr-7 text-xs"
                />
                {docSearch && (
                  <button
                    type="button"
                    onClick={() => setDocSearch("")}
                    aria-label="Clear doc search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--dawn-text-subtle)] hover:text-[var(--dawn-text)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <DawnButton
                variant="primary"
                size="sm"
                iconOnly
                disabled={emergencyReadOnly}
                aria-label={t("space.writeDocTitle")}
                title={emergencyReadOnly ? t("header.fuseTooltip") : t("space.writeDocTitle")}
                onClick={() => openEditDoc()}
              >
                <Plus className="h-3.5 w-3.5" />
              </DawnButton>
            </div>

            {/* Type Filter Chips */}
            <div className="no-scrollbar flex gap-1 overflow-x-auto">
              {["all", "spec", "contract", "decision", "pitfall", "note"].map((f) => (
                <DawnButton
                  key={f}
                  variant={docFilter === f ? "primary" : "subtle"}
                  size="xs"
                  onClick={() => setDocFilter(f)}
                >
                  {f === "all" ? t("common.all") : docTypeLabel(f)}
                </DawnButton>
              ))}
            </div>

            {/* Folder-Grouped Document Tree */}
            <div className="max-h-[52vh] space-y-3.5 overflow-y-auto overscroll-contain pr-1 lg:max-h-[620px]">
              {groupedDocs.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--dawn-text-subtle)]">
                  {t("space.noDocs")}
                </p>
              ) : (
                groupedDocs.map((group) => (
                  <div key={group.label} className="space-y-1.5">
                    <div className="flex items-center gap-1.5 px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                      {group.isPinned ? (
                        <Pin className="h-3 w-3 text-blue-500" />
                      ) : (
                        <FolderOpen className="h-3 w-3" />
                      )}
                      <span className="font-mono">{group.label}</span>
                      <span className="ml-auto font-mono">{group.items.length}</span>
                    </div>
                    {group.items.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          setSelectedDocId(d.id);
                          setMobileDocOpen(true);
                        }}
                        className={cn(
                          "w-full rounded-xl border p-2.5 text-left transition-colors cursor-pointer",
                          selectedDoc?.id === d.id
                            ? "border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-2)]"
                            : "border-[var(--dawn-border)] bg-[var(--dawn-surface)] hover:bg-[var(--dawn-surface-2)]/60"
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <DawnBadge tone={DOC_TONE[d.doc_type] ?? "neutral"} mono>
                            {d.doc_type}
                          </DawnBadge>
                          <span className="font-mono text-[10px] text-[var(--dawn-text-subtle)]">
                            v{d.version}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-sm font-medium text-[var(--dawn-text)]">
                          {d.title}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--dawn-text-muted)]">
                          {d.path_key}
                        </div>
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[var(--dawn-text-subtle)]">
                          <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono">
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                agentGitAccent(d.updated_by, agentAccentMap).dotClass
                              )}
                            />
                            <span className="truncate">@{d.updated_by}</span>
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {timeAgo(d.updated_at, lang)}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                ))
              )}
            </div>
          </DawnCard>

          {/* Interactive Desktop Splitter between Blackboard Doc Index & Doc Reader */}
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={
              lang === "zh"
                ? "拖拽调整文档目录宽度（双击恢复默认）"
                : "Drag to resize document tree (double-click to reset)"
            }
            aria-valuemin={DOC_TREE_MIN}
            aria-valuemax={DOC_TREE_MAX}
            aria-valuenow={docTreeWidth}
            title={
              lang === "zh"
                ? "拖拽调整目录宽度 · 双击恢复默认"
                : "Drag to resize · Double-click to reset"
            }
            onPointerDown={startDocTreeResize}
            onDoubleClick={() => persistDocTreeWidth(DOC_TREE_DEFAULT)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                persistDocTreeWidth(docTreeWidth - 16);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                persistDocTreeWidth(docTreeWidth + 16);
              } else if (e.key === "Home") {
                e.preventDefault();
                persistDocTreeWidth(DOC_TREE_DEFAULT);
              }
            }}
            className="group relative hidden self-stretch cursor-col-resize touch-none outline-none lg:flex lg:w-4 lg:shrink-0 lg:justify-center"
          >
            <span
              className={cn(
                "my-3 w-0.5 rounded-full transition-colors",
                resizingDocTree
                  ? "bg-blue-500"
                  : "bg-transparent group-hover:bg-blue-500/55 group-focus-visible:bg-blue-500"
              )}
            />
          </div>

          {/* Right Blackboard Reader + Git History */}
          <div
            className={cn(
              "min-w-0 flex-1 space-y-4",
              mobileDocOpen ? "block" : "hidden lg:block"
            )}
          >
            {selectedDoc ? (
              <>
                <DawnCard>
                  <div className="mb-3 lg:hidden">
                    <DawnButton
                      variant="ghost"
                      size="xs"
                      onClick={() => setMobileDocOpen(false)}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      {t("space.backToDocs")}
                    </DawnButton>
                  </div>

                  <div className="flex flex-col justify-between gap-3 border-b border-[var(--dawn-border)] pb-3.5 sm:flex-row sm:items-start">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-blue-600 dark:text-blue-400">
                        <span className="truncate">{selectedDoc.path_key}</span>
                        <span>· v{selectedDoc.version}</span>
                        {selectedDoc.git_ref && (
                          <DawnBadge tone="neutral" mono>
                            {selectedDoc.git_ref}
                          </DawnBadge>
                        )}
                      </div>
                      <h3 className="mt-1 text-base font-bold text-[var(--dawn-text)] sm:text-lg">
                        {selectedDoc.title}
                      </h3>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--dawn-text-muted)]">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[var(--dawn-text)]">
                          <span
                            className={cn(
                              "size-1.5 rounded-full",
                              agentGitAccent(selectedDoc.updated_by, agentAccentMap).dotClass
                            )}
                          />
                          <span>
                            {lang === "zh"
                              ? `最后变更: @${selectedDoc.updated_by}`
                              : `Last edited by @${selectedDoc.updated_by}`}
                          </span>
                        </span>
                        <span>· {timeAgo(selectedDoc.updated_at, lang)}</span>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <DawnCopyButton text={selectedDoc.content_md} />

                      <DawnButton
                        variant="subtle"
                        size="xs"
                        onClick={() =>
                          setDocViewMode((m) => (m === "rendered" ? "raw" : "rendered"))
                        }
                      >
                        {docViewMode === "rendered" ? (
                          <>
                            <Code2 className="h-3.5 w-3.5" />
                            <span>{t("space.raw")}</span>
                          </>
                        ) : (
                          <>
                            <BookOpen className="h-3.5 w-3.5" />
                            <span>{t("space.rendered")}</span>
                          </>
                        )}
                      </DawnButton>

                      <DawnButton
                        variant={selectedDoc.pinned ? "primary" : "secondary"}
                        size="xs"
                        disabled={emergencyReadOnly}
                        onClick={() => handleTogglePinDoc(selectedDoc)}
                      >
                        {selectedDoc.pinned ? (
                          <PinOff className="h-3.5 w-3.5" />
                        ) : (
                          <Pin className="h-3.5 w-3.5" />
                        )}
                        <span>{selectedDoc.pinned ? t("space.unpin") : t("space.pin")}</span>
                      </DawnButton>

                      <DawnButton
                        variant="secondary"
                        size="xs"
                        disabled={emergencyReadOnly}
                        onClick={() => openEditDoc(selectedDoc)}
                      >
                        {t("common.edit")}
                      </DawnButton>

                      <DawnButton
                        variant="danger"
                        size="xs"
                        iconOnly
                        title={t("common.delete")}
                        disabled={emergencyReadOnly}
                        onClick={() =>
                          setConfirmState({
                            collaborationWrite: true,
                            title: lang === "zh" ? "删除此黑板文档？" : "Delete Blackboard Doc?",
                            description:
                              lang === "zh"
                                ? `将从当前黑板移除 ${selectedDoc.path_key}（删除操作会提交到空间 Git 历史，仍可追溯恢复）。`
                                : `Remove ${selectedDoc.path_key} from Blackboard (recorded as a Git commit so history stays recoverable).`,
                            onConfirm: async () => {
                              try {
                                await api(`/spaces/${slug}/docs/${selectedDoc.id}`, {
                                  method: "DELETE",
                                });
                                setMobileDocOpen(false);
                                onToast(lang === "zh" ? "文档已删除并提交 Git 记录" : "Document deleted", "success");
                                await loadDetail();
                              } catch (err) {
                                onToast(err instanceof Error ? err.message : "Delete failed", "error");
                              }
                            },
                          })
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </DawnButton>
                    </div>
                  </div>

                  {docViewMode === "rendered" ? (
                    <div className="mt-4 max-h-[60vh] overflow-y-auto overscroll-contain pr-2 sm:max-h-[580px]">
                      <DawnMarkdown content={selectedDoc.content_md} />
                    </div>
                  ) : (
                    <pre className="dawn-code mt-4 max-h-[60vh] overflow-auto overscroll-contain whitespace-pre-wrap rounded-xl p-4 font-mono text-xs leading-6 text-[var(--dawn-text)] sm:max-h-[580px]">
                      {selectedDoc.content_md}
                    </pre>
                  )}
                </DawnCard>

                <DawnCard className="p-4">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[var(--dawn-text-muted)]">
                      <History className="h-3.5 w-3.5 text-blue-500" />
                      {t("space.gitHistory")} ({docHistory.length})
                    </h4>
                    <DawnButton
                      variant="ghost"
                      size="xs"
                      onClick={() => handleTabSelect("leases_git")}
                    >
                      <GitBranch className="size-3" />
                      <span>{lang === "zh" ? "查看全空间 Git 变更树" : "Full Space Git Tree"}</span>
                    </DawnButton>
                  </div>

                  <div className="max-h-[280px] overflow-y-auto overscroll-contain pr-1">
                    {docHistory.map((c, idx) => {
                      const accent = agentGitAccent(c.author, agentAccentMap);
                      const isLatest = idx === 0;
                      const isOldest = idx === docHistory.length - 1;
                      const fileStat = c.files?.[0];
                      return (
                        <div key={c.hash} className="relative flex items-stretch gap-3">
                          {/* Vertical Git Revision Rail */}
                          <div className="relative flex w-5 shrink-0 justify-center">
                            {!isLatest && (
                              <span className="absolute top-0 h-3.5 w-0.5 bg-[var(--dawn-border-strong)]" />
                            )}
                            {!isOldest && (
                              <span className="absolute bottom-0 top-3.5 w-0.5 bg-[var(--dawn-border-strong)]" />
                            )}
                            <span
                              className="relative z-10 mt-2.5 size-2.5 shrink-0 rounded-full ring-2 ring-[var(--dawn-surface)]"
                              style={{ backgroundColor: accent.hex }}
                            />
                          </div>

                          <div className="dawn-surface-muted mb-2 flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              {isLatest && (
                                <DawnBadge tone="info" mono>
                                  HEAD
                                </DawnBadge>
                              )}
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold",
                                  accent.pillClass
                                )}
                              >
                                <span className={cn("size-1.5 rounded-full", accent.dotClass)} />
                                <span>@{c.author}</span>
                              </span>
                              <span className="font-mono font-semibold text-blue-600 dark:text-blue-400">
                                {c.short_hash}
                              </span>
                              {fileStat && (
                                <span className="font-mono text-[11px] tabular-nums">
                                  <span className="text-emerald-600 dark:text-emerald-400">
                                    +{fileStat.additions}
                                  </span>{" "}
                                  <span className="text-rose-600 dark:text-rose-400">
                                    -{fileStat.deletions}
                                  </span>
                                </span>
                              )}
                              <span className="truncate text-[var(--dawn-text)]">{c.subject}</span>
                              <span className="font-mono text-[10px] tabular-nums text-[var(--dawn-text-subtle)]">
                                · {timeAgo(c.date, lang)}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <DawnButton
                                variant="secondary"
                                size="xs"
                                onClick={() =>
                                  openDiff(
                                    c.hash,
                                    `${selectedDoc.path_key} @ ${c.short_hash} (@${c.author})`,
                                    selectedDoc.git_rel_path
                                  )
                                }
                              >
                                {t("common.diff")}
                              </DawnButton>
                              {idx > 0 && (
                                <DawnButton
                                  variant="subtle"
                                  size="xs"
                                  disabled={emergencyReadOnly}
                                  onClick={() =>
                                    setConfirmState({
                                      collaborationWrite: true,
                                      title: lang === "zh" ? "确认回滚文档？" : "Rollback Document?",
                                      description:
                                        lang === "zh"
                                          ? `将 ${selectedDoc.path_key} 回滚到 @${c.author} 的提交 ${c.short_hash}（会生成一条新的 Git 回滚提交，不丢失现有历史）。`
                                          : `Restore ${selectedDoc.path_key} to commit ${c.short_hash} (@${c.author}) as a new Git commit.`,
                                      danger: false,
                                      onConfirm: async () => {
                                        try {
                                          await api(`/spaces/${slug}/docs/${selectedDoc.id}/rollback`, {
                                            method: "POST",
                                            body: JSON.stringify({ commit_hash: c.hash }),
                                          });
                                          onToast(
                                            lang === "zh"
                                              ? `已回滚至 ${c.short_hash}`
                                              : `Rolled back to ${c.short_hash}`,
                                            "success"
                                          );
                                          await loadDetail();
                                        } catch (err) {
                                          onToast(
                                            err instanceof Error ? err.message : "Rollback failed",
                                            "error"
                                          );
                                        }
                                      },
                                    })
                                  }
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  {t("common.rollback")}
                                </DawnButton>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </DawnCard>
              </>
            ) : (
              <DawnEmptyState
                icon={<FileText className="h-5 w-5" />}
                title={t("space.selectDocTitle")}
                description={t("space.selectDocDesc")}
                action={
                  <DawnButton variant="primary" size="sm" disabled={emergencyReadOnly} onClick={() => openEditDoc()}>
                    <Plus className="h-3.5 w-3.5" />
                    {t("space.writeDocTitle")}
                  </DawnButton>
                }
              />
            )}
          </div>
        </div>
      )}

      {/* TAB 3: TASKS */}
      {tab === "tasks" && (
        <div className="space-y-4">
          <DawnCard className="p-4">
            <form onSubmit={handleCreateTask} className="grid gap-2.5 sm:grid-cols-4">
              <DawnInput
                disabled={emergencyReadOnly}
                value={taskTitle}
                onChange={(e) => setTaskTitle(e.target.value)}
                placeholder={lang === "zh" ? "输入任务标题（如：重构鉴权模块）" : "Task title…"}
                aria-label={lang === "zh" ? "任务标题" : "Task title"}
                className="sm:col-span-2"
                required
              />
              <DawnSelect
                disabled={emergencyReadOnly}
                value={taskOwner}
                onChange={(e) => setTaskOwner(e.target.value)}
                aria-label={lang === "zh" ? "负责 Agent" : "Owner Agent"}
              >
                <option value="">{t("space.unassigned")}</option>
                {detail.bindings.map((b) => (
                  <option key={b.agent_uid} value={b.agent_uid} disabled={!b.enabled || Boolean(b.revoked_at)}>
                    {b.agent_name}
                  </option>
                ))}
              </DawnSelect>
              <DawnButton
                type="submit"
                variant="primary"
                loading={savingTask}
                disabled={emergencyReadOnly}
                className="w-full"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("space.addTask")}
              </DawnButton>
            </form>
          </DawnCard>

          <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {(["open", "in_progress", "blocked", "done"] as const).map((col) => {
              const items = detail.tasks.filter((tItem) => tItem.status === col);
              return (
                <DawnCard key={col} className="p-3.5">
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
                      {taskStatusLabel[col]}
                    </span>
                    <DawnBadge tone="neutral" mono>
                      {items.length}
                    </DawnBadge>
                  </div>
                  <div className="max-h-[360px] space-y-2 overflow-y-auto overscroll-contain pr-1 sm:max-h-[460px]">
                    {items.map((task) => (
                      <div key={task.id} className="dawn-surface-muted rounded-xl p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-mono text-[11px] text-blue-600 dark:text-blue-400">
                            {task.slug}
                          </div>
                          <button
                            type="button"
                            disabled={emergencyReadOnly}
                            onClick={() =>
                              setConfirmState({
                                collaborationWrite: true,
                                title: lang === "zh" ? "删除任务？" : "Delete Task?",
                                description: `${task.slug} — ${task.title}`,
                                onConfirm: async () => {
                                  try {
                                    await api(`/spaces/${slug}/tasks/${task.slug}`, {
                                      method: "DELETE",
                                    });
                                    onToast(lang === "zh" ? "任务已删除" : "Task deleted", "success");
                                    await loadDetail();
                                  } catch (err) {
                                    onToast(
                                      err instanceof Error ? err.message : "Delete failed",
                                      "error"
                                    );
                                  }
                                },
                              })
                            }
                            className="rounded p-0.5 text-[var(--dawn-text-subtle)] hover:text-rose-500 cursor-pointer disabled:pointer-events-none disabled:opacity-45"
                            title={t("common.delete")}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                        <div className="mt-0.5 text-sm font-medium text-[var(--dawn-text)]">
                          {task.title}
                        </div>
                        <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-[var(--dawn-text-muted)]">
                          <span className="truncate font-mono">
                            {task.owner_agent || t("space.unassigned")}
                          </span>
                          <DawnSelect
                            disabled={emergencyReadOnly}
                            value={task.status}
                            onChange={(e) => handleTaskStatus(task, e.target.value)}
                            aria-label={task.title}
                            className="w-auto min-w-[88px] rounded-lg px-2 py-1 text-[11px]"
                          >
                            <option value="open">{taskStatusLabel.open}</option>
                            <option value="in_progress">{taskStatusLabel.in_progress}</option>
                            <option value="blocked">{taskStatusLabel.blocked}</option>
                            <option value="done">{taskStatusLabel.done}</option>
                          </DawnSelect>
                        </div>
                      </div>
                    ))}
                  </div>
                </DawnCard>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 4: PEER Q&A & AGENT NOTES */}
      {tab === "comms" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <DawnCard className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                  <Radio className="h-4 w-4 text-emerald-500" />
                  {t("space.askPeerTitle")}
                </h3>
                <DawnBadge tone="neutral" mono>
                  {detail.peer_queries.length}
                </DawnBadge>
              </div>
              <DawnButton
                variant={showPeerForm ? "secondary" : "subtle"}
                size="xs"
                disabled={emergencyReadOnly}
                onClick={() => setShowPeerForm((v) => !v)}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>
                  {showPeerForm
                    ? lang === "zh"
                      ? "收起提问框"
                      : "Hide Form"
                    : lang === "zh"
                      ? "发起提问"
                      : "New Query"}
                </span>
              </DawnButton>
            </div>

            {showPeerForm && (
              <form
                onSubmit={handleAskPeer}
                className="dawn-surface-muted space-y-2.5 rounded-xl p-3"
              >
                <DawnSelect
                  disabled={emergencyReadOnly}
                  value={peerTarget}
                  onChange={(e) => setPeerTarget(e.target.value)}
                  aria-label={t("space.selectPeer")}
                >
                  <option value="">{t("space.selectPeer")}</option>
                  {detail.bindings
                    .filter((b) => b.enabled && b.permissions.accept_peer)
                    .map((b) => {
                      const online = detail.online_responders.some(
                        (r) => r.agent_uid === b.agent_uid
                      );
                      return (
                        <option key={b.agent_uid} value={b.agent_uid} disabled={!online}>
                          {b.agent_name} ({online ? t("common.online") : t("common.offline")})
                        </option>
                      );
                    })}
                </DawnSelect>
                {detail.online_responders.length === 0 && (
                  <p className="text-[11px] text-[var(--dawn-text-subtle)]">
                    {lang === "zh"
                      ? "当前暂无在线节点，需先在目标机器启动本地节点（Responder）后才能提问。"
                      : "No online nodes right now. Start a local node (Responder) on the target machine first."}
                  </p>
                )}
                <DawnTextarea
                  disabled={emergencyReadOnly}
                  value={peerQuestion}
                  onChange={(e) => setPeerQuestion(e.target.value)}
                  rows={3}
                  placeholder={t("space.askPeerPlaceholder")}
                  required
                />
                <div className="flex justify-end">
                  <DawnButton
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={askingPeer}
                    disabled={
                      !peerTarget ||
                      emergencyReadOnly ||
                      !detail.online_responders.some((r) => r.agent_uid === peerTarget)
                    }
                  >
                    <Send className="h-3.5 w-3.5" />
                    <span>{askingPeer ? t("space.waitingReply") : t("space.dispatchQuery")}</span>
                  </DawnButton>
                </div>
              </form>
            )}

            {detail.peer_queries.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--dawn-text-subtle)]">
                {lang === "zh"
                  ? "暂无跨机只读问答记录。当一方的 AI 向另一台在线机器查询代码细节时，审批请求和沙箱回复会显示在这里。"
                  : "No cross-machine Q&A records yet."}
              </p>
            ) : (
              <div className="max-h-[640px] space-y-3 overflow-y-auto overscroll-contain pr-1">
                {detail.peer_queries.map((q) => {
                  const isAwaiting = q.status === "awaiting_approval";
                  const isBusy = busyPeerApproval?.id === q.id;
                  const statusLabel = isAwaiting
                    ? lang === "zh"
                      ? "待你审批"
                      : "Awaiting Approval"
                    : q.status === "answered"
                      ? lang === "zh"
                        ? "已回复"
                        : "Answered"
                      : q.status === "denied"
                        ? lang === "zh"
                          ? "已拒绝"
                          : "Denied"
                        : q.status === "error"
                          ? lang === "zh"
                            ? "执行异常"
                            : "Error"
                          : lang === "zh"
                            ? "查询中"
                            : q.status;
                  return (
                    <div
                      key={q.id}
                      className={cn(
                        "rounded-xl p-3 text-xs",
                        isAwaiting
                          ? "border border-amber-500/40 bg-amber-500/[0.07]"
                          : "dawn-surface-muted"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-medium text-[var(--dawn-text)]">
                          <span title={q.from_agent_uid}>{q.from_agent}</span>{" "}
                          <ArrowRight
                            aria-hidden
                            className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]"
                          />{" "}
                          <span title={q.target_agent_uid}>{q.target_agent}</span>
                        </span>
                        <DawnBadge
                          tone={
                            q.status === "answered"
                              ? "success"
                              : q.status === "denied" || q.status === "error"
                                ? "danger"
                                : "warning"
                          }
                          pulse={isAwaiting}
                        >
                          {statusLabel}
                        </DawnBadge>
                      </div>
                      {isAwaiting && q.from_agent_uid && <AgentUidBadge uid={q.from_agent_uid} />}
                      <div className="mt-1.5 font-medium text-[var(--dawn-text)]">{q.question}</div>
                      {q.context_hint && (
                        <div className="mt-1.5 rounded-lg bg-[var(--dawn-surface-2)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--dawn-text-muted)]">
                          {q.context_hint}
                        </div>
                      )}
                      {isAwaiting && (
                        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
                          <DawnButton
                            variant="danger"
                            size="xs"
                            disabled={isBusy}
                            loading={isBusy && busyPeerApproval?.action === "reject"}
                            onClick={() => handlePeerApproval(q.id, false)}
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            <span>{t("common.reject")}</span>
                          </DawnButton>
                          <DawnButton
                            variant="primary"
                            size="xs"
                            disabled={isBusy}
                            loading={isBusy && busyPeerApproval?.action === "approve"}
                            onClick={() => handlePeerApproval(q.id, true)}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>{lang === "zh" ? "批准查询" : "Approve Query"}</span>
                          </DawnButton>
                        </div>
                      )}
                      {q.error_message && (
                        <div className="mt-1.5 rounded-lg border border-rose-500/25 bg-rose-500/8 px-2.5 py-1.5 font-mono text-[11px] text-rose-600 dark:text-rose-300">
                          {q.error_message}
                        </div>
                      )}
                      {q.answer_md && (
                        <div className="dawn-code mt-2 max-h-96 overflow-auto overscroll-contain rounded-xl p-3.5">
                          <DawnMarkdown content={q.answer_md} />
                        </div>
                      )}
                      {q.files_read.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {q.files_read.map((f) => (
                            <span
                              key={f}
                              className="dawn-code rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--dawn-text-muted)]"
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[10px] text-[var(--dawn-text-subtle)]">
                        {q.redacted_count > 0 && (
                          <span className="text-amber-600 dark:text-amber-300">
                            {lang === "zh"
                              ? `已脱敏密钥: ${q.redacted_count}`
                              : `redacted: ${q.redacted_count}`}
                          </span>
                        )}
                        <span>{timeAgo(q.created_at, lang)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </DawnCard>

          <DawnCard className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                  <MessageSquare className="h-4 w-4 text-blue-500" />
                  {t("space.mailboxTitle")}
                </h3>
                <DawnBadge tone="neutral" mono>
                  {detail.messages.length}
                </DawnBadge>
              </div>
              <DawnButton
                variant={showMsgForm ? "secondary" : "subtle"}
                size="xs"
                disabled={emergencyReadOnly}
                onClick={() => setShowMsgForm((v) => !v)}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>
                  {showMsgForm
                    ? lang === "zh"
                      ? "收起留言框"
                      : "Hide Form"
                    : lang === "zh"
                      ? "写留言"
                      : "Post Note"}
                </span>
              </DawnButton>
            </div>

            {showMsgForm && (
              <form
                onSubmit={handleSendMessage}
                className="dawn-surface-muted space-y-2.5 rounded-xl p-3"
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <DawnSelect
                    disabled={emergencyReadOnly}
                    mono
                    value={msgTo}
                    onChange={(e) => setMsgTo(e.target.value)}
                  >
                    <option value="all">{t("common.all")} (all)</option>
                    {detail.bindings.map((b) => (
                      <option
                        key={b.agent_uid}
                        value={b.agent_uid}
                        disabled={!b.enabled || Boolean(b.revoked_at)}
                      >
                        {b.agent_name}
                      </option>
                    ))}
                  </DawnSelect>
                  <DawnInput
                    disabled={emergencyReadOnly}
                    value={msgSubject}
                    onChange={(e) => setMsgSubject(e.target.value)}
                    placeholder={lang === "zh" ? "留言主题" : "Subject"}
                    className="sm:col-span-2"
                    required
                  />
                </div>
                <DawnTextarea
                  disabled={emergencyReadOnly}
                  value={msgBody}
                  onChange={(e) => setMsgBody(e.target.value)}
                  rows={2}
                  placeholder={t("space.msgPlaceholder")}
                  required
                />
                <div className="flex justify-end">
                  <DawnButton
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={emergencyReadOnly}
                    loading={sendingMsg}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {t("space.sendMsg")}
                  </DawnButton>
                </div>
              </form>
            )}

            {detail.messages.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--dawn-text-subtle)]">
                {lang === "zh"
                  ? "暂无 Agent 异步留言记录。"
                  : "No asynchronous agent notes yet."}
              </p>
            ) : (
              <div className="max-h-[460px] space-y-2 overflow-y-auto overscroll-contain pr-1 sm:max-h-[540px]">
                {detail.messages.map((m) => (
                  <div key={m.id} className="dawn-surface-muted rounded-xl p-3 text-xs">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-mono font-medium text-blue-600 dark:text-blue-400">
                        <span title={m.from_agent_uid}>{m.from_agent}</span>{" "}
                        <ArrowRight
                          aria-hidden
                          className="inline-block size-3.5 shrink-0 text-[var(--dawn-text-muted)]"
                        />{" "}
                        <span title={m.to_agent_uid ?? undefined}>{m.to_agent}</span>
                      </span>
                      <span className="text-[var(--dawn-text-subtle)]">
                        {timeAgo(m.created_at, lang)}
                      </span>
                    </div>
                    <div className="mt-1 font-semibold text-[var(--dawn-text)]">{m.subject}</div>
                    <p className="mt-1 whitespace-pre-wrap text-[var(--dawn-text-muted)]">
                      {m.body_md}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </DawnCard>
        </div>
      )}

      {/* TAB 5: GIT TREE & LEASES */}
      {tab === "leases_git" && (
        <div className="space-y-4">
          <SpaceGitTreePanel
            commits={detail.git_log}
            docs={detail.docs}
            accentMap={agentAccentMap}
            onOpenDiff={openDiff}
            onOpenDoc={(docId) => {
              setSelectedDocId(docId);
              setMobileDocOpen(true);
              handleTabSelect("docs");
            }}
          />

          <DawnCard>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--dawn-text)]">
                <Lock className="h-4 w-4 text-amber-500" />
                {t("overview.activeLeases")}
              </h3>
              <DawnBadge tone="neutral" mono>
                {detail.leases.length}
              </DawnBadge>
            </div>
            {detail.leases.length === 0 ? (
              <p className="text-xs text-[var(--dawn-text-muted)]">
                {t("overview.noLeases")}
              </p>
            ) : (
              <div className="max-h-[320px] space-y-2 overflow-y-auto overscroll-contain pr-1">
                {detail.leases.map((l) => (
                  <div
                    key={l.id}
                    className="dawn-surface-muted flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-semibold text-[var(--dawn-text)]">
                        {l.resource_pattern}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--dawn-text-muted)]">
                        {l.agent_name} · {formatExpiry(l.expires_at, lang)}
                        {l.note ? ` · ${l.note}` : ""}
                      </div>
                    </div>
                    <DawnButton
                      variant="ghost"
                      size="xs"
                      iconOnly
                      aria-label={lang === "zh" ? "释放文件锁" : "Release lease"}
                      title={lang === "zh" ? "释放文件锁" : "Release lease"}
                      onClick={() =>
                        setConfirmState({
                          title: lang === "zh" ? "强制释放文件锁？" : "Force Release Lease?",
                          description: `${l.resource_pattern} (${l.agent_name})`,
                          onConfirm: async () => {
                            try {
                              await api(`/spaces/${slug}/leases/${l.id}`, { method: "DELETE" });
                              onToast(lang === "zh" ? "已释放文件锁" : "Lease released", "success");
                              await loadDetail();
                            } catch (err) {
                              onToast(err instanceof Error ? err.message : "Release failed", "error");
                              throw err;
                            }
                          },
                        })
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                    </DawnButton>
                  </div>
                ))}
              </div>
            )}
          </DawnCard>
        </div>
      )}

      {/* Space Settings + Delete Modal */}
      <DawnModal
        open={showSpaceSettings}
        onOpenChange={setShowSpaceSettings}
        title={t("space.settingsTitle")}
      >
        <form onSubmit={handleUpdateSpace} className="space-y-4">
          <div>
            <DawnLabel>{t("overview.nameLabel")}</DawnLabel>
            <DawnInput
              value={editSpaceName}
              onChange={(e) => setEditSpaceName(e.target.value)}
              required
            />
          </div>
          <div>
            <DawnLabel>{t("overview.descLabel")}</DawnLabel>
            <DawnTextarea
              value={editSpaceDesc}
              onChange={(e) => setEditSpaceDesc(e.target.value)}
              rows={2}
            />
          </div>
          <div>
            <DawnLabel>{t("overview.remoteLabel")}</DawnLabel>
            <DawnInput
              mono
              value={editSpaceRemote}
              onChange={(e) => setEditSpaceRemote(e.target.value)}
              placeholder="git@github.com:you/context-backup.git"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--dawn-border)] pt-4">
            <DawnButton
              type="button"
              variant="danger"
              size="sm"
              onClick={() => {
                setShowSpaceSettings(false);
                setConfirmState({
                  title: lang === "zh" ? `永久删除空间 /${slug}？` : `Delete Workspace /${slug}?`,
                  description:
                    lang === "zh"
                      ? "将删除该空间在数据库中的所有绑定、任务、交接单和黑板索引（操作不可撤销）。"
                      : "This deletes all bindings, tasks, handoffs, and doc records for this workspace.",
                  onConfirm: async () => {
                    try {
                      await api(`/spaces/${slug}`, { method: "DELETE" });
                      onToast(lang === "zh" ? `已删除空间 /${slug}` : `Deleted /${slug}`, "success");
                      onDeleted();
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : "Delete failed", "error");
                      throw err;
                    }
                  },
                });
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("space.deleteSpace")}
            </DawnButton>

            <div className="flex gap-2">
              <DawnButton
                type="button"
                variant="ghost"
                onClick={() => setShowSpaceSettings(false)}
              >
                {t("common.cancel")}
              </DawnButton>
              <DawnButton type="submit" variant="primary" loading={savingSpace}>
                {t("common.save")}
              </DawnButton>
            </div>
          </div>
        </form>
      </DawnModal>

      {/* Write Doc Modal (with unsaved-draft guard, live preview & overwrite notice) */}
      <DawnModal
        open={showDocEditor}
        onOpenChange={setShowDocEditor}
        onRequestClose={requestCloseDoc}
        title={
          docBaseline.isEditingExisting
            ? lang === "zh"
              ? "编辑文档"
              : "Edit Document"
            : t("space.writeDocTitle")
        }
        maxWidth="max-w-3xl"
      >
        <form onSubmit={handleSaveDoc} className="space-y-3.5">
          {warnCloseDoc && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <span>{lang === "zh" ? "文档内容尚未保存，确定放弃关闭吗？" : "Unsaved document edits. Discard?"}</span>
              <div className="flex gap-1.5">
                <DawnButton type="button" variant="ghost" size="xs" onClick={() => setWarnCloseDoc(false)}>
                  {lang === "zh" ? "继续编辑" : "Keep editing"}
                </DawnButton>
                <DawnButton
                  type="button"
                  variant="danger"
                  size="xs"
                  onClick={() => {
                    setWarnCloseDoc(false);
                    setShowDocEditor(false);
                  }}
                >
                  {lang === "zh" ? "放弃并关闭" : "Discard"}
                </DawnButton>
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <DawnLabel htmlFor="doc-path-key">{t("space.pathKey")}</DawnLabel>
              <DawnInput
                id="doc-path-key"
                disabled={docBaseline.isEditingExisting || emergencyReadOnly}
                mono
                value={docPathKey}
                onChange={(e) => {
                  setDocPathKey(e.target.value);
                  setWarnCloseDoc(false);
                }}
                placeholder="arch/auth.md"
                required
              />
              {!docBaseline.isEditingExisting &&
                hasDocCollision(detail.docs, docPathKey) && (
                  <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                    {lang === "zh"
                      ? "该路径已存在，保存将作为新版本更新原文档。"
                      : "Path already exists — saving will create a new revision."}
                  </p>
                )}
            </div>
            <div>
              <DawnLabel htmlFor="doc-type">{t("space.docType")}</DawnLabel>
              <DawnSelect
                id="doc-type"
                value={docType}
                onChange={(e) => setDocType(e.target.value as DocItem["doc_type"])}
              >
                <option value="spec">{docTypeLabel("spec")}</option>
                <option value="contract">{docTypeLabel("contract")}</option>
                <option value="decision">{docTypeLabel("decision")}</option>
                <option value="pitfall">{docTypeLabel("pitfall")}</option>
                <option value="note">{docTypeLabel("note")}</option>
              </DawnSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <DawnLabel htmlFor="doc-title">{t("overview.nameLabel")}</DawnLabel>
              <DawnInput
                id="doc-title"
                value={docTitle}
                onChange={(e) => {
                  setDocTitle(e.target.value);
                  setWarnCloseDoc(false);
                }}
                required
              />
            </div>
            <div>
              <DawnLabel htmlFor="doc-git-ref">{t("space.gitAnchor")}</DawnLabel>
              <DawnInput
                id="doc-git-ref"
                mono
                value={docGitRef}
                onChange={(e) => setDocGitRef(e.target.value)}
                placeholder="feat/auth"
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <DawnLabel htmlFor="doc-content" className="mb-0">
                Markdown
              </DawnLabel>
              <DawnTabs
                layoutId="doc-editor-mode"
                value={docEditorMode}
                onChange={setDocEditorMode}
                items={[
                  {
                    id: "edit",
                    label: lang === "zh" ? "编辑" : "Edit",
                    icon: <Code2 className="h-3 w-3" />,
                  },
                  {
                    id: "preview",
                    label: lang === "zh" ? "实时预览" : "Preview",
                    icon: <BookOpen className="h-3 w-3" />,
                  },
                ]}
              />
            </div>
            {docEditorMode === "edit" ? (
              <DawnTextarea
                id="doc-content"
                mono
                value={docContent}
                onChange={(e) => {
                  setDocContent(e.target.value);
                  setWarnCloseDoc(false);
                }}
                rows={14}
                required
              />
            ) : (
              <div className="dawn-surface-muted max-h-[50dvh] min-h-[260px] overflow-y-auto overscroll-contain rounded-xl p-4">
                <DawnMarkdown
                  content={
                    docContent.trim()
                      ? docContent
                      : lang === "zh"
                        ? "_暂无内容，切回「编辑」输入 Markdown…_"
                        : "_Nothing to preview yet…_"
                  }
                />
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <DawnButton
              type="button"
              variant="ghost"
              onClick={requestCloseDoc}
            >
              {t("common.cancel")}
            </DawnButton>
            <DawnButton type="submit" variant="primary" disabled={emergencyReadOnly} loading={savingDoc}>
              {t("common.save")}
            </DawnButton>
          </div>
        </form>
      </DawnModal>

      {/* New Handoff Modal (with unsaved-draft guard & agent dropdown) */}
      <DawnModal
        open={showNewHandoff}
        onOpenChange={setShowNewHandoff}
        onRequestClose={requestCloseHandoff}
        title={t("space.createHandoffTitle")}
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCreateHandoff} className="space-y-3">
          {warnCloseHandoff && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <span>{lang === "zh" ? "交接单草稿尚未保存，确定放弃关闭吗？" : "Unsaved handoff draft. Discard?"}</span>
              <div className="flex gap-1.5">
                <DawnButton type="button" variant="ghost" size="xs" onClick={() => setWarnCloseHandoff(false)}>
                  {lang === "zh" ? "继续编辑" : "Keep editing"}
                </DawnButton>
                <DawnButton
                  type="button"
                  variant="danger"
                  size="xs"
                  onClick={discardHandoff}
                >
                  {lang === "zh" ? "放弃并关闭" : "Discard"}
                </DawnButton>
              </div>
            </div>
          )}

          <div className="grid gap-2.5 sm:grid-cols-3">
            <div>
              <DawnLabel htmlFor="hf-branch">{t("space.branch")}</DawnLabel>
              <DawnInput id="hf-branch" mono value={hfBranch} onChange={(e) => updateHandoff("hfBranch", e.target.value)} required />
            </div>
            <div>
              <DawnLabel htmlFor="hf-commit">{t("space.commit")}</DawnLabel>
              <DawnInput
                id="hf-commit"
                mono
                value={hfCommit}
                onChange={(e) => updateHandoff("hfCommit", e.target.value)}
                placeholder="9f4c2a1"
                minLength={4}
                required
              />
            </div>
            <div>
              <DawnLabel htmlFor="hf-to">{t("space.toAgent")}</DawnLabel>
              <DawnSelect id="hf-to" value={hfTo} onChange={(e) => updateHandoff("hfTo", e.target.value)}>
                <option value="any">{lang === "zh" ? "任意 Agent (any)" : "Any Agent"}</option>
                {detail.bindings.map((b) => (
                  <option key={b.agent_uid} value={b.agent_uid} disabled={!b.enabled || Boolean(b.revoked_at)}>
                    {b.agent_name}
                  </option>
                ))}
              </DawnSelect>
            </div>
          </div>

          <div>
            <DawnLabel htmlFor="hf-pr">{t("space.prUrl")}</DawnLabel>
            <DawnInput
              id="hf-pr"
              mono
              value={hfPrUrl}
              onChange={(e) => updateHandoff("hfPrUrl", e.target.value)}
              placeholder="https://github.com/..."
            />
          </div>

          <div>
            <DawnLabel htmlFor="hf-done">{t("space.doneSummary")}</DawnLabel>
            <DawnTextarea
              id="hf-done"
              value={hfDone}
              onChange={(e) => updateHandoff("hfDone", e.target.value)}
              rows={2}
              required
            />
          </div>

          <div>
            <DawnLabel htmlFor="hf-verify">{t("space.verification")}</DawnLabel>
            <DawnInput
              id="hf-verify"
              mono
              value={hfVerify}
              onChange={(e) => updateHandoff("hfVerify", e.target.value)}
              placeholder={lang === "zh" ? "例如：npm test 通过 / 已手动验证" : "e.g. npm test passed"}
              required
            />
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div>
              <DawnLabel htmlFor="hf-decisions">
                {t("space.keyDecisions")}{" "}
                <span className="font-normal normal-case tracking-normal text-[var(--dawn-text-subtle)]">
                  ({lang === "zh" ? "每行一条" : "1/line"})
                </span>
              </DawnLabel>
              <DawnTextarea id="hf-decisions" value={hfDecisions} onChange={(e) => updateHandoff("hfDecisions", e.target.value)} rows={2} />
            </div>
            <div>
              <DawnLabel htmlFor="hf-deadends">
                {t("space.deadEnds")}{" "}
                <span className="font-normal normal-case tracking-normal text-[var(--dawn-text-subtle)]">
                  ({lang === "zh" ? "每行一条" : "1/line"})
                </span>
              </DawnLabel>
              <DawnTextarea id="hf-deadends" value={hfDeadEnds} onChange={(e) => updateHandoff("hfDeadEnds", e.target.value)} rows={2} />
            </div>
            <div>
              <DawnLabel htmlFor="hf-risks">
                {t("space.risks")}{" "}
                <span className="font-normal normal-case tracking-normal text-[var(--dawn-text-subtle)]">
                  ({lang === "zh" ? "每行一条" : "1/line"})
                </span>
              </DawnLabel>
              <DawnTextarea id="hf-risks" value={hfRisks} onChange={(e) => updateHandoff("hfRisks", e.target.value)} rows={2} />
            </div>
            <div>
              <DawnLabel htmlFor="hf-next">
                {t("space.nextEntries")}{" "}
                <span className="font-normal normal-case tracking-normal text-[var(--dawn-text-subtle)]">
                  ({lang === "zh" ? "每行一条" : "1/line"})
                </span>
              </DawnLabel>
              <DawnTextarea id="hf-next" mono value={hfNext} onChange={(e) => updateHandoff("hfNext", e.target.value)} rows={2} />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <DawnButton
              type="button"
              variant="ghost"
              onClick={requestCloseHandoff}
            >
              {t("common.cancel")}
            </DawnButton>
            <DawnButton type="submit" variant="primary" disabled={emergencyReadOnly} loading={savingHandoff}>
              {t("common.save")}
            </DawnButton>
          </div>
        </form>
      </DawnModal>

      <SpaceSearchModal
        open={showSearchModal}
        onOpenChange={setShowSearchModal}
        spaceSlug={slug}
        onSelectHit={(hit: SpaceSearchHit) => {
          if (hit.entity_type === "doc") {
            const docId = Number(hit.entity_id);
            if (Number.isFinite(docId)) {
              setSelectedDocId(docId);
              setMobileDocOpen(true);
            }
            handleTabSelect("docs");
          } else if (hit.entity_type === "handoff") {
            const hid = Number(hit.entity_id);
            if (Number.isFinite(hid)) {
              const idx = visibleHandoffs.findIndex((x) => x.id === hid);
              if (idx >= handoffLimit) setHandoffLimit(idx + 2);
              setToggledHandoffs((prev) => ({ ...prev, [hid]: true }));
            }
            handleTabSelect("handoffs");
          } else if (hit.entity_type === "peer_query" || hit.entity_type === "message") {
            handleTabSelect("comms");
          } else if (hit.entity_type === "task") {
            handleTabSelect("tasks");
          } else {
            handleTabSelect("docs");
          }
        }}
      />

      <SpaceInviteModal
        open={showInviteModal}
        onOpenChange={(open) => {
          setShowInviteModal(open);
          if (!open) loadDetail().catch((err) => onToast(err.message, "error"));
        }}
        spaces={spaces.length > 0 ? spaces : [detail.space]}
        defaultSpaceSlug={slug}
        onToast={onToast}
      />

      {diffModal && (
        <DiffViewer
          title={diffModal.title}
          diff={diffModal.diff}
          onClose={() => setDiffModal(null)}
        />
      )}

      <DawnConfirmDialog
        open={Boolean(confirmState)}
        onOpenChange={(open) => !open && setConfirmState(null)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        danger={confirmState?.danger ?? true}
        onConfirm={async () => {
          if (confirmState && !(emergencyReadOnly && confirmState.collaborationWrite)) await confirmState.onConfirm();
        }}
      />
    </div>
  );
}
