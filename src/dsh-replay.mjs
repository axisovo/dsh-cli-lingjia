// dsh-replay — 离开窗口期间的输出补全
//
// 任务本身一直跑在服务端（daemon 里），离开窗口不影响执行。
// 客户端要解决的是「回来时把断线期间的输出补齐，不要只剩最后一轮」。
//
// 做法：
//   1. 每次渲染事件后记下 seq（$DSH_HOME/dsh-cli-lingjia/cursor）
//   2. 重连时 follow 的 snapshot 只给最近 N 条（hasMore=true 表示还有更早的）
//   3. 用 session/page 以 before 为游标往回翻，直到覆盖上次记下的 seq
//   4. 按 seq 正序回放，再切回实时流
//
// 上限：最多翻 3 页 / 1500 条，避免一次重连把终端刷爆。
import fs from "node:fs";
import path from "node:path";

const MAX_PAGES = 3;
const PAGE_LIMIT = 500;

export function cursorFile(stateDir) {
  return path.join(stateDir, "cursor");
}

export function readCursor(stateDir, sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(cursorFile(stateDir), "utf8"));
    const entry = raw[sessionId];
    return typeof entry === "number" ? entry : 0;
  } catch { return 0; }
}

export function writeCursor(stateDir, sessionId, seq) {
  try {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(cursorFile(stateDir), "utf8")); } catch { /* 新建 */ }
    raw[sessionId] = seq;
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(cursorFile(stateDir), JSON.stringify(raw));
  } catch { /* 写不了就算了，不影响主流程 */ }
}

/** 事件 → seq（兼容两种包装：{event:{seq}} 与裸事件）。 */
export function eventSeq(record) {
  const event = record?.event ?? record;
  return typeof event?.seq === "number" ? event.seq : null;
}

/**
 * 往回翻，取 (fromSeq, untilSeq) 之间的事件。
 * 返回按 seq 升序的 wire event 数组。
 */
export async function fetchOlder(client, sessionId, untilSeq, fromSeq, { maxPages = MAX_PAGES } = {}) {
  const collected = [];
  let before = untilSeq;
  for (let page = 0; page < maxPages; page += 1) {
    let value;
    try {
      value = await client.call("session/page", {
        request: {
          address: { kind: "session", sessionId },
          before,
          limit: PAGE_LIMIT,
        },
      });
    } catch { break; }
    const records = value?.records || value?.items || [];
    if (records.length === 0) break;
    const events = records.map((r) => r?.event ?? r).filter(Boolean);
    const first = eventSeq(events[0]);
    collected.unshift(...events);
    if (first === null || first <= fromSeq + 1) break;
    before = first;
  }
  return collected.filter((e) => (eventSeq(e) ?? 0) > fromSeq);
}
