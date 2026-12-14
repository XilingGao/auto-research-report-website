# 全站公共阅读内容反馈

## 阅读者操作

公开页面文字、日报/专题正文和图片统一使用原有 `PublicContentSelection` 选文框架。划选文字后，宽屏使用正文右侧已有空白；空白不足时只显示右侧“选文”入口，由用户点击展开临时面板。正文宽度保持不变，面板沿用原框架的淡入淡出、原文滚动预览和下方操作区。没有独立“选文反馈”弹窗或悬停“反馈此图”按钮。

独立图片可单击或聚焦后按 Enter 选取，进入同一个原文选取面板。链接、按钮中的图片保留原本点击行为，不抢占交互。支持已归档的站内图片、SVG 和画布；图片状态必须与归档匹配。外部图片保留发布时地址与图注，发布过程不访问外部站点。SVG 可选文字也可以作为文字引用。

在面板中使用“核验原文”“复制定位”“反馈”；符合既有 AI 来源范围的文字还可“交给 AI 检索”。反馈按钮展开既有评价表单，提交包含原文与固定版本坐标。收起面板、收起反馈或普通点击正文不清空当前草稿；取消、改选不同内容、切换页面/账号会清理当前选择。草稿仅保存在当前组件内存，不承诺刷新恢复。不同来源的选区只保留一个活动工具栏，原有带指针正文优先。

定位链接打开固定版本摘录。无法匹配动态状态或重复内容时显示原因，不伪造核验通过；若可核验页面标题，用户可以明确选择改为整页反馈。私有工作台、账号、私有笔记及聊天不进入公开快照。

## 组件分工与复用边界

- `PublicContentSelection` 统一负责布局、选文预览、淡入淡出、核验、复制定位和功能操作区。
- `PageContentFeedback` 保留为公开页面来源适配器：读取发布快照，校验文本/图像指纹，映射固定版本坐标，再通过 `external` 传给原组件；它不再创建另一套工具栏。
- 标记了 `data-report-pointer` 的原正文仍走原捕获流程，通用页面适配器不重复接管。DOM 来源的唯一性、图片指纹及不可变版本检查继续保留。
- `SelectionFeedback`、反馈 API、权限、幂等回执和数据库模型复用现有实现；本次统一入口不新增后端反馈接口或重复数据表。

## 发布及维护

网站拥有当前发布清单 `public/feedback-pages/index.json`、按 SHA-256 存放的 JSON 原文及 PNG 图像。发布工具用未登录的本地 Chromium 渲染本站，遍历公共阅读路由、报告版本、MOD 快照、周报和证据弹窗。仅从本次构建的本地服务取材料，涵盖正文、标题、表格、图注和可选择的图中文字。资料不从提交者的浏览器导出。

1. 提交快照时使用 x86-64 Linux 或 WSL，在仓库根目录运行 `npm ci`。首次运行需安装 curl、dpkg、fontconfig 和 Chromium 的系统依赖（`npx playwright-core install --with-deps --only-shell chromium`）。
2. 新增专题时，把使用稳定 ID 的专题加入 `public/word-reports/topics.json`。修改现有专题时，更新该专题实际读取的正文、组件或数据。和日报导入流程一样，运行 `npm run prepare:feedback:linux` 生成专题剖析原文、公共页面快照并校验发布结果。
3. 一起提交编辑内容、更新的索引与发布记录，以及新生成的原文和图片文件。保留旧文件，以便已有反馈回跳。发布记录 `public/feedback-pages/release.json` 将阅读器输入与当前索引的 SHA-256 关联。索引和发布记录分两次原子替换，中途退出导致两者不匹配时，构建会失败。
4. 运行 `npm run build` 或正常的工作台构建。构建会检查阅读器输入、专题及日报目录、当前索引和引用的原文、图像哈希。在同一路由只改一个句子，漏生成快照也会使构建失败。网站的已审核日报导入工作流会在内容变化时生成快照，并与日报放进同一发布补丁。独立热更新的内容仍需同步到网站发布单元。
5. 分别用普通成员、只读成员和指定审核账号验收。用实际工作台验证提交、回执、本人明细、审核统计、撤回或删除。静态镜像可复用定位并引导到工作台。

发布命令使用锁文件指定的 Playwright Chromium Headless Shell，忽略 `FEEDBACK_CHROMIUM`。它在临时目录校验并解包 Noto CJK 20220127，只让截图进程使用这套字体。可用 `FEEDBACK_FONT_DEB` 指向已下载的同一份 deb 包，仍会校验 SHA-256。更新浏览器或字体版本时，请把基线变化单独提交，并检查未改动页面的图像差异。跨平台的 `npm run prepare:feedback` 仍可用于本地预览（Windows 默认使用 Edge），其字体和浏览器可能不同。

