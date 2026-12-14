import { ModTopics,topicTitle } from "../features/group-mods/ModTopics";
import { useEffect } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router-dom";
import { Boxes, GitBranch, Search } from "lucide-react";
import { useGroupData,groupAsset } from "../features/group-mods/data";
import { normalize,groupTopics,filterMods,groupHref,invalidFilters,kindLabels,questionKinds,isResearchQuestion,relationStateLabels,resetModFilters } from "../features/group-mods/selectors";
import { Badge,ComparisonCollection,Empty,External,History,ModCard,Profile,PyramidKvMmluEvidence,QuestionCollection,StageMappingSources } from "../features/group-mods/components";
import type { Bundle,GroupIndex } from "../features/group-mods/types";
import { inferenceStageNames, isInferenceStage, legacyStageLabels } from "../features/group-mods/stages";
import { StageDistribution } from "../features/group-mods/StageDistribution";
import "../features/group-mods/group-mods.css";
import ResearchAtlas from "../features/group-mods/ResearchAtlas";
import { ResearchCompanion } from "../features/group-mods/ResearchCompanion";
import { findComparisonByRelation } from "../features/group-mods/research-comparisons";
import { isResearchAtlasRoute, researchAtlas, researchDirectoryQuery, researchHref } from "../features/group-mods/research-atlas";

