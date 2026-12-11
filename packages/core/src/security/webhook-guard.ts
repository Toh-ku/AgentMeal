import { AppError } from "../errors.js";

export interface WebhookUrlGuardOptions {
  /**
   * Test-only escape hatch for local deterministic HTTP servers.
   * Production code MUST leave this false/undefined.
   */
  allowInsecureLocalForTest?: boolean;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
];

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function isPrivateOrReservedIpv4(ipv4: string): boolean {
  const num = parseIpv4ToUint32(ipv4);
  if (num === null) return true; // fail-safe

  const a = (num >>> 24) & 0xff;
  const b = (num >>> 16) & 0xff;
  const c = (num >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved & broadcast

  return false;
}

function expandIpv6ToWords(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0]!.toLowerCase();
  let ip = withoutZone;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const ipv4Num = parseIpv4ToUint32(ip.slice(lastColon + 1));
    if (ipv4Num === null) return null;
    const hi = ((ipv4Num >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Num & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  const fullParts =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;

  if (fullParts.length !== 8) return null;
  const words: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return true;

  if (trimmed.includes(".")) {
    if (!trimmed.includes(":")) {
      return isPrivateOrReservedIpv4(trimmed);
    }
  }

  if (trimmed.includes(":")) {
    const words = expandIpv6ToWords(trimmed);
    if (!words) return true; // fail-safe

    const isAllZero = words.every((w) => w === 0);
    if (isAllZero) return true; // :: unspecified

    const isLoopback =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped IPv6 ::ffff:0:0/96 or IPv4-compatible ::/96
    const isIpv4Mapped =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      (words[5] === 0xffff || words[5] === 0);
    if (isIpv4Mapped) {
      const a = (words[6]! >>> 8) & 0xff;
      const b = words[6]! & 0xff;
      const c = (words[7]! >>> 8) & 0xff;
      const d = words[7]! & 0xff;
      return isPrivateOrReservedIpv4(`${a}.${b}.${c}.${d}`);
    }

    const first = words[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (first === 0x2001 && words[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    if (first === 0x0064 && words[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64 well-known prefix

    return false;
  }

  return true; // fail-safe for unrecognized literal
}

function isIpLiteralHostname(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (bare.includes(":")) return true;
  if (/^\d+(?:\.\d+)*$/.test(bare)) return true;
  if (/^0x[0-9a-f]+$/i.test(bare)) return true;
  return false;
}

export function validateWebhookUrlSyntax(
  rawUrl: string,
  options?: WebhookUrlGuardOptions,
): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Webhook URL 格式无效，请填写合法的 HTTPS 地址。",
      statusCode: 400,
      retryable: false,
    });
  }

  const allowInsecure = options?.allowInsecureLocalForTest === true;

  if (parsed.protocol !== "https:" && !(allowInsecure && parsed.protocol === "http:")) {
    throw new AppError({
      code: "SSRF_BLOCKED",
      message: "出于安全限制，临期提醒 Webhook 仅支持 HTTPS 协议地址。",
      statusCode: 400,
      retryable: false,
    });
  }

  if (parsed.username || parsed.password) {
    throw new AppError({
      code: "SSRF_BLOCKED",
      message: "Webhook URL 不允许内嵌用户名或密码，请使用独立鉴权密钥字段。",
      statusCode: 400,
      retryable: false,
    });
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Webhook URL 缺少主机名。",
      statusCode: 400,
      retryable: false,
    });
  }

  if (!allowInsecure) {
    if (
      BLOCKED_HOSTNAMES.has(host) ||
      BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
      throw new AppError({
        code: "SSRF_BLOCKED",
        message: "安全拦截：禁止向本机回环或内网域名发送 Webhook 请求。",
        statusCode: 400,
        retryable: false,
      });
    }

    if (isIpLiteralHostname(host) && isPrivateOrReservedIp(host)) {
      throw new AppError({
        code: "SSRF_BLOCKED",
        message: "安全拦截：禁止向回环地址、局域网私网或云元数据 IP 发送 Webhook 请求。",
        statusCode: 400,
        retryable: false,
      });
    }
  }

  return parsed;
}

export function assertSafeResolvedIps(
  ips: string[],
  hostname: string,
  options?: WebhookUrlGuardOptions,
): void {
  if (options?.allowInsecureLocalForTest === true) {
    return;
  }

  if (ips.length === 0) {
    throw new AppError({
      code: "SSRF_BLOCKED",
      message: `无法解析 Webhook 目标域名（${hostname}），已中止请求。`,
      statusCode: 400,
      retryable: true,
    });
  }

  for (const ip of ips) {
    if (isPrivateOrReservedIp(ip)) {
      throw new AppError({
        code: "SSRF_BLOCKED",
        message: "安全拦截：目标域名解析到了回环、私网或保留 IP 段，已阻止出站请求。",
        statusCode: 400,
        retryable: false,
      });
    }
  }
}

export function maskWebhookUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    const hasPathOrQuery =
      (parsed.pathname && parsed.pathname !== "/") || parsed.search.length > 0;
    return hasPathOrQuery
      ? `${parsed.protocol}//${parsed.host}/…`
      : `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "***";
  }
}
