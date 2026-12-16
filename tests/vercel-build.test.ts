import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveMigrationDeployPlan } from "../scripts/vercel-build.mjs";

describe("scripts/vercel-build.mjs — política segura de prisma migrate deploy", () => {
  test("executa migrate deploy em produção quando DIRECT_URL está configurada", () => {
    const plan = resolveMigrationDeployPlan({
      VERCEL_ENV: "production",
      DIRECT_URL: "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb",
      DATABASE_URL: "postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb",
    });
    assert.deepEqual(plan, {
      shouldDeploy: true,
      reason: "production",
      warnPooledFallback: false,
    });
  });

  test("executa migrate deploy em produção com aviso se apenas DATABASE_URL estiver definida", () => {
    const plan = resolveMigrationDeployPlan({
      VERCEL_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb",
    });
    assert.deepEqual(plan, {
      shouldDeploy: true,
      reason: "production",
      warnPooledFallback: true,
    });
  });

  test("pula migrate deploy em preview por padrão para evitar mutação no banco compartilhado", () => {
    const plan = resolveMigrationDeployPlan({
      VERCEL_ENV: "preview",
      DIRECT_URL: "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb",
    });
    assert.deepEqual(plan, {
      shouldDeploy: false,
      reason: "preview_or_local",
      warnPooledFallback: false,
    });
  });

  test("permite opt-in explícito em preview via RUN_DB_DEPLOY=true", () => {
    const plan = resolveMigrationDeployPlan({
      VERCEL_ENV: "preview",
      RUN_DB_DEPLOY: "true",
      DATABASE_URL_UNPOOLED: "postgresql://user:pass@ep-preview.us-east-2.aws.neon.tech/neondb",
    });
    assert.deepEqual(plan, {
      shouldDeploy: true,
      reason: "forced",
      warnPooledFallback: false,
    });
  });

  test("pula migrate deploy quando nenhuma URL de banco está configurada", () => {
    const plan = resolveMigrationDeployPlan({
      VERCEL_ENV: "production",
    });
    assert.deepEqual(plan, {
      shouldDeploy: false,
      reason: "no_database_url",
      warnPooledFallback: false,
    });
  });
});
