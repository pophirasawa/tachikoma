import {
  Children,
  Fragment,
  isValidElement,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type InputHTMLAttributes,
  type LabelHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { motion } from "motion/react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { cn, DAWN_SNAPPY } from "./cn";

/* ==================== DawnButton ==================== */
export interface DawnButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger" | "subtle";
  size?: "xs" | "sm" | "md" | "lg";
  loading?: boolean;
  iconOnly?: boolean;
}

const BTN_VARIANTS: Record<NonNullable<DawnButtonProps["variant"]>, string> = {
  primary:
    "bg-[var(--dawn-ink)] text-[var(--dawn-ink-fg)] border border-transparent shadow-sm hover:opacity-90",
  secondary:
    "bg-[var(--dawn-surface)] text-[var(--dawn-text)] border border-[var(--dawn-border-strong)] shadow-xs hover:bg-[var(--dawn-surface-2)]",
  subtle:
    "bg-[var(--dawn-surface-2)] text-[var(--dawn-text)] border border-transparent hover:bg-[var(--dawn-surface-hover)]",
  ghost:
    "bg-transparent text-[var(--dawn-text-muted)] border border-transparent hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)]",
  danger:
    "bg-rose-500/12 text-rose-500 dark:text-rose-400 border border-rose-500/30 hover:bg-rose-500/20",
};

const BTN_SIZES: Record<NonNullable<DawnButtonProps["size"]>, string> = {
  xs: "h-7 px-2 text-[11px] rounded-lg gap-1",
  sm: "h-8 px-3 text-xs rounded-xl gap-1.5",
  md: "h-9 px-3.5 text-xs sm:text-sm rounded-xl gap-2",
  lg: "h-11 px-5 text-sm rounded-xl gap-2",
};

export function DawnButton({
  variant = "secondary",
  size = "md",
  loading = false,
  iconOnly = false,
  className,
  disabled,
  children,
  ...rest
}: DawnButtonProps) {
  return (
    <motion.button
      whileTap={disabled || loading ? undefined : { scale: 0.965 }}
      transition={DAWN_SNAPPY}
      disabled={disabled || loading}
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:pointer-events-none disabled:opacity-45 select-none cursor-pointer",
        BTN_VARIANTS[variant],
        BTN_SIZES[size],
        iconOnly && (size === "xs" ? "w-7 px-0" : size === "sm" ? "w-8 px-0" : "w-9 px-0"),
        className
      )}
      {...(rest as Record<string, unknown>)}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      {children}
    </motion.button>
  );
}

/* ==================== DawnCard ==================== */
export function DawnCard({
  children,
  className,
  interactive = false,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  interactive?: boolean;
  onClick?: () => void;
}) {
  if (interactive) {
    return (
      <motion.button
        type="button"
        onClick={onClick}
        whileHover={{ y: -2 }}
        whileTap={{ scale: 0.985 }}
        transition={DAWN_SNAPPY}
        className={cn(
          "dawn-surface w-full rounded-2xl p-4 sm:p-5 text-left transition-colors hover:border-[var(--dawn-border-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 cursor-pointer",
          className
        )}
      >
        {children}
      </motion.button>
    );
  }
  return (
    <div className={cn("dawn-surface rounded-2xl p-4 sm:p-5", className)}>
      {children}
    </div>
  );
}

/* ==================== DawnBadge ==================== */
export type DawnBadgeTone = "neutral" | "ink" | "success" | "warning" | "danger" | "info";

const BADGE_TONES: Record<DawnBadgeTone, string> = {
  neutral:
    "bg-[var(--dawn-surface-2)] text-[var(--dawn-text-muted)] border-[var(--dawn-border)]",
  ink: "bg-[var(--dawn-ink)] text-[var(--dawn-ink-fg)] border-transparent",
  success:
    "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
  warning:
    "bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25",
  danger:
    "bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25",
  info: "bg-blue-500/12 text-blue-700 dark:text-blue-300 border-blue-500/25",
};

export function DawnBadge({
  children,
  tone = "neutral",
  pulse = false,
  mono = false,
  className,
}: {
  children: ReactNode;
  tone?: DawnBadgeTone;
  pulse?: boolean;
  mono?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4",
        BADGE_TONES[tone],
        mono && "font-mono",
        className
      )}
    >
      {pulse && (
        <span className="relative flex h-1.5 w-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-current opacity-60" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      )}
      {children}
    </span>
  );
}

/* ==================== Dawn Form Controls ==================== */
const FIELD_BASE =
  "w-full rounded-xl border border-[var(--dawn-border-strong)] bg-[var(--dawn-surface)] px-3.5 py-2.5 text-base sm:text-sm text-[var(--dawn-text)] placeholder:text-[var(--dawn-text-subtle)] outline-none transition-all focus:border-blue-500/70 focus:ring-2 focus:ring-blue-500/15";

export function DawnLabel({
  children,
  className,
  ...rest
}: LabelHTMLAttributes<HTMLLabelElement> & {
  children: ReactNode;
  className?: string;
}) {
  return (
    <label
      className={cn(
        "mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--dawn-text-muted)]",
        className
      )}
      {...rest}
    >
      {children}
    </label>
  );
}

export function DawnInput({
  className,
  mono,
  ref,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean; ref?: Ref<HTMLInputElement> }) {
  return <input ref={ref} className={cn(FIELD_BASE, mono && "font-mono text-sm sm:text-xs", className)} {...rest} />;
}

export function DawnTextarea({
  className,
  mono,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }) {
  return (
    <textarea
      className={cn(FIELD_BASE, "resize-y", mono && "font-mono text-sm sm:text-xs", className)}
      {...rest}
    />
  );
}

