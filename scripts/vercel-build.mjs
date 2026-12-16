import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/**
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveMigrationDeployPlan(env = process.env) {
  const hasDirectUrl = Boolean(
    env.DIRECT_URL?.trim() || env.DATABASE_URL_UNPOOLED?.trim(),
  );
  const hasDatabaseUrl = Boolean(hasDirectUrl || env.DATABASE_URL?.trim());
  const isProduction = env.VERCEL_ENV === "production";
  const forceDeploy =
    env.RUN_DB_DEPLOY === "true" || env.RUN_DB_DEPLOY === "1";

  if (!isProduction && !forceDeploy) {
    return {
      shouldDeploy: false,
      reason: "preview_or_local",
      warnPooledFallback: false,
    };
  }

  if (!hasDatabaseUrl) {
    return {
      shouldDeploy: false,
      reason: "no_database_url",
      warnPooledFallback: false,
    };
  }

  return {
    shouldDeploy: true,
    reason: isProduction ? "production" : "forced",
    warnPooledFallback: !hasDirectUrl,
  };
}

function runNodeScript(scriptPath, args, label) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: process.env,
  });

  if (result.error) {
    console.error(`[vercel-build] Falha ao executar ${label}: ${result.error.message}`);
    process.exit(1);
  }

  if ((result.status ?? 1) !== 0) {
    console.error(`[vercel-build] ${label} encerrou com código ${result.status ?? 1}.`);
    process.exit(result.status ?? 1);
  }
}

export function runVercelBuild() {
  const prismaCli = require.resolve("prisma/build/index.js");
  const nextCli = require.resolve("next/dist/bin/next");
  const plan = resolveMigrationDeployPlan(process.env);

  if (plan.shouldDeploy) {
    if (plan.warnPooledFallback) {
      console.warn(
        "[vercel-build] Aviso: DIRECT_URL/DATABASE_URL_UNPOOLED não configurada; usando DATABASE_URL para prisma migrate deploy.",
      );
    }
    console.log(
      `[vercel-build] Aplicando migrations versionadas (prisma migrate deploy · motivo: ${plan.reason})...`,
    );
    runNodeScript(prismaCli, ["migrate", "deploy"], "prisma migrate deploy");
  } else if (plan.reason === "preview_or_local") {
    console.log(
      "[vercel-build] Pulando prisma migrate deploy fora de produção (defina RUN_DB_DEPLOY=true se este ambiente usar banco isolado).",
    );
  } else {
    console.log(
      "[vercel-build] Pulando prisma migrate deploy porque nenhuma URL de banco está configurada.",
    );
  }

  console.log("[vercel-build] Gerando Prisma Client (prisma generate)...");
  runNodeScript(prismaCli, ["generate"], "prisma generate");

  console.log("[vercel-build] Compilando aplicação Next.js (next build)...");
  runNodeScript(nextCli, ["build"], "next build");
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  runVercelBuild();
}
