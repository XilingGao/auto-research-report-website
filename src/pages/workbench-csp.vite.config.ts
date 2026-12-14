// VITE_WORKBENCH_MODE=enabled npm run build -- --config src/pages/workbench-csp.vite.config.ts
import { readFile } from "node:fs/promises";
import { defineConfig, mergeConfig, transformWithEsbuild, type Plugin } from "vite";
import baseConfig from "../../vite.config";

// Both local PDF entry points already request isEvalSupported:false. Remove the
// optional compiler and capability probe from the shipped bytes as well.
// Match the pinned PDF.js source before minification and fail closed on drift.
function interpreterOnly(source: string, worker: boolean) {
  const probe = `function isEvalSupported() {
  try {
    new Function("");
    return true;
  } catch {
    return false;
  }
}`;
  const compiler = `    if (factory.isEvalSupported && FeatureTest.isEvalSupported) {
      const compiled = new PostScriptCompiler().compile(code, domain, range);
      if (compiled) {
        return new Function("src", "srcOffset", "dest", "destOffset", compiled);
      }
    }`;
  const code = source.replaceAll("\r\n", "\n");
  if (!code.includes(probe) || (worker && !code.includes(compiler))) throw new Error("Review updated PDF.js CSP paths");
  return code.replace(probe, "function isEvalSupported() { return false; }").replace(compiler, "");
}

const strictPdf: Plugin = {
  name: "workbench-pdf-interpreter",
  enforce: "pre",
  async load(id) {
    if (id.endsWith("/pdfjs-dist/build/pdf.mjs")) return interpreterOnly(await readFile(id, "utf8"), false);
    if (!id.endsWith("/pdfjs-dist/build/pdf.worker.min.mjs?url")) return;
    const file = id.replace(".min.mjs?url", ".mjs");
    this.addWatchFile(file);
    const source = interpreterOnly(await readFile(file, "utf8"), true);
    const { code } = await transformWithEsbuild(source, file, { loader: "js", minify: true, target: "esnext", legalComments: "inline" });
    const ref = this.emitFile({ type: "asset", name: "pdf.worker.min.mjs", source: code });
    return "export default import.meta.ROLLUP_FILE_URL_" + ref;
  },
  generateBundle(_, bundle) {
    for (const output of Object.values(bundle)) {
      if (!/\.[cm]?js$/.test(output.fileName)) continue;
      const bytes = Buffer.from(output.type === "chunk" ? output.code : output.source);
      for (const token of ["eval(", "new Function", "unsafe-eval"]) {
        if (bytes.includes(token)) throw new Error("Dynamic code in " + output.fileName);
      }
    }
  },
};

export default defineConfig(async env => mergeConfig(await baseConfig(env), { plugins: [strictPdf] }));
