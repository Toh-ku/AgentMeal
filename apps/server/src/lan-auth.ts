import crypto from "node:crypto";

export const LAN_SESSION_COOKIE_NAME = "agentmeal_session";
export const MIN_LAN_PASSPHRASE_LENGTH = 8;
const SESSION_TTL_SECONDS = 86_400; // 24h

export interface LanAuthOptions {
  enabled: boolean;
  passphrase: string;
}

export interface ParsedLanCliOptions {
  lanMode: boolean;
  hostname: string;
  passphrase: string;
  generatedPassphrase: boolean;
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export function validateLanPassphrase(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_LAN_PASSPHRASE_LENGTH) {
    throw new Error(
      `LAN 模式必须配置至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位访问口令（AGENTMEAL_LAN_PASSPHRASE），已拒绝无保护监听 0.0.0.0。`,
    );
  }
  return trimmed;
}

export function parseLanCliOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): ParsedLanCliOptions {
  const lanFlag =
    argv.includes("--lan") ||
    env.AGENTMEAL_LAN === "1" ||
    env.AGENTMEAL_LAN?.toLowerCase() === "true";

  if (!lanFlag) {
    return {
      lanMode: false,
      hostname: "127.0.0.1",
      passphrase: "",
      generatedPassphrase: false,
    };
  }

  const configured = env.AGENTMEAL_LAN_PASSPHRASE;
  if (configured !== undefined) {
    return {
      lanMode: true,
      hostname: "0.0.0.0",
      passphrase: validateLanPassphrase(configured),
      generatedPassphrase: false,
    };
  }

  const generated = crypto.randomBytes(12).toString("hex");
  return {
    lanMode: true,
    hostname: "0.0.0.0",
    passphrase: generated,
    generatedPassphrase: true,
  };
}

export class LanAuthManager {
  readonly enabled: boolean;
  private readonly passphrase: string;
  private readonly hmacSecret: Buffer;

  constructor(options?: LanAuthOptions) {
    if (!options?.enabled) {
      this.enabled = false;
      this.passphrase = "";
      this.hmacSecret = Buffer.alloc(0);
      return;
    }

    this.enabled = true;
    this.passphrase = validateLanPassphrase(options.passphrase);
    this.hmacSecret = crypto.randomBytes(32);
  }

  verifyPassphrase(candidate: string): boolean {
    if (!this.enabled) return true;
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    return constantTimeEquals(trimmed, this.passphrase);
  }

  issueSessionCookie(nowMs: number = Date.now()): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const expiresAtSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
    const payload = `${nonce}.${expiresAtSec}`;
    const sig = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(payload, "utf8")
      .digest("hex");
    const token = `${payload}.${sig}`;
    return `${LAN_SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
  }

  clearSessionCookie(): string {
    return `${LAN_SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  verifySessionToken(token: string, nowMs: number = Date.now()): boolean {
    if (!this.enabled) return true;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [nonce, expStr, providedSig] = parts;
    if (!nonce || !expStr || !providedSig) return false;

    const expSec = Number(expStr);
    if (!Number.isInteger(expSec) || expSec <= Math.floor(nowMs / 1000)) {
      return false;
    }

    const payload = `${nonce}.${expStr}`;
    const expectedSig = crypto
      .createHmac("sha256", this.hmacSecret)
      .update(payload, "utf8")
      .digest("hex");

    return constantTimeEquals(providedSig, expectedSig);
  }

  isRequestAuthenticated(headers: Headers, nowMs: number = Date.now()): boolean {
    if (!this.enabled) return true;

    const authHeader = headers.get("authorization");
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (this.verifyPassphrase(bearer)) {
        return true;
      }
    }

    const cookieHeader = headers.get("cookie");
    if (cookieHeader) {
      const token = extractCookieValue(cookieHeader, LAN_SESSION_COOKIE_NAME);
      if (token && this.verifySessionToken(token, nowMs)) {
        return true;
      }
    }

    return false;
  }
}

function extractCookieValue(cookieHeader: string, name: string): string | null {
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}
