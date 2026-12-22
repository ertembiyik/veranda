import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";

const LIMIT_MS = 45_000;

interface Job<T> {
  system: string;
  input: unknown;
  schema: z.ZodType<T>;
}

/** Codex keeps some tool names in view whatever is turned off, so its access is cut feature by feature. */
const CODEX_OFF = [
  "shell_tool",
  "unified_exec",
  "code_mode_host",
  "apps",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "plugins",
  "hooks",
  "image_generation",
  "multi_agent",
  "memories",
  "view_image",
];
/** What a Codex run may consist of. Anything else is a tool call, and that run's answer is thrown away. */
const CODEX_ITEMS = new Set(["agent_message", "reasoning", "error"]);

const Event = z.looseObject({
  item: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
});

/** Claude Code refuses a schema that names its dialect. */
const shape = (schema: z.ZodType): unknown => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema);
  return rest;
};

const run = async (command: string, args: string[], stdin: string, cwd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    // SAFETY: the child is an agent of its own: with this plugin's hooks on, it would check the room and start another.
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ROOMS_HOOK: "0" },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: LIMIT_MS,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    // WORKAROUND: a command that exits without reading its input closes the pipe; its exit code says what happened.
    child.stdin.on("error", () => undefined).end(stdin);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} ended with ${code}`))));
  });

const claude = async (job: Job<unknown>, cwd: string): Promise<unknown> => {
  const args = [
    "-p",
    "--safe-mode",
    "--restricted",
    "--no-chrome",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--model",
    "haiku",
    "--output-format",
    "json",
    "--system-prompt",
    job.system,
    "--json-schema",
    JSON.stringify(shape(job.schema)),
  ];
  const out = await run("claude", args, JSON.stringify(job.input), cwd);
  return z.looseObject({ structured_output: z.unknown() }).parse(JSON.parse(out)).structured_output;
};

const codex = async (job: Job<unknown>, cwd: string): Promise<unknown> => {
  const schema = join(cwd, "schema.json");
  writeFileSync(schema, JSON.stringify(shape(job.schema)));
  const args = [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    ...CODEX_OFF.flatMap((feature) => ["--disable", feature]),
    "-c",
    'web_search="disabled"',
    "-c",
    'model_reasoning_effort="low"',
    "--output-schema",
    schema,
    "--json",
    "-",
  ];
  const out = await run("codex", args, `${job.system}\n\nCall no tools.\n\n${JSON.stringify(job.input)}`, cwd);
  const items = out
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => Event.parse(JSON.parse(line)).item ?? []);
  if (items.some((item) => !CODEX_ITEMS.has(item.type))) throw new Error("codex called a tool");
  return JSON.parse(items.findLast((item) => item.type === "agent_message")?.text ?? "");
};

/** Any other program: it gets the job as JSON on stdin and prints the answer as JSON. */
const program =
  (command: string) =>
  async (job: Job<unknown>, cwd: string): Promise<unknown> => {
    const { system, input, schema } = job;
    return JSON.parse(await run(command, [], JSON.stringify({ system, input, schema: shape(schema) }), cwd));
  };

const installed = (command: string): boolean =>
  (process.env["PATH"] ?? "").split(delimiter).some((folder) => {
    try {
      accessSync(join(folder, command), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** Who runs the guard: the agent this was called from, or whichever is installed. */
export const detected = (): string | undefined => {
  const order = process.env["CODEX_THREAD_ID"] ? ["codex", "claude"] : ["claude", "codex"];
  return order.find(installed);
};

export const isRunner = (value: string): boolean => value === "claude" || value === "codex" || isAbsolute(value);

/** One question to a model that has no tools, no files, no settings and no memory, only the text it is given. */
export const consult = async <T>(runner: string, job: Job<T>): Promise<T> => {
  const cwd = mkdtempSync(join(tmpdir(), "veranda-"));
  const start = runner === "claude" ? claude : runner === "codex" ? codex : program(runner);
  try {
    return job.schema.parse(await start(job, cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};
