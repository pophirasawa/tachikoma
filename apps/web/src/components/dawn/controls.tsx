import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { motion, AnimatePresence } from "motion/react";
import { AlertTriangle, Check, Copy, X } from "lucide-react";
import { cn, DAWN_SHEET_SPRING, DAWN_SNAPPY, DAWN_SPRING } from "./cn";
import { useI18n } from "./I18nProvider";
import { DawnButton, fallbackExecCopy } from "./primitives";

/* ==================== DawnSwitch (Elastic Spring Toggle) ==================== */
export function DawnSwitch({
  checked,
  onCheckedChange,
  variant = "default",
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (val: boolean) => void;
  variant?: "default" | "danger" | "accent";
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const trackActive =
    variant === "danger"
      ? "bg-rose-500"
      : variant === "accent"
        ? "bg-blue-600"
        : "bg-[var(--dawn-ink)]";

  const thumbColor =
    variant === "default"
      ? checked
        ? "bg-[var(--dawn-ink-fg)]"
        : "bg-[var(--dawn-surface)]"
      : "bg-white";

  return (
    <SwitchPrimitive.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:opacity-45",
        checked
          ? trackActive
          : "border border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-hover)]"
      )}
    >
      <SwitchPrimitive.Thumb asChild>
        <motion.span
          layout
          transition={DAWN_SPRING}
          className={cn(
            "block h-5 w-5 rounded-full shadow-sm",
            thumbColor,
            checked ? "translate-x-5" : "translate-x-0"
          )}
        />
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  );
}

/* ==================== DawnTabs (Elastic Sliding Indicator) ==================== */
export interface DawnTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
  icon?: ReactNode;
}