已发布且带完整 SHA-256 `version` 或 `snapshot` 的 URL，在页面内容不变时保持原快照映射。发布器核对旧索引与回执、旧原文与图像的实际哈希，并重新抓取这些 URL（即使当前导航不再链接它们）。它要求实际加载的原文组件提供与请求匹配的 `data-public-reader-kind`、`data-public-reader-id`、`data-public-reader-version`；加载提示、错误页或另一版本不能代替成功加载的原文。

若页面身份、标题、正文、上下文、块顺序、图形指纹和媒体有无全部一致，仅截图字节变化，则复用整份旧快照，保留历史归档画面。固定报告页还可能包含实时更新的证据附录；真实正文、图表或附录变化仍正常生成新页面快照，并在发布日志列出该路由和旧、新快照 hash，供维护者复核。原报告版本仍由原阅读器校验，旧页面 JSON/PNG 保留用于历史反馈链接回放。普通当前页及新版本继续正常生成。

旧入口跳转、无法加载请求的原文版本、历史文件损坏，或仍存在的同一图形丢失 PNG 抓取结果时，发布中止且不替换索引与回执；即使页面同时有合法正文更新，也会检查保留图形的抓取完整性。不得手工改写历史映射或重签回执来绕过校验。

组内 MOD 目录明确标为 `withdrawn: true` 的版本及其合法别名遵循已有撤回流程：校验目录和旧归档后，不再抓取或收录对应的当前映射，日志记录路由、旧 hash 与撤回原因。历史 JSON/PNG 文件仍保留。目录缺项、加载失败或身份不符不能冒充正式撤回。

若上次发布中断导致索引与回执不配对，先从同一已审核提交恢复 `index.json` 和 `release.json`（保留全部归档文件），再重新运行发布工具；不要手工重签不完整的清单。

### 没有本机 Linux 环境时生成正式补丁

macOS / Windows 开发者不必在本机重现 Linux 字体和浏览器环境。将内容改动先推到原分支后，请具备本仓库写权限的维护者在 Actions 的 **Prepare feedback snapshots** 中手动运行工作流。它只在 `ubuntu-latest` 的 x86-64 Linux 上运行正式的 `npm run prepare:feedback:linux`，不推送分支、不改 PR，也不部署网站；仓库令牌只有 `contents: read`，同仓 PR 和 fork PR 都通过本仓库的 `refs/pull/<编号>/head` 获取提交。

从可信的 `main` 工作流发起，`pr_number` 和 `ref` 必须且只能填写一项。PR 填纯数字，`ref` 填同仓分支短名（例如 `snapshot-staging/pr-308`）或完整 SHA。**按 PR 或分支运行时必须填写已审核的 `expected_head_sha`（40 位小写十六进制提交 SHA）。** 只有 `ref` 本身为完整提交 SHA 时可省略，若填写则两者必须一致。检出的提交不符时，任务会在安装依赖前停止。安装依赖及构建会执行目标提交中的脚本，维护者应先检查目标代码。

使用 GitHub CLI 时，把示例中的编号和 SHA 换成已核对的值；这里的 `--ref main` 选择工作流版本，输入 `ref` 才选择待生成快照的分支：

```bash
gh workflow run 'prepare-feedback-snapshots.yml' \
  --repo 'intellistream/auto-research-report-website' --ref 'main' \
  -f 'pr_number=293' -f 'expected_head_sha=<已核对的40位小写SHA>'
# 若按同仓分支运行，使用 -f 'ref=snapshot-staging/pr-308' 替换 pr_number 参数。
```

在 Actions 页面确认本次手动运行成功，从摘要取运行 ID、制品名和基准 SHA。不同目标可以同时生成，不能直接下载“最新一次”运行的制品。工作流会校验发布清单、运行公开反馈回归、TypeScript 检查及网站构建，并保护目标提交的既有历史归档；当 `main` 是目标祖先时，也保护 `main` 中的历史文件。出现非快照文件改动会报错，只有指定的公开快照和剖析版本文件会进入补丁。有变化时，还会在基准提交的独立工作区实际应用补丁，再运行发布校验。

打包前和暂存后都会核对路径与内容。只有 `index.json`、`release.json` 和 `src/pages/analysis-text-versions.ts` 可修改。新增文件限于 `public/feedback-pages/documents` 的 JSON、`public/feedback-pages/media` 的 PNG，以及 `public/analysis-text` 下 `aclgraph`、`inference-diagnosis`、`speculative-decoding` 三个专题的 JSON，文件名必须与实际字节的 SHA-256 一致。快照目录中即使是 Git 忽略的临时文件也会导致打包失败。

在原分支的干净仓库根目录使用 Bash（Windows 可用 Git Bash）。将运行 ID、制品名和基准 SHA 替换为本次摘要中的值，整段执行。任何一步失败都应先排查原因，切勿跳过检查继续执行。

