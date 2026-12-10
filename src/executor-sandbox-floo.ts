import { mkdir } from "node:fs/promises";
import { join, matchesGlob, posix, resolve } from "node:path";
import {
  createBashToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  truncateHead,
  type ToolDefinition
} from "@earendil-works/pi-coding-agent";
import type { ExecutorSandbox } from "./executor-sandbox.js";

// A Floo sandbox backend modeled on executor-sandbox-docker.ts: the Executor's
// Pi tools run inside an isolated remote sandbox instead of a local Docker
// container, so pentest execution needs no Docker daemon on the host.
//
// The wire protocol mirrors Floo's own Python SDK (floo-sandbox on PyPI,
// verified by reading its source): one HTTPS POST per call to
// `<api>/v1/sandbox/<call>` with `Authorization: Bearer <key>` and the
// `Floo-Sandbox-Wire: 1` header. A message body is one line of JSON (the
// call's arguments) followed by the raw bytes the call carries (a file's
// content or a command's output); answers come back in the same shape.
// Command output travels as chunks: the answer's `chunks` field lists
// [fd, size] pairs that slice the answer's bytes in order.

export const FLOO_SANDBOX_WORKDIR = "/workspace";
export const FLOO_SANDBOX_TMPDIR = "/tmp";
export const FLOO_SANDBOX_WIRE_VERSION = "1";
export const FLOO_DEFAULT_API_URL = "https://api.getfloo.com";
const MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;
const OUTPUT_WAIT_SECONDS = 20;

// The SDK's default image (Image.debian_slim in floo-sandbox), plus the shell
// tools the Pi tool definitions shell out to inside the sandbox.
export const FLOO_DEFAULT_IMAGE_DOCKERFILE = [
  "FROM python:3.12-slim-trixie",
  "RUN apt-get update",
  "RUN apt-get install -y gcc gfortran build-essential bash grep findutils coreutils curl ca-certificates git jq",
  "RUN pip install --upgrade pip wheel uv",
  "RUN echo 'debconf debconf/frontend select Noninteractive' | debconf-set-selections",
  ""
].join("\n");

export type FlooWireFields = Record<string, unknown>;

export type FlooWireAnswer = { fields: FlooWireFields; data: Buffer };

export type FlooWireClient = {
  call: (name: string, fields?: FlooWireFields, payload?: Buffer) => Promise<FlooWireAnswer>;
};

export type FlooSandboxInput = {
  runtimeDir: string;
  runId: string;
  environment?: NodeJS.ProcessEnv;
  // Host skill roots cannot be mounted into a remote sandbox; they are
  // accepted for signature parity with the Docker backend and ignored.
  additionalReadRoots?: string[];
  client?: FlooWireClient;
  apiKey?: string;
  apiUrl?: string;
  orgId?: string;
  appName?: string;
  imageDockerfile?: string;
  timeoutSeconds?: number;
};

export type FlooSandbox = ExecutorSandbox & {
  sandboxId: string;
  appName: string;
  start: () => Promise<void>;
  quiesce: () => Promise<void>;
  dispose: () => Promise<void>;
};

export function flooApiKeyFromEnv(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  // FLOO_KEY is this repo's name for the key (matching the Floo MCP pattern);
  // FLOO_API_KEY is the name the floo-sandbox Python SDK reads, so accept both.
  return environment.FLOO_KEY?.trim() || environment.FLOO_API_KEY?.trim() || undefined;
}

export function encodeFlooWireMessage(fields: FlooWireFields, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(`${JSON.stringify(fields)}\n`, "utf8"), payload]);
}

export function decodeFlooWireAnswer(body: Buffer): FlooWireAnswer {
  const newline = body.indexOf(0x0a);
  if (newline < 0) {
    throw new Error("Floo sandbox answer made no sense: no JSON line");
  }
  let fields: unknown;
  try {
    fields = JSON.parse(body.subarray(0, newline).toString("utf8")) as unknown;
  } catch {
    throw new Error("Floo sandbox answer made no sense: invalid JSON line");
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error("Floo sandbox answer made no sense: fields are not an object");
  }
  const record = fields as FlooWireFields;
  if (record.error && typeof record.error === "object") {
    const error = record.error as { raised?: unknown; message?: unknown };
    const raised = typeof error.raised === "string" ? error.raised : "Error";
    const message = typeof error.message === "string" ? error.message : "Floo sandbox call failed";
    throw new Error(`Floo sandbox ${raised}: ${message}`);
  }
  return { fields: record, data: body.subarray(newline + 1) };
}

