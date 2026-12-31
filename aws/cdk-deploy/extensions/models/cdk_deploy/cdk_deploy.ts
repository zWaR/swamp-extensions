/**
 * Deploys one stack of an AWS CDK app from a clean checkout, so a workflow can
 * put a person's approval between the diff and the deployment.
 *
 * `checkout` fetches a remote branch into a separate git worktree, so local
 * edits and the current branch never reach AWS. `test` installs dependencies
 * and runs the project's checks there. `plan` synthesizes the app once and
 * diffs it against AWS. `deploy` deploys exactly the assembly `plan` wrote,
 * and refuses when the branch moved in between. `cleanup` removes the files.
 *
 * Every method takes the same `runId` (in a workflow: `run.id`). AWS
 * credentials come from the environment swamp runs in.
 *
 * @module
 */
// extensions/models/cdk_deploy/cdk_deploy.ts
import { z } from "npm:zod@4";

const CommandSchema = z.object({
  dir: z.string().default(".").describe("Directory relative to the repository"),
  run: z.array(z.string()).min(1).describe(
    "Program and arguments; not a shell command line",
  ),
});

/** The CDK app and stack one model instance deploys. */
export const GlobalArgsSchema = z.object({
  projectDir: z.string().min(1).describe(
    "Local git clone; its branch and local changes are not touched",
  ),
  ref: z.string().regex(/^\w[\w.-]*\/\w[\w./-]*$/).default("origin/main")
    .describe("Remote branch to deploy, as <remote>/<branch>"),
  cdkDir: z.string().default(".").describe(
    "Directory of the CDK app (cdk.json), relative to the repository",
  ),
  stack: z.string().regex(/^[A-Za-z][\w-]*$/).describe(
    "Construct ID of the stack; stacks inside a Stage are not supported",
  ),
  context: z.record(z.string(), z.string()).default({}).describe(
    "CDK context values passed to synth",
  ),
  install: z.array(CommandSchema).default([{ dir: ".", run: ["npm", "ci"] }])
    .describe("Commands that install dependencies, run one after another"),
  checks: z.array(CommandSchema).default([]).describe(
    "Commands that must pass before planning, run at the same time",
  ),
  recordTypes: z.array(z.string()).default([]).describe(
    "CloudFormation types whose planned properties are stored in the plan, " +
      "to compare with the live resources after a deployment",
  ),
});
/** Parsed global arguments. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const RunArgsSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9-]+$/).describe(
    "Ties the methods of one deployment together; use run.id in a workflow",
  ),
});
type RunArgs = z.infer<typeof RunArgsSchema>;

const CheckoutSchema = z.object({
  projectDir: z.string(),
  ref: z.string(),
  commit: z.string(),
  subject: z.string(),
});
type Checkout = z.infer<typeof CheckoutSchema>;

const PlanSchema = z.object({
  commit: z.string(),
  hasChanges: z.boolean(),
  destructive: z.array(z.string()),
  resources: z.record(z.string(), z.unknown()),
  diff: z.string(),
});

const DeploymentSchema = z.object({
  commit: z.string(),
  outputs: z.record(z.string(), z.string()),
  deployedAt: z.string(),
});

/** The parts of swamp's method context this model uses. */
export type Context = {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  logger: {
    info: (message: string, fields?: Record<string, unknown>) => void;
  };
};
type Result = { dataHandles: unknown[] };

function expandHome(path: string): string {
  return path.replace(/^~(?=\/|$)/, Deno.env.get("HOME") ?? "~");
}

/** Joins a configured directory to the checkout and keeps it inside. */
export function inside(root: string, dir: string): string {
  const parts = dir.split("/").filter((p) => p !== "" && p !== ".");
  if (dir.startsWith("/") || parts.includes("..")) {
    throw new Error(`${dir} must be a directory inside the repository`);
  }
  return [root, ...parts].join("/");
}

/**
 * One directory per project and stack, not per run: a run that was rejected
 * leaves its files behind, and the next run replaces them.
 */
