// dsh-purge — dsh-purge-lingjia（破甲）插件的最小 HTTP 客户端
//
// 插件在宿主上注册了一组 `/dsh-purge/*` 端点，cli 复用同一个会话 cookie 调用即可，
// 不需要知道插件内部实现。
//
// 端点（实测）：
//   GET  /dsh-purge/status      补丁进度、注入状态、shim、备份
//   GET  /dsh-purge/selfcheck   自检：层、级别、建议
//   GET  /dsh-purge/audit       审计日志
//   GET  /dsh-purge/rules       规则 / prompt 注入内容
//   POST /dsh-purge/apply       应用补丁
//   POST /dsh-purge/revert      回滚到备份
//   POST /dsh-purge/restart     重启宿主
import http from "node:http";

export class PurgeClient {
  constructor({ port = 3081, cookie = "" } = {}) {
    this.port = port;
    this.cookie = cookie;
  }

  request(pathname, { method = "GET", body = null, timeoutMs = 20000 } = {}) {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.port,
          path: pathname,
          method,
          headers: {
            host: `127.0.0.1:${this.port}`,
            ...(this.cookie ? { cookie: this.cookie } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => {
            let json = null;
            try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 就带原文 */ }
            resolve({ status: res.statusCode, json, text });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`${pathname} 超时`)));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async status() {
    const res = await this.request("/dsh-purge/status");
    if (res.status !== 200 || !res.json) throw new Error(`status 失败：HTTP ${res.status}`);
    return res.json;
  }

  async selfcheck() {
    const res = await this.request("/dsh-purge/selfcheck");
    if (res.status !== 200 || !res.json) throw new Error(`selfcheck 失败：HTTP ${res.status}`);
    return res.json;
  }

  async post(pathname, body = {}) {
    const res = await this.request(pathname, { method: "POST", body });
    if (res.status !== 200) throw new Error(`${pathname} 失败：HTTP ${res.status} ${res.text.slice(0, 120)}`);
    return res.json ?? { ok: true };
  }

  apply() { return this.post("/dsh-purge/apply", { reason: "cli: /purge apply" }); }
  revert() { return this.post("/dsh-purge/revert", { reason: "cli: /purge revert" }); }
  restart() { return this.post("/dsh-purge/restart", { reason: "cli: /purge restart" }); }

  async rules() {
    const res = await this.request("/dsh-purge/rules");
    if (res.status !== 200) throw new Error(`rules 失败：HTTP ${res.status}`);
    return res.json ?? res.text;
  }

  async audit() {
    const res = await this.request("/dsh-purge/audit");
    if (res.status !== 200) throw new Error(`audit 失败：HTTP ${res.status}`);
    return res.json ?? res.text;
  }
}

/** 把 status 响应压成一行摘要，给状态栏和 /purge 用。 */
export function summarizeStatus(status) {
  if (!status) return "未取到状态";
  const applied = status.patches_applied ?? 0;
  const total = status.patches_total ?? 0;
  const pending = status.patches_pending ?? 0;
  const skipped = status.patches_skipped ?? 0;
  const shim = status.shim_bin && status.shim_bin !== "missing" ? "shim ✓" : "shim ✗";
  const inject = status.override_status ? `注入 ${status.override_status}` : "注入 ?";
  return `${applied}/${total} 补丁 · 待 ${pending} · 跳过 ${skipped} · ${shim} · ${inject}`;
}
