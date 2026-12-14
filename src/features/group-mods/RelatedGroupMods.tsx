import { Link } from "react-router-dom";
import type { relatedResearchMods } from "./research-topics";
import { useModSearchIndex } from "./search";
import "./related.css";

export default function RelatedGroupMods({ mods }: { mods: ReturnType<typeof relatedResearchMods> }) {
  return <section className="topic-related-mods" id="topic-related-mods" aria-labelledby="topic-related-mods-title" tabIndex={-1}>
    <h2 id="topic-related-mods-title">关联 MOD</h2>
    <ul className="topic-related-mods-list">{mods.map(mod => <li key={mod.id}>
      <h3><Link to={mod.href}>{mod.name}</Link></h3>
      <ul>{mod.problems.map(problem => <li key={problem.href}><Link to={problem.href}>{problem.question}</Link></li>)}</ul>
    </li>)}</ul>
  </section>;
}

export function ArchivedRelatedGroupMods({topicId, hideEmpty = false}:{topicId:string; hideEmpty?: boolean}) {
 const index=useModSearchIndex(true);
 if(!index.data&&!index.error)return null;
 const mods=index.data?.modSearchIndex.filter(m=>m.topicIds?.includes(topicId))||[];
 if(hideEmpty && !mods.length) return null;
 return <aside className="group-related" aria-label="相关组内 MOD"><strong>相关组内 MOD</strong>{index.error?<span>MOD 索引暂不可用。</span>:mods.length?<><span>{mods.length} 个已实现登记项 · 专题范围导航</span>{mods.slice(0,4).map(m=><Link key={m.componentId} to={"/group-mods/"+m.componentId+"?view=compare"}>{m.displayName}</Link>)}</>:<span>本轮尚未登记该专题的 MOD 关联。</span>}<Link to="/group-mods">查看全部组内 MOD</Link></aside>;
}
