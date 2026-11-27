// 把 doctor.checks.json 摊平成 TSV，交给 shell 逐条执行
import fs from "node:fs";

const file = process.argv[2];
const list = JSON.parse(fs.readFileSync(file, "utf8")).checks || [];
for (const c of list) {
  const target = c.url || c.path || c.cmd || c.glob || c.package || "";
  process.stdout.write([c.id, c.type, c.label, target, c.soft ? "soft" : ""].join("\t") + "\n");
}