```bash
(
  set -euo pipefail
  artifact_dir="$(mktemp -d "${TMPDIR:-/tmp}/feedback-snapshots.XXXXXXXX")"
  trap 'rm -rf -- "$artifact_dir"' EXIT
  gh run download '<运行ID>' --repo 'intellistream/auto-research-report-website' --name '<摘要中的feedback-snapshots制品名>' --dir "$artifact_dir"
  (
    cd "$artifact_dir"
    if command -v sha256sum >/dev/null; then
      sha256sum -c SHA256SUMS.txt
    else
      shasum -a 256 -c SHA256SUMS.txt
    fi
  )
  changes="$(git status --porcelain)"
  test -z "$changes" || { echo '工作区不干净，停止应用' >&2; exit 1; }
  head="$(git rev-parse HEAD)"
  test "$head" = '<基准SHA>' || { echo 'HEAD 与摘要基准不符，停止应用' >&2; exit 1; }
  cat "$artifact_dir/manifest.json"
  has_changes="$(node -e '
    const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (manifest.base_head_sha !== process.argv[2] || typeof manifest.has_changes !== "boolean")
      throw Error("清单基准或变更标记不正确");
    console.log(manifest.has_changes);
  ' "$artifact_dir/manifest.json" "$head")"
  if test "$has_changes" = false; then
    echo '没有快照变化，无需应用或提交'
    exit 0
  fi
  git apply --check "$artifact_dir/feedback-snapshots.patch"
  git apply "$artifact_dir/feedback-snapshots.patch"
  node scripts/check-public-pages.mjs
)
```

仅当上一步成功且有变化时，先核对清单、文件列表和差异，再暂存并检查所有新增文件：

```bash
git status --short
git diff --stat
git add -- public/feedback-pages public/analysis-text src/pages/analysis-text-versions.ts
git diff --cached --stat
git diff --cached
```

人工确认暂存内容和原分支无误后，另行提交并推送：

```bash
git commit -m '更新公开阅读快照' && git push
```

制品保留 7 天，包含二进制 `feedback-snapshots.patch`、`manifest.json` 和 `SHA256SUMS.txt`。清单记录目标、目标与 `main` 的精确 SHA、补丁和发布输入/索引摘要、文件与路由变化数及运行链接。`has_changes: false` 时补丁为空，无需应用或提交。目标分支在生成后移动了，就重新生成并填写新的预期 SHA；不要强行套用旧补丁，也不要改写旧归档或回执绕过校验。

## 新专题与改稿的回归验收

`npm run test:feedback-publication` 在临时目录中使用实际专题组件和发布工具，先发布空目录，再加入一个通用专题，最后在原地址修改正文。两次漏生成快照时检查都应失败。用例还在一个新静态目录中加入图像，检查发布校验能发现这项变化。重新发布后，浏览器分别选取并核对两个版本的引文，最后打开首版定位链接，检查浏览器恢复的选区是否仍是旧句。该测试也在网站构建工作流中运行。

固定版本回归同时覆盖截图像素变化、实时附录更新、图形增删、无导航的旧入口、请求与实际加载版本不符，以及正式撤回的 MOD 快照和别名。错误页、坏档案、漏图（包括同时修改正文）等失败场景还会逐字节核对索引和回执未被替换。

标准 `/topics/<id>` 专题通过目录自动收录。为自定义专题引入全新路由、标签状态、异步弹窗或交互图时，需检查该状态是否可被发布器发现，并实际提交一次选文。个人预览、登录后私有数据与未发布草稿沿用各自权限。

## API 与版本一致性

提交、审核、删除、回执及恢复仍使用现有反馈接口和质量数据库。通用公开页面来源使用 `page:<页面标识>@<快照SHA-256>` 和 `/blocks/<序号>`，继续复用单段 v1、跨段 v2 和 Unicode 码点偏移。日报新增选区按阅读器正在展示的日期和版本查找；专题弹窗保留卡片及问题身份，历史 MOD 保留快照身份。

后端从工作台已封存的发布文件中重读对应版本，比较文件哈希和来源标识，独立重建选文，再与客户端原文逐字比较。单张站内图像还要核对图像文件的发布记录和实际字节。来源标识、文件或原文不一致时拒绝保存。可信快照可附带 `pageTitle`、`context`、站内 PNG 的 `media` 哈希或外部图片的 `imageUrl`。创建、幂等回执及修订的事务沿用既有实现；旧单段、跨段和专题剖析记录使用原有定位协议。

## 验收边界

- 收录已发布公共内容和能够重复核验的图像状态。新发布但尚未归档的动态状态不会写成已核验的原文。
- 画面像素没有文字坐标。整图可以反馈，站内图注和 SVG 文本可逐字选取。图片内嵌文字的 OCR 和区域框选尚未提供。
- 浏览器测试覆盖窄视口、原生选区变化和证据弹窗。iOS、Android 系统长按手柄的实际触感仍需真机检查。
