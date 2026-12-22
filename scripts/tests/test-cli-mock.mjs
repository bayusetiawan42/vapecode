import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const requests = [];
let turn = 0;

function sse(res, chunks) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const server = createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(parts).toString("utf8");
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    requests.push({ url: req.url, headers: req.headers, body });
    turn += 1;

    if (req.url?.includes("/chat/completions")) {
      if (turn === 1) {
        sse(res, [
          {
            id: "chatcmpl-mock-1",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_mock_1",
                      type: "function",
                      function: {
                        name: "Bash",
                        arguments: '{"command":"echo hello-from-tool","description":"Mock tool call"}',
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-mock-1",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 },
          },
        ]);
        return;
      }
      const toolMessage = [...(body.messages ?? [])].reverse().find((m) => m.role === "tool");
      const toolText = typeof toolMessage?.content === "string" ? toolMessage.content : "";
      const text = `Tool finished: ${toolText.trim()}`;
      sse(res, [
        {
          id: `chatcmpl-mock-${turn}`,
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
        },
        {
          id: `chatcmpl-mock-${turn}`,
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 },
        },
      ]);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `unexpected path ${req.url}` } }));
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const env = {
  ...process.env,
  OPENCODE_BASE_URL: `http://127.0.0.1:${port}/inference`,
  OPENCODE_API_KEY: "mock-key",
  OPENCODE_MODEL: "opencode/deepseek-v4.1-flash-free",
  CI: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  VAPECODE_OPENHOP_DISABLE: "1",
  VAPECODE_MODELS_PATH: resolve(root, "scripts", "fixtures", "models-catalog.json"),
};
delete env.VAPECODE_MODELS_OFFLINE;
delete env.VAPECODE_SKIP_MODELS_SYNC;
delete env.VAPECODE_MODELS_URL;

const args = [
  "--preload",
  "./scripts/dev/bun-preload.mjs",
  "--feature=TRANSCRIPT_CLASSIFIER",
  "src/entrypoints/cli.tsx",
  "-p",
  "Use the Bash tool to run echo hello-from-tool, then tell me the result.",
  "--model",
  "opencode/deepseek-v4.1-flash-free",
  "--dangerously-skip-permissions",
  "--output-format",
  "json",
  "--max-turns",
  "4",
];

const child = spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let stdout = "";
let stderr = "";
child.stdout.on("data", (d) => (stdout += d));
child.stderr.on("data", (d) => (stderr += d));
const timeout = setTimeout(() => {
  child.kill();
  console.error("TIMEOUT");
}, 90000);

await new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
clearTimeout(timeout);
server.close();

console.log("requests:", requests.length);
for (const r of requests) {
  console.log("  path", r.url, "model", r.body?.model, "stream", r.body?.stream, "auth", r.headers.authorization ? "bearer" : r.headers["x-api-key"] ? "x-api-key" : "none");
}
console.log("stdout:", stdout.slice(0, 3000));
console.log("stderr:", stderr.slice(0, 2000));
const ok = requests.length >= 2 && stdout.includes("hello-from-tool");
console.log(ok ? "E2E PASS" : "E2E FAIL");
process.exit(ok ? 0 : 1);
