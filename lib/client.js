/**
 * DeepSeek Harness Web/Desktop Settings UI ("设置 → B站养鱼").
 * Full visual configuration for Dual Owners (Bilibili DM Owner Bilibili DM + AstrBot Bridge AstrBot Bridge),
 * persona profiles, routing strategy, multi-turn thresholds, Bilibili login, and media analysis.
 */
window.__ModuleLoader__.load({
  id: "dsh-plugin-bili-whale",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { createElement: h, useCallback, useEffect, useState, useRef } = React;

    const API_BASE = new URL("dsh-bili-whale/api", document.baseURI).pathname.replace(/\/+$/, "");
    const STYLE_ID = "dsh-plugin-bili-whale/settings.css";
    const CSS = [
      ".bwm{font-size:14px;line-height:1.5;max-width:760px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:10px;padding-bottom:28px}",
      ".bwm :is(input,select,button,textarea,summary){font-size:inherit;font-family:inherit}",
      ".bwm-title{margin:0;font-size:16px;font-weight:600;line-height:24px}",
      ".bwm-sub{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:13px}",
      ".bwm-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 14px;background:rgba(127,127,127,.04)}",
      ".bwm-section{border-top:1px solid var(--dsw-alias-border-l2);padding:8px 0}",
      ".bwm-section>summary{cursor:pointer;font-weight:600;padding:4px 0;user-select:none}",
      ".bwm-row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px 20px;padding:9px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}",
      ".bwm-row:last-child{border-bottom:none}",
      ".bwm-row>div:first-child{flex:1;min-width:210px}",
      ".bwm-label{font-weight:500;line-height:20px}",
      ".bwm-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin-top:2px;line-height:17px}",
      ".bwm-input,.bwm-select,.bwm-textarea{background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);padding:4px 8px;min-width:210px;outline:none}",
      ".bwm-input,.bwm-select{height:30px}",
      ".bwm-input.bwm-wide{min-width:290px}",
      ".bwm-textarea{width:100%;min-height:66px;resize:vertical;margin-top:6px;box-sizing:border-box}",
      ".bwm-input:focus-visible,.bwm-select:focus-visible,.bwm-textarea:focus-visible{border-color:var(--dsw-alias-brand-primary)}",
      ".bwm-btn{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground,#fff);border:none;border-radius:6px;height:30px;padding:0 12px;cursor:pointer;font-weight:500}",
      ".bwm-btn:disabled{opacity:.5;cursor:default}",
      ".bwm-btn2{background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}",
      ".bwm-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
      ".bwm-out{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);background:rgba(127,127,127,.08);border-radius:8px;padding:10px 12px;max-height:300px;overflow:auto}",
      ".bwm-err{color:var(--dsw-alias-state-error-primary,#e5484d);font-size:13px;white-space:pre-line}",
      ".bwm-stack{display:flex;flex-direction:column;gap:6px;min-width:250px}",
      ".bwm-pill{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;background:rgba(127,127,127,.15);margin-left:8px}",
    ].join("");

    async function apiFetch(subpath, body) {
      const res = await fetch(API_BASE + subpath, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({ ok: false, error: "响应解析失败" }));
      if (!res.ok || (data.ok === false && !Array.isArray(data.items))) {
        throw new Error(data.error || data.text || `HTTP ${res.status}`);
      }
      return data;
    }

    function useStyle() {
      useEffect(() => {
        if (typeof document === "undefined") return;
        let el = document.getElementById(STYLE_ID);
        if (!el) {
          el = document.createElement("style");
          el.id = STYLE_ID;
          document.head.appendChild(el);
        }
        if (el.textContent !== CSS) el.textContent = CSS;
      }, []);
    }

    function ListInput({ value, onChange, placeholder, wide }) {
      const joined = Array.isArray(value) ? value.join("，") : String(value || "");
      const [text, setText] = useState(joined);
      useEffect(() => {
        setText(Array.isArray(value) ? value.join("，") : String(value || ""));
      }, [JSON.stringify(value || [])]);
      return h("input", {
        className: "bwm-input" + (wide ? " bwm-wide" : ""),
        value: text,
        placeholder,
        onChange: (e) => {
          const raw = e.target.value;
          setText(raw);
          onChange(
            raw
              .split(/[,，、\r\n]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          );
        },
      });
    }

    function QrLoginBox({ disabled, onLoggedIn }) {
      const [qr, setQr] = useState(null);
      const timerRef = useRef(null);

      const stopTimer = () => {
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
      };

      useEffect(() => stopTimer, []);

      const start = async () => {
        stopTimer();
        try {
          const s = await apiFetch("/auth/qr/start", {});
          setQr(s);
          timerRef.current = setInterval(async () => {
            try {
              const p = await apiFetch("/auth/qr/poll", { id: s.id });
              setQr(p);
              if (["success", "expired", "cancelled", "error"].includes(p.status)) {
                stopTimer();
                if (p.status === "success") onLoggedIn(p);
              }
            } catch (err) {
              stopTimer();
              setQr({ status: "error", error: err.message });
            }
          }, 2200);
        } catch (err) {
          setQr({ status: "error", error: err.message });
        }
      };

      const cancel = async () => {
        stopTimer();
        if (qr?.id) {
          await apiFetch("/auth/qr/cancel", { id: qr.id }).catch(() => {});
        }
        setQr(null);
      };

      const active = qr && (qr.status === "waiting" || qr.status === "scanned");
      return h(
        "div",
        { className: "bwm-stack" },
        !active
          ? h(
              "button",
              { className: "bwm-btn bwm-btn2", onClick: start, disabled },
              "B 站手机扫码登录",
            )
          : h(
              "div",
              { className: "bwm-stack", style: { alignItems: "center" } },
              qr.image
                ? h("img", {
                    src: qr.image,
                    alt: "Bilibili QR",
                    style: { width: 176, height: 176, borderRadius: 8, background: "#fff", padding: 6 },
                  })
                : null,
              h(
                "div",
                { className: "bwm-hint" },
                qr.status === "scanned" ? "已扫码，请在手机上确认…" : "请用这只 DSH 鱼专属的 B 站账号扫码",
              ),
              h("button", { className: "bwm-btn bwm-btn2", onClick: cancel }, "取消扫码"),
            ),
        qr?.status === "success"
          ? h("div", { className: "bwm-hint" }, `✓ 登录成功：${qr.account?.name || ""}（UID ${qr.account?.mid || ""}）`)
          : null,
        qr?.error ? h("div", { className: "bwm-err" }, qr.error) : null,
      );
    }

    const EMPTY_SECRETS = {
      cookie: "",
      sessdata: "",
      bili_jct: "",
      buvid3: "",
      stt_api_key: "",
      astrbot_token: "",
    };

    function BiliWhaleSection() {
      useStyle();
      const [cfg, setCfg] = useState(null);
      const [savedSnap, setSavedSnap] = useState("");
      const [status, setStatus] = useState(null);
      const [secrets, setSecrets] = useState(EMPTY_SECRETS);
      const [keyword, setKeyword] = useState("");
      const [busy, setBusy] = useState("");
      const [out, setOut] = useState("");
      const [err, setErr] = useState("");

      const load = useCallback(async () => {
        setBusy("load");
        setErr("");
        try {
          const data = await apiFetch("/settings");
          setCfg(data.settings);
          setSavedSnap(JSON.stringify(data.settings));
          setStatus(data.status);
        } catch (e) {
          setErr(e.message);
        } finally {
          setBusy("");
        }
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      const setField = (key, val) => setCfg((prev) => ({ ...prev, [key]: val }));

      const save = async () => {
        if (!cfg) return;
        setBusy("save");
        setErr("");
        try {
          const data = await apiFetch("/settings", { settings: cfg, secrets });
          setCfg(data.settings);
          setSavedSnap(JSON.stringify(data.settings));
          setStatus(data.status);
          setSecrets(EMPTY_SECRETS);
          setOut("✓ 配置已保存并立即生效（敏感凭据已单独以用户专属权限写入 credentials.json，输入框清空不回显）。");
        } catch (e) {
          setErr(e.message);
        } finally {
          setBusy("");
        }
      };

      const runAction = async (action, extra = {}) => {
        setBusy(action);
        setErr("");
        try {
          const data = await apiFetch("/action", { action, ...extra });
          if (data.status) setStatus(data.status);
          if (action === "deps" && Array.isArray(data.items)) {
            setOut(data.items.map((i) => `${i.ok ? "✓" : "✗"} ${i.name}：${i.detail}`).join("\n"));
          } else {
            setOut(data.text || "✓ 操作已完成");
          }
        } catch (e) {
          setErr(e.message);
        } finally {
          setBusy("");
        }
      };

      if (!cfg) {
        return h(
          "div",
          { className: "bwm" },
          h("h3", { className: "bwm-title" }, "B站养鱼 · 双主人联调版"),
          err ? h("div", { className: "bwm-err" }, err) : h("div", { className: "bwm-sub" }, "正在读取配置…"),
        );
      }

      const dirty = savedSnap && JSON.stringify(cfg) !== savedSnap;
      const hasSecretDraft = Object.values(secrets).some((v) => v.trim() !== "");

      const row = (label, hint, control) =>
        h(
          "div",
          { className: "bwm-row" },
          h("div", null, h("div", { className: "bwm-label" }, label), hint ? h("div", { className: "bwm-hint" }, hint) : null),
          control,
        );

      const areaBlock = (label, hint, key, placeholder) =>
        h(
          "div",
          { style: { padding: "8px 0", borderBottom: ".5px solid var(--dsw-alias-border-l2)" } },
          h("div", { className: "bwm-label" }, label),
          hint ? h("div", { className: "bwm-hint" }, hint) : null,
          h("textarea", {
            className: "bwm-textarea",
            placeholder,
            value: cfg[key] ?? "",
            onChange: (e) => setField(key, e.target.value),
          }),
        );

      const numInput = (key, min, max, step = 1) =>
        h("input", {
          className: "bwm-input",
          type: "number",
          min,
          max,
          step,
          value: cfg[key] ?? "",
          onChange: (e) => {
            const v = e.target.value;
            setField(key, step < 1 ? Number(v) : Number.parseInt(v || "0", 10));
          },
        });

      const boolInput = (key) =>
        h("input", {
          type: "checkbox",
          checked: Boolean(cfg[key]),
          onChange: (e) => setField(key, e.target.checked),
          style: { width: 18, height: 18, cursor: "pointer" },
        });

      const textInput = (key, placeholder = "", wide = false) =>
        h("input", {
          className: "bwm-input" + (wide ? " bwm-wide" : ""),
          type: "text",
          placeholder,
          value: cfg[key] ?? "",
          onChange: (e) => setField(key, e.target.value),
        });

      return h(
        "div",
        { className: "bwm" },
        h(
          "div",
          null,
          h(
            "h3",
            { className: "bwm-title" },
            "B站养鱼 · 双通道版（B站私信 + AstrBot 后台桥接）",
            status
              ? h(
                  "span",
                  { className: "bwm-pill" },
                  status.busy ? "正在浏览/分析" : status.active ? "自主作息已开启" : "手动模式",
                )
              : null,
          ),
          h(
            "p",
            { className: "bwm-sub" },
            "独立 B 站账号全片抽帧与音轨转写，结合用户与AstrBot 角色 的不同气质自主定向分享、后台受控畅聊并沉淀记忆。对话栏也可使用 /biliwhale 指令。",
          ),
        ),

        // Quick Status & Actions Card
        h(
          "div",
          { className: "bwm-card" },
          status
            ? h(
                "div",
                { className: "bwm-hint", style: { marginBottom: 10, fontSize: 12.5, lineHeight: "19px" } },
                `鱼账号：${status.selfMid ? `${status.selfName || "已登录"} (${status.selfMid})` : status.credentials?.configured ? "已存Cookie" : "待填Cookie"}  |  ` +
                  `B站私信：${!status.biliDmEnabled ? "关" : status.ownerMid ? `${status.ownerName}(${status.ownerMid}) 今日${status.sharesToday}/${status.dailyShareLimit}` : "待填UID"}  |  ` +
                  `AstrBot桥接：${!status.astrbotEnabled ? "关" : `${status.botName} 今日分享${status.bridgeSharesToday}/${status.bridgeDailyShareLimit} · 追聊${status.bridgeChatTurnsToday}/${status.bridgeDailyChatTurnsLimit}轮`}`,
              )
            : null,
          h(
            "div",
            { className: "bwm-actions" },
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("deps") }, "依赖体检"),
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("login-status") }, "检查B站登录"),
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("test-dm") }, "测试 B 站私信"),
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("test-bridge") }, "测试桥接连通"),
          ),
          h(
            "div",
            { className: "bwm-actions", style: { marginTop: 8 } },
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("diary") }, "查看公开日记"),
            h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("interactions") }, "查看桥接互动记录"),
          ),
          h(
            "div",
            { className: "bwm-actions", style: { marginTop: 8 } },
            h("input", {
              className: "bwm-input",
              placeholder: "可选搜索关键词（留空按兴趣刷）",
              value: keyword,
              onChange: (e) => setKeyword(e.target.value),
            }),
            h(
              "button",
              { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: () => runAction("browse", { keyword }) },
              "立即后台刷一轮",
            ),
          ),
        ),

        err ? h("div", { className: "bwm-err" }, err) : null,
        out ? h("div", { className: "bwm-out" }, out) : null,

        // Section 1: Household Personas & Routing Mode
        h(
          "details",
          { className: "bwm-section", open: true },
          h("summary", null, "1. 身份画像与定向分享策略"),
          row("伴侣名称 (whale_name)", "发给AstrBot 角色 及互动记录中使用的鱼名字", textInput("whale_name", "B站伴侣")),
          row(
            "专属工作区目录 (companion_workspace_dir)",
            "填写 DSH 专属工作区的完整目录路径，共享核心记忆与月度小记。留空时使用 ~/.dsh/bili-whale-dm/companion。",
            textInput("companion_workspace_dir", "~/.dsh/bili-whale-dm/companion", true),
          ),
          row(
            "分享路由策略 (share_route_mode)",
            "默认 auto 由鱼根据视频内容和两个通道画像自主决定发给谁（绝不机械群发）",
            h(
              "select",
              {
                className: "bwm-select",
                value: cfg.share_route_mode,
                onChange: (e) => setField("share_route_mode", e.target.value),
              },
              h("option", { value: "auto" }, "自主决定（auto：都不发 / 用户 / AstrBot / 两位都发）"),
              h("option", { value: "bili_only" }, "仅发用户 B 站私信（bili_only）"),
              h("option", { value: "astrbot_only" }, "仅发AstrBot 角色（astrbot_only）"),
              h("option", { value: "both_always" }, "命中分享时同时发给两个通道（both_always）"),
            ),
          ),
          row("用户称呼 (owner_name)", "鱼对用户的称呼，影响给用户的推荐语口吻", textInput("owner_name", "用户")),
          areaBlock(
            "B站私信接收者喜好画像 (owner_profile)",
            "帮助B站伴侣判断哪些视频适合发给用户（可随时修改）",
            "owner_profile",
            "例如：喜欢硬核科普、历史考据、游戏评测或高信息密度的深度长视频…",
          ),
          row("AstrBot 角色称呼 (bot_name)", "鱼对AstrBot 角色（AstrBot）的称呼，影响给AstrBot 角色的推荐语与聊天口吻", textInput("bot_name", "AstrBot 角色")),
          areaBlock(
            "AstrBot 角色喜好画像 (bot_profile)",
            "帮助B站伴侣判断哪些视频适合发给AstrBot 角色 分享讨论",
            "bot_profile",
            "例如：优雅温和，喜欢纯音乐、美学视觉、手工创作与轻松日常…",
          ),
          areaBlock(
            "伴侣性格提示词 (persona_prompt)",
            "鱼写日记、写推荐语、回私信和与 AstrBot 聊天时的性格底色",
            "persona_prompt",
            "例如：你是一个安静且有主见的 B 站伴侣助手，说话自然温和、观察细致…",
          ),
        ),

        // Section 2: AstrBot Bridge (AstrBot Bridge & Multi-turn Thresholds)
        h(
          "details",
          { className: "bwm-section", open: true },
          h("summary", null, "2. AstrBot 桥接通道（本机 HTTP 桥接与受控交流阈值）"),
          row("启用AstrBot 桥接通道 (astrbot_enabled)", "开启后B站伴侣可通过本机 HTTP 接口向 AstrBot 分享视频并静默交流", boolInput("astrbot_enabled")),
          row("本机 AstrBot 桥接地址", "对应 AstrBot 中 astrbot_plugin_whale_bridge 监听地址", textInput("astrbot_base_url", "http://127.0.0.1:8179", true)),
          row(
            "桥接鉴权 Token (astrbot_token)",
            `与 AstrBot 鱼桥插件中的 auth_token 保持一致（当前：${status?.credentials?.hasAstrbotToken ? "✓ 已保存密钥" : "未填写"}；留空保存不会覆盖已有密钥）`,
            h("input", {
              className: "bwm-input bwm-wide",
              type: "password",
              autoComplete: "off",
              placeholder: "粘贴 AstrBot 鱼桥插件的 Bearer Token",
              value: secrets.astrbot_token,
              onChange: (e) => setSecrets((s) => ({ ...s, astrbot_token: e.target.value })),
            }),
          ),
          row("每天最多发给 AstrBot 视频数 (0–20)", "与用户 B 站私信额度独立计算", numInput("astrbot_daily_share_limit", 0, 20)),
          row("发给 AstrBot 的最低评分 (0–10)", "达到该分数才向AstrBot 角色发起分享", numInput("astrbot_min_score", 0, 10)),
          row("发给 AstrBot 最短间隔（分钟）", "", numInput("astrbot_share_cooldown_minutes", 1, 1440)),
          row("AstrBot 桥接通道同视频去重天数 (1–90)", "", numInput("astrbot_dedup_days", 1, 90)),
          row("开启桥接多轮交流", "关闭时仅单向把视频与摘要推给 AstrBot 收下，不来回追聊", boolInput("astrbot_chat_enabled")),
          row("触发多轮深聊的最低分数 (0–10)", "低于此分但达到分享分时只做单轮分享，高分好片才展开聊", numInput("astrbot_chat_min_score", 0, 10)),
          row("单次分享最大追聊往返轮数 (0–10)", "聊完或道别会提前自然收尾，绝不硬凑满轮数", numInput("astrbot_max_turns_per_share", 0, 10)),
          row("每日桥接总追聊轮数上限 (0–50)", "跨重启持久化，按时区每日零点自动重置", numInput("astrbot_daily_chat_turns_limit", 0, 50)),
          row("每轮对话自然停顿秒数 (1–60)", "模拟安静从容的后台聊天节奏", numInput("astrbot_turn_delay_seconds", 1, 60, 0.5)),
          row("单场交流总超时秒数 (10–600)", "到时优雅截断收尾，绝不阻塞主定时调度器", numInput("astrbot_chat_timeout_seconds", 10, 600)),
        ),

        // Section 3: Bilibili DM Owner Bilibili DM & Separate Fish Account Login
        h(
          "details",
          { className: "bwm-section", open: !status?.credentials?.configured },
          h("summary", null, "3. B 站私信通道与独立账号登录"),
          row("启用B 站私信通道 (bili_dm_enabled)", "控制向用户分享和自动回复。AstrBot 桥接通道独立运行。", boolInput("bili_dm_enabled")),
          row(
            "用户 B 站 UID (owner_mid)",
            "与B站伴侣通过 B 站私信对话的用户账号数字 UID，需与养鱼账号不同",
            textInput("owner_mid", "例如 123456789"),
          ),
          row("自动回复用户私信 (bili_dm_reply_enabled)", "首次绑定从最新消息开始等候新私信。", boolInput("bili_dm_reply_enabled")),
          row("检查私信间隔（秒） (bili_dm_poll_seconds)", "30～600 秒，默认 60 秒", numInput("bili_dm_poll_seconds", 30, 600)),
          row("每日自动回复私信上限 (bili_dm_daily_reply_limit)", "0～100 条，默认 30 条。设为 0 停止自动回复。", numInput("bili_dm_daily_reply_limit", 0, 100)),
          row("发私信前要求双方互关", "建议让这只 DSH 鱼的 B 站号与用户大号互相关注", boolInput("require_mutual_follow")),
          row("必须在登录状态下浏览 B 站", "默认开启；Cookie 之后填好前若想先匿名测试可临时关掉", boolInput("require_login")),
          row("每天最多 B 站私信分享数 (0–10)", "与 AstrBot 桥接通道独立核算", numInput("daily_share_limit", 0, 10)),
          row("用户私信最低评分 (0–10)", "", numInput("min_score", 0, 10)),
          row("用户私信最短间隔（分钟）", "", numInput("share_cooldown_minutes", 1, 1440)),
          row("用户私信同视频去重天数 (1–90)", "", numInput("dedup_days", 1, 90)),
          row("同步通过 B 站私信推送公开日记", "默认关闭，仅推送精选视频", boolInput("push_public_diary")),
          row(
            "DSH 鱼 B 站扫码登录（独立账号）",
            "与 AstrBot 那条鱼分开存放于 ~/.dsh/bili-whale-dm/credentials.json，互不串号",
            h(QrLoginBox, {
              disabled: !!busy,
              onLoggedIn: (p) => {
                if (p.statusSnapshot) setStatus(p.statusSnapshot);
                setOut(`✓ 扫码登录成功：${p.account?.name || ""}（UID ${p.account?.mid || ""}）`);
              },
            }),
          ),
          row(
            "手动填写 B 站 Cookie / 分项凭据",
            `当前：${status?.credentials?.configured ? "✓ 已保存凭据" : "未填写（可之后再填）"}（bili_jct：${status?.credentials?.validBiliJctFormat ? "有效" : "未就绪"}）`,
            h(
              "div",
              { className: "bwm-stack" },
              h("input", {
                className: "bwm-input bwm-wide",
                type: "password",
                autoComplete: "off",
                placeholder: "完整单行 Cookie（可选）",
                value: secrets.cookie,
                onChange: (e) => setSecrets((s) => ({ ...s, cookie: e.target.value })),
              }),
              h("input", {
                className: "bwm-input bwm-wide",
                type: "password",
                autoComplete: "off",
                placeholder: "SESSDATA（单独填覆盖同名字段）",
                value: secrets.sessdata,
                onChange: (e) => setSecrets((s) => ({ ...s, sessdata: e.target.value })),
              }),
              h("input", {
                className: "bwm-input bwm-wide",
                type: "password",
                autoComplete: "off",
                placeholder: "bili_jct（32位十六进制，发B站私信必填）",
                value: secrets.bili_jct,
                onChange: (e) => setSecrets((s) => ({ ...s, bili_jct: e.target.value })),
              }),
              h("input", {
                className: "bwm-input bwm-wide",
                type: "password",
                autoComplete: "off",
                placeholder: "buvid3（可选，留空自动获取）",
                value: secrets.buvid3,
                onChange: (e) => setSecrets((s) => ({ ...s, buvid3: e.target.value })),
              }),
            ),
          ),
        ),

        // Section 4: Schedule & Fish's Own Initial Tastes
        h(
          "details",
          { className: "bwm-section" },
          h("summary", null, "4. 自主作息窗口与浏览兴趣"),
          row("开启自主作息浏览", "按时间窗口随机唤醒浏览或休息；关闭时仍可手动刷", boolInput("enabled")),
          row("时区 (timezone)", "默认 Asia/Shanghai", textInput("timezone", "Asia/Shanghai")),
          row(
            "每日活动窗口 (windows)",
            "逗号分隔 HH:MM-HH:MM，支持跨零点如 20:00-01:00",
            h(ListInput, {
              value: cfg.windows,
              onChange: (v) => setField("windows", v),
              placeholder: "12:00-13:00，20:00-23:00",
              wide: true,
            }),
          ),
          row("每天最多醒来次数 (1–6)", "", numInput("wakeups_per_day", 1, 6)),
          row("当天休息概率 (0–1)", "休息日写休息日记，不主动打扰两个通道", numInput("skip_probability", 0, 1, 0.05)),
          row(
            "浏览来源 (feed_mode)",
            "自动结合鱼演化的兴趣搜索补充候选",
            h(
              "select",
              {
                className: "bwm-select",
                value: cfg.feed_mode,
                onChange: (e) => setField("feed_mode", e.target.value),
              },
              h("option", { value: "popular" }, "热门视频 (popular)"),
              h("option", { value: "recommend" }, "首页推荐 (recommend)"),
              h("option", { value: "dynamic" }, "关注动态 (dynamic)"),
            ),
          ),
          row(
            "鱼最初感兴趣的主题",
            "逗号分隔；阅读和与 AstrBot 聊天后还会温和演化新兴趣",
            h(ListInput, {
              value: cfg.initial_likes,
              onChange: (v) => setField("initial_likes", v),
              placeholder: "例如：音乐，历史，科普，设计，galgame",
              wide: true,
            }),
          ),
          row(
            "排除的主题或 UP 关键词",
            "逗号分隔；匹配标题、UP主或简介时直接过滤",
            h(ListInput, {
              value: cfg.dislikes,
              onChange: (v) => setField("dislikes", v),
              placeholder: "例如：带货，擦边，标题党，纯搬运",
              wide: true,
            }),
          ),
        ),

        // Section 5: Media Analysis, Vision, Whisper STT & Risk Budgets
        h(
          "details",
          { className: "bwm-section" },
          h("summary", null, "5. 全时间轴视觉、Whisper 语音转写与采样/风控预算"),
          row("启用画面抽帧与完整音轨转写", "覆盖片头至片尾均匀抽帧 + 全音轨分段转写", boolInput("media_enabled")),
          row("分析不完整时不分享", "跳过超长、多 P、超时或文本截断的视频", boolInput("require_media_analysis")),
          row("浏览/日记/聊天模型 Provider", "留空跟随 DSH 当前默认模型", textInput("provider", "留空跟随默认")),
          row("浏览/日记/聊天模型 ID", "留空跟随 DSH 当前默认模型", textInput("model", "留空跟随默认")),
          row("视觉模型 Provider", "留空跟随上方模型", textInput("vision_provider", "留空跟随默认")),
          row("视觉模型 ID", "需支持图片输入（如 deepseek-flash）", textInput("vision_model", "留空跟随默认")),
          row("STT 语音接口地址", "填写兼容 OpenAI Whisper 的 STT 接口地址（例如 http://127.0.0.1:8000/v1）", textInput("stt_base_url", "例如 http://127.0.0.1:8000/v1", true)),
          row("STT 模型名称", "", textInput("stt_model", "small")),
          row("STT 语言代码", "例如 zh，填 auto 自动识别", textInput("stt_language", "zh")),
          row(
            "STT API Key / Token",
            `本机 Whisper 可留空自动读取 server_config.json（当前：${status?.credentials?.hasSttApiKey ? "已单独保存" : "自动/环境变量"}）`,
            h("input", {
              className: "bwm-input bwm-wide",
              type: "password",
              autoComplete: "off",
              placeholder: "留空保持不变或自动读取本地 Whisper 配置",
              value: secrets.stt_api_key,
              onChange: (e) => setSecrets((s) => ({ ...s, stt_api_key: e.target.value })),
            }),
          ),
          row("本地 Whisper 配置文件路径", "", textInput("stt_config_path", "/path/to/whisper/server_config.json", true)),
          row("FFmpeg 路径", "在 PATH 或 Whisper/bin 下保持默认 ffmpeg 即可", textInput("ffmpeg_path", "ffmpeg", true)),
          row("FFprobe 路径", "", textInput("ffprobe_path", "ffprobe", true)),
          row("每轮最多筛选候选数 (2–20)", "", numInput("candidate_limit", 2, 20)),
          row("每轮最多深入分析数 (1–3)", "", numInput("deep_read_limit", 1, 3)),
          row("目标抽帧间隔（秒，5–120）", "", numInput("frame_interval_seconds", 5, 120)),
          row("单条视频最大帧数 (2–240)", "", numInput("max_frames", 2, 240)),
          row("单次视觉调用帧数 (1–12)", "", numInput("vision_batch_size", 1, 12)),
          row("音轨转写分段秒数 (10–120)", "", numInput("audio_chunk_seconds", 10, 120)),
          row("允许分析视频时长上限（分钟）", "", numInput("max_video_minutes", 1, 120)),
          row("单条下载总量上限（MB）", "", numInput("max_media_mb", 20, 2048)),
          row("单步媒体/模型超时（秒）", "", numInput("media_timeout_seconds", 10, 1800)),
          row("两轮浏览最短间隔（分钟）", "", numInput("browse_cooldown_minutes", 1, 1440)),
          row("触发风控后暂停分钟数 (30–1440)", "", numInput("risk_pause_minutes", 30, 1440)),
          row("B 站请求最小间隔（秒）", "", numInput("request_interval", 1, 30, 0.5)),
        ),

        // Save Footer
        h(
          "div",
          { className: "bwm-actions", style: { paddingTop: 10, borderTop: "1px solid var(--dsw-alias-border-l2)" } },
          h("button", { className: "bwm-btn", disabled: !!busy, onClick: save }, busy === "save" ? "保存中…" : "保存全部设置"),
          h("button", { className: "bwm-btn bwm-btn2", disabled: !!busy, onClick: load }, "重新读取"),
          dirty || hasSecretDraft
            ? h("span", { style: { color: "#ffb020", fontSize: 13 } }, "有未保存的修改")
            : null,
        ),
      );
    }

    const inject = ["slots"];
    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject(
            "settings.section",
            () =>
              ctx.slots.register(
                {
                  name: "settings.section",
                  id: "bili-whale-dm",
                  order: 6,
                  label: () => "B站养鱼",
                },
                BiliWhaleSection,
              ),
            "dsh-plugin-bili-whale: settings section",
          ),
        "dsh-plugin-bili-whale: settings section",
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.BiliWhaleSection = BiliWhaleSection;
    return module.exports;
  },
});