export function DawnTabs<T extends string>({
  items,
  value,
  onChange,
  layoutId = "dawn-tab-pill",
  className,
}: {
  items: DawnTabItem<T>[];
  value: T;
  onChange: (val: T) => void;
  layoutId?: string;
  className?: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = strip.current;
    if (!list) return;
    // Keep direct links and resizes visible without moving the surrounding page.
    const reveal = () => {
      const selected = list.querySelector('[aria-selected="true"]');
      if (!selected) return;
      const tab = selected.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (tab.left < bounds.left || tab.right > bounds.right) {
        list.scrollLeft += tab.left + tab.width / 2 - bounds.left - bounds.width / 2;
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [value]);

  return (
    <div
      className={cn(
        "no-scrollbar flex items-center gap-1 overflow-x-auto rounded-2xl border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)] p-1",
        className
      )}
      role="tablist"
      ref={strip}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={cn(
              "relative inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition-colors cursor-pointer select-none",
              active
                ? "text-[var(--dawn-text)]"
                : "text-[var(--dawn-text-muted)] hover:text-[var(--dawn-text)]"
            )}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                transition={DAWN_SPRING}
                className="dawn-surface absolute inset-0 rounded-xl"
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {item.icon}
              <span>{item.label}</span>
              {typeof item.count === "number" && (
                <span className="rounded-md bg-[var(--dawn-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--dawn-text-muted)]">
                  {item.count}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ==================== DawnModal (Desktop Dialog / Mobile Bottom Sheet) ==================== */
export function DawnModal({
  open,
  onOpenChange,
  onRequestClose,
  dismissible = true,
  title,
  subtitle,
  maxWidth = "max-w-lg",
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRequestClose?: () => void;
  dismissible?: boolean;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  children: ReactNode;
}) {
  const requestClose = () => {
    if (!dismissible) return;
    if (onRequestClose) {
      onRequestClose();
    } else {
      onOpenChange(false);
    }
  };

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
    >
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Portal forceMount>
            <DialogPrimitive.Overlay asChild>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-xs"
              />
            </DialogPrimitive.Overlay>

            <DialogPrimitive.Content
              asChild
              onPointerDownOutside={(e) => {
                const target = e.target as HTMLElement | null;
                if (target?.closest('[data-dawn-popover="true"]')) return;
                e.preventDefault();
                requestClose();
              }}
              onEscapeKeyDown={(e) => {
                e.preventDefault();
                requestClose();
              }}
            >
              <motion.div
                initial={{ y: 36, opacity: 0, scale: 0.98 }}
                animate={{ y: 0, opacity: 1, scale: 1 }}
                exit={{ y: 28, opacity: 0, scale: 0.98 }}
                transition={DAWN_SHEET_SPRING}
                className={cn(
                  "dawn-surface-elevated fixed bottom-0 left-0 right-0 z-[60] mx-auto flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-3xl sm:bottom-auto sm:left-1/2 sm:right-auto sm:top-1/2 sm:w-[calc(100%-2rem)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl",
                  maxWidth
                )}
              >
                <div className="flex justify-center pt-2.5 sm:hidden">
                  <span className="h-1 w-10 rounded-full bg-[var(--dawn-border-strong)]" />
                </div>

                <div className="flex items-start justify-between gap-3 border-b border-[var(--dawn-border)] px-5 py-4">
                  <div className="min-w-0">
                    <DialogPrimitive.Title className="truncate text-base font-semibold text-[var(--dawn-text)]">
                      {title}
                    </DialogPrimitive.Title>
                    {subtitle ? (
                      <DialogPrimitive.Description className="mt-0.5 text-xs text-[var(--dawn-text-muted)]">
                        {subtitle}
                      </DialogPrimitive.Description>
                    ) : (
                      <DialogPrimitive.Description className="sr-only">
                        {title}
                      </DialogPrimitive.Description>
                    )}
                  </div>
                  {dismissible && (
                    <button
                      type="button"
                      onClick={requestClose}
                      aria-label="Close"
                      className="rounded-xl p-1.5 text-[var(--dawn-text-muted)] transition-colors hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)] cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>

                <div className="overflow-y-auto overscroll-contain px-5 py-4 pb-safe">{children}</div>
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        )}
      </AnimatePresence>
    </DialogPrimitive.Root>
  );
}

/* ==================== DawnConfirmDialog ==================== */
export function DawnConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  danger = true,
  loading = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const handleConfirm = async () => {
    setBusy(true);
    setErrMsg(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "Operation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <DawnModal
      open={open}
      onOpenChange={(v) => {
        if (!v) setErrMsg(null);
        onOpenChange(v);
      }}
      title={title}
      maxWidth="max-w-md"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
              danger
                ? "bg-rose-500/12 text-rose-500"
                : "bg-amber-500/12 text-amber-500"
            )}
          >
            <AlertTriangle className="h-4 w-4" />
          </div>
          <p className="text-sm leading-relaxed text-[var(--dawn-text-muted)]">
            {description}
          </p>
        </div>
        {errMsg && (
          <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
            {errMsg}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <DawnButton
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={busy || loading}
          >
            {t("common.cancel")}
          </DawnButton>
          <DawnButton
            type="button"
            variant={danger ? "danger" : "primary"}
            loading={busy || loading}
            onClick={handleConfirm}
          >
            {confirmLabel ?? t("common.confirm")}
          </DawnButton>
        </div>
      </div>
    </DawnModal>
  );
}

/* ==================== DawnDrawer (Mobile Navigation Slide-Over) ==================== */
export function DawnDrawer({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Portal forceMount>
            <DialogPrimitive.Overlay asChild>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                onClick={() => onOpenChange(false)}
                className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs lg:hidden"
              />
            </DialogPrimitive.Overlay>

            <DialogPrimitive.Content asChild>
              <motion.div
                initial={{ x: "-100%" }}
                animate={{ x: 0 }}
                exit={{ x: "-100%" }}
                transition={DAWN_SHEET_SPRING}
                aria-label="Navigation menu"
                className="fixed inset-y-0 left-0 z-50 flex w-[280px] max-w-[85vw] flex-col border-r border-[var(--dawn-border)] bg-[var(--dawn-surface)] shadow-2xl lg:hidden"
              >
                <DialogPrimitive.Title className="sr-only">
                  Tachikoma Navigation
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="sr-only">
                  Workspace and navigation drawer
                </DialogPrimitive.Description>
                {children}
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        )}
      </AnimatePresence>
    </DialogPrimitive.Root>
  );
}

/* ==================== DawnSideSheet (Desktop Right Drawer / Mobile Bottom Sheet) ==================== */
export function DawnSideSheet({
  open,
  onRequestClose,
  title,
  subtitle,
  headerExtra,
  footer,
  maxWidth = "sm:max-w-[520px]",
  children,
}: {
  open: boolean;
  onRequestClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  maxWidth?: string;
  children: ReactNode;
}) {
  const isDesktop =
    typeof window !== "undefined" && window.matchMedia("(min-width: 640px)").matches;

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onRequestClose();
      }}
    >
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Portal forceMount>
            <DialogPrimitive.Overlay asChild>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs"
              />
            </DialogPrimitive.Overlay>

            <DialogPrimitive.Content
              asChild
              onPointerDownOutside={(e) => {
                const target = e.target as HTMLElement | null;
                if (target?.closest('[data-dawn-popover="true"]')) return;
                e.preventDefault();
                onRequestClose();
              }}
              onEscapeKeyDown={(e) => {
                e.preventDefault();
                onRequestClose();
              }}
            >
              <motion.div
                initial={isDesktop ? { x: 40, opacity: 0 } : { y: 40, opacity: 0 }}
                animate={{ x: 0, y: 0, opacity: 1 }}
                exit={isDesktop ? { x: 28, opacity: 0 } : { y: 32, opacity: 0 }}
                transition={DAWN_SHEET_SPRING}
                className={cn(
                  "fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-3xl border-t border-[var(--dawn-border)] bg-[var(--dawn-surface)] shadow-2xl sm:inset-y-0 sm:left-auto sm:right-0 sm:h-dvh sm:max-h-dvh sm:rounded-none sm:border-l sm:border-t-0",
                  maxWidth
                )}
              >
                <div className="flex justify-center pt-2.5 sm:hidden">
                  <span className="h-1 w-10 rounded-full bg-[var(--dawn-border-strong)]" />
                </div>

                <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--dawn-border)] px-5 py-4">
                  <div className="min-w-0 flex-1">
                    <DialogPrimitive.Title className="truncate text-base font-semibold text-[var(--dawn-text)]">
                      {title}
                    </DialogPrimitive.Title>
                    {subtitle ? (
                      <DialogPrimitive.Description asChild>
                        <div className="mt-1 text-xs text-[var(--dawn-text-muted)]">
                          {subtitle}
                        </div>
                      </DialogPrimitive.Description>
                    ) : (
                      <DialogPrimitive.Description className="sr-only">
                        Inspector drawer
                      </DialogPrimitive.Description>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {headerExtra}
                    <button
                      type="button"
                      onClick={onRequestClose}
                      aria-label="Close"
                      className="rounded-xl p-1.5 text-[var(--dawn-text-muted)] transition-colors hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)] cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>

                {footer && (
                  <div className="pb-safe shrink-0 border-t border-[var(--dawn-border)] bg-[var(--dawn-surface)] px-5 py-3.5">
                    {footer}
                  </div>
                )}
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        )}
      </AnimatePresence>
    </DialogPrimitive.Root>
  );
}

