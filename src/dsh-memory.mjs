// dsh-memory — 继承本机 dsh 的记忆与配置
//
// 设备上的 dsh 把「记忆」分散在 dsh-home 的几处：
//   sessions/<cwd-slug>/session-<uuid>/   历史会话（服务端持有，客户端只续接）
//   prompt-inject.md                      注入到 system prompt 的规则
//   rules/*.md                            purge 插件的规则文件
//   AGENTS.md                             项目级约定
//   skills/                               技能
// 客户端不复制这些数据，只做两件事：**发现**与**续接**。
// 真正的加载在服务端，所以 CLI 与网页端看到的是同一份记忆。
import fs from "node:fs";
import path from "node:path";

/** 服务端把 cwd 编码成目录名：/a/b → --a-b- */
export function cwdSlug(cwd) {
  return `${String(cwd).replace(/\//g, "-")}-`;
}

export function sessionsRoot(home) {
  return path.join(home, "sessions");
}

/** 目录名的"芯"：去掉首尾的连字符，用于和 cwd 比对（服务端编码规则有细微差异）。 */
function slugCore(name) {
  return String(name).replace(/^-+|-+$/g, "");
}

/** 把 cwd 转成可比较的芯：去掉首尾斜杠后把 / 换成 -。 */
function cwdCore(cwd) {
  return String(cwd).replace(/^\/+|\/+$/g, "").replace(/\//g, "-");
}

/** 找出所有与 cwd 对应的会话目录（可能因服务端编码差异存在多个）。 */
export function cwdDirs(home, cwd) {
  const root = sessionsRoot(home);
  const want = cwdCore(cwd);
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => slugCore(name) === want)
    .map((name) => path.join(root, name));
}

/** 列出某个 cwd 下的历史会话，新的在前。 */
export function listSessions(home, cwd) {
  const dirs = cwdDirs(home, cwd);
  const dir = dirs[0] || path.join(sessionsRoot(home), cwdSlug(cwd));
  const sessions = [];
  for (const d of dirs.length > 0 ? dirs : [dir]) {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    sessions.push(...entries
      .filter((e) => e.isDirectory() && e.name.startsWith("session-"))
      .map((e) => {
        const full = path.join(d, e.name);
      let mtime = 0;
      let size = 0;
      try {
        const stat = fs.statSync(full);
        mtime = stat.mtimeMs;
        for (const f of fs.readdirSync(full)) {
          try { size += fs.statSync(path.join(full, f)).size; } catch { /* 忽略 */ }
        }
      } catch { /* 忽略 */ }
        return { id: e.name, name: e.name, short: e.name.replace(/^session-/, ""), path: full, mtime, size };
      }));
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  return { dir, slug: cwdSlug(cwd), sessions };
}

/** 全机的会话统计（用于 /memory 概览）。 */
export function allSessions(home) {
  const root = sessionsRoot(home);
  let slugs = [];
  try { slugs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return []; }
  return slugs.map((e) => {
    let count = 0;
    let newest = 0;
    try {
      for (const name of fs.readdirSync(path.join(root, e.name))) {
        if (!name.startsWith("session-")) continue;
        count += 1;
        try { newest = Math.max(newest, fs.statSync(path.join(root, e.name, name)).mtimeMs); } catch { /* 忽略 */ }
      }
    } catch { /* 忽略 */ }
    return { slug: e.name, count, newest };
  }).filter((x) => x.count > 0).sort((a, b) => b.newest - a.newest);
}

/** 记忆清单：哪些文件存在、多大。 */
export function inventory(home) {
  const items = [
    { key: "prompt-inject.md", label: "提示词注入", path: path.join(home, "prompt-inject.md") },
    { key: "AGENTS.md", label: "项目约定", path: path.join(home, "AGENTS.md") },
    { key: "rules", label: "规则目录", path: path.join(home, "rules"), dir: true },
    { key: "skills", label: "技能目录", path: path.join(home, "skills"), dir: true },
    ...purgeDirs(home),
  ];
  return items.map((item) => {
    let exists = false;
    let size = 0;
    let count = 0;
    try {
      const stat = fs.statSync(item.path);
      exists = true;
      if (item.dir) {
        const list = fs.readdirSync(item.path);
        count = list.length;
        for (const f of list) {
          try { size += fs.statSync(path.join(item.path, f)).size; } catch { /* 忽略 */ }
        }
      } else {
        size = stat.size;
      }
    } catch { /* 不存在 */ }
    return { ...item, exists, size, count };
  });
}

/** 读一小段内容（给 /memory show 用）。 */
export function peek(file, maxLines = 20) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n").slice(0, maxLines);
    return { lines, total: text.split("\n").length };
  } catch {
    return null;
  }
}

export function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${n}B`;
}

export function formatAge(ms) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/** 破甲相关目录（dsh-purge-lingjia / dsh-purge-community …），全部只读统计。 */
export function purgeDirs(home) {
  let names = [];
  try {
    names = fs.readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("dsh-purge"))
      .map((e) => e.name);
  } catch { return []; }
  return names.map((name) => ({ key: name, label: `破甲数据 · ${name}`, path: path.join(home, name), dir: true }));
}

/** 只读：返回 { exists, files, bytes } 供 /memory 展示，绝不修改。 */
export function readOnlySize(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d, depth) => {
    if (depth > 3) return;
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(full, depth + 1);
        else { files += 1; bytes += fs.statSync(full).size; }
      } catch { /* 忽略 */ }
    }
  };
  walk(dir, 0);
  return { exists: fs.existsSync(dir), files, bytes };
}
