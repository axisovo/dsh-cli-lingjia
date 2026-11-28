// dsh-print — 一次性模式（对齐 claude -p）
//
//   dsh -p "把 README 里的错别字改掉"      → 只打印最终回答，然后退出
//   dsh -p --json "..."                  → 输出 {ok,text,sessionId,turns}
//   dsh -p --continue "接着上一轮"         → 续接本目录最近会话
//
// 不加载 TUI、不注册按键，纯请求/响应：适合脚本与 cron。
import { RemoteClient } from "./dsh-remote.mjs";
import { listSessions } from "./dsh-memory.mjs";
import fs from "node:fs";
import path from "node:path";

const HOME = process.env.DSH_HOME
  || process.env.DSH_DIR
  || path.join(process.env.HOME || process.cwd(), ".dsh");
const PORT = Number(process.env.DSH_PORT || 3081);
const STATE_DIR = process.env.DSH_CLI_HOME || path.join(HOME, "dsh-cli");

function contentText(content) {
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text).join("");
}

export async function runPrint({ prompt, json = false, resume = false, timeoutMs = 600000 }) {
  const client = await new RemoteClient({ home: HOME, port: PORT }).connect();

  let sessionId = "";
  if (resume) {
    const { sessions } = listSessions(HOME, process.cwd());
    if (sessions.length > 0) {
      // 只续接服务端认得的会话
      try {
        const list = await client.call("session/list", { _request: {} });
        const valid = new Set((list?.items || []).filter((i) => !i.blank).map((i) => i.sessionId));
        const alive = sessions.find((s) => valid.has(s.id));
        if (alive) sessionId = alive.id;
      } catch { /* 忽略 */ }
    }
  }
  if (!sessionId) sessionId = await client.createSession({ cwd: process.cwd() });

  let answer = "";
  let turns = 0;
  let failure = "";

  await new Promise((resolve) => {
    const timer = setTimeout(() => { failure = failure || "超时"; resolve(); }, timeoutMs);
    const stream = client.stream("session/follow", {
      request: { address: { kind: "session", sessionId }, activate: true, assistantStream: true },
    }, {
      onItem: async (item) => {
        if (item?.type !== "event") return;
        const event = item.event;
        if (event?.type === "assistant/message") {
          const text = contentText(event.data?.message?.content);
          if (text) answer += (answer ? "\n" : "") + text;
        }
        if (event?.type === "turn/end") {
          turns += 1;
          const reason = event.data?.reason;
          const kind = typeof reason === "string" ? reason : (reason?.kind || reason?.type || "");
          if (kind && kind !== "completed" && kind !== "done") failure = String(kind);
          clearTimeout(timer);
          stream.close();
          resolve();
        }
      },
      onError: (error) => { failure = failure || error.message; clearTimeout(timer); resolve(); },
    });

    client.prompt(sessionId, prompt, "queue").catch((error) => {
      failure = error.message;
      clearTimeout(timer);
      stream.close();
      resolve();
    });
  });

  client.close();

  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: !failure, text: answer, sessionId, turns, error: failure || undefined })}\n`);
  } else if (failure) {
    process.stderr.write(`失败：${failure}\n`);
  } else {
    process.stdout.write(`${answer}\n`);
  }
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(path.join(STATE_DIR, "live-session"), sessionId); } catch { /* 忽略 */ }

  return failure ? 1 : 0;
}
