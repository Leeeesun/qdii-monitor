# QDII Monitor — QDII 基金与美股情绪监控台

**QDII Monitor** 是一个面向个人与小圈子投资者的轻量级 QDII 基金与美股市场监控平台。项目基于 **Cloudflare Pages + Pages Functions + KV** 构建，无需传统服务器，即可实现美股情绪指标追踪、场外 QDII 申购额度监控、场内 ETF 溢价预警、个性化 Bark 推送以及基于 Passkey（通行密钥）的账号管理。

---

## 核心功能

### 1. 大盘概览与市场情绪
* **核心指数与回撤监控**：追踪纳斯达克 100、标普 500 指数走势与年度动态回撤图谱（内置 `-10%` / `-20%` 关键参考线）。
* **情绪与估值温度**：集成 CBOE 波动率指数（VIX）、CNN 恐慌贪婪指数与历史 PE 高位表现分析。
* **极速首屏体验**：Chart.js 接入国内直连镜像并配备自动回退兜底；首屏优先渲染核心指标与主图，次级图表在浏览器空闲或切换标签页时按需绘制。

### 2. 场外 QDII 与场内 ETF 监控
* **多维度基金列表**：覆盖纳指基金、标普基金与场内 ETF，清晰展示代销额度、直销额度、近 1 年收益、昨日涨跌、基金规模、运作费率、首年成本及场内溢价率。
* **智能快捷筛选**：提供「今日可买参考」提示条，支持一键筛选 `额度 >= 1,000 元` 基金及 `低溢价/折价 (<1%)` 场内 ETF。
* **全端多字段排序**：桌面端与手机端均支持按任意核心指标升降序切换，点击基金代码即可一键复制。
* **移动端深度适配**：场内 ETF 与场外基金在手机端支持「精简视图 / 详细视图」自由切换（场内 ETF 默认精简视图）；全站采用纯矢量 SVG 图标，兼容深色 / 浅色主题切换。

### 3. 独立个人中心与云端同步
点击右上角用户名即可进入独立个人中心（桌面端左侧固定导航栏，移动端自适应顶部标签栏，支持 URL Hash 路由记忆，刷新页面保持当前位置）：
* **收藏夹**：集中管理已收藏的场外基金与场内 ETF，支持跨设备云端同步。
* **BARK 推送管理**：
  * 支持配置个人 Bark 推送地址，并提供一键测试推送。
  * 拆分为 **基金额度变化提醒**、**场内 ETF 高溢价预警**、**美股收盘复盘与情绪** 三个独立通道。
  * 每个通道均可独立设置开关、推送时间（北京时间）与自定义推送模板（支持一键恢复默认模板）。
* **登录与安全**：
  * **通行密钥（WebAuthn / Passkey）**：支持 ES256 设备密钥免密登录，完整展示已绑定密钥的备注名称、添加时间与最新使用时间，支持随时新增与删除。
  * **账号安全**：支持修改登录密码与绑定邮箱，并预留 GitHub / Google 第三方账号绑定入口。

### 4. 超级管理员与一次性邀请码体系
* **一次性核销机制**：新用户注册必须校验邀请码，注册成功后自动核销并记录使用账号与时间，防止邀请码被重复滥用。
* **邀请码管理（仅超管可见）**：超级管理员账号在「设置 -> 邀请码管理」中可进行手动添加、自定义前缀批量随机生成、文本或 `.txt`/`.csv` 文件批量导入、一键导出 CSV 使用记录、快捷复制未使用邀请码以及删除作废操作。后端接口严格校验管理员权限，普通账号无权访问。

---

## 目录结构

```text
.
├── index.html                  # 单文件前端应用（HTML + CSS + JS + 矢量 SVG）
├── functions/
│   └── api/
│       ├── auth.js             # Cloudflare Pages Function（认证、Passkey、云端同步、邀请码管理）
│       ├── settings.js         # 推送配置读写与外部调度中心同步
│       └── cron.js             # 定时触发额度/溢价/美股日报 Bark 推送
├── scripts/
│   └── fetch_funds.py          # 基金额度、费率与场内 ETF 数据抓取脚本（不负责 Bark 推送）
└── data/                       # 静态行情与基金数据 JSON（由脚本定时生成）
    └── *.json
```

---

## 部署与配置指南

### 1. 部署到 Cloudflare Pages
1. 将本仓库推送至你的 GitHub 仓库。
2. 登录 Cloudflare 控制台，进入 **Workers 和 Pages -> 创建应用程序 -> Pages -> 连接到 Git**。
3. 选择本仓库，保持构建命令为空，构建输出目录设为 `/`（根目录），点击保存并部署。

