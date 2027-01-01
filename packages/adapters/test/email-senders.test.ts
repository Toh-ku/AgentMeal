import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ResendEmailSender,
  SmtpEmailSender,
  createEmailSenderFromEnv,
} from "../src/email/index.js";

interface CapturedSmtpSession {
  commands: string[];
  data: string;
}

async function startMockSmtpServer(options?: {
  authMechanisms?: string;
  failRcptCode?: number;
  hangOnConnect?: boolean;
}): Promise<{
  port: number;
  sessions: CapturedSmtpSession[];
  close: () => Promise<void>;
}> {
  const sessions: CapturedSmtpSession[] = [];
  const server = net.createServer((socket) => {
    if (options?.hangOnConnect) {
      return;
    }
    const session: CapturedSmtpSession = { commands: [], data: "" };
    sessions.push(session);
    socket.write("220 mock.smtp.local ESMTP Ready\r\n");

    let buffer = "";
    let inData = false;
    let authLoginStep = 0;

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf("\r\n.\r\n");
          if (endIdx === -1) break;
          session.data = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }

        const idx = buffer.indexOf("\r\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        session.commands.push(line);

        if (authLoginStep === 1) {
          authLoginStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
          continue;
        }
        if (authLoginStep === 2) {
          authLoginStep = 0;
          socket.write("235 2.7.0 Authentication successful\r\n");
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          const authMech = options?.authMechanisms ?? "PLAIN LOGIN";
          socket.write(`250-mock.smtp.local\r\n250 AUTH ${authMech}\r\n`);
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper === "AUTH LOGIN") {
          authLoginStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          if (options?.failRcptCode) {
            socket.write(`${options.failRcptCode} 5.1.1 User unknown\r\n`);
          } else {
            socket.write("250 2.1.5 OK\r\n");
          }
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 Start mail input; end with <CRLF>.<CRLF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("500 Unknown command\r\n");
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    sessions,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("email adapters (SmtpEmailSender, ResendEmailSender, env factory)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  it("delivers UTF-8 multipart MIME email over real local SMTP with AUTH PLAIN", async () => {
    const smtp = await startMockSmtpServer({ authMechanisms: "PLAIN LOGIN" });
    closers.push(smtp.close);

    const sender = new SmtpEmailSender({
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      user: "bot@agentmeal.test",
      pass: "smtp-secret-pass",
      from: "AgentMeal <noreply@agentmeal.test>",
      timeoutMs: 3_000,
    });

    await sender.send({
      to: "alice@example.com",
      subject: "【AgentMeal】注册邮箱验证码：482910",
      text: "验证码：482910\n.leading dot line",
      html: "<p>验证码：<strong>482910</strong></p>",
    });

    expect(smtp.sessions).toHaveLength(1);
    const s = smtp.sessions[0]!;
    expect(s.commands.some((c) => c.startsWith("AUTH PLAIN "))).toBe(true);
    expect(s.commands).toContain("MAIL FROM:<noreply@agentmeal.test>");
    expect(s.commands).toContain("RCPT TO:<alice@example.com>");
    expect(s.data).toContain("Subject: =?UTF-8?B?");
    expect(s.data).toContain("multipart/alternative");
    expect(s.data).toContain(
      Buffer.from("验证码：482910\n.leading dot line", "utf8").toString("base64"),
    );
  });

  it("falls back to AUTH LOGIN when SMTP server only advertises LOGIN", async () => {
    const smtp = await startMockSmtpServer({ authMechanisms: "LOGIN" });
    closers.push(smtp.close);

    const sender = new SmtpEmailSender({
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      user: "login_user",
      pass: "login_pass",
      from: "noreply@agentmeal.test",
    });

    await sender.send({
      to: "bob@example.com",
      subject: "OTP 112233",
      text: "Your code is 112233",
    });

    expect(smtp.sessions[0]!.commands).toContain("AUTH LOGIN");
    expect(smtp.sessions[0]!.commands).toContain(
      Buffer.from("login_user", "utf8").toString("base64"),
    );
  });

  it("rejects CRLF header injection, handles 550 RCPT errors, and enforces hard timeout", async () => {
    const smtpErr = await startMockSmtpServer({ failRcptCode: 550 });
    closers.push(smtpErr.close);

    const sender = new SmtpEmailSender({
      host: "127.0.0.1",
      port: smtpErr.port,
      secure: false,
      from: "noreply@agentmeal.test",
    });

    await expect(
      sender.send({
        to: "bad@example.com\r\nBcc: evil@example.com",
        subject: "Test",
        text: "Body",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    await expect(
      sender.send({
        to: "missing@example.com",
        subject: "Test",
        text: "Body",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED", statusCode: 503 });

    const smtpHang = await startMockSmtpServer({ hangOnConnect: true });
    closers.push(smtpHang.close);
    const timeoutSender = new SmtpEmailSender({
      host: "127.0.0.1",
      port: smtpHang.port,
      secure: false,
      from: "noreply@agentmeal.test",
      timeoutMs: 1_000,
    });
    await expect(
      timeoutSender.send({
        to: "slow@example.com",
        subject: "Timeout",
        text: "Body",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_DELIVERY_FAILED", statusCode: 503 });
  });

  it("sends email via ResendEmailSender over real local HTTP and handles non-2xx responses", async () => {
    const received: Array<{
      auth: string | undefined;
      body: Record<string, unknown>;
    }> = [];
    let statusToReturn = 200;

    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        received.push({
          auth: req.headers.authorization,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.writeHead(statusToReturn, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "email_test_1" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const { port } = server.address() as AddressInfo;

    const sender = new ResendEmailSender({
      apiKey: "re_test_key_12345",
      from: "AgentMeal <noreply@agentmeal.test>",
      baseUrl: `http://127.0.0.1:${port}`,
    });

    await sender.send({
      to: "alice@example.com",
      subject: "【AgentMeal】验证码",
      text: "654321",
      html: "<b>654321</b>",
    });

    expect(received).toHaveLength(1);
    expect(received[0]!.auth).toBe("Bearer re_test_key_12345");
    expect(received[0]!.body).toMatchObject({
      from: "AgentMeal <noreply@agentmeal.test>",
      to: ["alice@example.com"],
      subject: "【AgentMeal】验证码",
      text: "654321",
    });

    statusToReturn = 429;
    await expect(
      sender.send({
        to: "alice@example.com",
        subject: "Rate limited",
        text: "000000",
      }),
    ).rejects.toMatchObject({
      code: "EMAIL_DELIVERY_FAILED",
      statusCode: 503,
      retryable: true,
    });
  });

  it("constructs appropriate sender from env or returns undefined when unconfigured", () => {
    expect(createEmailSenderFromEnv({})).toBeUndefined();
    expect(
      createEmailSenderFromEnv({ EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.local" }),
    ).toBeUndefined();

    const resend = createEmailSenderFromEnv({
      EMAIL_PROVIDER: "resend",
      EMAIL_FROM: "noreply@agentmeal.test",
      RESEND_API_KEY: "re_123",
    });
    expect(resend?.providerName).toBe("resend");

    const smtp = createEmailSenderFromEnv({
      EMAIL_PROVIDER: "smtp",
      EMAIL_FROM: "noreply@agentmeal.test",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
    });
    expect(smtp?.providerName).toBe("smtp");
  });
});