export function createHttpFlooWireClient(input: {
  apiKey: string;
  apiUrl?: string;
  orgId?: string;
  fetchImpl?: typeof fetch;
}): FlooWireClient {
  const base = (input.apiUrl ?? process.env.FLOO_API_URL?.trim() ?? FLOO_DEFAULT_API_URL).replace(/\/+$/, "");
  const fetchImpl = input.fetchImpl ?? fetch;
  const orgId = input.orgId ?? process.env.FLOO_ORG_ID?.trim() ?? undefined;
  return {
    call: async (name, fields = {}, payload = Buffer.alloc(0)) => {
      const response = await fetchImpl(`${base}/v1/sandbox/${name}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          "Content-Type": "application/octet-stream",
          "User-Agent": "floo-sandbox",
          "Floo-Sandbox-Wire": FLOO_SANDBOX_WIRE_VERSION,
          ...(orgId ? { "X-Floo-Org-Id": orgId } : {})
        },
        body: new Uint8Array(encodeFlooWireMessage(fields, payload))
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status !== 200) {
        throw new Error(`Floo sandbox call ${name} failed: HTTP ${response.status} ${body.toString("utf8").slice(0, 300)}`);
      }
      return decodeFlooWireAnswer(body);
    }
  };
}

export function assertFlooPath(candidatePath: string, extraReadRoots: string[] = []): string {
  const normalized = posix.resolve(FLOO_SANDBOX_WORKDIR, candidatePath);
  const allowedRoots = [FLOO_SANDBOX_WORKDIR, FLOO_SANDBOX_TMPDIR, ...extraReadRoots];
  if (allowedRoots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
    return normalized;
  }
  throw new Error(`Floo sandbox denied path outside allowed roots: ${candidatePath}`);
}

type FlooChunk = { fd: number; data: Buffer };

function decodeChunks(fields: FlooWireFields, data: Buffer): FlooChunk[] {
  const chunks: FlooChunk[] = [];
  const raw = Array.isArray(fields.chunks) ? fields.chunks : [];
  let start = 0;
  for (const chunk of raw) {
    if (!Array.isArray(chunk) || typeof chunk[0] !== "number" || typeof chunk[1] !== "number") {
      throw new Error("Floo sandbox answer made no sense: bad chunk list");
    }
    const [fd, size] = chunk as [number, number];
    chunks.push({ fd, data: data.subarray(start, start + size) });
    start += size;
  }
  if (start !== data.byteLength) {
    throw new Error("Floo sandbox answer made no sense: chunk sizes do not match payload");
  }
  return chunks;
}

export async function createFlooSandbox(input: FlooSandboxInput): Promise<FlooSandbox> {
  const apiKey = input.apiKey ?? flooApiKeyFromEnv(input.environment ?? process.env);
  const client = input.client ?? (apiKey
    ? createHttpFlooWireClient({ apiKey, apiUrl: input.apiUrl, orgId: input.orgId })
    : undefined);
  if (!client) {
    throw new Error("EXECUTOR_SANDBOX_MODE=floo requires a Floo API key: set FLOO_KEY (or FLOO_API_KEY); refusing to fall back to an unsandboxed mode");
  }
  const appName = input.appName ?? process.env.FLOO_SANDBOX_APP?.trim() ?? "luanniao-executor";
  const dockerfile = input.imageDockerfile ?? FLOO_DEFAULT_IMAGE_DOCKERFILE;
  const timeoutSeconds = input.timeoutSeconds ?? 24 * 3600;

  // Host-only root for Pi session/prompt state, exactly as the Docker
  // backend keeps hostRoot outside the container. Remote files are never
  // read from here; they go through the wire `read` call.
  const hostRoot = join(resolve(input.runtimeDir), "sandboxes", ".host", `floo-${input.runId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 48)}`);
  await mkdir(hostRoot, { recursive: true });

  // An image described by a Dockerfile is polled until built (the SDK's
  // `image` call), then the sandbox is created on a named app.
  for (;;) {
    const { fields } = await client.call("image", { dockerfile, seconds: OUTPUT_WAIT_SECONDS });
    if (fields.built === true) break;
  }
  const app = await client.call("app", { name: appName, create_if_missing: true });
  const appId = app.fields.app_id;
  if (typeof appId !== "string" || !appId) {
    throw new Error("Floo sandbox answer made no sense: app call returned no app_id");
  }
  const created = await client.call("create", { app_id: appId, timeout: timeoutSeconds, dockerfile });
  const sandboxId = created.fields.sandbox_id;
  if (typeof sandboxId !== "string" || !sandboxId) {
    throw new Error("Floo sandbox answer made no sense: create call returned no sandbox_id");
  }

  const call = (name: string, fields: FlooWireFields = {}, payload?: Buffer): Promise<FlooWireAnswer> =>
    client.call(name, { sandbox_id: sandboxId, ...fields }, payload);

  const runAndCollect = async (
    args: string[],
    options: { timeoutSeconds?: number; signal?: AbortSignal; onData?: (chunk: Buffer) => void } = {}
  ): Promise<{ exitCode: number | null; stdout: Buffer; stderr: Buffer }> => {
    const started = await call("run", {
      args,
      workdir: FLOO_SANDBOX_WORKDIR,
      env: {},
      timeout: options.timeoutSeconds ?? executorBashDefaultTimeoutSeconds()
    });
    const processId = started.fields.process_id;
    if (typeof processId !== "string" || !processId) {
      throw new Error("Floo sandbox answer made no sense: run call returned no process_id");
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const collect = (answer: FlooWireAnswer): void => {
      for (const chunk of decodeChunks(answer.fields, answer.data)) {
        options.onData?.(chunk.data);
        if (chunk.fd === 2) {
          stderrBytes += chunk.data.byteLength;
          if (stderrBytes <= MAX_EXEC_OUTPUT_BYTES) stderr.push(chunk.data);
        } else {
          stdoutBytes += chunk.data.byteLength;
          if (stdoutBytes <= MAX_EXEC_OUTPUT_BYTES) stdout.push(chunk.data);
        }
      }
    };
    collect(started);
    let taken = Array.isArray(started.fields.chunks) ? started.fields.chunks.length : 0;
    let last = started;
    while (last.fields.ended !== true) {
      if (options.signal?.aborted) {
        await call("kill", { process_id: processId }).catch(() => undefined);
        throw new Error("Operation aborted");
      }
      last = await call("output", { process_id: processId, after: taken, seconds: OUTPUT_WAIT_SECONDS });
      taken += Array.isArray(last.fields.chunks) ? last.fields.chunks.length : 0;
      collect(last);
    }
    await call("forget", { process_id: processId }).catch(() => undefined);
    const exitCode = typeof last.fields.returncode === "number"
      ? last.fields.returncode
      : typeof started.fields.returncode === "number"
        ? started.fields.returncode
        : null;
    return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  };

  const runShell = (command: string, options: Parameters<typeof runAndCollect>[1] = {}) =>
    runAndCollect(["bash", "--noprofile", "--norc", "-c", command], options);

  const requireSuccess = async (command: string, errorMessage: string) => {
    const result = await runShell(command);
    if (result.exitCode !== 0) {
      throw new Error(`${errorMessage}: ${result.stderr.toString("utf8").trim() || `exit code ${result.exitCode}`}`);
    }
    return result;
  };

  const requirePath = (candidatePath: string): string => assertFlooPath(candidatePath);

  const lookup = async (candidatePath: string): Promise<{ is_dir?: unknown } | undefined> => {
    const { fields } = await call("lookup", { path: requirePath(candidatePath) });
    return fields.entry && typeof fields.entry === "object"
      ? fields.entry as { is_dir?: unknown }
      : undefined;
  };

  const createFlooGrepTool = (): ToolDefinition<any, any, any> => {
    const tool = createGrepToolDefinition(FLOO_SANDBOX_WORKDIR);
    tool.execute = async (_toolCallId, params, signal) => {
      if (signal?.aborted) throw new Error("Operation aborted");
      const grepInput = params as {
        pattern: string;
        path?: string;
        glob?: string;
        ignoreCase?: boolean;
        literal?: boolean;
        context?: number;
        limit?: number;
      };
      const searchPath = requirePath(grepInput.path?.trim() || FLOO_SANDBOX_WORKDIR);
      const limit = Math.max(1, Math.floor(grepInput.limit ?? 1_000));
      const args = [
        "grep",
        "--recursive",
        "--line-number",
        "--with-filename",
        "--binary-files=without-match",
        "--exclude-dir=.git",
        "--exclude-dir=node_modules"
      ];
      if (grepInput.ignoreCase) args.push("--ignore-case");
      if (grepInput.literal) args.push("--fixed-strings");
      if (grepInput.glob) args.push(`--include=${grepInput.glob}`);
      if (grepInput.context && grepInput.context > 0) args.push("--context", String(Math.floor(grepInput.context)));
      args.push("--", grepInput.pattern, searchPath);
      const result = await runAndCollect(args, { signal });
      if (result.exitCode === 1) {
        return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      }
      if (result.exitCode !== 0) {
        throw new Error(`grep failed: ${result.stderr.toString("utf8").trim() || `exit code ${result.exitCode}`}`);
      }
      const allLines = result.stdout.toString("utf8").replace(/\n$/, "").split("\n");
      const limitedLines = allLines.slice(0, limit);
      const truncation = truncateHead(limitedLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
      const limitReached = allLines.length > limit;
      let output = truncation.content;
      if (limitReached) output += `\n\n[${limit} results limit reached]`;
      return {
        content: [{ type: "text", text: output }],
        details: limitReached || truncation.truncated
          ? {
              ...(limitReached ? { matchLimitReached: limit } : {}),
              ...(truncation.truncated ? { truncation } : {})
            }
          : undefined
      };
    };
    return tool;
  };

  let terminated = false;
  const sandbox: FlooSandbox = {
    root: FLOO_SANDBOX_WORKDIR,
    hostRoot,
    mode: "floo",
    sandboxId,
    appName,
    allowedReadRoots: [FLOO_SANDBOX_WORKDIR, FLOO_SANDBOX_TMPDIR],
    readExecutorFile: async (visiblePath) => {
      const normalized = requirePath(visiblePath);
      const entry = await lookup(normalized);
      if (!entry || entry.is_dir === true) {
        throw new Error(`Executor file source does not exist: ${visiblePath}`);
      }
      const { data } = await call("read", { path: normalized });
      if (data.byteLength > MAX_EXEC_OUTPUT_BYTES) {
        throw new Error(`Executor file source exceeds ${MAX_EXEC_OUTPUT_BYTES} bytes`);
      }
      return data;
    },
    async start() {
      // The sandbox is created eagerly by createFlooSandbox (the non-Docker
      // createExecutorSandbox path has no later start hook before tools run),
      // so start is the idempotent no-op the interface allows.
      if (terminated) {
        throw new Error(`Floo sandbox ${sandboxId} has been terminated`);
      }
    },
    async quiesce() {
      // Floo sandboxes are not created persistent, so there is no pause call
      // to make: an idle sandbox's machine detaches on its own and its files
      // stay until dispose or timeout.
    },
    async dispose() {
      if (terminated) return;
      terminated = true;
      await call("terminate", {});
    },
    createTools: () => [
      createReadToolDefinition(FLOO_SANDBOX_WORKDIR, {
        operations: {
          access: async (absolutePath) => {
            if (!await lookup(absolutePath)) {
              throw new Error(`Path is not readable: ${absolutePath}`);
            }
          },
          readFile: async (absolutePath) => {
            const { data } = await call("read", { path: requirePath(absolutePath) });
            return data;
          }
        }
      }),
      createBashToolDefinition(FLOO_SANDBOX_WORKDIR, {
        operations: {
          exec: async (command, _cwd, options) => {
            const result = await runShell(command, {
              signal: options.signal,
              timeoutSeconds: options.timeout ?? executorBashDefaultTimeoutSeconds(),
              onData: options.onData ? (chunk) => options.onData!(chunk) : undefined
            });
            return { exitCode: result.exitCode };
          }
        }
      }),
      createFlooGrepTool(),
      createFindToolDefinition(FLOO_SANDBOX_WORKDIR, {
        operations: {
          exists: async (absolutePath) => Boolean(await lookup(absolutePath)),
          glob: async (pattern, searchRoot, options) => {
            const root = requirePath(searchRoot);
            const result = await requireSuccess(
              `find ${shellQuote(root)} -type f -not -path '*/node_modules/*' -not -path '*/.git/*'`,
              "find failed"
            );
            const matches: string[] = [];
            for (const line of result.stdout.toString("utf8").split("\n")) {
              if (!line) continue;
              const relative = posix.relative(root, line);
              if (matchesGlob(relative, pattern) || (!pattern.includes("/") && matchesGlob(posix.basename(line), pattern))) {
                matches.push(line);
                if (matches.length >= options.limit) break;
              }
            }
            return matches;
          }
        }
      }),
      createLsToolDefinition(FLOO_SANDBOX_WORKDIR, {
        operations: {
          exists: async (absolutePath) => Boolean(await lookup(absolutePath)),
          stat: async (absolutePath) => {
            const entry = await lookup(absolutePath);
            if (!entry) {
              throw new Error("Path does not exist");
            }
            const isDirectory = entry.is_dir === true;
            return { isDirectory: () => isDirectory };
          },
          readdir: async (absolutePath) => {
            const { fields } = await call("children", { path: requirePath(absolutePath) });
            const children = fields.children && typeof fields.children === "object"
              ? fields.children as Record<string, unknown>
              : {};
            return Object.keys(children).sort();
          }
        }
      })
    ] as ToolDefinition<any, any, any>[]
  };
  return sandbox;
}

function executorBashDefaultTimeoutSeconds(): number {
  const value = Number(process.env.EXECUTOR_BASH_DEFAULT_TIMEOUT_S);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 300;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
