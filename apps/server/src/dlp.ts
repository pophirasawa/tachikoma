export interface DlpFinding {
  rule: string;
  preview: string;
}

export interface DlpScanResult {
  clean: boolean;
  findings: DlpFinding[];
  sanitized: string;
}

interface DlpRule {
  name: string;
  regex: RegExp;
}

const BUILTIN_RULES: DlpRule[] = [
  { name: "PRIVATE_KEY_BLOCK", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "OPENAI_KEY", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: "ANTHROPIC_KEY", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g },
  { name: "GITHUB_PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: "AWS_ACCESS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "GOOGLE_API_KEY", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "TACHIKOMA_TOKEN", regex: /\btachi_[0-9a-f]{32,}\b/g },
  { name: "TACHIKOMA_INVITE", regex: /\btkjoin_[0-9a-f]{32,}\b/g },
  { name: "TACHIKOMA_PAIR_SECRET", regex: /\btkpair_[0-9a-f]{32,}\b/g },
  { name: "BEARER_TOKEN", regex: /\bBearer\s+[A-Za-z0-9._~+/-]{28,}=*\b/g },
  {
    name: "DB_URL_PASSWORD",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]{6,}@[^\s]+/gi,
  },
];

export function scanAndSanitizeText(
  text: string,
  customPatterns: string[] = []
): DlpScanResult {
  const rules: DlpRule[] = [...BUILTIN_RULES];
  for (let i = 0; i < customPatterns.length; i++) {
    const p = customPatterns[i]?.trim();
    if (!p) continue;
    try {
      rules.push({ name: `CUSTOM_${i + 1}`, regex: new RegExp(p, "g") });
    } catch {
      // Ignore malformed custom regex
    }
  }

  const findings: DlpFinding[] = [];
  let sanitized = text;

  for (const rule of rules) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    sanitized = sanitized.replace(regex, (match) => {
      const preview =
        match.length > 14
          ? `${match.slice(0, 6)}...${match.slice(-4)}`
          : "[short-match]";
      findings.push({ rule: rule.name, preview });
      return `[REDACTED:${rule.name}]`;
    });
  }

  return {
    clean: findings.length === 0,
    findings,
    sanitized,
  };
}

export function scanObjectStrings<T>(
  input: T,
  mode: "block" | "redact" | "off",
  customPatterns: string[] = []
): { ok: boolean; value: T; findings: DlpFinding[] } {
  if (mode === "off") {
    return { ok: true, value: input, findings: [] };
  }

  const allFindings: DlpFinding[] = [];

  function walk(val: unknown): unknown {
    if (typeof val === "string") {
      const res = scanAndSanitizeText(val, customPatterns);
      if (!res.clean) {
        allFindings.push(...res.findings);
        return mode === "redact" ? res.sanitized : val;
      }
      return val;
    }
    if (Array.isArray(val)) {
      return val.map(walk);
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = walk(v);
      }
      return out;
    }
    return val;
  }

  const walked = walk(input) as T;
  if (mode === "block" && allFindings.length > 0) {
    return { ok: false, value: input, findings: allFindings };
  }
  return { ok: true, value: walked, findings: allFindings };
}