async function workDir(args: GlobalArgs): Promise<string> {
  const key = new TextEncoder().encode(
    `${expandHome(args.projectDir)}\n${args.stack}`,
  );
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  const id = [...hash.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const cache = Deno.env.get("XDG_CACHE_HOME") || expandHome("~/.cache");
  return `${cache}/swamp-cdk-deploy/${args.stack}-${id}`;
}

/** Runs a program; with a logger, every output line also goes to the run log. */
async function run(
  cwd: string,
  command: string[],
  logger?: Context["logger"],
): Promise<string> {
  // Runs git, npx and the commands the model's owner configured, never through
  // a shell. The README lists them.
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(command[0], {
    args: command.slice(1),
    cwd,
    env: { NO_COLOR: "1", CI: "true" },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const lines: string[] = [];
  const read = async (stream: ReadableStream<Uint8Array>) => {
    let rest = "";
    const add = (line: string) => {
      lines.push(line);
      if (logger && line.trim()) logger.info("{line}", { line });
    };
    for await (const text of stream.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + text).split("\n");
      rest = parts.pop() ?? "";
      parts.forEach(add);
    }
    if (rest) add(rest);
  };
  const [status] = await Promise.all([
    child.status,
    read(child.stdout),
    read(child.stderr),
  ]);
  const output = lines.join("\n");
  if (!status.success) {
    throw new Error(
      `${command.join(" ")} exited with ${status.code}:\n${
        output.slice(-3000)
      }`,
    );
  }
  return output;
}

/** Whether `cdk diff` found changes, and lines that remove or replace things. */
export function readDiff(
  output: string,
): { hasChanges: boolean; destructive: string[] } {
  const count = output.match(/Number of stacks with differences: (\d+)/);
  if (!count && !output.includes("There were no differences")) {
    throw new Error(
      `Cannot tell from cdk diff whether anything changes:\n${
        output.slice(-2000)
      }`,
    );
  }
  const destructive = output.split("\n").map((line) => line.trim()).filter(
    (line) =>
      /^\[-\] \w+::/.test(line) ||
      /requires replacement|may be replaced|\b(replace|destroy)$/.test(line),
  );
  return { hasChanges: count !== null && Number(count[1]) > 0, destructive };
}

/** The template's resources of the given types, by logical ID. */
export function resourcesOfTypes(
  template: { Resources?: Record<string, { Type: string }> },
  types: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(template.Resources ?? {}).filter(([, r]) =>
      types.includes(r.Type)
    ),
  );
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** The checkout of this run; an error when another run replaced its files. */
async function ownCheckout(
  runId: string,
  context: Context,
): Promise<Checkout & { work: string; cdk: string }> {
  const stored = await context.readResource(`checkout-${runId}`);
  if (!stored) throw new Error("Run checkout first, with the same runId");
  const work = await workDir(context.globalArgs);
  if (await readText(`${work}/run-id`) !== runId) {
    throw new Error(
      "The files of this run are gone or belong to a newer run; start again",
    );
  }
  return {
    ...CheckoutSchema.parse(stored),
    work,
    cdk: inside(`${work}/src`, context.globalArgs.cdkDir),
  };
}

async function removeFiles(projectDir: string, work: string): Promise<void> {
  try {
    await Deno.remove(work, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await run(projectDir, ["git", "worktree", "prune"]);
}

async function resolveRef(projectDir: string, ref: string): Promise<string> {
  await run(projectDir, ["git", "fetch", "--quiet", ref.split("/")[0]]);
  const commit = await run(projectDir, [
    "git",
    "rev-parse",
    "--verify",
    `refs/remotes/${ref}^{commit}`,
  ]);
  return commit.trim();
}

/** The `@cachehit/cdk-deploy` model. */
export const model = {
  type: "@cachehit/cdk-deploy",
  version: "2026.12.30.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    checkout: {
      description: "The commit one deployment uses",
      schema: CheckoutSchema,
      lifetime: "90d" as const,
      garbageCollection: 20,
    },
    plan: {
      description:
        "The diff against AWS, whether anything changes, and what is removed or replaced",
      schema: PlanSchema,
      lifetime: "90d" as const,
      garbageCollection: 20,
    },
    deployment: {
      description: "A finished deployment: its commit and the stack outputs",
      schema: DeploymentSchema,
      lifetime: "90d" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    checkout: {
      description: "Fetch the ref and check it out into a clean git worktree",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: Context): Promise<Result> => {
        const { ref } = context.globalArgs;
        const projectDir = expandHome(context.globalArgs.projectDir);
        const work = await workDir(context.globalArgs);
        const commit = await resolveRef(projectDir, ref);
        const subject = (await run(projectDir, [
          "git",
          "log",
          "-1",
          "--format=%s",
          commit,
        ])).trim();
        await removeFiles(projectDir, work);
        await Deno.mkdir(work, { recursive: true, mode: 0o700 });
        await run(projectDir, [
          "git",
          "worktree",
          "add",
          "--quiet",
          "--detach",
          `${work}/src`,
          commit,
        ]);
        await Deno.writeTextFile(`${work}/run-id`, args.runId);
        context.logger.info("Checked out {commit} ({subject})", {
          commit,
          subject,
        });
        const handle = await context.writeResource(
          "checkout",
          `checkout-${args.runId}`,
          { projectDir, ref, commit, subject },
        );
        return { dataHandles: [handle] };
      },
    },

    test: {
      description: "Install dependencies and run the configured checks",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: Context): Promise<Result> => {
        const { work } = await ownCheckout(args.runId, context);
        const { install, checks } = context.globalArgs;
        const start = (command: { dir: string; run: string[] }) =>
          run(inside(`${work}/src`, command.dir), command.run);
        for (const command of install) {
          context.logger.info("Installing: {command}", {
            command: command.run.join(" "),
          });
          await start(command);
        }
        await Promise.all(checks.map(async (command) => {
          await start(command);
          context.logger.info("Passed: {command}", {
            command: command.run.join(" "),
          });
        }));
        return { dataHandles: [] };
      },
    },

    plan: {
      description:
        "Synthesize the app and diff the stack against AWS; deploys nothing",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: Context): Promise<Result> => {
        const { commit, work, cdk } = await ownCheckout(args.runId, context);
        const { stack, recordTypes } = context.globalArgs;
        const values = Object.entries(context.globalArgs.context)
          .flatMap(([key, value]) => ["--context", `${key}=${value}`]);
        const assembly = `${work}/cdk.out`;
        context.logger.info("Planning {stack} at {commit}", { stack, commit });
        // --no-install: use the CDK version the project pins, or fail.
        const cli = ["npx", "--no-install", "cdk"];
        await run(cdk, [
          ...cli,
          "synth",
          "--quiet",
          "--output",
          assembly,
          ...values,
        ]);
        const diff = await run(
          cdk,
          [...cli, "diff", stack, "--app", assembly],
          context.logger,
        );
        const { hasChanges, destructive } = readDiff(diff);
        const template = JSON.parse(
          await Deno.readTextFile(`${assembly}/${stack}.template.json`),
        );
        context.logger.info(
          "Changes: {hasChanges}; lines that remove or replace: {count}",
          { hasChanges, count: destructive.length },
        );
        const handle = await context.writeResource(
          "plan",
          `plan-${args.runId}`,
          {
            commit,
            hasChanges,
            destructive,
            resources: resourcesOfTypes(template, recordTypes),
            diff,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    deploy: {
      description:
        "Deploy the planned assembly; refuses when the ref moved since",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: Context): Promise<Result> => {
        const { projectDir, ref, commit, work, cdk } = await ownCheckout(
          args.runId,
          context,
        );
        if (!await context.readResource(`plan-${args.runId}`)) {
          throw new Error("Run plan first, with the same runId");
        }
        // An approval can come hours after the plan: never put an older
        // commit over a newer deployment.
        const now = await resolveRef(projectDir, ref);
        if (now !== commit) {
          throw new Error(
            `${ref} moved from ${commit} to ${now} since the plan; start again`,
          );
        }
        const { stack } = context.globalArgs;
        const outputsFile = `${work}/outputs.json`;
        context.logger.info("Deploying {stack} at {commit}", { stack, commit });
        await run(cdk, [
          "npx",
          "--no-install",
          "cdk",
          "deploy",
          stack,
          "--exclusively",
          "--app",
          `${work}/cdk.out`,
          "--require-approval",
          "never",
          "--progress",
          "events",
          "--outputs-file",
          outputsFile,
        ], context.logger);
        // CDK keys the outputs by stack name, which can differ from the ID.
        const outputs = JSON.parse(await readText(outputsFile) ?? "{}");
        const handle = await context.writeResource(
          "deployment",
          `deployment-${args.runId}`,
          {
            commit,
            outputs: Object.assign({}, ...Object.values(outputs)),
            deployedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Deployed {stack} at {commit}", { stack, commit });
        return { dataHandles: [handle] };
      },
    },

    cleanup: {
      description:
        "Remove this run's worktree and assembly; leaves a newer run's alone",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: Context): Promise<Result> => {
        const work = await workDir(context.globalArgs);
        if (await readText(`${work}/run-id`) === args.runId) {
          await removeFiles(expandHome(context.globalArgs.projectDir), work);
          context.logger.info("Removed {work}", { work });
        } else {
          context.logger.info("No files of this run to remove");
        }
        return { dataHandles: [] };
      },
    },
  },
};
