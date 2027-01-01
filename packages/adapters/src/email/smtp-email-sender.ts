import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { AppError, type EmailSender, type SendEmailMessage } from "@agent-meal/core";

export const DEFAULT_SMTP_TIMEOUT_MS = 8_000;

export interface SmtpEmailSenderConfig {
  host: string;
  port: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from: string;
  timeoutMs?: number;
  requireTls?: boolean;
  ignoreTls?: boolean;
  rejectUnauthorized?: boolean;
  clientHostname?: string;
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

function assertSafeHeaderValue(field: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `邮件头字段 ${field} 包含非法字符。`,
      statusCode: 400,
    });
  }
  return trimmed;
}

function extractEnvelopeAddress(addressHeader: string): string {
  const safe = assertSafeHeaderValue("address", addressHeader);
  const angleMatch = safe.match(/<([^<>]+)>/);
  const raw = (angleMatch ? angleMatch[1]! : safe).trim();
  if (!raw || /[\s\r\n<>]/.test(raw) || !raw.includes("@")) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "邮件发件人或收件人地址格式无效。",
      statusCode: 400,
    });
  }
  return raw;
}

function encodeMimeHeaderUtf8(value: string): string {
  const safe = assertSafeHeaderValue("subject", value);
  if (/^[\x20-\x7e]*$/.test(safe)) {
    return safe;
  }
  return `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

function wrapBase64(input: string): string {
  const encoded = Buffer.from(input, "utf8").toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) {
    chunks.push(encoded.slice(i, i + 76));
  }
  return chunks.join("\r\n");
}

function buildMimeMessage(params: {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  domain: string;
}): string {
  const safeFrom = assertSafeHeaderValue("From", params.from);
  const safeTo = assertSafeHeaderValue("To", params.to);
  const encodedSubject = encodeMimeHeaderUtf8(params.subject);
  const msgId = `<${crypto.randomBytes(12).toString("hex")}@${params.domain}>`;
  const dateHeader = new Date().toUTCString();

  const headers = [
    `Date: ${dateHeader}`,
    `Message-ID: ${msgId}`,
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
  ];

  let body: string;
  if (params.html) {
    const boundary = `----=_AgentMeal_${crypto.randomBytes(10).toString("hex")}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(params.text),
      `--${boundary}`,
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(params.html),
      `--${boundary}--`,
    ].join("\r\n");
  } else {
    headers.push('Content-Type: text/plain; charset="utf-8"');
    headers.push("Content-Transfer-Encoding: base64");
    body = wrapBase64(params.text);
  }

  const raw = `${headers.join("\r\n")}\r\n\r\n${body}`;
  // RFC 5321 Section 4.5.2 dot-stuffing
  return raw.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

class SmtpClientSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private pendingLines: string[] = [];
  private closed = false;
  private socketError: Error | null = null;
  private waiter:
    | { resolve: (res: SmtpResponse) => void; reject: (err: Error) => void }
    | null = null;
  private readonly onDataBound: (chunk: Buffer) => void;
  private readonly onErrorBound: (err: Error) => void;
  private readonly onCloseBound: () => void;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.onDataBound = (chunk) => this.handleData(chunk);
    this.onErrorBound = (err) => this.handleError(err);
    this.onCloseBound = () => this.handleClose();
    this.attachSocket(socket);
  }

  private attachSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.on("data", this.onDataBound);
    socket.on("error", this.onErrorBound);
    socket.on("close", this.onCloseBound);
  }

  private detachSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.off("data", this.onDataBound);
    socket.off("error", this.onErrorBound);
    socket.off("close", this.onCloseBound);
  }

  private handleData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    this.tryFlushResponse();
  }

  private handleError(err: Error): void {
    this.socketError = err;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  private handleClose(): void {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(this.socketError ?? new Error("SMTP connection closed unexpectedly"));
    }
  }

  private tryFlushResponse(): void {
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length === 0) continue;
      this.pendingLines.push(line);

      const match = line.match(/^(\d{3})([ -])(.*)$/);
      if (match && match[2] === " ") {
        const res: SmtpResponse = {
          code: Number(match[1]),
          lines: [...this.pendingLines],
        };
        this.pendingLines = [];
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.resolve(res);
          return;
        }
      }
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.socketError) {
      return Promise.reject(this.socketError);
    }
    if (this.closed) {
      return Promise.reject(new Error("SMTP connection already closed"));
    }
    return new Promise<SmtpResponse>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.tryFlushResponse();
    });
  }

  async sendCommand(cmd: string): Promise<SmtpResponse> {
    if (this.closed) {
      throw this.socketError ?? new Error("SMTP connection closed");
    }
    const responsePromise = this.readResponse();
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${cmd}\r\n`, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    return responsePromise;
  }

  async sendDataPayload(dotStuffedPayload: string): Promise<SmtpResponse> {
    if (this.closed) {
      throw this.socketError ?? new Error("SMTP connection closed");
    }
    const responsePromise = this.readResponse();
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${dotStuffedPayload}\r\n.\r\n`, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    return responsePromise;
  }

  async upgradeToTls(
    servername: string,
    rejectUnauthorized: boolean,
  ): Promise<void> {
    const plainSocket = this.socket;
    this.detachSocket(plainSocket);
    this.buffer = "";
    this.pendingLines = [];

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect(
        {
          socket: plainSocket,
          servername,
          rejectUnauthorized,
        },
        () => resolve(upgraded),
      );
      upgraded.once("error", reject);
    });

    this.socket = tlsSocket;
    this.attachSocket(tlsSocket);
  }

  destroy(): void {
    this.closed = true;
    this.detachSocket(this.socket);
    this.socket.destroy();
  }
}

function assertSmtpCode(
  res: SmtpResponse,
  expectedCodes: number[],
  step: string,
): void {
  if (!expectedCodes.includes(res.code)) {
    throw new AppError({
      code: "EMAIL_DELIVERY_FAILED",
      message: `SMTP ${step} 失败 (code ${res.code})`,
      statusCode: 503,
      retryable: res.code >= 400 && res.code < 500,
    });
  }
}

/**
 * Zero-dependency standards-compliant SMTP sender built on Node `node:net` and `node:tls`.
 * Supports implicit TLS (port 465), explicit STARTTLS (port 587), AUTH PLAIN / AUTH LOGIN,
 * UTF-8 Base64 MIME headers & multipart/alternative bodies, dot-stuffing, and hard timeouts.
 */
export class SmtpEmailSender implements EmailSender {
  readonly providerName = "smtp";
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly user?: string;
  private readonly pass?: string;
  private readonly from: string;
  private readonly timeoutMs: number;
  private readonly requireTls: boolean;
  private readonly ignoreTls: boolean;
  private readonly rejectUnauthorized: boolean;
  private readonly clientHostname: string;

  constructor(config: SmtpEmailSenderConfig) {
    this.host = config.host.trim();
    this.port = Math.floor(config.port);
    this.secure = config.secure ?? this.port === 465;
    this.user = config.user?.trim() || undefined;
    this.pass = config.pass ?? undefined;
    this.from = assertSafeHeaderValue("EMAIL_FROM", config.from);
    this.timeoutMs = Math.max(
      1_000,
      Math.floor(config.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS),
    );
    this.requireTls = config.requireTls ?? false;
    this.ignoreTls = config.ignoreTls ?? false;
    this.rejectUnauthorized = config.rejectUnauthorized ?? true;
    this.clientHostname = config.clientHostname?.trim() || "agentmeal.local";
  }

