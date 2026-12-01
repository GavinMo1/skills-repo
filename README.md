# skills

Agent skill 集合。每个 skill 是 `skills/` 下的一个目录，目录里必须有 `SKILL.md`（frontmatter 含 `name` 与 `description`），可选 `references/`、`scripts/`、`agents/` 等附属文件。

## 安装

需要 Node.js ≥ 18，无需全局安装任何东西。装完写到 `~/.agents/skills/`，agent 下次启动即可读到。

### 方式一：npm（推荐）

```bash
npx @gavinmo1/skills add plan-review-loop
```

包地址：[npmjs.com/package/@gavinmo1/skills](https://www.npmjs.com/package/@gavinmo1/skills)。走 registry，不受 npm 的 `allow-git` 限制影响。

### 方式二：直接从 GitHub 跑

```bash
npx github:GavinMo1/skills-repo add plan-review-loop
```

若报 `EALLOWGIT`（npm 11+ 默认 `allow-git=none`，拒绝从 git 取包），加一个开关：

```bash
npx --yes --allow-git=all github:GavinMo1/skills-repo add plan-review-loop
```

### 方式三：克隆后本地跑（任何 npm 配置下都可用）

```bash
git clone https://github.com/GavinMo1/skills-repo
node skills-repo/bin/cli.mjs add plan-review-loop
```

### 常用命令

```bash
npx @gavinmo1/skills list                             # 列出可用 skill
npx @gavinmo1/skills add --all                        # 全部安装
npx @gavinmo1/skills add plan-review-loop --project   # 装到当前项目 ./.agents/skills
npx @gavinmo1/skills add plan-review-loop --force     # 覆盖，旧版本移入 .trash/
npx @gavinmo1/skills add plan-review-loop --link      # junction 指向本地克隆，改完立即生效
```

### 装到哪里

| 目标 | 命令 | 结果 |
|---|---|---|
| 用户级（默认） | `add <name>` | `~/.agents/skills/<name>/` |
| 当前项目 | `add <name> --project` | `./.agents/skills/<name>/` |
| 任意目录 | `add <name> --dir <path>` | `<path>/<name>/`（支持 `~`） |

若你的 agent 从别的目录读 skill（例如 `~/.claude/skills`），用 `--dir` 指过去即可：

```bash
npx github:GavinMo1/skills-repo add plan-review-loop --dir ~/.claude/skills
```

### 安全说明

- **不会删除任何东西**：目标已存在时默认拒绝安装；加 `--force` 才覆盖，且旧版本先移到目标目录下的 `.trash/<name>-<时间戳>/`。
- 默认整目录复制。`--link` 用 junction/符号链接指向你的本地克隆，适合边改边用，不适合长期保留。

## 多机同步

本仓库同时充当机器之间的同步通道。推荐每台机器克隆一份，再用 `--link` 把 `~/.agents/skills/<name>` 做成指向克隆的 junction——改哪边都是改同一份文件，同步只剩 `git pull` / `git push`，中间没有复制，也就不存在「哪份是最新的」。

```bash
git clone https://github.com/GavinMo1/skills-repo
cd skills-repo
node bin/cli.mjs add --all --link --dir ~/.agents/skills
```

之后只做两件事：

| 需求 | 命令 |
|---|---|
| 把另一台机器的修改拉过来 | `git pull` |
| 把本机修改送出去 | `git add -A && git commit -m "..." && git push` |

不需要重新安装——junction 指向的文件已经被 `git pull` 换掉了。

三个注意点：

- `--link` 遇到目标已存在时，会先把旧目录移进 `~/.agents/skills/.trash/<name>-<时间戳>/` 再建 junction。别顺手清 `.trash`，那是唯一回退点。
- **不要在已 link 的机器上跑 `add --force`。** 它会把 junction 挪走换成普通目录，链接关系断掉，之后本机修改不再进 git。
- 删掉克隆目录等于让这些 junction 全部断链，agent 会读不到 skill。

也可以不 link，把仓库当纯发行源：在仓库里改 → 推送 → 另一台 `git pull` 后跑 `add --all --force` 重装。代价是**任何一台机器上都不许在 `~/.agents/skills` 里就地改**——那里的改动没有版本记录，下次 `--force` 会把它挪进 `.trash` 覆盖掉，而且不会提醒你。

维护本仓库的约定（发布流程、版本号规则、踩过的坑）见 [AGENTS.md](https://github.com/GavinMo1/skills-repo/blob/main/AGENTS.md)。

## 现有 skill

| skill | 用途 |
|---|---|
| adaptive-dev-loop | 自适应开发闭环：按眼前决定的证据和错判代价，在查证、评审、直接实现之间切换；用内部切片和真实验收完成一次完整交付。显式调用 |
| ai-explore-inline | 深度探索（内联模式）：主 agent 自己扮演回答者和追问者，在同一上下文内多轮深挖。快、连贯，但追问者易被回答者逻辑带着走 |
| ai-explore-inline-plus | 深度探索（内联模式·增强版）：收敛由「未解问题清单」驱动而非自评分，追问者多一维可信度审查，结论必须回指轮次，边跑边落盘 |
| deep-generate | 从零生成主题深度系列文章：先定读者要解决的问题，再知识梳理、章节设计、分工撰写、独立评审、整合交付 |
| iteration-loop | 分版本快速迭代：终局目标拆成 v1.0…vN，每版一条可执行出口闸，做完验一版、修掉阻断问题后打 tag 再进下一版；版本粒度由粒度台账（实现耗时／固定开销／L1 实测／人读时长）的实测比值自纠；仅在用户显式调用时使用 |
| neat-freak | 项目知识收尾：核对代码、已核实的运行状态、文档、规则与获准维护的记忆，把结论收敛到接手者能找到的位置；仅在用户显式调用时使用 |
| plan-review-loop | 制定或修订要交给用户执行的方案时，用独立评审、修订、复评闭环，产出可直接开工的方案；仅在用户显式调用时使用 |
| plan-review-loop-en | 同上，英文版：按受控技术英语（STE 风格）重写，句子短、强度词只有六个、条件前置，便于与中文版对照效果 |
| reader-review | 让独立子 Agent 扮演目标读者实际读一遍材料，反馈理解如何逐步形成、顺序与详略哪里卡住；不替代事实核验 |
| skill-audit | 只读审计一套 skill（含其 references），按「skill 优化心得」判据列出可优化点清单；不改文件、不执行被审的 skill |
| topic-resonance | 从零散素材里提炼候选主题清单：手上有一堆有感觉但说不清的材料时不直接给结论，只给可被用户指认「就是这个」的选项 |
| ui-detail | 写、改、评审或验收前端界面时的细节手册：布局间距、对齐、颜色对比度、深色主题、表单与校验、输入框、按钮选择器、表格列表、浮层弹窗抽屉、上传附件、保存草稿、日期时间、拖拽排序、状态动效、无障碍焦点、交付验收；一次任务按阶段只取 2–3 篇，产出一份四段式验收记录 |

npm 包里目前只收下面这几个已经定型的：`ai-explore-inline`、`deep-generate`、`plan-review-loop`、`plan-review-loop-en`、`reader-review`。其余几个仓库里有、npm 上还没有，想用得走上面的 GitHub 方式装。

`deep-generate` 执行到试读步骤时会按环境位置读取配套技能 `reader-review`（本仓库已收录）。找不到时按技能内规定披露缺失并继续，不影响其余交付。`deep-generate` 的 frontmatter 保留着原作者的 `disable-model-invocation: true` 字段，原样收录、未作改动。

`plan-review-loop` 的 frontmatter 也带 `disable-model-invocation: true`：中英两版做的是同一件事，都参与自动路由会互相抢，现在自动路由只走英文版，中文版由用户点名调用。要改回自动路由，删掉那一行即可。

`iteration-loop` 同样带 `disable-model-invocation: true`：它是「分版本迭代」这条工作方式本身，不该在每次开发任务里被自动选中，先点名调用；它也还没进 npm 包，只能用上面的 GitHub 方式装。等它跑过几轮真实迭代、版本计划与出口闸的写法稳下来，再考虑删掉那一行并加进包。

## 添加新 skill

1. 新建 `skills/<name>/`，放入 `SKILL.md`；附属文件一并放进去（安装器整目录复制）。
2. 在上面那张表里加一行。
3. 提交并打版本：`npm version minor` → `git push --follow-tags`。**默认到此为止，不发 npm**——发不发由维护者决定。

一个 skill 的所有文件都必须留在自己的目录里，不要跨 skill 引用文件——安装是逐目录复制的，跨目录引用装上就断。

## 开发

```bash
node bin/cli.mjs list
node bin/cli.mjs add plan-review-loop --dir /tmp/skills-test
```

## 发布（维护者）

**仓库的日常节奏是只推 git。** 改 skill、提版本、打 tag、push 照常做；`npm publish` 只在维护者明确说「发到 npm」时才执行，改完就自动发布不是这里的规矩。

因此「仓库里的 version 高于 npm 上的版本」是常态，不是漏发：tag 一直留在远端，补发用的就是那个 tag，不必因为当时没发而重新提一版。npm 上的 README 和内容也只在发布那一次才会跟上。

要发一版时，看版本号是否已经提过：

```bash
# 常规情况：版本和 tag 早已随日常 push 出去了，只补最后一步
npm publish
```

```bash
# 攒了几个改动一起发，这次的版本还没提
npm version patch          # 或 minor
git push --follow-tags
npm publish
```

npm 现行策略要求发布必须受 2FA 保护。踩过的三个坑，记在这里：

1. **包名必须全小写。** npm 用户名是 `gavinmo1`，scope 只能是 `@gavinmo1/`；写成 `@GavinMo1/` 会被 registry 拒绝。
2. **非交互环境必须用带 bypass 2FA 权限的 Granular Access Token，且要显式传配置。** `NODE_AUTH_TOKEN` 环境变量 npm **不会自动采用**（它只在 `.npmrc` 里写了 `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` 时才生效），所以这样发仍然会 403：

   ```bash
   npm publish --registry=https://registry.npmjs.org "--//registry.npmjs.org/:_authToken=$NPM_TOKEN"
   ```

3. **首次发布后包会短暂 404。** registry 传播需要几分钟；`npm publish` 输出 `+ @scope/name@x.y.z` 就表示已被接受，不用重发。

## 许可

MIT

