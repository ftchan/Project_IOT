// Optional on the second computer. No dependencies beyond Node.js.
import { Agent, createServer, request } from "node:http";
import { isIPv4 } from "node:net";

const [ip, port = "8000"] = (process.argv[2] ?? "").split(":");
if (!isIPv4(ip) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ||
    !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  console.error("请输入主屏内网 IPv4 和端口，例如 node companion.mjs 192.168.1.20:8000");
  process.exit(1);
}

const agent = new Agent({ keepAlive: true });
const local = "127.0.0.1:18873";
const host = ip + ":" + port;

function forward(req, client, head) {
  const upgrade = head !== undefined;
  const path = req.url.split("?")[0];
  if (req.headers.host !== local || (req.headers.origin && req.headers.origin !== "http://" + local) ||
      (req.headers["sec-fetch-site"] && !["none", "same-origin"].includes(req.headers["sec-fetch-site"])) ||
      !path.startsWith("/") || path.startsWith("//") ||
      (upgrade && !["/ws/v1/speech", "/ws/v1/assistant-link"].includes(path))) {
    client.destroy();
    return;
  }
  const headers = { host };
  for (const name of ["content-type", "content-length", "accept", "accept-encoding", "if-none-match",
    "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  const cookie = req.headers.cookie?.split(/;\s*/).find(value => /^iot_companion=[a-f0-9]{64}$/.test(value));
  if (cookie) headers.cookie = cookie;
  if (req.headers.origin) headers.origin = "http://" + host;
  if (upgrade) Object.assign(headers, { connection: "Upgrade", upgrade: "websocket" });
  const upstream = request({ agent, hostname: ip, port, path: req.url, method: req.method, headers });
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("response", response => {
    if (upgrade) { response.destroy(); client.destroy(); return; }
    const result = { ...response.headers };
    delete result["set-cookie"];
    client.writeHead(response.statusCode, result);
    response.pipe(client);
  });
  upstream.on("upgrade", (response, socket, extra) => {
    const fields = Object.entries(response.headers).map(([key, value]) => key + ": " + value);
    client.write(["HTTP/1.1 101 Switching Protocols", ...fields, "", ""].join("\r\n"));
    if (extra.length) client.write(extra);
    if (head.length) socket.write(head);
    socket.on("error", () => client.destroy());
    client.on("error", () => socket.destroy());
    client.on("close", () => socket.destroy());
    socket.on("close", () => client.destroy());
    socket.pipe(client).pipe(socket);
  });
  if (upgrade) upstream.end();
  else req.pipe(upstream);
}

const server = createServer(forward);
server.on("upgrade", forward);
server.listen(18873, "127.0.0.1", () => console.log("请打开 http://" + local + "/#xiaozhi?lan ，按 Ctrl+C 退出。"));
