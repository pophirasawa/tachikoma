import crypto from "node:crypto";

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function buildAgentTokenEnvVar(agentName: string): string {
  const encoded = agentName.toUpperCase().replace(/-/g, "_").replace(/[^A-Z0-9_]/g, "");
  const suffix = sha256Hex(agentName).slice(0, 4).toUpperCase();
  return `TACHIKOMA_TOKEN_${encoded}_${suffix}`;
}

export function generateAgentUid(): string {
  return `agt_${crypto.randomBytes(8).toString("hex")}`;
}

export function generateAgentToken(): { raw: string; prefix: string; hash: string } {
  const raw = `tachi_${crypto.randomBytes(28).toString("hex")}`;
  return {
    raw,
    prefix: raw.slice(0, 12),
    hash: sha256Hex(raw),
  };
}

export function generateInviteToken(): { raw: string; prefix: string; hash: string } {
  const raw = `tkjoin_${crypto.randomBytes(24).toString("hex")}`;
  return {
    raw,
    prefix: raw.slice(0, 14),
    hash: sha256Hex(raw),
  };
}

export function generatePairingCode(): string {
  // 2-digit visual code + 4 hex chars for headless pairing verification
  const num = crypto.randomInt(10, 99);
  const suffix = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `${num}-${suffix}`;
}

export function generatePairingSecret(): { raw: string; hash: string } {
  const raw = `tkpair_${crypto.randomBytes(24).toString("hex")}`;
  return { raw, hash: sha256Hex(raw) };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signSessionToken(
  payload: { username: string; iat: number; exp: number; epoch?: number },
  secret: string
): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  secret: string,
  expectedEpoch?: number
): { username: string; iat: number; exp: number; epoch?: number } | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    if (
      expectedEpoch !== undefined &&
      expectedEpoch > 1 &&
      (typeof parsed.epoch !== "number" || parsed.epoch !== expectedEpoch)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function encryptSecret(plaintext: string, secret: string): string {
  const key = crypto.createHmac("sha256", secret).update("tachikoma-invite-enc-v1").digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

export function decryptSecret(
  ciphertext: string | null | undefined,
  secret: string
): string | null {
  if (!ciphertext || !ciphertext.startsWith("v1:")) return null;
  const parts = ciphertext.split(":");
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1]!, "hex");
    const tag = Buffer.from(parts[2]!, "hex");
    const enc = Buffer.from(parts[3]!, "hex");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const key = crypto.createHmac("sha256", secret).update("tachikoma-invite-enc-v1").digest();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
