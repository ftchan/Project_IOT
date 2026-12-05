import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const production = process.argv.includes("--production");
const preview = process.argv.includes("--preview");
const devHost = process.env.IOT_DEV_HOST || (preview ? "0.0.0.0" : "127.0.0.1");
const devPort = process.env.IOT_DEV_PORT || (preview ? "18872" : "5173");
const devBackendPort = process.env.IOT_DEV_BACKEND_PORT || (preview ? "18871" : "8001");
const localPython = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
const pythonPath = process.env.IOT_PYTHON || fileURLToPath(new URL(`../${localPython}`, import.meta.url));

if (!process.env.IOT_PYTHON && !existsSync(pythonPath)) {
  console.error("请先创建 .venv 并安装 requirements.txt，具体步骤见 README.md。");
  process.exit(1);
}
if (production && !existsSync(new URL("../dist/index.html", import.meta.url))) {
  console.error("请先运行 npm run build。");
  process.exit(1);
}

const children = [];
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
}

function run(command, args, env = process.env) {
  const child = spawn(command, args, { cwd: root, stdio: "inherit", env });
  children.push(child);
  child.once("error", (error) => {
    console.error(error.message);
    stop(1);
  });
  child.once("exit", (code) => stop(code ?? 1));
}

process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

run(pythonPath, [
  "-m", "uvicorn", "server.app:app", "--host",
  production ? process.env.IOT_HOST || "127.0.0.1" : "127.0.0.1",
  "--port", production ? process.env.IOT_PORT || "8000" : devBackendPort,
  ...(!production ? ["--reload", "--reload-dir", "server", "--reload-dir", "shared", "--reload-include", "*.json"] : []),
]);
if (!production) {
  const vite = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
  run(process.execPath, [vite, "--host", devHost, "--port", devPort], { ...process.env, IOT_DEV_BACKEND_PORT: devBackendPort });
}
