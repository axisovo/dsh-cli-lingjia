// dsh-live — 常驻连接版 TUI：连本机 3081 的 dsh，零冷启动。
//
// 与 dsh-tui.mjs（每轮起一个 headless 进程，26 秒）的区别：
//   · 一次认证 + 一条 WebSocket，之后每轮只发一次 HTTP RPC
//   · 和 web 端共用同一个 agent / 同一个 session（网页里能看到同一段对话）
//   · 事件从 session/observeEvent 流里来
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteClient } from "./dsh-remote.mjs";
import { activityLine, TICK, grayscalePalette } from "./dsh-anim.mjs";
import { renderWhale } from "./dsh-whale.mjs";
import { LineEditor, textWidth, stripAnsi } from "./dsh-input.mjs";
import { PurgeClient, summarizeStatus } from "./dsh-purge.mjs";
import { listSessions, allSessions, inventory, peek, readOnlySize, formatBytes, formatAge } from "./dsh-memory.mjs";
import { PRESETS, preset, maskKey, pick, describe as settingsDescribe, setKey, setProvider, removeProvider, setDefaultModel } from "./dsh-settings.mjs";
import { readCursor, writeCursor, eventSeq, fetchOlder } from "./dsh-replay.mjs";
import { alignLines, withLineNumbers, trimContext, diffStats } from "./dsh-diff.mjs";

// 所有输出都从这里走：编辑区启动后改成 editor.print，输出就自动插到输入行上方。
let OUT = (text) => process.stdout.write(text);

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** dsh 数据目录：优先环境变量，其次 ~/.dsh（含 .launch-token 与 sessions/）。 */
const HOME = process.env.DSH_HOME
  || process.env.DSH_DIR
  || path.join(process.env.HOME || process.cwd(), ".dsh");
// 会话指针放在我们自己的目录里 —— **绝不往 dsh-purge-*/ 里写任何东西**，
// 那里是破甲插件的数据（applied.json / backups / grants），继承记忆不能动它。
// CLI 独立状态目录：会话指针 / 游标 / 安全模式计数都写这里，
// 与 web 端的 dsh-home 完全分开，方便单独测试互不干扰。
const STATE_DIR = process.env.DSH_CLI_HOME || path.join(HOME, "dsh-cli");
const SESSION_FILE = path.join(STATE_DIR, "live-session");
const LEGACY_SESSION_FILE = path.join(HOME, "dsh-purge", "live-session");
const SERVER_PORT = Number(process.env.DSH_PORT || 3081);
/** 轻量模式：为"写代码"场景省掉装饰与高频重绘，追求启动快、输出干净。 */
const LEAN = process.env.DSH_CLI_LEAN === "1";
const FRAME_TICK = LEAN ? 220 : 70;

