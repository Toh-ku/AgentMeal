import { StdoutJsonLogSink, redact } from "@agent-meal/core";
import { CronSubcommandSchema, createCronRunner } from "./cli.js";

const logSink = new StdoutJsonLogSink({ defaultService: "cron" });
const rawSubcommand = process.argv[2] ?? process.env.CRON_SUBCOMMAND ?? "";
const parsed = CronSubcommandSchema.safeParse(rawSubcommand);

if (!parsed.success) {
  await logSink.write({
    level: "error",
    code: "CRON_INVALID_SUBCOMMAND",
    message:
      "用法: cron <bootstrap|reminders-sweep|cleanup-expired|cleanup-orphan-objects|all>",
    provided: rawSubcommand,
  });
  process.exit(1);
}

const runner = createCronRunner({ logSink });

try {
  const result = await runner.run(parsed.data);
  await logSink.write({
    level: "info",
    code: "CRON_RUN_COMPLETED",
    subcommand: parsed.data,
    result,
  });
} catch (err) {
  await logSink.write({
    level: "error",
    code: "CRON_RUN_FAILED",
    subcommand: parsed.data,
    error: redact(err),
  });
  process.exitCode = 1;
} finally {
  await runner.close();
}
