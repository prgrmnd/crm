// Hook de resolução ESM dedicado ao processo worker standalone (`scripts/worker.mjs`).
// Mapeia o alias `@/...` do tsconfig para `src/...` sem depender do bundler do Next.js.
const srcRoot = new URL("../src/", import.meta.url);

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    return nextResolve(new URL(specifier.slice(2), srcRoot).href, context);
  }

  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (
      err &&
      err.code === "ERR_MODULE_NOT_FOUND" &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".mjs") &&
      !specifier.endsWith(".cjs")
    ) {
      try {
        return await nextResolve(`${specifier}.ts`, context);
      } catch {
        // Propaga o erro original abaixo.
      }
    }
    throw err;
  }
}
