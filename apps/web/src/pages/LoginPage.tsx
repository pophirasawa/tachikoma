import { useState, type FormEvent } from "react";
import { Lock, ArrowRight } from "lucide-react";
import { api } from "../api";
import { TachikomaLogo } from "../components/TachikomaLogo";
import {
  DawnButton,
  DawnCard,
  DawnInput,
  DawnLabel,
  DawnLangToggle,
  DawnThemeToggle,
  useI18n,
} from "../components/dawn";

export function LoginPage({ onSuccess }: { onSuccess: (username: string) => void }) {
  const { t } = useI18n();
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await api<{ ok: boolean; username: string }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      onSuccess(res.username);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="fixed right-4 top-4 z-10 flex items-center gap-2">
        <DawnLangToggle />
        <DawnThemeToggle />
      </div>

      <div className="w-full max-w-sm">
        <DawnCard className="p-6 sm:p-8 shadow-xl">
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--dawn-border-strong)] bg-[var(--dawn-surface-2)]">
              <TachikomaLogo size={32} />
            </div>
            <h1 className="text-lg font-bold tracking-tight text-[var(--dawn-text)]">
              Tachikoma
            </h1>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <DawnLabel>{t("login.username")}</DawnLabel>
              <DawnInput
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                required
              />
            </div>

            <div>
              <DawnLabel>{t("login.password")}</DawnLabel>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dawn-text-subtle)]" />
                <DawnInput
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("login.passwordPlaceholder")}
                  className="pl-10"
                  autoComplete="current-password"
                  required
                />
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-300">
                {error}
              </div>
            )}

            <DawnButton
              type="submit"
              variant="primary"
              size="lg"
              loading={loading}
              className="w-full"
            >
              <span>{loading ? t("login.signingIn") : t("login.submit")}</span>
              {!loading && <ArrowRight className="h-4 w-4" />}
            </DawnButton>
          </form>
        </DawnCard>
      </div>
    </div>
  );
}
