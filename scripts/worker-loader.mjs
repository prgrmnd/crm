// Hook de resolução ESM dedicado ao processo worker standalone (`scripts/worker.mjs`).
// Mapeia o alias `@/...` do tsconfig para `src/...` sem depender do bundler do Next.js.
const srcRoot = new URL("../src/", import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  const target = specifier.startsWith("@/")
    ? new URL(specifier.slice(2), srcRoot).href
    : specifier;

  try {
    return await nextResolve(target, context);
  } catch (err) {
    if (
      err &&
      err.code === "ERR_MODULE_NOT_FOUND" &&
      !target.endsWith(".ts") &&
      !target.endsWith(".js") &&
      !target.endsWith(".mjs") &&
      !target.endsWith(".cjs")
    ) {
      try {
        return await nextResolve(`${target}.ts`, context);
      } catch {
        // Propaga o erro original abaixo.
      }
    }
    throw err;
  }
}
