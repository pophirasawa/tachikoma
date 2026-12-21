import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check } from "lucide-react";
import { cn } from "./cn";

export function DawnMarkdown({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "dawn-markdown space-y-3 text-sm leading-7 text-[var(--dawn-text)] [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:rounded-none",
        className
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => (
            <h1 className="border-b border-[var(--dawn-border)] pb-2 text-lg font-bold tracking-tight text-[var(--dawn-text)] sm:text-xl">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="pt-2 text-base font-semibold tracking-tight text-[var(--dawn-text)]">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="pt-1 text-sm font-semibold text-[var(--dawn-text)]">{children}</h3>
          ),
          p: ({ children }) => (
            <p className="max-w-[74ch] text-sm leading-7 text-[var(--dawn-text-muted)]">{children}</p>
          ),
          ul: ({ className: ulClass, children }) => {
            const isTaskList = Boolean(ulClass && ulClass.includes("contains-task-list"));
            return (
              <ul
                className={cn(
                  "max-w-[74ch] space-y-1 text-sm text-[var(--dawn-text-muted)]",
                  isTaskList ? "list-none pl-1" : "list-disc pl-5"
                )}
              >
                {children}
              </ul>
            );
          },
          ol: ({ children }) => (
            <ol className="max-w-[74ch] list-decimal space-y-1 pl-5 text-sm text-[var(--dawn-text-muted)]">
              {children}
            </ol>
          ),
          li: ({ children }) => <li className="leading-6">{children}</li>,
          input: ({ checked, type }) =>
            type === "checkbox" ? (
              <span
                aria-hidden="true"
                className={cn(
                  "mr-2 inline-flex h-4 w-4 translate-y-0.5 items-center justify-center rounded border align-baseline",
                  checked
                    ? "border-blue-600 bg-blue-600 text-white"
                    : "border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-2)]"
                )}
              >
                {checked && <Check className="h-3 w-3" />}
              </span>
            ) : null,
          blockquote: ({ children }) => (
            <blockquote className="max-w-[74ch] rounded-xl border border-[var(--dawn-border)] bg-[var(--dawn-surface-2)] px-3.5 py-2.5 text-xs italic text-[var(--dawn-text-muted)]">
              {children}
            </blockquote>
          ),
          a: ({ href, children }) => {
            const safeHref = href && /^(https?:\/\/|mailto:|#)/i.test(href) ? href : undefined;
            if (!safeHref) return <span>{children}</span>;
            return (
              <a
                href={safeHref}
                target="_blank"
                rel="noreferrer noopener"
                className="text-blue-600 underline decoration-blue-500/40 underline-offset-2 hover:decoration-blue-500 dark:text-blue-400"
              >
                {children}
              </a>
            );
          },
          code: ({ children }) => (
            <code className="rounded-md bg-[var(--dawn-surface-2)] px-1.5 py-0.5 font-mono text-xs text-[var(--dawn-text)]">
              {children}
            </code>
          ),
          pre: ({ children }) => (
            <pre className="dawn-code overflow-x-auto rounded-xl p-3.5 font-mono text-xs leading-6 text-[var(--dawn-text)]">
              {children}
            </pre>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto rounded-xl border border-[var(--dawn-border)]">
              <table className="w-full text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="border-b border-[var(--dawn-border)] bg-[var(--dawn-surface-2)] text-[11px] font-semibold uppercase tracking-wider text-[var(--dawn-text-muted)]">
              {children}
            </thead>
          ),
          th: ({ children }) => <th className="px-3 py-2">{children}</th>,
          td: ({ children }) => (
            <td className="border-t border-[var(--dawn-border)] px-3 py-2 text-[var(--dawn-text-muted)]">
              {children}
            </td>
          ),
          hr: () => <hr className="my-3 border-[var(--dawn-border)]" />,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