const ESC = "\x1b[";
const fmtCount = (n) => (n >= 10000 ? (n / 1000).toFixed(0) + "k" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
const dim = (t) => `${ESC}2m${t}${ESC}0m`;
const bold = (t) => `${ESC}1m${t}${ESC}0m`;
const blue = (t) => `${ESC}38;5;69m${t}${ESC}0m`;
const green = (t) => `${ESC}32m${t}${ESC}0m`;
const red = (t) => `${ESC}31m${t}${ESC}0m`;
/** 色块：用 ▌ 配 256 色前景，替代 emoji 图标。 */
const cyan = (t) => `${ESC}36m${t}${ESC}0m`;
const yellow = (t) => `${ESC}33m${t}${ESC}0m`;
const magenta = (t) => `${ESC}35m${t}${ESC}0m`;
const underline = (t) => `${ESC}4m${t}${ESC}0m`;

/**
 * 动作分类：让用户一眼看出 agent 在干什么。
 * 读 / 改 / 跑 / 技能 / 其它，各自一套颜色 + 图标 + 关键词。
 */
function classifyTool(name) {
  const n = String(name || "tool");
  if (/^(read|glob|grep|session_query)$/.test(n)) return { kind: "读取", color: blue, icon: "◂" };
  if (/^(write|edit|apply_patch)$/.test(n)) return { kind: "修改", color: yellow, icon: "◆" };
  if (/^(bash|pwsh|terminal|jobs)$/.test(n)) return { kind: "执行", color: cyan, icon: "▶" };
  if (/skill/i.test(n)) return { kind: "技能", color: magenta, icon: "◈" };
  if (/^(web_search|web_fetch)$/.test(n)) return { kind: "检索", color: blue, icon: "◇" };
  if (/^(subagent|workflow|ralph)$/.test(n)) return { kind: "委派", color: magenta, icon: "»" };
  return { kind: "工具", color: green, icon: "◆" };
}
const italic = (t) => `${ESC}3m${t}${ESC}0m`;

/** 图标一律用几何/色块/制表符，禁止 emoji（iOS 终端会把部分符号渲染成彩色 emoji）。 */
const block = (color) => `${ESC}38;5;${color}m▌${ESC}0m`;

function dshVersion() {
  try {
    const candidates = [
      process.env.DSH_PKG,
      path.resolve(HERE, "..", "..", "dsh", "node_modules", "@deepseek-ai", "dsh", "package.json"),
      path.resolve(HERE, "..", "package.json"),
    ].filter(Boolean);
    for (const candidate of candidates) {
      try { return JSON.parse(fs.readFileSync(candidate, "utf8")).version; } catch { /* 换下一个 */ }
    }
    return "?";
  } catch { return "?"; }
}

// DeepSeek 小鲸鱼：直接复用 @deepseek-harness-tui 的像素素材（42×30，
// 半块字符渲染成 42 列 × 15 行，24 位真彩色），比自己画块字符好看得多。
/** 鲸鱼像素素材（可选）：来自 @deepseek-harness-tui/dsh-tui 的 assets/deepy/frames.json。 */
const WHALE_CANDIDATES = [
  process.env.DSH_WHALE_ASSET,
  path.resolve(HERE, "..", "assets", "frames.json"),
  path.join(HOME, "profiles", "dsh-tui", "node_modules", "@deepseek-harness-tui", "dsh-tui", "assets", "deepy", "frames.json"),
  path.resolve(HERE, "..", "dsh-home", "profiles", "dsh-tui", "node_modules", "@deepseek-harness-tui", "dsh-tui", "assets", "deepy", "frames.json"),
].filter(Boolean);

let whale = null;
function loadWhale() {
  if (whale !== null) return whale;
  whale = false;
  for (const candidate of WHALE_CANDIDATES) {
    try { whale = JSON.parse(fs.readFileSync(candidate, "utf8")); break; } catch { /* 换下一个候选 */ }
  }
  return whale;
}

function rgb(hex) {
  const h = String(hex).replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}






// ── 流式 markdown 轻量渲染 ──────────────────────────────────────────
// 逐行处理：代码块用左边框，行内代码反色，粗体加粗，标题上色，列表标记。
// 不追求完整 CommonMark（流式场景下块边界不稳定），只做观感。
const codeLine = (text) => `${dim("│")} ${text}`;

function renderInline(text) {
  let out = text;
  // 行内代码 `x` → 反色
  out = out.replace(/`([^`]+)`/g, (_, code) => `\x1b[7m${code}\x1b[0m`);
  // 粗体 **x**
  out = out.replace(/\*\*([^*]+)\*\*/g, (_, boldText) => `\x1b[1m${boldText}\x1b[0m`);
  // 斜体 *x*（避开已处理的 **）
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, (_, lead, em) => `${lead}\x1b[3m${em}\x1b[0m`);
  // 链接 [text](url) → text (url) 下划线
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => `\x1b[4m${label}\x1b[0m ${dim(url)}`);
  return out;
}

/** 一行 markdown → 终端输出（不含换行）。 */
function renderMarkdownLine(line, state) {
  const fence = line.trim().startsWith("```");
  if (fence) {
    const lang = line.trim().slice(3).trim();
    state.inCode = !state.inCode;
    state.lang = state.inCode ? lang.toLowerCase() : "";
    return state.inCode
      ? `${dim("┌─")} ${dim(lang || "code")}`
      : `${dim("└─")}`;
  }
  if (state.inCode) {
    // diff：新增绿、删除红、hunk 头青，和 harness 的改动色一致
    const isDiff = state.lang === "diff" || state.lang === "patch";
    if (line.startsWith("+++") || line.startsWith("---")) return codeLine(bold(line));
    if (isDiff || /^[+-]/.test(line)) {
      if (line.startsWith("+")) return codeLine(green(line));
      if (line.startsWith("-")) return codeLine(red(line));
      if (line.startsWith("@@")) return codeLine(blue(line));
    }
    if (line.startsWith("@@")) return codeLine(blue(line));
    return codeLine(line);
  }
  if (/^#{1,6}\s/.test(line)) {
    const level = line.match(/^#+/)[0].length;
    return blue(`\x1b[1m${line.replace(/^#+\s*/, "")}\x1b[0m`) + (level <= 2 ? "" : "");
  }
  if (/^\s*[-*+]\s/.test(line)) {
    return renderInline(line.replace(/^(\s*)[-*+]\s/, (_, indent) => `${indent}${blue("•")} `));
  }
  if (/^\s*\d+\.\s/.test(line)) {
    return renderInline(line.replace(/^(\s*)(\d+)\.\s/, (_, indent, num) => `${indent}${blue(num + ".")} `));
  }
  if (/^>\s?/.test(line)) return dim("│ " + line.replace(/^>\s?/, ""));
  return renderInline(line);
}

/** 把 edit / write / apply_patch 的参数渲染成绿加红删的差异块。 */
function unescapeJson(text) {
  return String(text).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseToolInput(rawInput) {
  let input = rawInput;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch {
      const raw = String(rawInput);
      const pick = (key) => {
        const hit = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
        return hit ? unescapeJson(hit[1]) : undefined;
      };
      input = { file_path: pick("file_path"), old_string: pick("old_string"), new_string: pick("new_string"), content: pick("content"), patch: pick("patch") };
    }
  }
  return input && typeof input === "object" ? input : null;
}

/** 读文件定位 old_string 的真实行号（读不到就从 1 开始）。 */
function locateStartLine(file, oldLines) {
  if (!file || oldLines.length === 0) return 1;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return 1;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i + oldLines.length <= lines.length; i += 1) {
      let hit = true;
      for (let k = 0; k < oldLines.length; k += 1) {
        if (lines[i + k] !== oldLines[k]) { hit = false; break; }
      }
      if (hit) return i + 1;
    }
  } catch { /* 文件不存在或是新写入 */ }
  return 1;
}

/** 把一次文件改动变成 { file, rows, stats }，供 diff 面板渲染。 */
function buildFileChange(name, rawInput) {
  const input = parseToolInput(rawInput);
  if (!input) return null;
  const file = input.file_path || input.path || input.target || "";

  if (/edit|apply_patch/i.test(name) && (typeof input.old_string === "string" || typeof input.new_string === "string")) {
    const oldText = String(input.old_string ?? "");
    const newText = String(input.new_string ?? "");
    const oldLines = oldText.split("\n");
    const start = locateStartLine(file, oldLines);
    const aligned = withLineNumbers(alignLines(oldText, newText), start);
    return { file, rows: trimContext(aligned, 2), stats: diffStats(aligned) };
  }

  if (/write/i.test(name) && typeof input.content === "string") {
    const body = input.content.endsWith("\n") ? input.content.slice(0, -1) : input.content;
    const contentLines = body.split("\n");
    const rows = withLineNumbers(contentLines.map((text) => ({ type: "add", text })), 1);
    const shown = rows.slice(0, 12);
    if (rows.length > shown.length) shown.push({ type: "gap", text: "⋯" });
    return { file, rows: shown, stats: { additions: contentLines.length, removals: 0 } };
  }
  return null;
}

/** 渲染 diff 面板：行号 + −/+ 标记 + 上下边框，改动一眼可见。 */
function renderDiffPanel(diff) {
  if (!diff) return;
  const width = process.stdout.columns || 80;
  const pad = "     "; // 和 ⎿ 的续行缩进对齐
  const inner = Math.max(28, Math.min(width - pad.length - 2, 78));
  const nums = diff.rows.filter((r) => typeof r.no === "number").map((r) => r.no);
  const numW = Math.max(3, String(nums.length > 0 ? Math.max(...nums) : 1).length);
  const counts = `${green("+" + diff.stats.additions)} ${red("-" + diff.stats.removals)}`;
  const titleRaw = clipTo(diff.file || "diff", inner - 12);
  const used = textWidth(titleRaw) + 1 + textWidth(`+${diff.stats.additions} -${diff.stats.removals}`);
  OUT(`${pad}${dim("┌─ ")}${bold(titleRaw)} ${counts} ${dim("─".repeat(Math.max(2, inner - used - 2)))}\n`);
  for (const row of diff.rows) {
    if (row.type === "gap") { OUT(`${pad}${dim(" ".repeat(numW))}${dim("│")} ${dim("⋯")}\n`); continue; }
    const no = String(row.no ?? "").padStart(numW);
    const mark = row.type === "add" ? green("+") : row.type === "del" ? red("-") : dim(" ");
    const room = Math.max(8, inner - numW - 3);
    const text = clipTo(row.text ?? "", room);
    const body = row.type === "add" ? green(text) : row.type === "del" ? red(text) : dim(text);
    OUT(`${pad}${dim(no)}${dim("│")}${mark} ${body}\n`);
  }
  OUT(`${pad}${dim("└" + "─".repeat(inner))}\n`);
}


function banner(sessionId) {
  if (LEAN) {
    const ver = dshVersion();
    OUT(`  ${bold("dsh")} ${dim("v" + ver)} ${dim("·")} ${dim(sessionId ? sessionId.slice(0, 16) : "新会话")} ${dim("· /help")}\n\n`);
    return;
  }
  // pty/部分终端不上报宽度，回退 80，否则鲸鱼会被判成"放不下"而不画
  const cols = process.stdout.columns || 80;
  const width = cols > 20 ? Math.min(cols - 2, 72) : 44;
  const ver = dshVersion();
  // 小鲸鱼：面积平均采样 → 半块渲染。宽度随终端自适应，太窄就不画。
  const whaleCols = cols >= 76 ? 30 : cols >= 60 ? 24 : cols >= 44 ? 18 : 0;
  const whaleRows = whaleCols >= 24 ? 10 : 8;
  let art = [];
  const data = loadWhale();
  if (data && data.animations && whaleCols > 0) {
    const pick = Object.values(data.animations).find((a) => a.key === "idle") || Object.values(data.animations)[0];
    const rows = pick?.frames?.[0]?.rows;
    if (rows) art = renderWhale({ rows, palette: data.palette, cols: whaleCols, outRows: whaleRows });
  }
  const info = [
    `${bold("DeepSeek")} ${dim("v" + ver)}`,
    `${dim(process.platform + "-" + process.arch)}`,
    `${dim("node " + process.version)}`,
    `${dim("会话")} ${sessionId ? dim(sessionId.slice(0, 14)) : dim("（新会话）")}`,
    `${dim("/help")} ${dim("·")} ${dim("/resume")} ${dim("·")} ${dim("/")}`,
  ];
  const rule = dim("─".repeat(width));
  OUT("\n");
  const lines = Math.max(art.length, info.length);
  const infoTop = art.length > info.length ? Math.floor((art.length - info.length) / 2) : 0;
  for (let i = 0; i < lines; i += 1) {
    // art 里含 ANSI，不能用 String.padEnd（它按字节长度算，会把信息挤到鲸鱼身上）
    const artLine = art[i] ?? "";
    const visible = textWidth(stripAnsi(artLine));
    const left = artLine + " ".repeat(Math.max(0, whaleCols + 3 - visible));
    const right = info[i - infoTop] || "";
    OUT(`  ${left}${right}\n`);
  }
  OUT(`  ${rule}\n\n`);
}

function contentText(content) {
  if (!Array.isArray(content)) return { text: "", reasoning: "" };
  let text = "";
  let reasoning = "";
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
    if (block?.type === "reasoning" && typeof block.text === "string") reasoning += block.text;
    if (block?.type === "tool_use") text += "";
  }
  return { text, reasoning };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 逐字输出。
 *
 * 服务端不转发 token 级 chunk（gateway 只转 api-session/activity|status，
 * assistant/message 到达时整段文本已经在里面了），所以逐字在客户端做：
 * 按字符滚动，长段落自动加速，避免大段输出等太久。
 */
async function typeOut(text, paint) {
  if (!text) return;
  const chars = [...text];
  const perChar = chars.length > 600 ? 2 : chars.length > 200 ? 6 : 14;
  let buffer = "";
  let emitted = 0;
  for (const ch of chars) {
    buffer += ch;
    emitted += 1;
    if (emitted >= 3 || ch === "\n") {
      OUT(paint ? paint(buffer) : buffer);
      buffer = "";
      emitted = 0;
      await sleep(perChar * 3);
    }
  }
  if (buffer) OUT(paint ? paint(buffer) : buffer);
}

// 事件渲染串行化：onEvent 是同步回调，逐字需要 await，所以排进队列。
const renderQueue = [];
let rendering = false;
function enqueueJob(job) {
  renderQueue.push(job);
  if (rendering) return;
  rendering = true;
  (async () => {
    while (renderQueue.length > 0) {
      const next = renderQueue.shift();
      try {
        await next();
      } catch (error) {
        // 不要静默吞掉：渲染出错时日志里能看到，否则表现为"少了一整块输出"
        try {
          fs.appendFileSync(path.join(HOME, "logs", "live-render.log"), `[${new Date().toISOString()}] ${error?.stack || error}\n`);
        } catch { /* 日志写不了就算了 */ }
      }
    }
    rendering = false;
  })();
}

/** 终端显示宽度：CJK / 全角算 2 列。 */
function useWidth(ch) {
  const code = ch.codePointAt(0);
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6) ? 2 : 1;
}
function clipTo(text, maxCols) {
  let width = 0;
  let out = "";
  for (const ch of String(text)) {
    const w = useWidth(ch);
    if (width + w > maxCols) break;
    out += ch;
    width += w;
  }
  return out;
}
function padTo(text, maxCols) {
  const clipped = clipTo(text, maxCols);
  let width = 0;
  for (const ch of clipped) width += useWidth(ch);
  return clipped + " ".repeat(Math.max(0, maxCols - width));
}


/** 工具名 → Claude CLI 里的显示名。 */
const TOOL_ALIAS = {
  bash: "Bash", read: "Read", write: "Write", edit: "Update", apply_patch: "Update",
  glob: "Glob", grep: "Grep", web_search: "Search", web_fetch: "Fetch",
  skill: "Skill", subagent: "Task", workflow: "Workflow", present: "Present",
  schedule_create: "Schedule", schedule_list: "Schedule", schedule_edit: "Schedule", schedule_view: "Schedule",
};
const toolTitle = (name) => TOOL_ALIAS[String(name || "").toLowerCase()] || (String(name || "tool")[0] || "T").toUpperCase() + String(name || "ool").slice(1);

/** 从工具参数里挑出最能代表这次调用的那一个值。 */
function toolArgText(name, raw) {
  let args = {};
  try { args = typeof raw === "string" ? JSON.parse(raw) : (raw && typeof raw === "object" ? raw : {}); } catch { args = {}; }
  const pick = (...keys) => keys.map((k) => args[k]).find((v) => typeof v === "string" && v.length > 0) || "";
  const oneLine = (t) => String(t).replace(/\s+/g, " ").trim();
  const n = String(name || "").toLowerCase();
  if (/bash|shell|terminal/.test(n)) return clipTo(oneLine(pick("command", "cmd", "script")), 72);
  if (/^(read|write|edit|apply_patch)$/.test(n)) return clipTo(oneLine(pick("file_path", "path", "file")), 72);
  if (/glob/.test(n)) return clipTo(oneLine(pick("pattern")), 48);
  if (/grep/.test(n)) return [pick("pattern"), pick("path")].filter(Boolean).map((x) => clipTo(oneLine(x), 28)).join(" · ");
  if (/web_fetch/.test(n)) return clipTo(oneLine(pick("url")), 72);
  if (/web_search/.test(n)) return clipTo(oneLine(pick("query")), 72);
  if (/skill/.test(n)) return clipTo(oneLine(pick("name", "skill")), 32);
  if (/subagent|task|workflow/.test(n)) return clipTo(oneLine(pick("description", "prompt", "task")), 64);
  const first = Object.values(args).find((v) => typeof v === "string" && v.length > 0);
  return clipTo(oneLine(first || ""), 64);
}

/** 工具结果的纯文本（message.content 里的 text 块）。 */
function toolResultText(data) {
  const content = data?.message?.content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  if (typeof content === "string") return content;
  if (typeof data?.message === "string") return data.message;
  return "";
}


/** 拖拽/粘贴进来的文本 → 归一化后的路径列表（去 file://、去引号、解转义空格、展开 ~）。 */
function normalizeDropped(text) {
  const raw = String(text).replace(/\x1b\[20[01]~/g, "").trim();
  if (!raw) return [];
  const home = process.env.HOME || "";
  return raw.split(/\r?\n/).map((piece) => {
    let value = piece.trim();
    if (value.startsWith("file://")) {
      try { value = decodeURIComponent(value.slice("file://".length)); } catch { value = value.slice("file://".length); }
    }
    value = value.replace(/^["'](.*)["']$/s, "$1");
    value = value.replace(/\\ /g, " ");
    if (value === "~" || value.startsWith("~/")) value = home + value.slice(1);
    return value;
  }).filter((value) => value.length > 0);
}

const COMMANDS = [
  ["/help", "显示命令列表"],
  ["/model [名字]", "查看或切换模型"],
  ["/think [级别]", "思考深度：off | low | medium | high"],
  ["/usage", "token 用量：当前会话 + 全部汇总"],
  ["/plugins", "已加载的插件 / bundle"],
  ["/tasks", "自动化定时任务"],
  ["/skills", "列出当前会话可用的 skills"],
  ["/resume", "从历史会话里挑一个继续"],
  ["/rename [标题]", "给当前会话起个名字"],
  ["/fork", "从当前会话分叉出一个新的"],
  ["/new", "开一个新会话"],
  ["/session", "显示当前会话 id"],
  ["/team [on|off]", "团队智能体协作模式"],
  ["/purge [子命令]", "破甲：status|apply|revert|selfcheck|restart|rules|audit"],
  ["/memory [子命令]", "记忆：list|show|resume <n>|stats"],
  ["/settings [子命令]", "模型：providers|key <厂家> <KEY>|add|model|open"],
  ["/compact [侧重]", "压缩上下文：把较早的历史折叠成摘要"],
  ["/export [文件名]", "导出当前会话为 Markdown"],
  ["/jobs", "列出后台任务"],
  ["/diff", "显示本轮改动的文件"],
  ["/clear", "清屏（不动会话）"],
  ["/commands", "列出服务端可用命令（plan/permission/skills…）"],
  ["/approvals", "查看待审批的请求"],
  ["/stop", "中断当前回合"],
  ["/clear", "清屏"],
  ["/exit", "退出"],
];

const EFFORT_LEVELS = ["off", "low", "medium", "high"];

function showHelp() {
  OUT("\n");
  for (const [name, desc] of COMMANDS) {
    OUT(`  ${blue(name.padEnd(16))}${dim(desc)}\n`);
  }
  OUT("\n");
  OUT(`  ${bold("输入")}\n`);
  OUT(`  ${blue("!命令".padEnd(16))}${dim("本地执行，不经过模型（如 !ls -la）")}\n`);
  OUT(`  ${blue("@文件".padEnd(16))}${dim("补全本地路径，↑↓ 选、Tab/Enter 落字")}\n`);
  OUT(`  ${blue("Ctrl+J".padEnd(16))}${dim("换行（多行输入）")}\n`);
  OUT(`  ${blue("Ctrl+R".padEnd(16))}${dim("搜索历史命令")}\n`);
  OUT(`  ${blue("↑ / ↓".padEnd(16))}${dim("历史 / 菜单选择")}\n`);
  OUT(`  ${blue("Alt+Enter".padEnd(16))}${dim("运行中插入一条消息（插队）")}\n`);
  OUT(`  ${blue("Esc".padEnd(16))}${dim("中断当前回合")}\n`);
  OUT("\n");
}

async function main() {
  let client;
  try {
    client = await new RemoteClient({ home: HOME, port: SERVER_PORT }).connect();
  } catch (error) {
    OUT(`${red("连接失败：")}${error.message}\n`);
    process.exit(1);
  }

  let sessionId = (() => {
    for (const file of [SESSION_FILE, LEGACY_SESSION_FILE]) {
      try {
        const id = fs.readFileSync(file, "utf8").trim();
        if (id) return id;
      } catch { /* 没有就下一个 */ }
    }
    return "";
  })();
  let resumedFrom = "";   // 本次是不是续接来的，横幅里标一下
  let currentProvider = "deepseek-account";
  let currentModel = "deepseek-flash";
  let currentEffort = "high";
  let pendingResume = null; // /resume 列出的候选，等用户输入序号
  let contextWindow = 1048576; // 上下文窗口：request/context 事件到了就更新，没到用默认 1M
  const mdState = { inCode: false, lang: "" };
  let pendingUsage = null;
  let thinkingChars = 0;       // 本轮思考累计字数
  let thinkingShown = false;   // 屏幕上是否已有 thinking 行
  let mdBuffer = "";           // 不完整的行留到下一帧
  // 服务端逐字流：agent/assistant-stream（需 $events + interactions=answer）
  let streamedText = false;
  let streamedReasoning = false;
  let currentKind = null;
  let observer = null;
  let busy = false;

  /** 启动时自动续接本目录最近的会话（继承 dsh 的记忆）。DSH_NO_RESUME=1 可关闭。 */
  function autoResume(validIds) {
    if (process.env.DSH_NO_RESUME === "1") return null;
    try {
      const { sessions } = listSessions(HOME, process.cwd());
      if (sessions.length === 0) return null;
      // 磁盘上有、服务端已删除的会话续接会「流断开」，所以优先挑服务端认得的
      if (validIds && validIds.size > 0) {
        const alive = sessions.find((s) => validIds.has(s.id));
        return alive || null;
      }
      return sessions[0];
    } catch { return null; }
  }

  async function ensureSession() {
    // 已有 sessionId 就直接复用：再调一次 session/create 可能把它重建成空会话，
    // 而 observer 仍盯在旧 id 上，第二轮就收不到任何事件（实测卡住）。
    if (sessionId) return sessionId;
    sessionId = await client.createSession({ cwd: process.cwd() });
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SESSION_FILE, sessionId); } catch {}
    return sessionId;
  }

  /**
   * 按会话订阅。注意不能用全局 `$events`：`assistant/stream` 在转发白名单里没有
   * resources 声明，属于 global 广播 —— 那样会把本机其它会话的正文也打到这个终端上。
   * `session/follow` 是会话作用域的，同时带 assistantStream（逐 token）与 durable event。
   */
  /**
   * 连上时把"最近一轮"重画出来。
   * 离开终端再回来时，agent 可能还在跑，也可能已经跑完了 —— 两种都要能看到
   * 进度（工具卡片）和结果（正文 / 结束摘要），所以这里按 durable 事件回放一轮。
   * 只回放最后一轮：整段历史回放会把屏幕刷爆。
   */
  /** 把一串 wire 事件紧凑回放出来（离开窗口期间产生的输出）。 */
  function renderHistoryEvents(events) {
    const mdLocal = { inCode: false, lang: "" };
    let shown = 0;
    for (const event of events) {
      switch (event.type) {
        case "user/message": {
          const { text } = contentText(event.data?.message?.content);
          if (text.trim().length > 0) {
            OUT(`${dim(">")} ${clipTo(text.trim().replace(/\s+/g, " "), (process.stdout.columns || 80) - 4)}\n\n`);
            shown += 1;
          }
          break;
        }
        case "assistant/message": {
          const { text, reasoning } = contentText(event.data?.message?.content);
          if (reasoning.trim().length > 0) OUT(`  ${dim("▪")} ${dim(`Thought ${fmtCount(reasoning.trim().length)} 字`)}\n`);
          if (text.trim().length > 0) {
            for (const line of text.trim().split("\n")) OUT("  " + renderMarkdownLine(line, mdLocal) + "\n");
            shown += 1;
          }
          break;
        }
        case "tool/call": {
          const name = event.data?.name || "tool";
          // 记录被写入/编辑的文件，供 /diff 汇总
          if (/write|edit|patch|mkdir/i.test(name)) {
            try {
              const args = JSON.parse(event.data?.arguments || "{}");
              const target = args.path || args.file || args.filePath;
              if (typeof target === "string" && target.length > 0) touchedFiles.add(target);
            } catch { /* 参数不是 JSON 就跳过 */ }
          }
          const title = toolTitle(name);
          const arg = clipTo(toolArgText(name, event.data?.arguments), Math.max(12, (process.stdout.columns || 80) - title.length - 8));
          OUT(`  ${dim("●")} ${classifyTool(name).color(title)}${dim("(")}${dim(arg)}${dim(")")}\n`);
          shown += 1;
          break;
        }
        case "tool/result": {
          const failed = !!event.data?.error;
          const body = failed
            ? (event.data.error?.reason || event.data.error?.code || "失败")
            : (toolResultText(event.data).split("\n").find((line) => line.trim().length > 0) || "完成");
          OUT(`  ${dim("└")} ${failed ? red(clipTo(String(body), 70)) : dim(clipTo(String(body), 70))}\n`);
          break;
        }
        case "turn/end":
          OUT(`  ${dim("▪")} ${dim("上一轮已结束")}\n`);
          break;
        default:
          break;
      }
    }
    return shown;
  }

  /**
   * 重连时补齐输出：
   *   snapshot 只带最近 N 条，hasMore 时用 session/page 往回翻到上次看到的 seq，
   *   然后按顺序回放，最后把游标推到最新——这样离开多久都不会只剩最后一轮。
   */
  async function resumeFromSnapshot(snapshot, sessionIdForCursor) {
    const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
    const events = records.map((record) => record?.event ?? record).filter((event) => event && event.type);
    const latestSeq = snapshot?.cursor ?? (events.length > 0 ? eventSeq(events[events.length - 1]) : 0);
    const seen = readCursor(STATE_DIR, sessionIdForCursor);

    let older = [];
    const firstSeq = events.length > 0 ? eventSeq(events[0]) : null;
    if (snapshot?.hasMore && firstSeq !== null && seen > 0 && firstSeq > seen + 1) {
      OUT(dim(`  ⟲ 补全离开期间的输出…\n`));
      try { older = await fetchOlder(client, sessionIdForCursor, firstSeq, seen); } catch { older = []; }
    }

    const replay = [...older, ...events].filter((event) => (eventSeq(event) ?? 0) > seen);
    const active = !!snapshot?.assistantStream?.activeAttempt
      || (events.length > 0 && events[events.length - 1].type !== "turn/end");

    if (replay.length === 0) {
      if (latestSeq) writeCursor(STATE_DIR, sessionIdForCursor, latestSeq);
      if (active) beginResumedTurn();
      return;
    }

    const away = older.length > 0 || seen > 0;
    OUT(dim(`  ⟲ ${away ? "补全离开期间的输出" : "恢复最近一轮"}${active ? "（仍在运行）" : ""} · ${replay.length} 条事件\n`));
    if (older.length >= 500 * 3) OUT(dim("  … 更早的部分已省略，可用 /resume 查看\n"));
    renderHistoryEvents(replay);
    OUT("\n");
    if (latestSeq) writeCursor(STATE_DIR, sessionIdForCursor, latestSeq);
    if (active) beginResumedTurn();
  }

  /** 接管一个"已经在跑"的回合：保持 busy，不放开输入，继续接收后续增量。 */
  function beginResumedTurn() {
    busy = true;
    turnStarted = Date.now();
    wroteText = false;
    syncStatus();
    startAnim("Working", 0);
  }

  function subscribe(id) {
    observer?.close();
    observer = client.stream("session/follow", {
      request: { address: { kind: "session", sessionId: id }, activate: true, assistantStream: true },
    }, {
      onItem: (item) => {
        if (!item) return;
        if (item.type === "snapshot") {
          const projection = item.projections?.values ?? {};
          if (projection.contextWindow) contextWindow = projection.contextWindow;
          void resumeFromSnapshot(item, id);
          return;
        }
        if (item.type === "assistant-stream") { onFrameDelta(item.frame); return; }
        if (item.type === "event") { onEvent(item.event); return; }
        onEvent(item);
      },
      onError: (error) => OUT(`\n${red("流断开：")}${error.message}\n`),
    });
  }

  let turnDone = null;
  let wroteText = false;

  /** 活动行：Claude 风格的一行状态，随动效刷新。 */
  function startAnim(verb = "Thinking", tokens = 0) {
    animVerb = verb;
    animTokens = tokens;
    if (!animTimer) { animStarted = Date.now(); animPhase = 0; }
    const paint = () => {
      animPhase += 1;
      editor.setActivity(activityLine({
        verb: animVerb,
        elapsedMs: Date.now() - animStarted,
        tokens: animTokens,
        phase: animPhase,
      }));
      animTimer = setTimeout(paint, FRAME_TICK);
    };
    if (animTimer) { clearTimeout(animTimer); animTimer = null; }
    paint();
  }

  function stopAnim() {
    if (animTimer) { clearTimeout(animTimer); animTimer = null; }
    editor.setActivity("");
  }

  function clearSpinnerLine() {
    stopAnim();
  }

  // 逐字流：frame.type = start / chunk / end（来自 session/follow 的 assistant-stream 帧）
  function onFrameDelta(frame) {
    if (!frame) return;
    if (frame.type === "start") {
      streamedText = false;
      streamedReasoning = false;
      thinkStarted = 0;
      thinkingChars = 0;
      return;
    }
    if (frame.type !== "chunk") return;
    const chunk = frame.chunk;
    if (!chunk) return;

    if (chunk.type === "block-start") {
      streamedReasoning = chunk.blockType === "reasoning";
      return;
    }

    if (chunk.type === "text-delta" && typeof chunk.text === "string") {
      if (thinkingShown) {
        // 思考收敛成一行，跟 Claude 一样只留一句
        thinkingShown = false;
        OUT(`  ${dim("▪")} ${dim(`Thought for ${thinkStarted ? Math.round((Date.now() - thinkStarted) / 1000) : 0}s`)}\n`);
        if (!needsBlank) { OUT("\n"); needsBlank = true; }
      }
      stopAnim();
      streamedText = true;
      streamChars += [...chunk.text].length;
      mdBuffer += chunk.text;
      let cut;
      while ((cut = mdBuffer.indexOf("\n")) >= 0) {
        const line = mdBuffer.slice(0, cut);
        mdBuffer = mdBuffer.slice(cut + 1);
        OUT("  " + renderMarkdownLine(line, mdState) + "\n");
        needsBlank = false;
      }
      editor.setTail("  " + mdBuffer);
      return;
    }

    if (chunk.type === "reasoning-delta" && typeof chunk.text === "string") {
      if (!thinkStarted) { thinkStarted = Date.now(); thinkingChars = 0; }
      thinkingChars += [...chunk.text].length;
      thinkingShown = true;
      startAnim("Thinking", thinkingChars);
      return;
    }
  }

  /** 工具结果统一用 └ 接，续行缩进 5 格（和 Claude CLI 一致）。 */
  function printResult(head, lines, { error = false, secs = null } = {}) {
    const cols = process.stdout.columns || 80;
    const tail = secs === null ? "" : ` · ${secs}s`;
    // 头行 + "时间后缀"必须一起算进宽度，否则后缀会被挤到下一行
    const room = Math.max(16, cols - 1 - 4 - textWidth(tail));
    const text = error ? red(clipTo(String(head).trim(), room)) : clipTo(String(head).trim(), room);
    OUT(`  ${dim("└")} ${text}${dim(tail)}\n`);
    const room2 = Math.max(16, cols - 1 - 5);
    for (const line of lines.slice(0, 3)) {
      if (String(line).trim().length === 0) continue;
      OUT(`     ${dim(clipTo(String(line).trim(), room2))}\n`);
    }
    if (lines.length > 3) OUT(`     ${dim(`… +${lines.length - 3} 行`)}\n`);
    needsBlank = true;
  }

  // 游标节流写盘：每 1.5s 最多写一次，turn/end 时强制写
  let cursorTimer = null;
  let pendingSeq = 0;
  function noteSeq(seq) {
    if (!seq || !sessionId) return;
    pendingSeq = seq;
    if (cursorTimer) return;
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      if (pendingSeq) { writeCursor(STATE_DIR, sessionId, pendingSeq); pendingSeq = 0; }
    }, 1500);
  }
  function flushSeq() {
    if (cursorTimer) { clearTimeout(cursorTimer); cursorTimer = null; }
    if (pendingSeq && sessionId) { writeCursor(STATE_DIR, sessionId, pendingSeq); pendingSeq = 0; }
  }

  function onEvent(raw) {
    const event = raw && raw.event ? raw.event : raw;
    if (!event?.type) return;
    if (typeof event.seq === "number") noteSeq(event.seq);
    switch (event.type) {
      case "team/mode": {
        if (typeof event.data?.enabled === "boolean") {
          teamEnabled = event.data.enabled;
          syncStatus();
        }
        break;
      }
      case "compaction/start": {
        enqueueJob(async () => {
          if (needsBlank) { OUT("\n"); }
          OUT(`  ${dim("◇")} ${dim("正在压缩较早的上下文…")}\n`);
          needsBlank = true;
        });
        break;
      }
      case "compaction/summary": {
        const data = event.data || {};
        const summary = contentText(data.summary?.content || data.summary).text
          || contentText(data.summary).text
          || "";
        const shadowed = data.shadowedTokenCount || 0;
        const firstLine = summary.split("\n").map((l) => l.trim()).filter(Boolean)[0] || "";
        enqueueJob(async () => {
          OUT(`  ${green("✓")} ${dim(`已压缩 ${fmtCount(shadowed)} token`)}\n`);
          if (firstLine) OUT(`    ${dim(clipTo(firstLine, (process.stdout.columns || 80) - 6))}\n`);
          if (summary.split("\n").length > 1) OUT(`    ${dim(`… 摘要 ${summary.split("\n").length} 行（完整内容已在会话里）`)}\n`);
          needsBlank = true;
        });
        break;
      }
      case "compaction/end": {
        const err = event.data?.error;
        enqueueJob(async () => {
          if (err) OUT(`  ${red("×")} ${red(String(err))}\n`);
          else OUT(`  ${dim("压缩结束")}\n`);
          needsBlank = true;
        });
        break;
      }
      case "command/run": {
        const name = event.data?.name || "";
        if (!/^compact/.test(name)) break;
        enqueueJob(async () => {
          OUT(`  ${dim("▸")} ${dim(`执行 /${name}`)}\n`);
        });
        break;
      }
      case "command/done": {
        const kind = event.data?.kind;
        const text = event.data?.text || "";
        if (!text) break;
        enqueueJob(async () => {
          const head = String(text).split("\n").filter(Boolean)[0] || "";
          if (kind === "error") OUT(`  ${red("×")} ${red(clipTo(head, 70))}\n`);
          else OUT(`  ${green("✓")} ${dim(clipTo(head, 70))}\n`);
          needsBlank = true;
        });
        break;
      }
      case "approval/asked": {
        const d = event.data || {};
        const id = String(d.id || "");
        const tool = d.toolName || "工具";
        const reason = d.reason || "";
        if (id) pendingApprovals.set(id, { tool, reason, at: Date.now() });
        enqueueJob(async () => {
          if (needsBlank) { OUT("\n"); }
          OUT(`  ${yellow("⚠")} ${bold(`需要审批：${tool}`)}\n`);
          if (reason) OUT(`    ${dim(clipTo(String(reason), (process.stdout.columns || 80) - 6))}\n`);
          OUT(dim(`    在网页端点批准，或用 /permission 切到 danger-full-access 免审批\n`));
          OUT(dim(`    待审批列表：/approvals\n`));
          needsBlank = true;
        });
        break;
      }
      case "approval/decided": {
        const d = event.data || {};
        const id = String(d.id || "");
        const outcome = d.outcome?.kind || d.outcome?.type || d.outcome || "";
        if (id) pendingApprovals.delete(id);
        enqueueJob(async () => {
          const ok = String(outcome).includes("allow") || String(outcome).includes("approve");
          OUT(`  ${ok ? green("✓") : red("×")} ${dim(`审批${ok ? "通过" : "拒绝"} ${outcome || ""}`)}\n`);
          needsBlank = true;
        });
        break;
      }
      case "job/registered": {
        const d = event.data || {};
        const jid = d.jobId || d.id || "job";
        jobRegistry.set(String(jid), { label: d.label || d.command || d.name || "", done: false });
        break;
      }
      case "job/settled": {
        const d = event.data || {};
        const jid = String(d.jobId || d.id || "job");
        const prev = jobRegistry.get(jid) || { label: "" };
        jobRegistry.set(jid, { ...prev, done: true });
        break;
      }
      case "todo/write": {
        // 对齐 Claude CLI 的待办清单：一行摘要 + 未完成项
        const todos = event.data?.todos || [];
        if (!Array.isArray(todos) || todos.length === 0) break;
        const done = todos.filter((t) => t?.status === "completed").length;
        enqueueJob(async () => {
          if (needsBlank) { OUT("\n"); }
          OUT(`  ${dim("▣")} ${dim(`待办 ${done}/${todos.length}`)}\n`);
          for (const t of todos.slice(0, 5)) {
            const mark = t.status === "completed" ? green("✓") : (t.status === "in_progress" ? yellow("▸") : dim("·"));
            OUT(`    ${mark} ${dim(clipTo(String(t.content || t.title || ""), (process.stdout.columns || 80) - 8))}\n`);
          }
          if (todos.length > 5) OUT(dim(`    … 还有 ${todos.length - 5} 项\n`));
          needsBlank = true;
        });
        break;
      }
      case "request/context": {
        if (event.data?.contextWindow) contextWindow = event.data.contextWindow;
        break;
      }
      case "assistant/message": {
        const { text } = contentText(event.data?.message?.content);
        if (event.data?.usage) pendingUsage = event.data.usage;
        if (streamedText || streamedReasoning) {
          enqueueJob(async () => {
            stopAnim();
            if (thinkingShown) {
              thinkingShown = false;
              OUT(`  ${dim("▪")} ${dim(`Thought for ${thinkStarted ? Math.round((Date.now() - thinkStarted) / 1000) : 0}s`)}\n`);
            }
            editor.flushTail();   // 尾巴（含 mdBuffer 内容）已落盘，别再打一次
            mdBuffer = "";
            wroteText = true;
            needsBlank = true;
          });
          break;
        }
        // 没有逐字流时退回整段打印
        enqueueJob(async () => {
          stopAnim();
          if (text.trim().length > 0) {
            if (needsBlank) { OUT("\n"); needsBlank = false; }
            await typeOut(text);
            wroteText = true;
          }
          if (mdBuffer.length > 0) { OUT(renderMarkdownLine(mdBuffer, mdState) + "\n"); mdBuffer = ""; }
        });
        break;
      }
      case "tool/call": {
        const name = event.data?.name || "tool";
        const args = event.data?.arguments;
        enqueueJob(async () => {
          stopAnim();
          editor.setTail("");
          if (needsBlank) { OUT("\n"); }
          const cls = classifyTool(name);
          const title = toolTitle(name);
          // 参数按终端宽度裁到单行：行太长会折行，把卡片挤成三行很难看
          const room = Math.max(12, (process.stdout.columns || 80) - 1 - 2 - title.length - 3);
          const argText = clipTo(toolArgText(name, args), room);
          toolStarted = Date.now();
          OUT(`  ${dim("●")} ${cls.color(title)}${dim("(")}${dim(argText)}${dim(")")}\n`);
          try { pendingDiff = buildFileChange(name, args); } catch { pendingDiff = null; }
          startAnim(`${title}`, 0);
        });
        break;
      }
      case "tool/result": {
        const data = event.data;
        const failed = !!data?.error;
        const message = failed ? (data.error?.reason || data.error?.code || "失败") : "";
        const body = failed ? [] : toolResultText(data).split("\n").map((l) => l.replace(/\s+$/, ""));
        const head = failed ? message : (body.find((l) => l.trim().length > 0) || "完成");
        const rest = failed ? [] : body.slice(body.indexOf(head) + 1);
        const secs = toolStarted ? Math.max(0, (Date.now() - toolStarted) / 1000).toFixed(1) : null;
        enqueueJob(async () => {
          stopAnim();
          // 有 diff 时用结构化摘要替掉服务端那串原始文本（路径 + 增删数），更像 Claude
          const diff = pendingDiff;
          pendingDiff = null;
          if (diff && !failed) {
            const { additions, removals } = diff.stats;
            const verb = removals === 0 && additions > 0 ? "Wrote" : "Updated";
            const counts = `${green("+" + additions)} ${red("-" + removals)}`;
            printResult(`${verb} ${clipTo(diff.file || "", 48)}`, [], { secs });
            renderDiffPanel(diff);
            toolStarted = 0;
            return;
          }
          printResult(head, rest, { error: failed, secs });
          toolStarted = 0;
          toolStarted = 0;
        });
        break;
      }
      case "step/end":
        break;
      case "turn/end": {
        stopAnim();
        editor.setTail("");
        enqueueJob(async () => {
          editor.flushTail();   // 同上：尾巴已落盘，不要再打一遍
          mdBuffer = "";
          if (thinkingShown) {
            thinkingShown = false;
            OUT(`  ${dim("▪")} ${dim(`Thought for ${thinkStarted ? Math.round((Date.now() - thinkStarted) / 1000) : 0}s`)}\n`);
          }
          const lastTurn = queued === 0;
          const secs = Math.max(0.1, (Date.now() - turnStarted) / 1000);
          const parts = [`Worked for ${secs.toFixed(0)}s`];
          if (pendingUsage) {
            const u = pendingUsage;
            const pct = contextWindow > 0 ? (((u.inputTokens ?? 0) / contextWindow) * 100).toFixed(1) : null;
            parts.push(`${u.inputTokens ?? 0} in / ${u.outputTokens ?? 0} out`);
            if (streamChars > 0) parts.push(`${(streamChars / secs).toFixed(0)} 字/秒`);
            if (pct && Number(pct) >= 0.1) parts.push(`上下文 ${pct}%`);
            pendingUsage = null;
          }
          if (lastTurn) OUT(`\n  ${dim("▪")} ${dim(parts.join(" · "))}\n`);
          const raw = event.data?.reason;
          const kind = typeof raw === "string" ? raw : (raw?.kind || raw?.type || "");
          if (kind && kind !== "completed" && kind !== "done") {
            const detail = raw && typeof raw === "object" ? (raw.message || raw.reason || "") : "";
            OUT(`  ${red("×")} ${red(String(kind))}${detail ? dim(" · " + String(detail).slice(0, 60)) : ""}\n`);
          }
          wroteText = false;
          needsBlank = false;
          if (queued > 0) {
            // 还有排队消息：服务端会接着跑下一轮，保持 busy
            queued -= 1;
            editor.setStatus(syncStatus());
            startAnim("Working", 0);
            return;
          }
          flushSeq();
          const hadPromise = !!turnDone;
          turnDone?.();
          turnDone = null;
          if (!hadPromise) {
            // 这个回合是"重连接管的"，没有等待中的 promise，得自己收尾
            busy = false;
            queued = 0;
            syncStatus();
          }
        });
        break;
      }
      default:
        break;
    }
  }

  // ── 输入区：自己管光标，busy 时也能打字 ──────────────────────
  let queued = 0;          // 排队中的条数（服务端 queue 模式）
  let turnStarted = Date.now();
  let toolLabel = "";
  let pendingDiff = null;
  let teamEnabled = false;   // 团队智能体协作模式（服务端 agentTeams/setEnabled）
  let pasteHint = "";        // 刚拖进来的文件提示，几秒后消失
  let toolStarted = 0;     // 当前工具开始时间
  let thinkStarted = 0;    // 本轮思考开始时间
  let streamChars = 0;     // 本轮正文流出的字符数（算 TPS）
  let textLines = 0;
  let needsBlank = false;
  let animTimer = null;
  let animPhase = 0;
  let animVerb = "Thinking";
  let animTokens = 0;
  let animStarted = Date.now();
  const menuState = { items: [], index: 0 };

  function menuRows() {
    const { items, index } = menuState;
    if (items.length === 0) return [];
    const limit = 8;
    const start = Math.max(0, Math.min(index - limit + 1, items.length - limit));
    const end = Math.min(start + limit, items.length);
    const rows = [];
    if (start > 0) rows.push(dim(`  ↑ 还有 ${start} 条`));
    for (let i = start; i < end; i += 1) {
      const [name, desc] = items[i];
      const selected = i === index;
      const label = padTo(name, 14);
      rows.push(`${selected ? blue("▸") : dim("·")} ${selected ? blue(label) : label} ${dim(clipTo(desc, 30))}`);
    }
    if (end < items.length) rows.push(dim(`  ↓ 还有 ${items.length - end} 条`));
    return rows;
  }

  /** 打分：前缀最高，其次子串，最后子序列（"/stg" 能匹配到 /settings）。 */
  function matchScore(name, query) {
    if (!query.startsWith("/")) return -1;
    const q = query.slice(1).toLowerCase();
    if (q === "") return 100;
    const n = name.toLowerCase();
    if (n.startsWith(query.toLowerCase())) return 90;
    if (n.slice(1).startsWith(q)) return 80;
    if (n.includes(q)) return 60;
    // 子序列：/stg → /settings
    let i = 0;
    for (const ch of n) {
      if (ch === q[i]) i += 1;
      if (i === q.length) return 40;
    }
    return -1;
  }

  function syncMenu() {
    const line = editor.line || "";

    // Ctrl+R：反向搜索历史
    if (menuState.historyMode) {
      const q = line.trim();
      const items = (editor.history || [])
        .filter((h) => h.trim().length > 0 && fuzzyScore(h, q) > 0)
        .slice(0, 8)
        .map((h) => [h, ""]);
      menuState.items = items;
      menuState.index = 0;
      editor.setMenu(menuRows());
      return;
    }

    // @file：光标前最后一个 @ 之后当作查询，直接列本地文件
    const at = line.lastIndexOf("@");
    if (at >= 0 && !line.slice(at).includes(" ")) {
      const query = line.slice(at + 1);
      menuState.items = listFiles(process.cwd(), 500)
        .map((f) => ({ f, score: fuzzyScore(f, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
        .map((x) => [x.f, ""]);
      menuState.index = 0;
      menuState.fileMode = true;
      editor.setMenu(menuRows());
      return;
    }
    menuState.fileMode = false;
    // 菜单里同时显示本地命令与服务端命令（服务端带 ⌁ 标记）
    if (line.startsWith("/") && !line.includes(" ")) {
      const localNames = new Set(COMMANDS.map(([n]) => n.split(" ")[0]));
      const remoteEntries = remoteCommands
        .filter((d) => !localNames.has(`/${d.name}`))
        .map((d) => [`/${d.name}${d.input?.hint ? " " + d.input.hint : ""}`, d.description || ""]);
      const all = [...COMMANDS, ...remoteEntries];
      menuState.items = all
        .map((entry) => ({ entry, score: matchScore(entry[0], line) }))
        .filter((x) => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.entry);
      if (menuState.index >= menuState.items.length) menuState.index = 0;
      editor.setMenu(menuRows());
      return;
    }
    const open = line.startsWith("/") && !line.includes(" ");
    if (!open) { menuState.items = []; editor.setMenu([]); return; }
    menuState.items = COMMANDS
      .map((entry) => ({ entry, score: matchScore(entry[0], line) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.entry);
    if (menuState.index >= menuState.items.length) menuState.index = 0;
    editor.setMenu(menuRows());
  }

  function clearMenu() {
    menuState.items = [];
    menuState.index = 0;
    menuState.fileMode = false;
    menuState.historyMode = false;
    editor.setMenu([]);
  }

  function pickMenuItem(step) {
    const { items } = menuState;
    if (items.length === 0) return false;
    menuState.index = (menuState.index + step + items.length) % items.length;
    const picked = items[menuState.index][0];
    if (menuState.fileMode) {
      const line = editor.line || "";
      const at = line.lastIndexOf("@");
      editor.setLine(`${line.slice(0, at + 1)}${picked} `);
    } else {
      editor.setLine(/\[/.test(picked) ? picked.replace(/\s*\[.*\]$/, "") + " " : picked);
    }
    editor.setMenu(menuRows());
    return true;
  }

  /** 状态行：团队模式徽标 + 队列 + 粘贴提示 + 快捷键。 */
  function syncStatus() {
    const parts = [];
    if (teamEnabled) parts.push(magenta("◈ team"));
    if (busy && queued > 0) parts.push(blue(`队列 ${queued}`));
    if (pendingApprovals.size > 0) parts.push(yellow(`待审批 ${pendingApprovals.size}`));
    if (pasteHint) parts.push(dim(pasteHint));
    if (busy) {
      parts.push(dim("Alt+Enter 插入"));
      parts.push(dim("Esc 中断"));
    }
    editor.setStatus(parts.length > 0 ? "  " + parts.join(dim(" · ")) : "");
  }

  // ── 服务端命令（commands/list + commands/execute） ─────────────
  // 服务端有 10 个命令：compact / export / feedback / goal / permission /
  // plan / purge / rewind / rules / skills。本地有同名实现的优先用本地（渲染更好），
  // 其余全部原样接到服务端，保证「不漏功能」。
  let remoteCommands = [];
  let remoteFetchedAt = 0;

  async function loadRemoteCommands(force = false) {
    if (!force && Date.now() - remoteFetchedAt < 30000) return remoteCommands;
    try {
      const id = await ensureSession();
      const list = await client.call("commands/list", { agentId: id });
      remoteCommands = Array.isArray(list) ? list.filter((d) => d && d.name) : [];
      remoteFetchedAt = Date.now();
    } catch { /* 拿不到就保持空 */ }
    return remoteCommands;
  }

  function remoteCommand(name) {
    return remoteCommands.find((d) => d.name === name);
  }

  /** 执行服务端命令并把结果打出来。 */
  async function executeRemoteCommand(line, descriptor) {
    const id = await ensureSession();
    try {
      const result = await client.call("commands/execute", {
        agentId: id,
        line,
        submittedAttachments: [],
      });
      const outcome = result?.result;
      if (!outcome) { OUT(dim("  （无返回）\n")); return; }
      if (outcome.kind === "error") {
        OUT(`  ${red("×")} ${red(outcome.text || "执行失败")}\n`);
        return;
      }
      const text = outcome.text || "";
      if (text.trim()) {
        for (const l of text.trim().split("\n").slice(0, 60)) OUT(`  ${l}\n`);
      } else {
        OUT(`  ${green("✓")} ${dim(`/${descriptor?.name || "command"} 完成`)}\n`);
      }
    } catch (error) {
      OUT(`  ${red("×")} ${red(error.message)}\n`);
    }
  }

  // 待审批请求（approval/asked → approval/decided）
  const pendingApprovals = new Map();

  // 后台任务登记表（/jobs）与本轮改动文件（/diff）
  const jobRegistry = new Map();
  const touchedFiles = new Set();

  /** 把会话事件渲染成 Markdown（/export）。 */
  function renderSessionMarkdown(events, id) {
    const lines = [`# DSH 会话导出`, "", `- session: \`${id}\``, `- 导出时间: ${new Date().toISOString()}`, ""];
    for (const e of events) {
      switch (e.type) {
        case "user/message": {
          const { text } = contentText(e.data?.message?.content);
          if (text.trim()) lines.push("## 用户", "", text.trim(), "");
          break;
        }
        case "assistant/message": {
          const { text } = contentText(e.data?.message?.content);
          if (text.trim()) lines.push("## 助手", "", text.trim(), "");
          break;
        }
        case "tool/call": {
          lines.push("```sh", `# ${e.data?.name || "tool"}`, String(e.data?.arguments || "").slice(0, 800), "```", "");
          break;
        }
        case "tool/result": {
          const out = toolResultText(e.data);
          if (out.trim()) lines.push("```", out.split("\n").slice(0, 60).join("\n"), "```", "");
          break;
        }
        default:
          break;
      }
    }
    return lines.join("\n");
  }

  // ── @file：本地文件补全（CLI 跑在设备上，直接读文件系统） ──────────
  function listFiles(root, limit = 400) {
    const out = [];
    const skip = new Set(["node_modules", ".git", ".build", "dist", "build", "Pods", ".next", "target"]);
    const walk = (dir, depth) => {
      if (out.length >= limit || depth > 3) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= limit) break;
        if (e.name.startsWith(".") && e.name !== ".env") continue;
        if (e.isDirectory()) {
          if (skip.has(e.name)) continue;
          walk(path.join(dir, e.name), depth + 1);
        } else {
          out.push(path.relative(process.cwd(), path.join(dir, e.name)));
        }
      }
    };
    walk(root, 0);
    return out;
  }

  function fuzzyScore(text, query) {
    if (!query) return 1;
    const t = text.toLowerCase(), q = query.toLowerCase();
    if (t.startsWith(q)) return 100;
    if (t.includes(q)) return 60;
    let i = 0;
    for (const ch of t) { if (ch === q[i]) i += 1; if (i === q.length) return 30; }
    return -1;
  }

  // ── !cmd：本地执行（与桌面版一致，不经过模型） ────────────────────
  /** 找不到 shell 时，用纯 JS 兜住最常用的几条命令。 */
  function builtinShell(command) {
    const [name, ...args] = command.trim().split(/\s+/);
    const target = args[0] || ".";
    try {
      switch (name) {
        case "pwd": return process.cwd();
        case "echo": return args.join(" ");
        case "ls": {
          const list = fs.readdirSync(path.resolve(target), { withFileTypes: true })
            .filter((e) => !e.name.startsWith("."))
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .sort();
          return list.join("\n");
        }
        case "cat": return fs.readFileSync(path.resolve(target), "utf8");
        case "head": return fs.readFileSync(path.resolve(args[1] || target), "utf8").split("\n").slice(0, Number(args[0]) || 10).join("\n");
        case "du": {
          const dir = path.resolve(target);
          const size = (p) => {
            let total = 0;
            let list = [];
            try { list = fs.readdirSync(p, { withFileTypes: true }); } catch { return 0; }
            for (const e of list) {
              const full = path.join(p, e.name);
              try { total += e.isDirectory() ? size(full) : fs.statSync(full).size; } catch { /* 忽略 */ }
            }
            return total;
          };
          return `${(size(dir) / 1024 / 1024).toFixed(1)} MB  ${dir}`;
        }
        default: return null;
      }
    } catch (error) {
      return `错误：${error.message}`;
    }
  }

  async function runLocalShell(command) {
    OUT(dim(`  $ ${command}\n`));

    // 这台设备上 node 看不到 /bin/sh（rootless 命名空间），先试内置实现
    const builtin = builtinShell(command);
    if (builtin !== null) {
      for (const line of builtin.split("\n").slice(0, 80)) OUT(`  ${dim(line)}\n`);
      OUT(dim("  （内置实现，未调用 shell）\n\n"));
      return;
    }

    const { spawnSync } = await import("node:child_process");
    const shells = ["/bin/sh", "/var/jb/bin/sh", "/usr/bin/dash", "/bin/bash"];
    const shell = shells.find((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } });
    if (!shell) {
      OUT(`  ${red("×")} 此设备的 node 看不到 /bin/sh，本地命令不可用\n`);
      OUT(`  ${dim("可用内置：pwd / ls / cat / head / du；其余请直接让模型执行")}\n\n`);
      return;
    }
    const started = Date.now();
    const result = spawnSync(shell, ["-c", command], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, TERM: "dumb" },
    });
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    const out = (result.stdout || "").trimEnd();
    const err = (result.stderr || "").trimEnd();
    if (out) for (const line of out.split("\n").slice(0, 80)) OUT(`  ${dim(line)}\n`);
    if (err) for (const line of err.split("\n").slice(0, 40)) OUT(`  ${red(line)}\n`);
    if (!out && !err) OUT(dim("  （无输出）\n"));
    OUT(dim(`  exit ${result.status ?? "?"} · ${elapsed}s\n\n`));
  }

  const editor = new LineEditor({
    prompt: blue("❯ "),
    onSubmit: (raw) => { clearMenu(); handleSubmit(raw); },
    onKey: (ch, key) => {
      const name = key?.name;
      if (key?.ctrl && name === "r") {
        menuState.historyMode = !menuState.historyMode;
        editor.setLine("");
        syncMenu();
        return true;
      }
      if (menuState.items.length > 0) {
        if (name === "up") { pickMenuItem(-1); return true; }
        if (name === "down") { pickMenuItem(1); return true; }
        if (name === "escape") {
          if (menuState.historyMode) { menuState.historyMode = false; editor.setLine(""); }
          clearMenu();
          return true;
        }
        if (name === "tab") {
          const picked = (menuState.items[menuState.index] || menuState.items[0])[0];
          menuState.index = 0;
          if (menuState.fileMode) {
            const line = editor.line || "";
            const at = line.lastIndexOf("@");
            editor.setLine(`${line.slice(0, at + 1)}${picked} `);
          } else {
            editor.setLine(picked + " ");
          }
          syncMenu();
          return true;
        }
        if (name === "return" || name === "enter") {
          const seq = key?.sequence || ch || "";
          if (seq !== "\n" && menuState.historyMode) {
            const picked = (menuState.items[menuState.index] || menuState.items[0])[0];
            menuState.historyMode = false;
            clearMenu();
            editor.setLine(picked);
            return true;
          }
          if (seq !== "\n") {
            const picked = (menuState.items[menuState.index] || menuState.items[0])[0];
            // 带参数的命令补一个空格让用户继续写；不带参数的直接执行
            if (/\[/.test(picked)) {
              menuState.index = 0;
              editor.setLine(picked.replace(/\s*\[.*\]$/, "") + " ");
              syncMenu();
            } else {
              clearMenu();
              editor.clearInput();
              handleSubmit(picked);
            }
            return true;
          }
        }
      }
      if (name === "escape" && busy) { stopTurn(); return true; }
      setImmediate(syncMenu);
      return false;
    },
  });

  editor.onPaste = (text) => {
    const raw = String(text);
    // 多行粘贴（代码片段 / 报错日志）原样保留换行，别当成一串路径拼成一行
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const looksLikePaths = lines.length > 0
      && lines.every((l) => l.startsWith("/") || l.startsWith("~/") || l.startsWith("file://"));
    if (!looksLikePaths && /\r?\n/.test(raw.trim())) {
      editor.insertText(raw.replace(/\r\n/g, "\n"));
      pasteHint = `⇥ 已粘贴 ${lines.length} 行`;
      syncStatus();
      setTimeout(() => { pasteHint = ""; syncStatus(); }, 4000);
      return;
    }
    const items = normalizeDropped(text);
    if (items.length === 0) return;
    const files = items.filter((value) => value.includes("/") || /\.[a-z0-9]{1,5}$/i.test(value));
    const insertText = items.join(" ");
    editor.insertText(insertText);   // 路径原样进输入框，直接可以接着说需求
    if (files.length > 0) {
      pasteHint = `⇥ 已附加 ${files.length} 个文件`;
      syncStatus();
      setTimeout(() => { pasteHint = ""; syncStatus(); }, 4000);
    }
  };

  editor.onExit = () => { editor.stop(); observer?.close(); client.close(); OUT("\n"); process.exit(0); };
  editor.onCancel = () => { if (busy) { stopTurn(); return; } editor.onExit(); };
  editor.onAltEnter = (text) => { const value = text.trim(); if (busy && value) submitBusy(value, "steer"); };

  OUT = (text) => editor.print(text);
  banner(sessionId);
  editor.start();

  // 继承记忆：没有 live-session 时，直接续接本目录最近的会话（与网页端同一份历史）
  if (!sessionId) {
    let validIds = null;
    try {
      const value = await client.call("session/list", { _request: {} });
      const items = (value?.items || []).filter((i) => !i.blank);
      if (items.length > 0) validIds = new Set(items.map((i) => i.sessionId));
    } catch { /* 服务端不认就退化成挑最新 */ }
    const recent = autoResume(validIds);
    if (recent) {
      sessionId = recent.id;
      resumedFrom = recent.name;
      try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SESSION_FILE, recent.id); } catch { /* 忽略 */ }
      OUT(dim(`  ↺ 续接上次会话 ${recent.short.slice(0, 8)}（${formatAge(recent.mtime)}，/memory 查看全部）\n\n`));
    }
  }

  // 预热服务端命令列表：进界面就能在 / 面板里看到 plan/permission/skills 等
  void loadRemoteCommands(true);

  // 一进来就订阅：否则要等用户先发一条消息才会收到 snapshot，
  // 离开终端期间跑的任务进度与结果就永远补不回来。
  if (sessionId) {
    try {
      subscribe(sessionId);
    } catch (error) {
      OUT(`${red("×")} 订阅会话失败：${error.message}\n`);
    }
  }

  /** busy 时的发送：queue = 等当前回合结束，steer = 立刻插进当前回合。 */
  async function submitBusy(text, mode) {
    try {
      const id = await ensureSession();
      if (!observer) subscribe(id);
      await client.prompt(id, text, mode);
      if (mode === "steer") {
        OUT(`  ${magenta("→")} ${dim("已插入当前回合")}
`);
      } else {
        queued += 1;
        editor.setStatus(syncStatus());
        OUT(`  ${blue("→")} ${dim(`已排队（第 ${queued} 条），当前回合结束后自动发`) }
`);
      }
    } catch (error) {
      OUT(`  ${red("×")} ${red(error.message)}
`);
    }
  }

  function stopTurn() {
    if (!sessionId) return;
    client.cancel(sessionId).catch(() => {});
    OUT(`  ${red("×")} ${dim("已请求中断")}
`);
  }

  async function handleSubmit(raw) {
    const line = raw.trim();
    if (line.length === 0) { editor.refresh(); return; }
    // !cmd：本地直接执行（桌面 CLI 的同一套习惯）
    if (line.startsWith("!") && line.length > 1) {
      await runLocalShell(line.slice(1).trim());
      editor.refresh();
      return;
    }
    // busy 时：Enter 走排队，Alt+Enter 在 onKey 里走插入
    if (busy && !line.startsWith("/")) { await submitBusy(line, "queue"); return; }
    if (line === "/exit" || line === "/quit") return editor.onExit();
    if (line === "/clear") {
      OUT(`${ESC}2J${ESC}H`);
      banner(sessionId);
      return;
    }
    // 服务端命令：本地没实现的全部转发（plan / permission / goal / skills / rules / rewind …）
    if (line.startsWith("/")) {
      const name = line.slice(1).split(/\s+/)[0];
      const isLocal = COMMANDS.some(([n]) => n.split(" ")[0] === `/${name}`);
      if (!isLocal) {
        await loadRemoteCommands();
        const descriptor = remoteCommand(name);
        if (descriptor) {
          await executeRemoteCommand(line, descriptor);
          return;
        }
      }
    }
    if (line === "/approvals") {
      OUT("\n");
      if (pendingApprovals.size === 0) OUT(dim("  没有待审批的请求\n"));
      for (const [id, info] of pendingApprovals) {
        OUT(`  ${yellow("⚠")} ${dim(id)} ${info.tool}\n`);
        if (info.reason) OUT(`    ${dim(clipTo(String(info.reason), (process.stdout.columns || 80) - 8))}\n`);
      }
      if (pendingApprovals.size > 0) {
        OUT("\n");
        OUT(dim("  在网页端批准；或 /permission danger-full-access 关闭审批\n"));
      }
      OUT("\n");
      return;
    }
    if (line === "/commands") {
      await loadRemoteCommands(true);
      OUT("\n");
      if (remoteCommands.length === 0) OUT(dim("  服务端没有返回命令列表\n"));
      for (const d of remoteCommands) {
        const hint = d.input?.hint ? ` ${d.input.hint}` : "";
        OUT(`  ${blue(("/" + d.name + hint).padEnd(22))}${dim(String(d.description || "").slice(0, 46))}\n`);
      }
      OUT("\n");
      return;
    }
    if (line === "/help") {
      showHelp();
      return;
    }
    if (line === "/session") {
      OUT(dim(`  ${sessionId || "（未创建）"}\n`));
      return;
    }
    if (line === "/export" || line.startsWith("/export ")) {
      try {
        const id = await ensureSession();
        const events = [];
        let before = null;
        for (let page = 0; page < 40; page += 1) {
          const value = await client.call("session/page", {
            request: { address: { kind: "session", sessionId: id }, ...(before ? { before } : {}) },
          });
          const records = (value?.records || value?.items || []).map((r) => r?.event ?? r).filter(Boolean);
          if (records.length === 0) break;
          events.unshift(...records);
          const first = records[0]?.seq;
          if (typeof first !== "number") break;
          before = first;
          if (events.length > 4000) break;
        }
        if (events.length === 0) { OUT(dim("  没有可导出的内容\n")); return; }
        const md = renderSessionMarkdown(events, id);
        const dir = path.join(STATE_DIR, "exports");
        fs.mkdirSync(dir, { recursive: true });
        const name = (line.slice(7).trim() || `${id.slice(0, 18)}-${Date.now()}`).replace(/[^\w.\-]/g, "_");
        const file = path.join(dir, name.endsWith(".md") ? name : `${name}.md`);
        fs.writeFileSync(file, md);
        OUT(`  ${green("✓")} 已导出 ${events.length} 条事件 → ${file}\n`);
      } catch (error) {
        OUT(`  ${red("×")} 导出失败：${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/jobs") {
      OUT("\n");
      if (jobRegistry.size === 0) OUT(dim("  没有后台任务\n"));
      for (const [jid, info] of jobRegistry) {
        const mark = info.done ? green("✓") : yellow("…");
        OUT(`  ${mark} ${dim(jid)} ${dim(clipTo(info.label || "", (process.stdout.columns || 80) - 30))}\n`);
      }
      OUT("\n");
      return;
    }
    if (line === "/diff") {
      const changed = [...touchedFiles].slice(-12);
      OUT("\n");
      if (changed.length === 0) OUT(dim("  本轮没有写文件\n"));
      for (const f of changed) OUT(`  ${dim("±")} ${f}\n`);
      OUT("\n");
      return;
    }
    if (line === "/new") {
      observer?.close();
      observer = null;
      sessionId = "";
      try { fs.unlinkSync(SESSION_FILE); } catch {}   // 只删自己的指针，不动破甲数据
      OUT(dim("  已切到新会话\n"));
      return;
    }
    if (line.startsWith("/model")) {
      const arg = line.slice(6).trim();
      try {
        const id = await ensureSession();
        if (!observer) subscribe(id);
        if (arg.length === 0) {
          let models = [];
          try {
            const catalog = await client.call("session/modelCatalog", { request: { address: { kind: "session", sessionId: id } } });
            const groups = catalog?.providers ?? catalog?.groups ?? catalog ?? {};
            for (const [provider, entry] of Object.entries(groups)) {
              const list = Array.isArray(entry?.models) ? entry.models : Array.isArray(entry) ? entry : [];
              for (const item of list) {
                const name = typeof item === "string" ? item : item?.id ?? item?.model;
                if (name) models.push({ provider, model: name });
              }
            }
          } catch { /* 目录不可用时用已知列表 */ }
          if (models.length === 0) models = [{ provider: currentProvider, model: "deepseek-flash" }, { provider: currentProvider, model: "deepseek-v4-pro" }];
          OUT("\n");
          for (const item of models) {
            const mark = item.model === currentModel ? blue("●") : dim("○");
            OUT(`  ${mark} ${item.model} ${dim("(" + item.provider + ")")}\n`);
          }
          OUT(dim(`\n  切换：/model <名字>\n\n`));
        } else {
          const target = arg;
          await client.call("session/selectModel", { request: { sessionId: id, provider: currentProvider, model: target, reasoningEffort: currentEffort } });
          currentModel = target;
          OUT(dim(`  模型已切换：${target}（思考 ${currentEffort}）\n`));
        }
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line.startsWith("/think")) {
      const arg = line.slice(6).trim().toLowerCase();
      try {
        if (!EFFORT_LEVELS.includes(arg)) {
          OUT(dim(`  当前思考深度：${currentEffort}\n  可选：${EFFORT_LEVELS.join(" | ")}\n`));
          return;
        }
        const id = await ensureSession();
        if (!observer) subscribe(id);
        await client.call("session/selectModel", { request: { sessionId: id, provider: currentProvider, model: currentModel, reasoningEffort: arg } });
        currentEffort = arg;
        OUT(dim(`  思考深度已设为：${arg}\n`));
      } catch (error) {
        const msg = String(error.message || error);
        if (/does not support reasoning effort/i.test(msg)) {
          const supported = (msg.match(/support reasoning effort "?([a-z, |]+)"?/i) || [])[1];
          OUT(`  ${red("×")} ${red(`该模型不支持 ${arg}${supported ? "，可选：" + supported : ""}`)}\n`);
        } else {
          OUT(`  ${red("×")} ${red(msg)}\n`);
        }
      }
      return;
    }
    if (line === "/usage") {
      try {
        const value = await client.call("session/list", { _request: {} });
        const items = (value?.items || []).filter((i) => !i.blank);
        const pick = (i) => i.projections?.values?.tokenUsage || {};
        const current = items.find((i) => i.sessionId === sessionId);
        const sum = (key) => items.reduce((acc, i) => acc + (pick(i)[key] || 0), 0);
        const fmt = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n);
        OUT("\n");
        if (current) {
          const t = pick(current);
          OUT(`  ${bold("当前会话")} ${dim(current.sessionId.slice(0, 20))}\n`);
          OUT(`    ${dim("输入")} ${fmt(t.uncachedInputTokens || 0)}   ${dim("输出")} ${fmt(t.outputTokens || 0)}   ${dim("缓存读")} ${fmt(t.cacheReadTokens || 0)}   ${dim("缓存写")} ${fmt(t.cacheWriteTokens || 0)}\n`);
        } else {
          OUT(dim("  （当前还没有会话）\n"));
        }
        OUT(`  ${bold("全部")} ${dim(items.length + " 个会话")}\n`);
        OUT(`    ${dim("输入")} ${fmt(sum("uncachedInputTokens"))}   ${dim("输出")} ${fmt(sum("outputTokens"))}   ${dim("缓存读")} ${fmt(sum("cacheReadTokens"))}\n`);
        OUT("\n");
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/plugins") {
      try {
        const profileDirs = fs.readdirSync(path.join(HOME, "profiles"));
        OUT("\n");
        for (const name of profileDirs) {
          const pkgPath = path.join(HOME, "profiles", name, "package.json");
          if (!fs.existsSync(pkgPath)) continue;
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
          const bundles = pkg?.dsh?.profile?.bundles || [];
          const deps = Object.keys(pkg.dependencies || {});
          const loaded = name === "web" ? blue("●") : dim("○");
          OUT(`  ${loaded} ${bold(name)} ${dim("bundle " + bundles.length + " · 依赖 " + deps.length)}\n`);
          for (const b of bundles) OUT(`      ${dim(b)}\n`);
          for (const d of deps) if (!bundles.includes(d)) OUT(`      ${dim(d)} ${dim("(npm)")}\n`);
        }
        OUT(dim("\n  安装/卸载走 dsh plugin --profile <name> add|remove <包名>\n\n"));
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/tasks") {
      try {
        const value = await client.call("schedule/list", { request: {} });
        const items = value?.items || [];
        OUT("\n");
        if (items.length === 0) OUT(dim("  （没有定时任务）\n"));
        for (const task of items) {
          const when = task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : "—";
          const state = task.enabled === false ? dim("停用") : blue("启用");
          OUT(`  ${state} ${bold(String(task.name || task.id || "task").slice(0, 26))}  ${dim(when)}\n`);
          if (task.prompt) OUT(`      ${dim(String(task.prompt).slice(0, 50))}\n`);
        }
        OUT(dim(`\n  共 ${value?.total ?? items.length} 条\n\n`));
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line.startsWith("/rename")) {
      const title = line.slice(7).trim();
      if (title.length === 0) {
        OUT(dim("  用法：/rename <标题>\n"));
        return;
      }
      try {
        const id = await ensureSession();
        await client.call("session/rename", { request: { sessionId: id, title } });
        OUT(dim(`  已重命名：${title}\n`));
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/fork") {
      if (!sessionId) {
        OUT(dim("  当前没有会话可分叉\n"));
        return;
      }
      try {
        const value = await client.call("session/fork", { request: { sessionId } });
        const next = value?.sessionId;
        if (!next) throw new Error("分叉没有返回新会话");
        observer?.close();
        observer = null;
        sessionId = next;
        try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SESSION_FILE, sessionId); } catch {}
        OUT(dim(`  已分叉到新会话：${sessionId.slice(0, 24)}\n`));
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/skills") {
      try {
        const id = await ensureSession();
        const value = await client.call("skills/list", { request: { sessionId: id } });
        const list = value?.items || value?.skills || value || [];
        OUT("\n");
        if (list.length === 0) OUT(dim("  （没有可用 skills）\n"));
        for (const item of list) {
          const desc = String(item.description || "").replace(/\s+/g, " ").slice(0, 52);
          OUT(`  ${blue(String(item.name).padEnd(14))}${dim(desc)}\n`);
        }
        OUT("\n");
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/resume") {
      try {
        const value = await client.call("session/list", { _request: {} });
        const items = (value?.items || []).filter((item) => !item.blank).slice(0, 12);
        if (items.length === 0) {
          OUT(dim("  没有历史会话\n"));
          return;
        }
        pendingResume = items;
        OUT("\n");
        items.forEach((item, index) => {
          const title = item.projections?.values?.title || "(无标题)";
          const when = new Date(item.updatedAt || 0);
          const stamp = `${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")} ${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
          const mark = item.sessionId === sessionId ? blue("●") : dim("○");
          OUT(`  ${mark} ${String(index + 1).padStart(2)}. ${dim(stamp)}  ${String(title).slice(0, 30)}\n`);
        });
        OUT(dim("\n  输入序号继续，回车取消\n\n"));
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (pendingResume !== null) {
      const pick = Number(line);
      const chosen = Number.isInteger(pick) ? pendingResume[pick - 1] : null;
      pendingResume = null;
      if (chosen === null || chosen === undefined) return;
      observer?.close();
      observer = null;
      sessionId = chosen.sessionId;
      try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SESSION_FILE, sessionId); } catch {}
      const title = chosen.projections?.values?.title || sessionId;
      OUT(dim(`  已载入：${String(title).slice(0, 40)}\n`));
      return;
    }
    if (line === "/compact" || line.startsWith("/compact ")) {
      // 压缩是服务端命令（dsh-command-compact），客户端发一条 "/compact" 即可，
      // 真正的裁剪与摘要由服务端完成；这里只负责渲染进度与结果。
      try {
        const id = await ensureSession();
        OUT("\n");
        OUT(`  ${dim("◇")} ${dim("请求压缩上下文…")}\n`);
        // 命令走 commands/execute（服务端命令通道），不是普通 prompt
        const result = await client.call("commands/execute", {
          agentId: id,
          line: line.trim(),
          submittedAttachments: [],
        });
        const outcome = result?.result;
        if (outcome?.kind === "error") {
          OUT(`  ${red("×")} ${red(outcome.text || "压缩失败")}\n`);
        } else if (outcome?.kind === "success") {
          OUT(`  ${green("✓")} ${dim("压缩完成")}\n`);
        }
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/settings" || line === "/setting" || line.startsWith("/settings ") || line.startsWith("/setting ")) {
      const body = line.replace(/^\/settings?\s*/, "").trim();
      const parts = body.split(/\s+/).filter(Boolean);
      const sub = parts[0] || "";
      try {
        if (sub === "" || sub === "list") {
          const info = pick(await settingsDescribe(client));
          const def = info.defaultModel || {};
          OUT("\n");
          OUT(`  ${bold("当前模型")} ${blue(`${def.provider || "?"}/${def.model || "?"}`)}${def.reasoningEffort ? dim(" · 思考 " + def.reasoningEffort) : ""}\n`);
          OUT("\n  " + bold("厂家") + dim("（● 已配置 · ○ 未配置）") + "\n");
          for (const p of PRESETS) {
            const configured = info.providers[p.id];
            const viaAccount = (def.provider || "").startsWith("deepseek") && p.id === "deepseek";
            const mark = (configured && configured.apiKey) || viaAccount ? green("●") : dim("○");
            const key = configured && configured.apiKey ? dim(maskKey(configured.apiKey))
              : (viaAccount ? dim("（账号登录）") : "");
            const extra = configured && configured.baseURL ? dim(configured.baseURL) : dim(p.baseURL);
            OUT(`    ${mark} ${padTo(p.label, 16)} ${extra} ${key}\n`);
          }
          const other = Object.keys(info.providers).filter((id) => !PRESETS.some((p) => p.id === id));
          if (other.length > 0) OUT(dim(`    · 其他已配置：${other.join(", ")}\n`));
          OUT("\n");
          OUT(dim("    dsh /settings key <厂家> <KEY>    写入密钥\n"));
          OUT(dim("    dsh /settings add <id> <baseURL> [api] [models…]   自定义厂家\n"));
          OUT(dim("    dsh /settings model <provider/model>   切换默认模型\n"));
          OUT("\n");
          return;
        }
        if (sub === "providers") {
          OUT("\n");
          for (const p of PRESETS) {
            OUT(`  ${bold(p.label)} ${dim("(" + p.id + ")")}\n`);
            OUT(`    ${dim("接口")} ${p.api}   ${dim("catalog")} ${p.catalog ? "内置" : yellow("需写 models")}\n`);
            OUT(`    ${dim("默认")} ${p.baseURL}\n`);
            if (p.models.length > 0) OUT(`    ${dim("模型")} ${p.models.join(", ")}\n`);
          }
          OUT("\n");
          return;
        }
        if (sub === "key") {
          const id = preset(parts[1] || "");
          const key = parts[2] || "";
          if (!id) { OUT(`  ${red("×")} 未知厂家：${parts[1] || "(空)"}；可用：${PRESETS.map((p) => p.id).join(", ")}\n`); return; }
          if (!key) { OUT(`  ${red("×")} 用法：/settings key ${id.id} <你的 KEY>\n`); return; }
          const info = pick(await settingsDescribe(client));
          const existing = info.providers[id.id];
          if (existing) {
            await setKey(client, id.id, key);
            OUT(`  ${green("✓")} 已更新 ${id.label} 的密钥 ${dim(maskKey(key))}\n`);
          } else if (!id.catalog) {
            // 目录里没有的厂家，必须把 api/baseURL/models 一起写，否则服务端拒绝
            await setProvider(client, id.id, { api: id.api, baseURL: id.baseURL, apiKey: key, models: id.models });
            OUT(`  ${green("✓")} 已添加 ${id.label}（含 ${id.models.join(", ")}）密钥 ${dim(maskKey(key))}\n`);
          } else {
            await setKey(client, id.id, key);
            OUT(`  ${green("✓")} 已写入 ${id.label} 的密钥 ${dim(maskKey(key))}\n`);
          }
          OUT(dim(`  默认模型用 /settings model ${id.id}/${id.models[0] || "<模型>"} 切换\n`));
          return;
        }
        if (sub === "add") {
          const [pid, baseURL, api, ...models] = parts.slice(1);
          if (!pid || !baseURL) { OUT(`  ${red("×")} 用法：/settings add <id> <baseURL> [api] [models…]\n`); return; }
          await setProvider(client, pid, { baseURL, api: api || "openai-completions", models });
          OUT(`  ${green("✓")} 已写入自定义厂家 ${bold(pid)}\n`);
          OUT(dim("  再执行 /settings key " + pid + " <KEY> 填密钥\n"));
          return;
        }
        if (sub === "model") {
          const arg = parts[1] || "";
          const [provider, model] = arg.includes("/") ? arg.split("/") : ["", ""];
          if (!provider || !model) { OUT(`  ${red("×")} 用法：/settings model <provider/model>\n`); return; }
          const id = await ensureSession();
          await setDefaultModel(client, id, provider, model);
          OUT(`  ${green("✓")} 默认模型 → ${blue(provider + "/" + model)}\n`);
          return;
        }
        if (sub === "open") {
          await client.call("settings/openSettingsDocument", {});
          OUT(`  ${green("✓")} 已在服务端打开设置文档（网页端可见）\n`);
          return;
        }
        OUT(`  ${red("×")} 用法：/settings [providers|key|add|model|open]\n`);
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/memory" || line.startsWith("/memory ")) {
      const sub = line.slice(8).trim();
      const parts = sub.split(/\s+/).filter(Boolean);
      const { sessions } = listSessions(HOME, process.cwd());
      if (parts.length === 0 || parts[0] === "list") {
        OUT("\n");
        OUT(`  ${bold("本目录记忆")} ${dim(process.cwd())}\n`);
        OUT(`  ${dim("会话")} ${sessions.length} 个${sessions.length ? dim(" · 最近的：") + dim(sessions[0].short.slice(0, 16)) : ""}\n`);
        for (const item of sessions.slice(0, 8)) {
          const mark = item.id === sessionId ? blue("●") : dim("○");
          OUT(`    ${mark} ${dim(item.short.slice(0, 16))}  ${dim(formatAge(item.mtime))}  ${dim(formatBytes(item.size))}\n`);
        }
        if (sessions.length > 8) OUT(dim(`    … 还有 ${sessions.length - 8} 个（/memory list 全部）\n`));
        OUT("\n");
        const inv = inventory(HOME);
        OUT(`  ${bold("共享记忆")} ${dim("(与网页端同一份，服务端加载)")}\n`);
        OUT(`  ${dim("继承方式是只读的：不改动破甲数据、不改动任何会话文件")}\n`);
        for (const item of inv) {
          if (!item.exists) continue;
          let extra = "";
          if (item.dir && item.key.startsWith("dsh-purge")) {
            const ro = readOnlySize(item.path);
            extra = ` / ${ro.files} 文件`;
          } else if (item.dir) {
            extra = ` / ${item.count} 项`;
          }
          OUT(`    ${green("✓")} ${item.label} ${dim(formatBytes(item.size) + extra)}\n`);
        }
        OUT("\n");
        return;
      }
      if (parts[0] === "stats") {
        const all = allSessions(HOME);
        OUT("\n");
        OUT(`  ${bold("全机会话")} ${dim(all.length + " 个目录")}\n`);
        for (const a of all.slice(0, 6)) {
          OUT(`    ${dim(String(a.count).padStart(3))} 个  ${dim(formatAge(a.newest))}  ${dim(a.slug.slice(-28))}\n`);
        }
        OUT("\n");
        return;
      }
      if (parts[0] === "show") {
        const target = path.join(HOME, "prompt-inject.md");
        const content = peek(target, 24);
        if (!content) { OUT(`  ${red("×")} 没有 prompt-inject.md\n`); return; }
        OUT("\n");
        for (const l of content.lines) OUT(`  ${dim(clipTo(l, (process.stdout.columns || 80) - 4))}\n`);
        OUT(dim(`  … 共 ${content.total} 行，完整文件：${target}\n\n`));
        return;
      }
      if (parts[0] === "resume") {
        const index = Number(parts[1] || 1) - 1;
        const target = sessions[index];
        if (!target) { OUT(`  ${red("×")} 没有第 ${parts[1] || 1} 个会话\n`); return; }
        observer?.close();
        observer = null;
        sessionId = target.id;
        try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SESSION_FILE, target.id); } catch { /* 忽略 */ }
        OUT(`  ${green("✓")} 已切到 ${dim(target.short.slice(0, 16))}（${formatAge(target.mtime)}）\n`);
        try { subscribe(sessionId); } catch { /* 下一轮会重连 */ }
        return;
      }
      OUT(`  ${red("×")} 用法：/memory [list|show|stats|resume <n>]\n`);
      return;
    }
    if (line === "/purge" || line.startsWith("/purge ")) {
      const sub = line.slice(6).trim().toLowerCase();
      const purge = new PurgeClient(client.endpoint());
      try {
        if (sub === "" || sub === "status") {
          const st = await purge.status();
          OUT("\n");
          OUT(`  ${bold("破甲状态")} ${dim(summarizeStatus(st))}\n`);
          OUT(`  ${dim("插件")} ${st.plugin_version || "?"}   ${dim("宿主")} ${st.surface || "?"}\n`);
          OUT(`  ${dim("备份")} ${st.has_backup ? green("有") : dim("无")}   ${dim("shim")} ${st.shim_bin || "missing"}\n`);
          if (st.dsh_home) OUT(`  ${dim("DSH_HOME")} ${dim(st.dsh_home)}\n`);
          OUT("\n");
          return;
        }
        if (sub === "selfcheck") {
          const sc = await purge.selfcheck();
          const level = typeof sc.level === "object" ? (sc.level?.id || sc.level?.name || "") : (sc.level || "");
          const summary = typeof sc.summary === "object" ? (sc.summary?.text || "") : (sc.summary || "");
          OUT(`\n  ${bold("自检")} ${sc.qualified ? green("通过") : red("未通过")}${level ? dim(" · " + level) : ""}\n`);
          if (summary) OUT(`  ${dim(String(summary).slice(0, 120))}\n`);
          for (const layer of sc.layers || []) {
            const mark = layer.ok ? green("✓") : red("×");
            const title = String(layer.title || "");
            const stat = `${layer.applied ?? 0}/${layer.total ?? 0}`;
            OUT(`    ${mark} ${dim(stat)} ${title}${layer.note ? dim(" · " + String(layer.note).slice(0, 40)) : ""}\n`);
          }
          for (const hint of sc.hints || []) {
            OUT(`    ${yellow("!")} ${dim(String(hint.title || "").slice(0, 70))}\n`);
          }
          OUT("\n");
          return;
        }
        if (sub === "apply" || sub === "revert" || sub === "restart") {
          const fn = purge[sub].bind(purge);
          OUT(dim(`  正在执行 ${sub} …\n`));
          const result = await fn();
          OUT(`  ${green("✓")} ${sub} 完成${result?.message ? dim(" · " + String(result.message).slice(0, 80)) : ""}\n`);
          if (sub !== "restart") {
            const st = await purge.status().catch(() => null);
            if (st) OUT(`  ${dim(summarizeStatus(st))}\n`);
          }
          return;
        }
        if (sub === "rules" || sub === "audit") {
          const data = sub === "rules" ? await purge.rules() : await purge.audit();
          const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
          const head = String(text).split("\n").slice(0, 40).join("\n");
          OUT("\n" + head.split("\n").map((l) => "  " + dim(clipTo(l, (process.stdout.columns || 80) - 4))).join("\n") + "\n\n");
          return;
        }
        OUT(`  ${red("×")} 未知子命令 ${sub}，可用：status|apply|revert|selfcheck|restart|rules|audit\n`);
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/team" || line.startsWith("/team ")) {
      const arg = line.slice(5).trim().toLowerCase();
      if (arg !== "on" && arg !== "off") {
        OUT(`\n  团队智能体协作：${teamEnabled ? green("已开启") : dim("关闭")}\n`);
        OUT(dim("  /team on   开启：主智能体可把子任务分派给并行成员\n"));
        OUT(dim("  /team off  关闭\n\n"));
        return;
      }
      try {
        const id = await ensureSession();
        if (!observer) subscribe(id);
        // 网关按 descriptor 校验：字段必须平铺成 {agentId, enabled}，多包一层 args 会报
        // "args fields do not match the descriptor: missing agentId, enabled"
        await client.call("agentTeams/setEnabled", { agentId: id, enabled: arg === "on" });
        teamEnabled = arg === "on";
        syncStatus();
        OUT(`  ${teamEnabled ? magenta("◈") : dim("◇")} 团队协作模式已${teamEnabled ? "开启" : "关闭"}\n`);
      } catch (error) {
        OUT(`  ${red("×")} ${red(error.message)}\n`);
      }
      return;
    }
    if (line === "/stop") {
      if (sessionId) await client.cancel(sessionId).catch(() => {});
      OUT(dim("  已请求中断\n"));
      return;
    }
    if (line.startsWith("/")) {
      const head = line.split(/\s+/)[0];
      let looksLikePath = false;
      try { looksLikePath = fs.existsSync(head); } catch { looksLikePath = false; }
      // 拖进来的绝对路径也以 / 开头，别当命令拦下来
      if (!looksLikePath && !/\s/.test(line.trim())) {
        OUT(`  ${red("×")} 未知命令 ${blue(head)}，输入 /help 查看可用命令\n`);
        return;
      }
    }
    // 输入里带上了真实文件路径（拖拽/粘贴进来的），提示一下命中了哪些
    const attached = normalizeDropped(line).filter((value) => value.includes("/") || /\.[a-z0-9]{1,5}$/i.test(value));
    if (attached.length > 0) {
      OUT(dim(`  ⇥ 附件 ${attached.length}：${attached.map((v) => v.split("/").pop()).join(", ")}\n`));
    }

    busy = true;
    turnStarted = Date.now();
    thinkStarted = 0;
    thinkingChars = 0;
    queued = 0;
    streamChars = 0;
    textLines = 0;
    OUT("\n");
    editor.setStatus(syncStatus());
    startAnim("Thinking", 0);

    try {
      const id = await ensureSession();
      if (!observer) subscribe(id);
      const finished = new Promise((resolve) => { turnDone = resolve; });
      await client.prompt(id, line);
      await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 180000))]);
    } catch (error) {
      clearSpinnerLine();
      OUT(`\n  ${red("×")} ${red(error.message)}\n`);
    } finally {
      stopAnim();
      busy = false;
      queued = 0;
      syncStatus();
      editor.flushTail();
      OUT("\n");
      editor.refresh();
    }
  }
}

main();
