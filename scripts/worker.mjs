import "dotenv/config";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import os from "node:os";

register("./worker-loader.mjs", import.meta.url);

function parsePositiveIntEnv(name, fallback, min, max) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(
      `${name} deve ser um inteiro entre ${min} e ${max} (recebido: "${raw}").`,
    );
  }
  return parsed;
}

function parseWorkerCliArgs(argv) {
  const args = new Set(argv);
  return {
    once: args.has("--once"),
  };
}

function buildWorkerId() {
  const configured = process.env.CRM_WORKER_ID?.trim();
  if (configured) return configured.slice(0, 120);
  const host = os.hostname().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 40) || "host";
  return `worker-${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

async function main() {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error(
      "DATABASE_URL precisa estar configurada para executar o processo worker.",
    );
  }

  const { once } = parseWorkerCliArgs(process.argv.slice(2));
  const workerId = buildWorkerId();
  const pollIntervalMs = parsePositiveIntEnv("CRM_WORKER_POLL_MS", 5_000, 250, 300_000);
  const leaseMs = parsePositiveIntEnv("CRM_WORKER_LEASE_MS", 60_000, 1_000, 3_600_000);
  const batchSize = parsePositiveIntEnv("CRM_WORKER_BATCH_SIZE", 10, 1, 100);
  const outboxBatchSize = parsePositiveIntEnv(
    "CRM_WORKER_OUTBOX_BATCH_SIZE",
    25,
    1,
    100,
  );
  const shutdownTimeoutMs = parsePositiveIntEnv(
    "CRM_WORKER_SHUTDOWN_TIMEOUT_MS",
    15_000,
    1_000,
    120_000,
  );

  const [{ getPrismaClient }, { createStructuredLogger, createWorkerRuntime }] =
    await Promise.all([
      import("../src/lib/prisma.ts"),
      import("../src/lib/worker-service.ts"),
    ]);

  const prisma = getPrismaClient();
  const logger = createStructuredLogger(workerId);
  const runtime = createWorkerRuntime(prisma, {
    workerId,
    pollIntervalMs,
    leaseMs,
    batchSize,
    outboxBatchSize,
    shutdownTimeoutMs,
    logger,
  });

  let shutdownPromise = null;
  const handleSignal = (signalName) => {
    if (shutdownPromise) return;
    shutdownPromise = runtime.stop(signalName).catch((error) => {
      logger.error("worker.shutdown.error", { signal: signalName, erro: error });
      process.exitCode = 1;
    });
  };

  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("SIGINT", () => handleSignal("SIGINT"));

  try {
    if (once) {
      const summary = await runtime.runOnce();
      logger.info(
        "worker.once.finished",
        {
          durationMs: summary.durationMs,
          outboxPublished: summary.outbox.published,
          outboxFailed: summary.outbox.failed,
          jobsClaimed: summary.queue.claimed,
          jobsCompleted: summary.queue.completed,
          jobsFailed: summary.queue.failed,
        },
        summary.correlationId,
      );
    } else {
      await runtime.start();
    }
  } finally {
    if (shutdownPromise) {
      await shutdownPromise;
    }
    await prisma.$disconnect();
  }
}

function sanitizeFatalMessage(error) {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : "Falha inesperada no worker.";
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[redigido]:[redigido]@")
    .replace(/\b(Bearer|Basic)\s+[^\s,;'"}`\]&]+/gi, "$1 [redigido]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 2_000);
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "worker.fatal",
      message: sanitizeFatalMessage(error),
    }),
  );
  process.exitCode = 1;
});
