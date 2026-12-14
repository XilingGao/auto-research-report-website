import { Link } from "react-router-dom";
import type { TopicContext } from "./types";

export function topicTitle(topic:TopicContext) {
 return topic.title || (topic.topicId==="aclgraph"?"ACLGraph":topic.topicId==="speculative-decoding"?"推测解码":topic.topicId);
}

export function ModTopics({topics,detail=false}:{topics?:TopicContext[];detail?:boolean}) {
 if(!topics?.length)return null;
 return <div className="gm-topics">
  <div className="gm-actions">{topics.map(t=><Link key={t.topicId} to={"/topics/"+t.topicId}>{topicTitle(t)}</Link>)}</div>
  {detail&&[...new Set(topics.filter(t=>t.title).map(t=>t.basis))].map(basis=><p key={basis}>{basis}</p>)}
 </div>;
}
