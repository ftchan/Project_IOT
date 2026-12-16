import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
function git(...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) throw new Error("找不到 Git，请安装 Git for Windows 并重新打开终端。");
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function proxyEnvironment(remote, url) {
  const env = process.env;
  if (!/^https?:\/\//i.test(url)) return env;
  const key = /^https:/i.test(url) ? "HTTPS_PROXY" : "HTTP_PROXY";
  // An explicitly empty Git proxy also overrides system settings.
  if (git("config", "--get", `remote.${remote}.proxy`) !== undefined ||
      git("config", "--get-urlmatch", "http.proxy", url) !== undefined ||
      env[key] || env[key.toLowerCase()] || env.ALL_PROXY || env.all_proxy) {
    console.log("使用 Git 或环境变量中的代理设置。");
    return env;
  }
  if (process.platform !== "win32") return env;

  // Let Windows resolve per-protocol settings, bypass rules and PAC for this host.
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $uri = [Uri]$env:IOT_GIT_ORIGIN
    $proxy = [Net.WebRequest]::GetSystemWebProxy()
    if (!$proxy.IsBypassed($uri)) { $proxy.GetProxy($uri).AbsoluteUri }
  `], { encoding: "utf8", timeout: 15000, env: { ...env, IOT_GIT_ORIGIN: new URL(url).origin } });
  if (result.status !== 0) throw new Error(`读取 Windows 代理失败，请检查系统设置或设置 ${key} 后重试。`);
  const proxy = result.stdout.trim();
  if (!proxy) return env;
  console.log("本次更新使用 Windows 系统代理。");
  return { ...env, [key]: proxy };
}

try {
  const branch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch) throw new Error("请在 Git 工作区中切换到需要更新的分支。");
  const remote = git("config", "--get", `branch.${branch}.remote`);
  if (!remote || !git("config", "--get", `branch.${branch}.merge`)) {
    throw new Error("当前分支未设置上游，请先配置要跟踪的远端分支。");
  }
  const url = git("remote", "get-url", remote);
  if (!url) throw new Error("无法读取上游远端地址。");
  console.log(`正在更新 ${branch}（仅允许快进）…`);
  const pull = spawnSync("git", ["pull", "--ff-only", "--no-rebase", "--no-autostash"], {
    cwd, stdio: "inherit", env: proxyEnvironment(remote, url),
  });
  process.exitCode = pull.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
