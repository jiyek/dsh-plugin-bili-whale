# dsh-plugin-bili-whale · DeepSeek Harness B站自主浏览伴侣插件（v0.3.0）

面向 **DeepSeek Harness (DSH)** 的独立 B 站自主浏览与伴侣插件：
- **独立 B 站账号**按自定义随机作息浏览 B 站，完成**全时间轴抽帧视觉分析 + 完整音轨 Whisper/STT 语音转写 + 双本日记（公开 `public` / 私密 `private`）**；
- 支持双通道定向分享：**B 站私信双向对话通道**和**本地 AstrBot 桥接通道**，可根据视频内容与各自偏好画像**自主决定分享目标**（`none` / `bili_dm` / `astrbot` / `both`）；
- 与本地 AstrBot 桥接插件 `astrbot_plugin_whale_bridge` 通过**本机回环 HTTP（`127.0.0.1` + Bearer 鉴权）**在后台进行受控多轮交流、接入长期记忆（LivingMemory），并由 AstrBot 侧克制地通过 QQ 私聊择优转分享；
- 与 AstrBot 内原有的养鱼插件**完全独立，数据存放在 `~/.dsh/bili-whale-dm/`，可使用不同 B 站账号互不干扰**。

---

## 核心能力与安全设计

1. **所有配置均可在 DSH「设置 → B站养鱼」界面自助填写修改（即时生效）**：
   - 伴侣名称、用户称呼与喜好画像、AstrBot 角色称呼与喜好画像、自定义性格提示词；
   - 分享路由策略：`auto`（默认，自主判断）/ `bili_only` / `astrbot_only` / `both_always`；
   - B 站私信通道：手机扫码登录或手动填写独立账号 Cookie（`SESSDATA` / `bili_jct` / `buvid3`）、目标 `owner_mid`、互关校验、独立每日额度/冷却/去重；
   - AstrBot 桥接通道：本机桥接地址（默认 `http://127.0.0.1:8179`）、`astrbot_token`、独立每日分享额度/冷却/去重，以及**多轮互动六项受控阈值**（`astrbot_chat_enabled`、`astrbot_chat_min_score`、`astrbot_max_turns_per_share`、`astrbot_daily_chat_turns_limit`、`astrbot_turn_delay_seconds`、`astrbot_chat_timeout_seconds`）。
2. **严格隐私与通道隔离**：
   - `cookie`、`sessdata`、`bili_jct`、`buvid3`、`stt_api_key`、`astrbot_token` 均属 `SECRET_KEYS`，以操作系统当前用户专属权限独立存储于 `credentials.json`，永不写入 `settings.json`，永不回显给前端、日志或模型；
   - 私密日记 `private` 仅能在专属工作区明确打开。后台选片、B 站私信回复和 AstrBot 桥接对话只读取共享核心卡，私密日记独立生成和保存；
   - 私信监听独立轮询，只处理已绑定 `owner_mid` 的来信。首次开启或换绑时先静默设水位；每日限额用尽后跳过超额来信，避免次日积压补回。

---

## 安装与联调步骤

### 1. 挂载 DSH 插件

```powershell
dsh plugin --profile desktop add "link:/path/to/dsh-plugin-bili-whale"
```

### 2. 启用本地 AstrBot 侧桥接插件 `astrbot_plugin_whale_bridge`

将 [astrbot_plugin_whale_bridge](https://github.com/jiyek/astrbot_plugin_whale_bridge) 放置到 AstrBot 的 `data/plugins/astrbot_plugin_whale_bridge` 目录：

1. 在 AstrBot WebUI 插件页重载或重启加载 `astrbot_plugin_whale_bridge`（默认监听 `127.0.0.1:8179`）。
2. 在 AstrBot 插件配置中设置（或首次在本人 QQ 私聊发送 `/鱼桥 绑定` 与 `/鱼桥 密钥` 查看自动生成的）`auth_token`、目标用户 QQ 与对话人设 ID（留空则默认跟随绑定私聊人设）。

### 3. 在 DSH「设置 → B站养鱼」完成界面配置

1. 打开 DSH 左下角 **设置 → B站养鱼**：
   - 在 **1. 身份画像与定向分享策略** 填写称呼、画像和专属工作区目录（留空时使用 `~/.dsh/bili-whale-dm/companion`）；
   - 在 **2. AstrBot 桥接通道** 开启开关，确认地址 `http://127.0.0.1:8179`，粘贴 `astrbot_token`；
   - 在 **3. B 站私信通道** 扫码或填入独立账号的 Cookie，并填接收私信的 B 站 UID。开启通道和「自动回复」，默认每 60 秒检查一次，每日最多回复 30 条。分享和自动回复分别计数；
2. 点击底部 **保存全部设置**，再点击顶部 **依赖体检**、**测试桥接连通**（及填好 Cookie 后的 **测试私信**）验证连通。

---

## 斜杠命令（`/biliwhale` 或 `/whale`）

| 命令 | 说明 |
| --- | --- |
| `/biliwhale 状态` | 查看双通道状态、今日作息槽位、各自今日分享与追聊轮数、兴趣列表 |
| `/biliwhale 体检` | 一键检查 B 站登录、互关状态、AstrBot 桥接健康度、FFmpeg、视觉与 STT |
| `/biliwhale 测试桥接` | 测试连接本机 AstrBot 桥接服务并收到一句人设问候 |
| `/biliwhale 测试私信` | 向目标 B 站 UID 发送一条测试私信 |
| `/biliwhale 绑定 <B站UID> [称呼]` | 快捷设置 B 站私信接收 UID |
| `/biliwhale 刷 [关键词]` / `后台刷 [关键词]` | 立即主动刷一轮 B 站并按画像定向分享 |
| `/biliwhale 开` / `/biliwhale 关` | 开关自主作息浏览 |
| `/biliwhale 日记` | 查看最近公开日记（含桥接互动亮点摘要） |
| `/biliwhale 互动记录` | 查看最近的 AstrBot 后台桥接对话记录 |
| `/biliwhale 私信记录 [条数]` | 在专属工作区查看近期 B 站私信，默认 5 条，最多 8 条 |
| `/biliwhale 私密日记` | 在专属工作区明确查看私密日记 |
| `/biliwhale 重建日记` | 从现有机读日记重新生成公私 Markdown 月度归档 |
| `/biliwhale 喜欢 / 不喜欢 <主题>` | 调整偏好主题 |

工作区首轮只读 `MEMORY.md`，后台每次最多读取 120 行、4 KiB。重要私信摘要写入 `diary/YYYY-MM.md`，平时按关键词和行号查阅。可以在专属工作区用 `bili_whale_dm_history` 接续私信话题，用 `bili_whale_update_taste` 同步明确的浏览偏好。

浏览、休息和桥接互动的日记均保存在插件数据目录，默认是 `~/.dsh/bili-whale-dm/`。`diary.jsonl` 是机读记录，`diary/public/YYYY-MM.md` 和 `diary/private/YYYY-MM.md` 按配置时区分别归档，`run_errors.jsonl` 保存风控、空轮询和媒体失败等诊断。启动和手动重建时只读取机读日记，生成的私密月记仅限当前系统用户访问。