export default function GroupMods() {
 const location=useLocation();const [query]=useSearchParams();
 if (query.has("snapshot")) return <SnapshotGroupMods/>;
 if (isResearchAtlasRoute(location.pathname,query)) return <ResearchAtlas/>;
 const segment=location.pathname.replace(/^\/group-mods\/?/,"").replace(/\/$/,"");
 const view=query.get("view");
 if (segment==="questions" || !segment && (query.has("question") || view==="questions")) return <ResearchCompanion page="questions"/>;
 if (["changes","sources"].includes(segment) || !segment && view==="history") return <ResearchCompanion page="sources"/>;
 if (!segment && query.has("relation")) {
   const record=findComparisonByRelation(query.get("relation")!);
   if(record)return <Navigate replace to={researchHref(query.has("directory") ? researchDirectoryQuery(query) : new URLSearchParams(),{researchMod:record.modId,section:"compare",relation:query.get("relation")})}/>;
 }
 if (segment && researchAtlas.mods.some(mod=>mod.id===segment)) {
   if (view==="questions" || query.has("question")) {
     const companionQuery = new URLSearchParams(query);
     companionQuery.delete("view");
     companionQuery.set("mod", segment);
     return <Navigate replace to={"/group-mods/questions?" + companionQuery}/>;
   }
   return <Navigate replace to={researchHref(query.has("directory") ? researchDirectoryQuery(query) : new URLSearchParams(), {
     researchMod: segment,
     section: view==="compare" || query.has("relation") ? "compare" : null,
     relation: query.get("relation"),
   })}/>;
 }
 const oldStatus=query.get("relationStatus");
 if (!segment) return <Navigate replace to={researchHref(query,{
   view:"research-community", search:query.get("search")??query.get("q"), q:null,
   comparison:query.get("comparison")??(oldStatus==="supported"?"direct":oldStatus==="rejected"?"no":null), relationStatus:null,
   stage:null,kind:null,snapshot:null,mod:null,status:null,review:null,relation:null,
 })}/>;
 return <ResearchAtlas/>;
}
function SnapshotGroupMods() {
 const [query]=useSearchParams();const result=useGroupData(query.get("snapshot"));
 if(result.error)return <section className="gm-page"><h1>组内 MOD</h1><p className="gm-error" role="alert">{result.error}</p><Link to="/group-mods">打开当前有效快照</Link></section>;
 if(!result.bundle||!result.index)return <p className="overview-status-card" role="status">正在核验并打开组内 MOD 数据…</p>;
 return <GroupModContent bundle={result.bundle} index={result.index}/>;
}
export function GroupModContent({bundle,index}:{bundle:Bundle;index:GroupIndex}) {
 const location=useLocation();const [query,setQuery]=useSearchParams();
 const p=bundle.payload;
 const routeSegment=location.pathname.replace(/^\/group-mods\/?/,"").replace(/\/$/,"");
 const selectedRelation=query.get("relation"),selectedQuestion=query.get("question");
 const segment=routeSegment||(!selectedRelation&&(selectedQuestion||query.get("view")==="questions")?"questions":!selectedRelation&&query.get("view")==="history"?"sources":"");
 const global=["questions","changes","sources"].includes(segment);
 const relationOwner=!segment&&selectedRelation?p.relations.find(r=>r.id===selectedRelation)?.modId:undefined;
 const mod=!global?(segment?p.mods.find(m=>m.componentId===segment):p.mods.find(m=>m.id===relationOwner)):undefined;
 const view=query.get("view")||(selectedRelation?"compare":selectedQuestion?"questions":mod&&p.relations.some(r=>r.modId===mod.id&&r.reviewStatus==="supported")?"compare":"overview");
 const badRelation=selectedRelation&&!p.relations.some(r=>r.id===selectedRelation&&r.modId===mod?.id);
 const badQuestion=selectedQuestion&&!p.questions.some(q=>q.id===selectedQuestion&&(!mod||q.modIds.includes(mod.id)));
 useEffect(()=>{
  const id=selectedQuestion||selectedRelation;
  if(!id)return;
  const frame=requestAnimationFrame(()=>{const el=document.getElementById(id);if(el){el.scrollIntoView({block:"start",behavior:window.matchMedia("(prefers-reduced-motion: reduce)").matches?"instant":"smooth"});el.focus({preventScroll:true});}});
  return ()=>cancelAnimationFrame(frame);
 },[selectedRelation,selectedQuestion,view,location.pathname,bundle.payloadSha256]);
 function update(key:string,value:string){const q=new URLSearchParams(query);if(value)q.set(key,value);else q.delete(key);setQuery(q);}
 const validViews=["overview","compare","questions","history"];
 const invalidObject=Boolean(segment&&!global&&!mod)||Boolean(mod&&!validViews.includes(view))||Boolean(badRelation)||Boolean(badQuestion);
 const row=index.snapshots.find(s=>s.snapshotId===bundle.payloadSha256);
 const requestedSnapshot=query.get("snapshot");
 const verifiedSnapshot=row&&!row.withdrawn&&(!requestedSnapshot||requestedSnapshot===row.snapshotId||row.aliases?.includes(requestedSnapshot))
  ? requestedSnapshot||row.snapshotId : undefined;
 const priority=(id:string)=>p.relations.some(r=>r.modId===id&&r.reviewStatus==="supported")?0:p.relations.some(r=>r.modId===id&&r.reviewStatus==="candidate")?1:2;
 const selectedStage=query.get("stage")||"";
 const filtered=[...filterMods(bundle,query)].sort((a,b)=>priority(a.id)-priority(b.id));
 const stageExamples=filtered.slice(0,3);
 const modQuestions=mod?p.questions.filter(q=>q.modIds.includes(mod.id)):[];
 const questions=p.questions.filter(q=>(!mod||q.modIds.includes(mod.id))&&(!query.get("mod")||q.modIds.includes("mod:vllm-hust:"+query.get("mod")))&&(!query.get("kind")||!Object.hasOwn(questionKinds,query.get("kind")!)||q.kind===query.get("kind"))&&(!query.get("status")||q.status===query.get("status"))&&(!query.get("review")||q.reviewNeeded));
 const linkQuery=new URLSearchParams();if(query.has("snapshot"))linkQuery.set("snapshot",query.get("snapshot")!);
 const directoryHref=query.has("directory") ? researchHref(researchDirectoryQuery(query),{})
   : groupHref(null,query,{view:null,relation:null,question:null,mod:null,status:null,review:null,kind:Object.hasOwn(kindLabels,query.get("kind")||"")?query.get("kind"):null});
 if(query.has("directory"))linkQuery.set("directory",query.get("directory")!);
 function globalHref(path:string){return "/group-mods"+path+(linkQuery.size?"?"+linkQuery.toString():"");}
 return <div className="gm-page" data-public-reader-kind="group" data-public-reader-id={location.pathname} data-public-reader-version={invalidObject ? undefined : verifiedSnapshot}>
  <header className="gm-hero"><div><span className="gm-eyebrow"><Boxes size={16} aria-hidden/>GROUP RESEARCH</span><h1>{mod?mod.displayName:segment==="questions"?"后续研究问题":["changes","sources"].includes(segment)?"来源与纳入口径":"MOD 与社区 PR 对照"}</h1>
   <p>{mod?(mod.facts.problem||mod.facts.summary):"按技术专题和推理环节查看组内 MOD 的实现、实测条件与社区 PR 对照。"}</p>
   <div className="gm-hero-meta"><span>取材截至 {p.asOf}</span><span>资料版本 {bundle.payloadSha256.slice(0,8)}</span><Link to={globalHref("/sources")}>来源与版本</Link></div></div>
   {["sources","changes"].includes(segment)&&<div className="gm-version"><label htmlFor="gm-snapshot">查看版本</label><select id="gm-snapshot" value={bundle.payloadSha256} onChange={e=>update("snapshot",e.target.value)}>{index.snapshots.map(s=><option key={s.snapshotId} value={s.snapshotId} disabled={s.withdrawn}>{s.asOf+" · "+s.snapshotId.slice(0,8)+(s.withdrawn?"（正文已撤回）":s.isBaseline?" · 初始":"")}</option>)}</select>
    {row?.bundlePath&&<a href={groupAsset(row.bundlePath)} download={"group-mods-"+bundle.payloadSha256.slice(0,8)+".json"}>下载所看版本 JSON</a>}</div>}
  </header>
  <nav className="gm-nav" aria-label="组内 MOD 导航"><Link aria-current={!global?"page":undefined} to={directoryHref}>MOD 与社区 PR</Link><Link aria-current={segment==="questions"?"page":undefined} to={globalHref("/questions")}>后续研究问题</Link><Link aria-current={["sources","changes"].includes(segment)?"page":undefined} to={globalHref("/sources")}>来源与口径</Link></nav>
  {invalidObject?<Empty>未找到所指定的 MOD、视图、关系或问题。</Empty>:mod?<div>
   <Link className="gm-back" to={directoryHref}>返回 MOD 目录与筛选</Link>
   <div className="gm-card-top"><Badge>{kindLabels[mod.kind]}</Badge><Badge tone={mod.lifecycle==="implemented_restricted"?"warn":""}>{mod.lifecycle==="implemented_restricted"?"已实现，条件受限":"已实现并登记"}</Badge></div>
   {mod.componentId === "pyramidkv-ascend-migration" && <PyramidKvMmluEvidence/>}
   <ModTopics topics={p.coverage.find(c=>c.modId===mod.id)?.topicContexts} detail/>
   <nav className="gm-tabs" aria-label="MOD 详情"><Link aria-current={view==="compare"?"page":undefined} to={groupHref(mod.componentId,query,{view:"compare",question:null})}>社区对照</Link><Link aria-current={view==="questions"?"page":undefined} to={groupHref(mod.componentId,query,{view:"questions",relation:null})}>后续研究问题</Link><Link aria-current={["overview","history"].includes(view)?"page":undefined} to={groupHref(mod.componentId,query,{view:"overview",relation:null,question:null})}>MOD 概况与来源</Link></nav>
   {view==="overview"?<Profile mod={mod} bundle={bundle}/>:view==="compare"?<>

    <ComparisonCollection bundle={bundle} modId={mod.id} query={query} selectedRelation={selectedRelation}/>
    <section className="gm-mod-questions" aria-labelledby="gm-mod-questions-title"><h2 id="gm-mod-questions-title">后续研究问题</h2><QuestionCollection questions={modQuestions} bundle={bundle} query={query} selectedQuestion={selectedQuestion} showAll/></section>

   </>:view==="questions"?<QuestionCollection questions={modQuestions} bundle={bundle} query={query} selectedQuestion={selectedQuestion}/>:<><p className="gm-muted">版本与判断修订记录</p><History bundle={bundle} modId={mod.id}/></>}
  </div>:segment==="questions"?<>
   <div className="gm-filters"><label>MOD<select value={query.get("mod")||""} onChange={e=>update("mod",e.target.value)}><option value="">全部 MOD</option>{p.mods.map(m=><option key={m.id} value={m.componentId}>{m.displayName}</option>)}</select></label>
    <label>问题类型<select value={query.get("kind")||""} onChange={e=>update("kind",e.target.value)}><option value="">全部类型</option>{Object.entries(questionKinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
    <label>状态<select value={query.get("status")||""} onChange={e=>update("status",e.target.value)}><option value="">全部状态</option><option value="proposed">待验证</option><option value="validating">验证中</option><option value="resolved">已形成有据结论</option><option value="contradicted">假设不成立</option></select></label>
    <label>复核<select value={query.get("review")||""} onChange={e=>update("review",e.target.value)}><option value="">全部</option><option value="needed">仅需复核</option></select></label></div>
   <QuestionCollection questions={questions} bundle={bundle} query={query} selectedQuestion={selectedQuestion}/>
  </>:["changes","sources"].includes(segment)?<Sources bundle={bundle} historyOpen={segment==="changes"||query.get("view")==="history"}/>:<>
   <div className="gm-metrics"><Metric value={p.mods.length} label="已实现并登记的组内 MOD"/><Metric value={new Set(p.relations.filter(r=>r.reviewStatus==="supported").map(r=>r.modId)).size} label="有据社区对照的 MOD"/><Metric value={p.relations.filter(r=>r.reviewStatus==="supported"&&p.sourceSnapshots.find(s=>s.id===r.sourceSnapshotId)?.kind==="pr").length} label="有据社区 PR 对照"/><Metric value={p.questions.filter(isResearchQuestion).length} label="后续研究问题"/></div>
   <StageDistribution bundle={bundle} selectedStage={isInferenceStage(selectedStage)?selectedStage:null} onSelect={stage=>update("stage",stage)}/>
   {isInferenceStage(selectedStage)&&<section className="gm-panel"><h2>{inferenceStageNames[selectedStage as keyof typeof inferenceStageNames]}关注的问题</h2>{stageExamples.length?<><ul>{stageExamples.map(m=><li key={m.id}><Link to={groupHref(m.componentId,query,{view:"overview"})}>{m.displayName}</Link>：{m.facts.problem||m.facts.summary}</li>)}</ul></>:<p>此环节没有符合筛选条件的 MOD。</p>}</section>}
   {Object.hasOwn(legacyStageLabels,selectedStage)&&<p className="gm-notice" role="status">此链接保留旧辅助分类“{legacyStageLabels[selectedStage]}”的筛选。该分类不对应独立推理环节，不计入八环节图表；选择具体环节或重置可退出旧分类筛选。</p>}
   <div className="gm-filters"><label className="gm-search"><span><Search size={15} aria-hidden/>检索 MOD</span><input value={query.get("q")||""} onChange={e=>update("q",e.target.value)} placeholder="名称、问题、PR、维护者或指导教师"/></label>
    <label>技术专题<select value={query.get("topic")||""} onChange={e=>update("topic",e.target.value)}><option value="">全部专题</option>{Array.from(groupTopics(bundle),([id,t])=><option key={id} value={id}>{topicTitle(t)}</option>)}</select></label>
    <label>推理环节<select value={isInferenceStage(selectedStage)?selectedStage:""} onChange={e=>update("stage",e.target.value)}><option value="">全部环节</option>{Object.entries(inferenceStageNames).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
    <label>类型<select value={query.get("kind")||""} onChange={e=>update("kind",e.target.value)}><option value="">全部类型</option>{Object.entries(kindLabels).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
    <label>对照状态<select value={query.get("relationStatus")||""} onChange={e=>update("relationStatus",e.target.value)}><option value="">全部状态</option>{Object.entries(relationStateLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
    <button type="button" onClick={()=>setQuery(resetModFilters(query))}>重置筛选</button></div>
   {invalidFilters(bundle,query).length>0&&<p className="gm-notice">已忽略无效筛选：{invalidFilters(bundle,query).join("、")}</p>}
   <AdditionalMods bundle={bundle} query={query}/>
   <p className="gm-result" role="status">{filtered.length} / {p.mods.length} 个 MOD{selectedStage&&" · "+(isInferenceStage(selectedStage)?inferenceStageNames[selectedStage as keyof typeof inferenceStageNames]:legacyStageLabels[selectedStage]?"旧辅助分类："+legacyStageLabels[selectedStage]:"全部环节")}</p>

   {filtered.length?<div className="gm-grid">{filtered.map(m=><ModCard key={m.id} mod={m} bundle={bundle} query={query}/>)}</div>:<Empty>没有符合筛选条件的已实现 MOD。</Empty>}
  </>}
 </div>;
}
function Metric({value,label}:{value:number;label:string}){return <div><strong>{value}</strong><span>{label}</span></div>;}
function Sources({bundle,historyOpen=false}:{bundle:Bundle;historyOpen?:boolean}) {
 const p=bundle.payload;const [query,setQuery]=useSearchParams();
 const decisions:Record<string,string>={included:"纳入组内主统计",reference_only:"外部参照，不计组内",pending:"待核查，未计入",excluded:"未符合本次 MOD 范围"};
 return <div className="gm-profile"><section className="gm-panel"><h2>怎样计入“已做成 MOD”</h2><p>每个官网登记的组内 MOD 按组件 ID 计一次。</p><p>只有 implemented / implemented_restricted 且符合组内归属的 runtime_mod、connector_mod、tool_mod 进入主统计。</p><p>{p.scopeNotice}</p></section>
  <StageMappingSources bundle={bundle} query={query}/>
  <section className="gm-panel"><h2>社区 PR 材料范围</h2>{p.corpusSummary?<><p>当前日报覆盖 {p.corpusSummary.periodStart} 至 {p.corpusSummary.periodEnd}；日报与专题共使用 {p.corpusSummary.inputCount} 份版本锁定的输入文件。</p><p>{p.corpusSummary.note}</p></>:<p>此快照尚未附完整社区 PR 材料范围摘要；已形成的对照以各条来源记录为准。</p>}</section>
  <section className="gm-panel"><h2>来源发布链</h2><p>官网部署会装配锁定的 benchmark 发布数据，并执行公开范围过滤。这里保存三段版本与公开文件哈希。</p><External href="https://github.com/vLLM-HUST/vllm-hust-website">官方来源仓库</External><details className="gm-source"><summary>查看版本与内容哈希</summary><pre>{JSON.stringify(p.sourceChain,null,2)}</pre></details></section>
  <section className="gm-panel"><h2><GitBranch size={20} aria-hidden/>更新与判断边界</h2>
   <p>快照按离线核查的材料生成。来源版本变化会标记受影响的判断“需复核”。首次收录只建立基线。</p>
   <p>维护者与项目负责人、实现登记与性能验证分别记录。公开范围撤回时，历史正文也停止提供。</p></section>
  <section className="gm-panel"><h2>纳入与未纳入清单</h2>{Object.entries(decisions).map(([decision,label])=><details className="gm-audit" key={decision}><summary>{label} · {p.audit.filter(a=>a.decision===decision).length}</summary><ul>{p.audit.filter(a=>a.decision===decision).map(a=><li key={a.id}><strong>{a.name}</strong><span>{a.reason} · {a.kind||"无正式 MOD 分类"} · {a.lifecycle||"生命周期未明确"}</span></li>)}</ul></details>)}</section>
  <details className="gm-panel gm-version-history" open={historyOpen}><summary>版本与判断记录</summary><label className="gm-inline-label">仅看 MOD<select value={query.get("mod")||""} onChange={e=>{const next=new URLSearchParams(query);if(e.target.value)next.set("mod",e.target.value);else next.delete("mod");setQuery(next);}}><option value="">全部 MOD</option>{p.mods.map(m=><option key={m.id} value={m.componentId}>{m.displayName}</option>)}</select></label><History bundle={bundle} modId={query.get("mod")?"mod:vllm-hust:"+query.get("mod"):undefined}/></details>
 </div>;
}

function AdditionalMods({bundle,query}:{bundle:Bundle;query:URLSearchParams}) {
 const search=normalize(query.get("q")||"");
 const kind=query.get("kind");
 if(query.get("stage")||query.get("relationStatus"))return null;
 const topic=query.get("topic");
 const selected=topic&&groupTopics(bundle).has(topic)?topic:null;
 const rows=bundle.payload.audit.filter(row=>{
  const info=row.preview;
  if(!info || (kind && row.kind!==kind) || (selected&&!info.topicContexts?.some(t=>t.topicId===selected)))return false;
  return normalize([row.name,row.id,info.repository,info.summary,info.effect,...info.advisors,
   ...info.maintainers.map(m=>m.name+" "+m.login)].join(" ")).includes(search);
 });
 if(!rows.length)return null;
 const labels:Record<string,string>={qualification_pending:"资格待核验",pending:"待确认",research:"研究中"};
 return <details className="gm-panel" key={query.toString()} open={Boolean(search||selected)}>
  <summary>研究与待核验项目 · {rows.length} 项</summary>

  <div className="gm-grid">{rows.map(row=>{
   const info=row.preview!;
   return <section className="gm-panel" key={row.id}>
    <Badge tone="warn">{labels[row.lifecycle||""]||"仅仓库声明"}</Badge>
    <h3>{row.name}</h3><ModTopics topics={info.topicContexts} detail/><p>{info.summary}</p>
    <p className="gm-card-meta">维护者：{info.maintainers.map(m=>m.name+"（"+m.login+"）").join("、")||"未登记"}
     {info.advisors.length>0&&" · 指导："+info.advisors.join("、")}</p>
    <details><summary>适用范围与证据</summary>
     <p>{info.effect||"暂无独立测试结果。"}</p>
     {["host","versions","platforms","models","python","requirements_zh"].map(k=>{
      const value=info.compatibility[k];
      return value?<p key={k}>{Array.isArray(value)?value.join("、"):String(value)}</p>:null;
     })}
    </details>
    <div className="gm-actions"><External href={info.source}>查看来源</External>
     {info.repository&&<External href={info.repository}>实现仓库</External>}</div>
   </section>;
  })}</div>
 </details>;
}
