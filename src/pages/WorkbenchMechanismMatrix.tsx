import type { ProjectEvidenceItem, MechanismMatrixEntry } from "./workbench-research-contracts";
import "./workbench-project-judgments.css";

const relationLabels: Record<MechanismMatrixEntry["relation"], string> = { supports: "支持", refutes: "反证", unknown: "未知" };
export function WorkbenchMechanismMatrix({ entries, evidence = [] }: { evidence?: readonly ProjectEvidenceItem[]; entries: readonly MechanismMatrixEntry[] }) {
  return <section className="wb-judgments-panel" aria-label="机制对照矩阵">
    <h2>机制对照矩阵</h2>

    <div className="wb-mechanism-scroll" role="region" aria-label="矩阵横向滚动区域" tabIndex={0}>
      <table><thead><tr><th>机制与来源</th><th>结论</th><th>实验条件</th></tr></thead>
        <tbody>{entries.map(entry => <tr key={`${entry.judgmentId}:${entry.judgmentRevision}:${entry.evidenceId}`}>
          <td><strong>{entry.mechanismKey ?? "待命名机制"}</strong>
            <small>{evidence.find(item => item.id === entry.evidenceId)?.locator.section || "原文"} · {entry.locatorKey}</small>
            {entry.judgmentLifecycle === "retracted" && <p>科学撤回（记录保留）</p>}
            {entry.judgmentLifecycle === "superseded" && <p>历史修订</p>}
            {entry.epistemicStatus === "refuted" && <p>判断已被反证</p>}
            {entry.needsReview && <p>来源关联变化，待复核</p>}
          </td>

          <td><div data-relation={entry.relation}>{relationLabels[entry.relation]}</div></td>
          <td><details><summary className="wb-condition">{entry.comparable ? "条件一致" : "条件受限"}</summary>
            {entry.relation === "unknown" && <p>{entry.unknownReason ?? "原因未提供"}</p>}
            <p>{entry.evidenceId} · 修订 {entry.judgmentRevision}</p>
            {entry.comparable ? "条件一致，可比较" : <div role="note"><strong>不可直接比较</strong><p>条件差异或缺失：{entry.conditionMismatch.join("、") || "条件不完整"}</p></div>}
          <dl>{Object.entries(entry.conditions).filter(([key]) => key !== "unknownFields").map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value ?? "未知"} / {entry.evidenceConditions[key as keyof typeof entry.evidenceConditions] ?? "未知"}</dd></div>)}</dl>
            {!!(entry.conditions.unknownFields?.length || entry.evidenceConditions.unknownFields?.length) && <p>未核查：{[...entry.conditions.unknownFields ?? [], ...entry.evidenceConditions.unknownFields ?? []].join("、")}</p>}</details></td>
        </tr>)}</tbody></table>
    </div>
    {!entries.length && <p>暂无可访问的矩阵证据。</p>}
  </section>;
}
