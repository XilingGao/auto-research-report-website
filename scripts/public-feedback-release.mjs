import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Track published data and reader rendering, including newly added topic modules.
// Workbench-only code, tests and generated archives do not define the public reader.
function readerFile(path) {
  if (path.startsWith("topics/")) return path.endsWith(".json");
  if (!path.startsWith("src/")) return true;
  const name = path.split("/").at(-1);
  return !/\.(?:test|spec|fixtures)\./i.test(name) &&
    !/(?:^|\/)(?:__tests__|__fixtures__)(?:\/|$)/.test(path) &&
    !/^src\/pages\/(?:workbench|auth(?:-|LoginPage|RegisterPage)|research(?:-(?:api|endpoint|polling|query)|Query|Workbench)|PageContentFeedback|SelectionFeedback|ContentFeedback|content-feedback)/i.test(path);
}

export async function readerInputs(base = root) {
  const entries = [];
  async function visit(path) {
    for (const entry of await readdir(join(base, path), { withFileTypes: true })) {
      const relative = path + "/" + entry.name;
      if (relative === "public/feedback-pages" || entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) await visit(relative);
      else if (entry.isFile() && readerFile(relative)) entries.push(relative);
    }
  }
  for (const path of ["src", "public", "schemas", "topics"]) await visit(path);
  entries.push("index.html", "vite.config.ts", "package-lock.json", "scripts/freeze-public-pages.mjs",
    "scripts/public-feedback-release.mjs", "data/group-research/inference-stage-mapping.v1.json");
  const digest = createHash("sha256");
  for (const path of entries.sort()) {
    const bytes = await readFile(join(base, path));
    const content = /\.(?:[cm]?[jt]sx?|css|html|json|md|txt|ya?ml)$/i.test(path)
      ? bytes.toString("utf8").replaceAll("\r\n", "\n") : bytes;
    digest.update(path + "\0" + sha256(content) + "\n");
  }
  return digest.digest("hex");
}

export async function verifyReaderRelease(indexBytes, base = root) {
  const receipt = JSON.parse(await readFile(join(base, "public/feedback-pages/release.json"), "utf8"));
  if (receipt.index !== sha256(indexBytes) || receipt.inputs !== await readerInputs(base))
    throw Error("公开阅读内容或索引已变更。请运行 npm run prepare:feedback 并提交新快照。");
}
