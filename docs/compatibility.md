# 兼容清单

产品清单取自 rankagents.app/explore，读于 2026-12-16。共 149 个产品：128 个现在能接入，21 个暂时接不了。

这份清单由 `node scripts/build-compat.mjs` 从 `data/catalog.json` 生成，要改请改那个数据文件。接入方式来自各产品的公开介绍和文档，没有逐个用真实账号验证；实际接入时以该产品当前的文档为准。

## 各种接法的数量

| 接法 | 产品数 |
| --- | --- |
| 读记忆 | 107 |
| 伙伴：OpenAI 兼容接口 | 4 |
| 伙伴：A2A | 1 |
| 把本应用加为它的 ACP 智能体 | 25 |
| 把本应用加为它的 AG-UI 智能体 | 3 |
| 伙伴：本机命令 | 9 |
| 伙伴：HTTP 接口 | 18 |
| 读它的 MCP 工具 | 28 |
| 发给它的 Webhook | 56 |
| 给它发邮件 | 25 |
| 通过它背后的引擎 | 3 |

## 能接入的产品

最后一列是这个产品已经写好的「适配描述」条数：有的话，接入时地址、请求格式这些会自动填好，你只补自己的编号和密钥。

| 产品 | 状态 | 能怎么接 | 适配描述 |
| --- | --- | --- | --- |
| AbacusAI Bot | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Agent Zero | 在运营 | 读记忆（MCP）；伙伴：A2A；读它的 MCP 工具（网络地址）；给它发邮件 | 1 |
| agentes.chat | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| AgenticOS | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；伙伴：HTTP 接口；发给它的 Webhook（它的 MCP 要在它的网站上登录） | 2 |
| AionUi | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受） |  |
| AnyModelBot | 在运营 | 读记忆（MCP） |  |
| AppuBot | 在运营 | 读记忆（经它驱动的编程工具）；把本应用加为它的 ACP 智能体 |  |
| Beans | 在运营 | 读记忆（MCP） |  |
| Bloks | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受）；读它的 MCP 工具（网络地址）；伙伴：本机命令；发给它的 Webhook；给它发邮件 | 1 |
| Bots · AraraHQ | 排队中 | 给它发邮件 | 1 |
| Brigade | 在运营 | 读记忆（MCP）；发给它的 Webhook；给它发邮件 |  |
| Capy AI | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口；发给它的 Webhook | 1 |
| Clawboo | 在运营 | 读记忆（MCP） |  |
| ClawX | 在运营 | 通过它背后的引擎（OpenClaw） |  |
| Codync | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受）；发给它的 Webhook |  |
| CraftBot | 在运营 | 读记忆（MCP）；伙伴：本机命令 |  |
| Crew | 在运营 | 读记忆（MCP） |  |
| Cubebot | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Cue | 在运营 | 伙伴：HTTP 接口；给它发邮件 | 1 |
| Deskfolk | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体 |  |
| DS Bot | 在运营 | 读记忆（MCP） |  |
| DSH Godbot | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（本机命令）；伙伴：本机命令；发给它的 Webhook |  |
| Ducter | 在运营 | 读记忆（经它驱动的编程工具） |  |
| dusk bot | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（本机命令）；发给它的 Webhook；给它发邮件 |  |
| Folk | 在运营 | 读记忆（MCP） |  |
| Friday | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（本机命令）；发给它的 Webhook |  |
| FrockBot | 在运营 | 发给它的 Webhook |  |
| FullDots | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Gawkbot | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Go Bot | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口 |  |
| Grok Bot | 在运营 | 读记忆（MCP）；发给它的 Webhook；给它发邮件 |  |
| Grokked Bot | 在运营 | 伙伴：HTTP 接口；发给它的 Webhook | 1 |
| Guaca | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Guilds | 不明 | 读记忆（MCP） |  |
| Gumloop | 在运营 | 读记忆（MCP）；伙伴：本机命令；伙伴：HTTP 接口；发给它的 Webhook；给它发邮件；读它的 MCP 工具（网络地址）（它的 MCP 要在它的网站上登录） | 2 |
| Happy | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体 |  |
| Hermes Agent | 在运营 | 读记忆（MCP）；伙伴：OpenAI 兼容接口；读它的 MCP 工具（本机命令）；伙伴：HTTP 接口；发给它的 Webhook | 3 |
| Hivekeep | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Hops | 在运营 | 读记忆（MCP） |  |
| Instinct | 排队中 | 给它发邮件 |  |
| Invisible Dots | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口 |  |
| KepCup | 开发中 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受） |  |
| Klex Bots | 在运营 | 读记忆（MCP） |  |
| Kuvo Code | 在运营 | 读记忆（MCP） |  |
| Kwant | 在运营 | 读记忆（MCP） |  |
| Kylon | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| littleguys | 在运营 | 读记忆（经它驱动的编程工具）；把本应用加为它的 ACP 智能体 |  |
| LobeHub | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Lorca | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Mandala | 在运营 | 读记忆（MCP） |  |
| Martin | 在运营 | 给它发邮件 |  |
| MausBot | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（本机命令）；伙伴：本机命令；发给它的 Webhook | 1 |
| Mercury Agent | 在运营 | 发给它的 Webhook |  |
| Mexerica | 排队中 | 读记忆（MCP） |  |
| Migoo | 在运营 | 读它的 MCP 工具（网络地址）（它的 MCP 要在它的网站上登录） | 1 |
| Munder Difflin | 在运营 | 读记忆（MCP）；发给它的 Webhook；给它发邮件 |  |
| Murage | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Muse Bot | 在运营 | 给它发邮件 |  |
| Mycellios | 开发中 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受）；发给它的 Webhook |  |
| MyClaw | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Myco | 不明 | 读记忆（经它驱动的编程工具）；把本应用加为它的 ACP 智能体；伙伴：本机命令；伙伴：HTTP 接口；发给它的 Webhook | 2 |
| NanoBot | 在运营 | 读记忆（MCP）；伙伴：本机命令；给它发邮件 | 1 |
| NanoClaw | 在运营 | 读记忆（经它驱动的编程工具）；给它发邮件 |  |
| Nod | 在运营 | 读记忆（MCP） |  |
| Noid Bot | 不明 | 发给它的 Webhook |  |
| Noodle | 在运营 | 读记忆（MCP） |  |
| Nordus | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（本机命令）；伙伴：本机命令；发给它的 Webhook | 1 |
| Notis | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；发给它的 Webhook；给它发邮件（它的 MCP 要在它的网站上登录） | 1 |
| Nuphos | 在运营 | 读记忆（经它驱动的编程工具）；把本应用加为它的 ACP 智能体（未写明是否接受）；发给它的 Webhook |  |
| Oh My Hermes | 在运营 | 读记忆（经它驱动的编程工具）；读它的 MCP 工具（本机命令）；通过它背后的引擎（Hermes Agent） |  |
| Olympus Coder | 不明 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受）；读它的 MCP 工具（本机命令） |  |
| Omnibots | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Open Super Agent | 开发中 | 读记忆（MCP）；发给它的 Webhook |  |
| OpenAI Dots | 在运营 | 给它发邮件 | 1 |
| OpenBot | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；发给它的 Webhook |  |
| OpenBot · CopilotKit | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口；发给它的 Webhook；把本应用加为它的 AG-UI 智能体 |  |
| Openbots · r2hu1 | 在运营 | 读记忆（MCP） |  |
| OpenClaw | 在运营 | 读记忆（MCP）；伙伴：OpenAI 兼容接口；把本应用加为它的 ACP 智能体（未写明是否接受）；发给它的 Webhook | 1 |
| OpenDots · CopilotKit | 开发中 | 读记忆（MCP） |  |
| OpenDuet · CopilotKit | 开发中 | 把本应用加为它的 AG-UI 智能体 |  |
| OpenFuse · CopilotKit | 开发中 | 把本应用加为它的 AG-UI 智能体 |  |
| OpenMeld | 在运营 | 读记忆（经它驱动的编程工具） |  |
| OpenSuperBot | 在运营 | 发给它的 Webhook |  |
| OpenTeam | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| OpenWork | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）（它的 MCP 要在它的网站上登录） | 1 |
| Orca Bots | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Orkas | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Otto | 在运营 | 读记忆（经它驱动的编程工具）；读它的 MCP 工具（本机命令）；发给它的 Webhook；给它发邮件 |  |
| Overseer | 在运营 | 读记忆（经它驱动的编程工具）；读它的 MCP 工具（本机命令）；伙伴：HTTP 接口 | 1 |
| Pally | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；给它发邮件（它的 MCP 要在它的网站上登录） | 1 |
| Paperclip | 在运营 | 读记忆（经它驱动的编程工具）；读它的 MCP 工具（网络地址）；伙伴：HTTP 接口（它的 MCP 要在它的网站上登录） | 1 |
| PockoBots | 在运营 | 读记忆（经它驱动的编程工具）；发给它的 Webhook |  |
| Pots · pi-durable-bot | 在运营 | 读记忆（MCP） |  |
| Puffle | 在运营 | 读记忆（MCP）；发给它的 Webhook；给它发邮件 |  |
| QwenPaw | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体（未写明是否接受）；伙伴：HTTP 接口 | 1 |
| Rakazo | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Reason Agent | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；伙伴：HTTP 接口；发给它的 Webhook（它的 MCP 要在它的网站上登录） | 2 |
| Rerun | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口；发给它的 Webhook；读它的 MCP 工具（网络地址） | 1 |
| Rowboat | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；发给它的 Webhook | 1 |
| Ryu | 在运营 | 读记忆（经它驱动的编程工具）；伙伴：HTTP 接口；发给它的 Webhook；伙伴：OpenAI 兼容接口 | 2 |
| Seira | 在运营 | 读记忆（经它驱动的编程工具）；读它的 MCP 工具（本机命令）；发给它的 Webhook | 1 |
| Sidemates | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Strawberry Browser | 在运营 | 读记忆（MCP） |  |
| Sumus | 在运营 | 读记忆（经它驱动的编程工具） |  |
| Suparagent | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；发给它的 Webhook |  |
| SuperBot | 开发中 | 读记忆（经它驱动的编程工具）；伙伴：HTTP 接口 |  |
| szn | 排队中 | 给它发邮件 |  |
| Talgent Workbench | 在运营 | 读记忆（MCP） |  |
| Tamekoshi | 在运营 | 读记忆（MCP）；发给它的 Webhook；给它发邮件 |  |
| Tasklet | 在运营 | 读记忆（MCP）；读它的 MCP 工具（网络地址）；发给它的 Webhook；给它发邮件（它的 MCP 要在它的网站上登录） | 1 |
| Teamily AI | 在运营 | 给它发邮件 |  |
| TecAdRiseBot | 在运营 | 读记忆（MCP）；伙伴：HTTP 接口；读它的 MCP 工具（网络地址） | 1 |
| Threebot | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；发给它的 Webhook |  |
| Timon | 在运营 | 读记忆（MCP）；把本应用加为它的 ACP 智能体；伙伴：本机命令；发给它的 Webhook |  |
| Tob | 在运营 | 读记忆（MCP） |  |
| Tobs | 在运营 | 读记忆（MCP） |  |
| Touri | 在运营 | 读记忆（MCP） |  |
| Town | 在运营 | 读记忆（MCP）；给它发邮件 |  |
| Tucano | 在运营 | 读记忆（MCP）；发给它的 Webhook |  |
| Turnstone | 在运营 | 发给它的 Webhook |  |
| Up.computer Bots | 在运营 | 读记忆（经它驱动的编程工具）；把本应用加为它的 ACP 智能体；读它的 MCP 工具（网络地址）；发给它的 Webhook（它的 MCP 要在它的网站上登录） | 1 |
| Utsuwa | 在运营 | 读记忆（MCP） |  |
| Vory | 在运营 | 通过它背后的引擎（Hermes Agent） |  |
| Wajo · Fo | 在运营 | 读它的 MCP 工具（网络地址）；给它发邮件（它的 MCP 要在它的网站上登录） | 1 |
| Wink | 在运营 | 读记忆（经它驱动的编程工具）；发给它的 Webhook |  |
| yoji | 在运营 | 读记忆（MCP） |  |
| You.com | 在运营 | 伙伴：OpenAI 兼容接口；读它的 MCP 工具（两种都行） | 3 |
| Zé Bot | 不明 | 读记忆（MCP）；把本应用加为它的 ACP 智能体 |  |