  async send(message: SendEmailMessage): Promise<void> {
    const mailFrom = extractEnvelopeAddress(this.from);
    const rcptTo = extractEnvelopeAddress(message.to);
    const fromDomain = mailFrom.split("@")[1] ?? this.clientHostname;
    const mimeBody = buildMimeMessage({
      from: this.from,
      to: rcptTo,
      subject: message.subject,
      text: message.text,
      html: message.html,
      domain: fromDomain,
    });

    let session: SmtpClientSession | null = null;
    const destroySession = () => {
      session?.destroy();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;

    const abortError = new AppError({
      code: "EMAIL_DELIVERY_FAILED",
      message: "邮件发送超时或已取消，请稍后重试。",
      statusCode: 503,
      retryable: true,
    });

    let onAbort: (() => void) | undefined;

    const run = async (): Promise<void> => {
      if (message.signal?.aborted) {
        throw abortError;
      }

      const socket = await new Promise<net.Socket | tls.TLSSocket>(
        (resolve, reject) => {
          const sock = this.secure
            ? tls.connect({
                host: this.host,
                port: this.port,
                servername: this.host,
                rejectUnauthorized: this.rejectUnauthorized,
              })
            : net.connect({
                host: this.host,
                port: this.port,
              });

          const readyEvent = this.secure ? "secureConnect" : "connect";
          const onReady = () => {
            sock.off("error", onErr);
            resolve(sock);
          };
          const onErr = (err: Error) => {
            sock.off(readyEvent, onReady);
            reject(err);
          };
          sock.once(readyEvent, onReady);
          sock.once("error", onErr);
        },
      );

      session = new SmtpClientSession(socket);
      const greeting = await session.readResponse();
      assertSmtpCode(greeting, [220], "greeting");

      let ehlo = await session.sendCommand(`EHLO ${this.clientHostname}`);
      assertSmtpCode(ehlo, [250], "EHLO");

      const supportsStartTls = ehlo.lines.some((line) =>
        /^250[ -]STARTTLS\b/i.test(line),
      );
      if (!this.secure && !this.ignoreTls && supportsStartTls) {
        const startTlsRes = await session.sendCommand("STARTTLS");
        assertSmtpCode(startTlsRes, [220], "STARTTLS");
        await session.upgradeToTls(this.host, this.rejectUnauthorized);
        ehlo = await session.sendCommand(`EHLO ${this.clientHostname}`);
        assertSmtpCode(ehlo, [250], "EHLO after STARTTLS");
      } else if (!this.secure && this.requireTls) {
        throw new AppError({
          code: "EMAIL_DELIVERY_FAILED",
          message: "SMTP 服务器不支持必需的 STARTTLS 加密传输。",
          statusCode: 503,
          retryable: false,
        });
      }

      if (this.user && this.pass !== undefined) {
        const authLine = ehlo.lines.find((line) => /^250[ -]AUTH\b/i.test(line));
        const mechanisms = authLine ? authLine.toUpperCase() : "PLAIN LOGIN";
        if (mechanisms.includes("PLAIN")) {
          const token = Buffer.from(
            `\0${this.user}\0${this.pass}`,
            "utf8",
          ).toString("base64");
          const authRes = await session.sendCommand(`AUTH PLAIN ${token}`);
          assertSmtpCode(authRes, [235], "AUTH PLAIN");
        } else {
          const initRes = await session.sendCommand("AUTH LOGIN");
          assertSmtpCode(initRes, [334], "AUTH LOGIN");
          const userRes = await session.sendCommand(
            Buffer.from(this.user, "utf8").toString("base64"),
          );
          assertSmtpCode(userRes, [334], "AUTH LOGIN username");
          const passRes = await session.sendCommand(
            Buffer.from(this.pass, "utf8").toString("base64"),
          );
          assertSmtpCode(passRes, [235], "AUTH LOGIN password");
        }
      }

      const fromRes = await session.sendCommand(`MAIL FROM:<${mailFrom}>`);
      assertSmtpCode(fromRes, [250], "MAIL FROM");

      const rcptRes = await session.sendCommand(`RCPT TO:<${rcptTo}>`);
      assertSmtpCode(rcptRes, [250, 251], "RCPT TO");

      const dataRes = await session.sendCommand("DATA");
      assertSmtpCode(dataRes, [354], "DATA");

      const sentRes = await session.sendDataPayload(mimeBody);
      assertSmtpCode(sentRes, [250], "DATA end");

      await session.sendCommand("QUIT").catch(() => {});
    };

    try {
      await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            destroySession();
            reject(abortError);
          }, this.timeoutMs);
          timer.unref?.();

          if (message.signal) {
            onAbort = () => {
              destroySession();
              reject(abortError);
            };
            message.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "EMAIL_DELIVERY_FAILED",
        message: "SMTP 邮件发送失败，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (message.signal && onAbort) {
        message.signal.removeEventListener("abort", onAbort);
      }
      destroySession();
    }
  }
}
