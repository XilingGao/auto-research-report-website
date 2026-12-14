import { useState } from "react";
import { ArrowRight, Cpu, Database, FileInput, HardDrive, Network, Server } from "lucide-react";

const routes = [
  { label: "实例内", source: "后续请求", via: "当前副本", target: "显存中的前缀块", icons: [FileInput, Server, Cpu],
    first: "提交", second: "引用", traffic: "请求进入当前实例",
    explanation: "调度器找到仍驻留的完整块，给新序列增加引用，只计算分叉后的输入。" },
  { label: "路由到热副本", source: "后续请求", via: "路由器", target: "持有前缀的副本", icons: [FileInput, Network, Server],
    first: "查询位置", second: "转发请求", traffic: "跨实例选择执行位置",
    explanation: "路由器比较队列与可省的 prefill，把请求送到已有缓存的副本。这个决策本身不传输 KV。" },
  { label: "同机跨实例", source: "副本 A 已发布的块", via: "同机 CPU 共享池", target: "副本 B 的显存", icons: [Server, HardDrive, Cpu],
    first: "写入并发布", second: "回载 KV", traffic: "请求在副本 B 执行",
    explanation: "两个副本的显存彼此独立。副本 B 验证块身份和布局后，从同机的共享池加载已完成的块。vLLM #58245 提供了这一实验路径。" },
  { label: "跨节点回载", source: "远端节点的缓存", via: "网络传输", target: "当前副本", icons: [Database, Network, Server],
    first: "读取 KV", second: "送达并就绪", traffic: "KV 字节跨越节点",
    explanation: "执行位置已经确定。远端读取、网络拥塞、设备拷贝与计算重叠，共同决定首 token 何时可见。Mooncake 分别测量传输用时和请求 TTFT。" },
];

export default function KvRouteFigure() {
  const [selected, setSelected] = useState(0);
  const route = routes[selected];
  const labels = [route.source, route.via, route.target];
  const edges = [route.first, route.second];
  return <figure className="kv-figure kv-topology">
    <figcaption>缓存的位置如何改变请求路径？</figcaption>
    <div className="kv-route-options" role="group" aria-label="选择复用路径">{routes.map((item, index) =>
      <button type="button" aria-pressed={selected === index} key={item.label} onClick={() => setSelected(index)}>{item.label}</button>)}</div>
    <div aria-live="polite">
      <div className="kv-path">{route.icons.map((Icon, index) => <div className="kv-path-step" key={index}>
        <div className="kv-path-node"><Icon aria-hidden="true" size={24} /><strong>{labels[index]}</strong></div>
        {index < 2 && <div className="kv-path-edge"><span>{edges[index]}</span><ArrowRight aria-hidden="true" size={21} /></div>}
      </div>)}</div>
      <p><strong>{route.traffic}。</strong>{route.explanation}</p>
    </div>
  </figure>;
}