/* ==================== DawnCopyButton (HTTP & Radix FocusScope Safe) ==================== */
function copyTextSafely(text: string, anchor?: HTMLElement | null): Promise<boolean> {
  if (!text) return Promise.resolve(false);
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackExecCopy(text, anchor));
  }
  return Promise.resolve(fallbackExecCopy(text, anchor));
}

export function DawnCopyButton({
  text,
  label,
  className,
  onCopied,
}: {
  text: string;
  label?: string;
  className?: string;
  onCopied?: () => void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    const ok = await copyTextSafely(text, e.currentTarget);
    setState(ok ? "copied" : "failed");
    if (ok) onCopied?.();
    setTimeout(() => setState("idle"), 1800);
  };

  return (
    <motion.button
      type="button"
      onClick={handleCopy}
      disabled={!text}
      whileTap={text ? { scale: 0.94 } : undefined}
      transition={DAWN_SNAPPY}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--dawn-border-strong)] bg-[var(--dawn-surface)] px-2.5 py-1 text-xs font-medium text-[var(--dawn-text-muted)] transition-colors hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)] disabled:opacity-40 cursor-pointer select-none",
        state === "copied" && "border-emerald-500/40 text-emerald-600 dark:text-emerald-300",
        state === "failed" && "border-rose-500/40 text-rose-600 dark:text-rose-300",
        className
      )}
    >
      <AnimatePresence mode="wait" initial={false}>
        {state === "copied" ? (
          <motion.span
            key="check"
            initial={{ scale: 0.5, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.5, opacity: 0 }}
            transition={DAWN_SNAPPY}
            className="inline-flex items-center gap-1"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{t("common.copied")}</span>
          </motion.span>
        ) : state === "failed" ? (
          <motion.span
            key="failed"
            initial={{ scale: 0.8, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.8, opacity: 0 }}
            transition={DAWN_SNAPPY}
            className="inline-flex items-center gap-1"
          >
            <X className="h-3.5 w-3.5" />
            <span>{t("common.copyFailed")}</span>
          </motion.span>
        ) : (
          <motion.span
            key="copy"
            initial={{ scale: 0.8, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.8, opacity: 0 }}
            transition={DAWN_SNAPPY}
            className="inline-flex items-center gap-1"
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{label ?? t("common.copy")}</span>
          </motion.span>
        )}
      </AnimatePresence>
    </motion.button>
  );
}

/* ==================== DawnToast (Severity-Aware) ==================== */
export interface ToastPayload {
  message: string;
  tone: "info" | "success" | "error";
}

export function DawnToast({ toast }: { toast: ToastPayload | null }) {
  return (
    <AnimatePresence>
      {toast && (
        <motion.div
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live={toast.tone === "error" ? "assertive" : "polite"}
          initial={{ y: 24, opacity: 0, scale: 0.96 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 16, opacity: 0, scale: 0.96 }}
          transition={DAWN_SPRING}
          className={cn(
            "pointer-events-none fixed bottom-20 left-1/2 z-[70] w-max max-w-[90vw] -translate-x-1/2 rounded-2xl border px-4 py-2.5 text-xs font-medium shadow-xl lg:bottom-6 lg:left-auto lg:right-6 lg:translate-x-0",
            toast.tone === "error"
              ? "border-rose-500/50 bg-rose-600 text-white"
              : toast.tone === "success"
                ? "border-emerald-500/40 bg-emerald-600 text-white"
                : "border-[var(--dawn-border-strong)] bg-[var(--dawn-ink)] text-[var(--dawn-ink-fg)]"
          )}
        >
          {toast.message}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
