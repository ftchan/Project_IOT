import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const localPython = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
const python = process.env.IOT_PYTHON || fileURLToPath(new URL(`../${localPython}`, import.meta.url));

const result = spawnSync(python, ["-m", "scripts.scene_workspace", "commit", ...process.argv.slice(2)],
  { cwd: root, stdio: "inherit" });
if (result.error) console.error("无法启动项目 Python。请创建项目 .venv，或设置 IOT_PYTHON。", result.error.message);
process.exitCode = result.status ?? 1;