## 暂时接不了的产品

这些产品没有程序能用的入口。它们仍然可以用「一键转交」：Socivia 把要说的话准备好，你复制过去，再把回答贴回来。

| 产品 | 状态 | 原因 |
| --- | --- | --- |
| Alfi · Text.ai | 已停止 | 已停止服务 |
| Boba | 在运营 | 封闭产品，没有公开接口 |
| Brea | 在运营 | 封闭产品，没有公开接口 |
| Caddy | 在运营 | 封闭产品，没有公开接口 |
| Claude Duet | 在运营 | 封闭产品，没有公开接口 |
| Coucou | 在运营 | 公开资料没写接入方式 |
| Hark Pro | 在运营 | 封闭产品，没有公开接口 |
| HireAlpha | 排队中 | 还没公开发布 |
| Luke | 在运营 | 封闭产品，没有公开接口 |
| Odessia | 已停止 | 已停止服务 |
| Ollie | 已停止 | 已停止服务 |
| OpenInstinct | 不明 | 公开资料没写接入方式 |
| Orbits | 在运营 | 封闭产品，没有公开接口 |
| OrionSpace | 排队中 | 还没公开发布。它现在开源了，可以自己部署。它有 webhook，但要 OrionSpace 账号，文档也没写怎么调用，所以暂时不算一种接法。 |
| Persona | 在运营 | 封闭产品，没有公开接口 |
| Pickle | 在运营 | 封闭产品，没有公开接口 |
| Rome | 在运营 | 公开资料没写接入方式。只有自己做一个 Rome App 并主动放开，才有 webhook 可用；不算一种接法。 |
| Today AI | 在运营 | 封闭产品，没有公开接口 |
| Tomo | 在运营 | 封闭产品，没有公开接口 |
| Vooy | 在运营 | 封闭产品，没有公开接口 |
| Zapia | 在运营 | 封闭产品，没有公开接口 |