### 2. 绑定 KV 命名空间
1. 在 Cloudflare 控制台左侧进入 **存储和数据库 -> KV**，创建一个新的命名空间（例如 `QDII_AUTH_KV`）。
2. 进入你的 Pages 项目 -> **设置（Settings）-> 绑定（Bindings）**，添加 KV 命名空间绑定：
   * **变量名称（Variable name）**：`AUTH_KV`（必须完全一致）
   * **KV 命名空间**：选择刚创建的命名空间

### 3. 配置环境变量
在 Pages 项目的 **设置 -> 环境变量（Environment variables）** 中按需配置以下变量（配置后需重新部署生效）：

| 变量名 | 是否必填 | 说明 |
| :--- | :---: | :--- |
| `JWT_SECRET` | **强烈建议** | 用于签发和校验用户登录态 Token 的随机强密钥 |
| `ADMIN_USERS` | 可选 | 超级管理员用户名列表（逗号分隔，默认已包含 `Lesun`） |
| `INVITE_CODES` | 可选 | 初始一次性邀请码列表（逗号分隔），首次加载后会自动同步到超管邀请码管理面板 |

### 4. 配置边缘缓存规则（可选，推荐）
为降低国内访问 `/data/*.json` 的回源延迟并兼顾数据实时性，可在 Cloudflare 域名控制台进入 **规则（Rules）-> 缓存规则（Cache Rules）** 新建规则，覆盖全部 `/data/*.json`：
* **匹配条件**：`URI 完整` `通配符` `https://你的域名/data/*.json`
* **缓存资格**：符合缓存条件
* **边缘 TTL**：忽略缓存控制标头，使用此 TTL -> `60` 秒
* **缓存密钥（可选）**：勾选「忽略查询字符串」以提升边缘缓存命中率
* **说明**：前端数据请求均使用裸地址 `/data/*.json`（不附加查询参数，并保留 `cache: "no-cache"`），依靠 60 秒边缘缓存加 ETag 304 校验保证及时性，数据更新后最长 60 秒可见新数据；`/api/cron` 会优先通过 Cloudflare Pages `env.ASSETS.fetch` 直读当前部署静态资产，不受上述边缘缓存 TTL 影响。

### 5. 数据自动更新与推送
* **数据抓取**：通过外部调度中心触发 GitHub Actions 运行 `scripts/fetch_funds.py`，定期抓取最新基金额度、费率与场内 ETF 溢价并提交至 `data/` 目录（`fetch_funds.py` 仅负责抓取落盘，不触发 Bark 推送）。
* **Bark 推送**：在网页端个人中心「BARK 推送管理」配置自己的 Bark 推送链接（公开仓库不内置默认 Bark Key）并保存至 KV，由外部调度中心按计划调用 Cloudflare Pages Function `/api/cron` 统一推送。建议数据抓取任务比每日 09:30 的额度推送早至少 15 分钟。

---

## 免责声明

本项目所展示的基金净值、申购额度、场内 ETF 溢价率及市场情绪指标均来源于公开网络数据，仅供参考与个人研究使用，不构成任何投资建议。基金投资有风险，请结合官方公告与自身风险承受能力审慎决策。

## 流量路线与 CDN 约束（2026-12-24 实测，湖北黄冈电信）

- 电信直连 Vercel 新加坡 sin1：RTT 197-245ms、丢包 10-60%，无缓存首访可达分钟级；Vercel 无 HTTP/3。不要把国内直连入口放 Vercel。
- Fast1 香港 CN2：15-33ms、0 丢包、支持 h3。不支持泛域名，子站逐个接入；支持根域名，额度不止 2 个。
- Cloudflare anycast 免费版不能选区域，电信常绕荷兰 AMS，比 Vercel 还慢；不要指望 CF 直连加速国内。
- youranzi.de：Fast1 香港 -> dashboard-origin.youranzi.de（Vercel 静态壳）-> api.youranzi.de（CF Pages）。vercel.json 用 routes 按 host 反代 auth/qdii；routes 与 headers 混用会让 headers 全失效，缓存/安全头必须写进 routes。
- auth.youranzi.de：Fast1 香港 -> dashboard-origin（Vercel host 路由）-> auth-origin.youranzi.de（CF Worker）。Fast1 源站不能直连 auth-origin（SNI/Host 对不上、CF 拦回源，502/403）；登录页 no-store 不缓存，Fast1 命中率 0 正常；CORS 保持关闭；Passkey 绑 auth 域名，不要改路径反代。
- blog.youranzi.de：Fast1 香港 -> blog-origin（Vercel）。
- qdii.youranzi.de：EdgeOne 海外免费版 -> CF Pages（2026-12-24 切 Vercel 后因电信慢已退回；qdii-origin 绑定与 vercel.json 规则保留，再切只改 DNS）。
- 回滚：主域 @ 改回 ac216322cfba0aae.vercel-dns-017.com；auth 改回同值；qdii 改回 qdii.youranzi.de.eo.dnse3.com。
