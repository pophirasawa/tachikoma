import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Moon, Sun } from "lucide-react";
import { DAWN_SPRING } from "./cn";
import { useI18n } from "./I18nProvider";

type Theme = "dark" | "light";

const ThemeCtx = createContext<{ theme: Theme; toggle: () => void }>({
  theme: "dark",
  toggle: () => {},
});

export function DawnThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem("tachikoma-theme");
    if (saved === "light" || saved === "dark") return saved;
    return "dark";
  });

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", theme === "dark" ? "#09090B" : "#F6F6F7");
    }
    localStorage.setItem("tachikoma-theme", theme);
  }, [theme]);

  const toggle = () => setTheme((t) => (t === "dark" ? "light" : "dark"));

  return <ThemeCtx.Provider value={{ theme, toggle }}>{children}</ThemeCtx.Provider>;
}

export function useDawnTheme() {
  return useContext(ThemeCtx);
}

export function DawnThemeToggle() {
  const { theme, toggle } = useDawnTheme();
  const { lang } = useI18n();

  return (
    <motion.button
      type="button"
      onClick={toggle}
      whileTap={{ scale: 0.92 }}
      transition={DAWN_SPRING}
      aria-label="Toggle Light/Dark theme"
      title={
        theme === "dark"
          ? lang === "zh"
            ? "切换到晨曦浅色模式"
            : "Switch to Dawn Light"
          : lang === "zh"
            ? "切换到夜幕深色模式"
            : "Switch to Obsidian Dark"
      }
      className="dawn-surface relative flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl text-[var(--dawn-text-muted)] transition-colors hover:border-[var(--dawn-border-strong)] hover:text-[var(--dawn-text)] cursor-pointer"
    >
      <AnimatePresence mode="wait" initial={false}>
        {theme === "dark" ? (
          <motion.span
            key="moon"
            initial={{ y: -14, opacity: 0, rotate: -45 }}
            animate={{ y: 0, opacity: 1, rotate: 0 }}
            exit={{ y: 14, opacity: 0, rotate: 45 }}
            transition={DAWN_SPRING}
          >
            <Moon className="h-4 w-4" />
          </motion.span>
        ) : (
          <motion.span
            key="sun"
            initial={{ y: -14, opacity: 0, rotate: -45 }}
            animate={{ y: 0, opacity: 1, rotate: 0 }}
            exit={{ y: 14, opacity: 0, rotate: 45 }}
            transition={DAWN_SPRING}
          >
            <Sun className="h-4 w-4" />
          </motion.span>
        )}
      </AnimatePresence>
    </motion.button>
  );
}