const EMPTY_SELECT_SENTINEL = "__dawn_empty__";

interface ParsedSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

function flattenText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return flattenText(node.props.children);
  }
  return "";
}

function parseSelectOptions(children: ReactNode): ParsedSelectOption[] {
  const result: ParsedSelectOption[] = [];
  const seen = new Set<string>();

  const walk = (nodes: ReactNode) => {
    Children.forEach(nodes, (child) => {
      if (!isValidElement(child)) return;
      if (child.type === Fragment) {
        walk((child as ReactElement<{ children?: ReactNode }>).props.children);
        return;
      }
      if (child.type === "option") {
        const props = (
          child as ReactElement<{
            value?: string | number;
            disabled?: boolean;
            children?: ReactNode;
          }>
        ).props;
        const label = flattenText(props.children).trim();
        const value = props.value !== undefined ? String(props.value) : label;
        if (!seen.has(value)) {
          seen.add(value);
          result.push({ value, label: label || value, disabled: Boolean(props.disabled) });
        }
      }
    });
  };

  walk(children);
  return result;
}

export function DawnSelect({
  className,
  mono,
  children,
  value,
  defaultValue,
  onChange,
  disabled,
  id,
  name,
  "aria-label": ariaLabel,
}: SelectHTMLAttributes<HTMLSelectElement> & { mono?: boolean }) {
  const options = parseSelectOptions(children);
  const encode = (v: string) => (v === "" ? EMPTY_SELECT_SENTINEL : v);
  const decode = (v: string) => (v === EMPTY_SELECT_SENTINEL ? "" : v);

  const controlledVal =
    value !== undefined && value !== null ? String(value) : undefined;
  const fallbackVal =
    defaultValue !== undefined && defaultValue !== null
      ? String(defaultValue)
      : undefined;

  const selectedOpt =
    options.find((o) => o.value === (controlledVal ?? fallbackVal)) ?? options[0];

  const handleValueChange = (nextEncoded: string) => {
    const nextVal = decode(nextEncoded);
    if (onChange) {
      const synthetic = {
        target: { value: nextVal, name: name ?? "" },
        currentTarget: { value: nextVal, name: name ?? "" },
      } as ChangeEvent<HTMLSelectElement>;
      onChange(synthetic);
    }
  };

  return (
    <SelectPrimitive.Root
      value={
        controlledVal !== undefined && options.some((o) => o.value === controlledVal)
          ? encode(controlledVal)
          : undefined
      }
      defaultValue={
        controlledVal === undefined &&
        fallbackVal !== undefined &&
        options.some((o) => o.value === fallbackVal)
          ? encode(fallbackVal)
          : undefined
      }
      onValueChange={handleValueChange}
      disabled={disabled}
      name={name}
    >
      <SelectPrimitive.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          FIELD_BASE,
          "flex items-center justify-between gap-2 text-left cursor-pointer disabled:cursor-not-allowed disabled:opacity-45",
          mono && "font-mono text-sm sm:text-xs",
          className
        )}
      >
        <span className="min-w-0 flex-1 truncate">
          {selectedOpt ? selectedOpt.label : ""}
        </span>
        <SelectPrimitive.Icon asChild>
          <ChevronDown className="h-4 w-4 shrink-0 text-[var(--dawn-text-subtle)] transition-transform duration-150 [[data-state=open]>&]:rotate-180" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>

      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          data-dawn-popover="true"
          position="popper"
          sideOffset={6}
          collisionPadding={8}
          className="dawn-surface-elevated z-[80] min-w-[var(--radix-select-trigger-width)] max-w-[min(92vw,360px)] overflow-hidden rounded-xl p-1 shadow-xl"
        >
          <SelectPrimitive.Viewport className="max-h-64 overflow-y-auto overscroll-contain p-0.5">
            {options.map((opt) => (
              <SelectPrimitive.Item
                key={encode(opt.value)}
                value={encode(opt.value)}
                disabled={opt.disabled}
                className={cn(
                  "relative flex w-full select-none items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs text-[var(--dawn-text)] outline-none transition-colors cursor-pointer",
                  "data-[highlighted]:bg-[var(--dawn-surface-2)] data-[state=checked]:font-semibold",
                  "data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
                  mono && "font-mono"
                )}
              >
                <SelectPrimitive.ItemText>{opt.label}</SelectPrimitive.ItemText>
                <SelectPrimitive.ItemIndicator className="shrink-0 text-blue-600 dark:text-blue-400">
                  <Check className="h-3.5 w-3.5" />
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export function DawnEmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <DawnCard className="flex flex-col items-center justify-center py-12 text-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--dawn-surface-2)] text-[var(--dawn-text-muted)]">
        {icon}
      </div>
      <div className="text-sm font-semibold text-[var(--dawn-text)]">{title}</div>
      <p className="mt-1 max-w-sm text-xs text-[var(--dawn-text-muted)]">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </DawnCard>
  );
}

export function fallbackExecCopy(text: string, anchor?: HTMLElement | null): boolean {
  try {
    // Mount inside active Radix Dialog if present so FocusScope doesn't steal focus back
    const container =
      (anchor?.closest('[role="dialog"]') as HTMLElement | null) ??
      anchor?.parentElement ??
      document.body;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "1px";
    ta.style.height = "1px";
    ta.style.opacity = "0";
    container.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    try {
      return document.execCommand("copy");
    } finally {
      ta.remove();
      anchor?.focus({ preventScroll: true });
    }
  } catch {
    return false;
  }
}
