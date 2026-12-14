// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { renderSafeSkillMarkdown } from "./WorkbenchResearchMarkdown";

afterEach(cleanup);

it("structures notes and keeps references, calls to action and code distinct", () => {
  const text = [
    "## 调度争用", "### 推理链", "1. 内存 → 并发 [材料:E1 p.2]", "2. 负载 [PagedAttention p.4]",
    "- 调度 [vLLM #42]", "视觉未核查", "撤回判据：无收益", "| 条件 | 结果 |", "| --- | --- |",
    "| 32K | 未知 |", "```text", "<img src=x onerror=alert(1)>", "```",
  ].join("\n");
  const { container } = render(<article>{renderSafeSkillMarkdown(text)}</article>);
  expect(screen.getAllByRole("heading")).toHaveLength(2);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-citation")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-research-warning,.wb-decision")).toHaveLength(2);
  expect(screen.getByRole("table").textContent).toContain("32K");
  expect(container.querySelector("pre code")?.textContent).toBe("<img src=x onerror=alert(1)>");
  expect(container.querySelector("img,script,a")).toBeNull();
});

it("renders unsafe syntax as literal text even inside structured blocks", () => {
  const attack = "[来源](javascript:alert(1)) ![图](https://example.invalid/x) <script>bad()</script>";
  const { container } = render(<article>{renderSafeSkillMarkdown("## " + attack + "\n- " + attack)}</article>);
  expect(screen.getByRole("heading").textContent).toBe(attack);
  expect(screen.getByRole("listitem").textContent).toBe(attack);
  expect(container.querySelector("img,script,a,iframe")).toBeNull();
});
