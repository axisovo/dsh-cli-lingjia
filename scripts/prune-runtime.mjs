// prune-runtime.mjs — 按依赖闭包裁剪 dsh 运行时
//
// 目标：只留下「能跑 CLI + 能请求模型 + 能跑破甲」所需的包。
// 做法：从种子包出发，读每个 package.json 的 dependencies 做广度优先，
//       只保留可达的包；其余（网页端、IDE、实验特性）全部删掉。
//
// 用法：node scripts/prune-runtime.mjs <runtimeDir> [--dry]
import fs from "node:fs";
import path from "node:path";

const root = process.argv[2];
const dry = process.argv.includes("--dry");
if (!root || !fs.existsSync(root)) {
  console.error("用法: node prune-runtime.mjs <runtimeDir> [--dry]");
  process.exit(2);
}
const modules = path.join(root, "dsh", "node_modules");
const profileModules = path.join(root, "dsh-home", "profiles", "cli", "node_modules");

const readJson = (p) => {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
};

/** 列出 node_modules 下的包目录（含 @scope/name） */
function listPackages(dir) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith("@")) {
      let inner = [];
      try { inner = fs.readdirSync(path.join(dir, e.name), { withFileTypes: true }); } catch { continue; }
      for (const i of inner) {
        if (i.isDirectory()) out.push(`${e.name}/${i.name}`);
      }
    } else {
      out.push(e.name);
    }
  }
  return out;
}

const all = new Set(listPackages(modules));
const profilePkgs = new Set(listPackages(profileModules));

// 种子：CLI 本体 + 所有模型 provider + 破甲插件
const seeds = new Set();
for (const name of all) {
  if (name === "@deepseek-ai/dsh") seeds.add(name);
  if (/@deepseek-ai\/dsh-llm-/.test(name)) seeds.add(name);
  if (/@deepseek-ai\/dsh-agent-loop/.test(name)) seeds.add(name);
  if (/@deepseek-ai\/dsh-bash|@deepseek-ai\/dsh-tools/.test(name)) seeds.add(name);
}
const keep = new Set();

function resolveDep(from, dep) {
  // 兄弟依赖 / 作用域内的依赖
  if (all.has(dep)) return dep;
  if (dep.startsWith("@deepseek-ai/")) {
    const short = dep.slice("@deepseek-ai/".length);
    if (all.has(`@deepseek-ai/${short}`)) return `@deepseek-ai/${short}`;
  }
  return null;
}

const queue = [...seeds];
while (queue.length > 0) {
  const name = queue.shift();
  if (keep.has(name)) continue;
  keep.add(name);
  const pkg = readJson(path.join(modules, name, "package.json"));
  if (!pkg) continue;
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(pkg[field] || {})) {
      const hit = resolveDep(name, dep);
      if (hit && !keep.has(hit)) queue.push(hit);
    }
  }
}

// profile 里的插件整体保留（破甲就在这）
for (const name of profilePkgs) keep.add(`profile:${name}`);

const drop = [...all].filter((n) => !keep.has(n));
let bytes = 0;
const du = (p) => {
  let total = 0;
  let list = [];
  try { list = fs.readdirSync(p, { withFileTypes: true }); } catch { return 0; }
  for (const e of list) {
    const full = path.join(p, e.name);
    try {
      if (e.isDirectory()) total += du(full);
      else total += fs.statSync(full).size;
    } catch { /* 忽略 */ }
  }
  return total;
};

for (const name of drop) {
  const target = path.join(modules, name);
  const size = du(target);
  bytes += size;
  if (!dry) { try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

console.log(`保留 ${keep.size} 个包，删除 ${drop.length} 个（${(bytes / 1024 / 1024).toFixed(0)} MB）`);
console.log(`破甲插件（profile）: ${[...profilePkgs].join(", ")}`);
if (dry) console.log("（dry run，未实际删除）");
