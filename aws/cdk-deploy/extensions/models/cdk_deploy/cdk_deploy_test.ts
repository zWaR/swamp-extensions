// extensions/models/cdk_deploy/cdk_deploy_test.ts
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  type Context,
  GlobalArgsSchema,
  inside,
  model,
  readDiff,
  resourcesOfTypes,
} from "./cdk_deploy.ts";

const DIFF = `Stack App (aws://111122223333/us-east-1)
Resources
[~] AWS::Lambda::Function Handler Handler886CB40B
 └─ [~] Code
     ├─ [-] a.zip
     └─ [+] b.zip

✨  Number of stacks with differences: 1`;

Deno.test("readDiff: a changed property removes nothing", () => {
  assertEquals(readDiff(DIFF), { hasChanges: true, destructive: [] });
});

Deno.test("readDiff: removed and replaced resources are listed", () => {
  const diff = DIFF.replace(
    "Resources\n",
    "Resources\n[-] AWS::S3::Bucket Files Files1 destroy\n" +
      "[~] AWS::IAM::Role Role Role1 replace\n" +
      " └─ [~] RoleName (requires replacement)\n",
  );
  assertEquals(readDiff(diff).destructive, [
    "[-] AWS::S3::Bucket Files Files1 destroy",
    "[~] AWS::IAM::Role Role Role1 replace",
    "└─ [~] RoleName (requires replacement)",
  ]);
});

Deno.test("readDiff: no differences, and output it cannot read", () => {
  const none = "There were no differences\n" +
    "✨  Number of stacks with differences: 0";
  assertEquals(readDiff(none), { hasChanges: false, destructive: [] });
  assertThrows(() => readDiff("something else"), Error, "Cannot tell");
});

Deno.test("resourcesOfTypes keeps only the asked types", () => {
  const fn = { Type: "AWS::Lambda::Function", Properties: { A: 1 } };
  const template = { Resources: { Fn: fn, B: { Type: "AWS::S3::Bucket" } } };
  assertEquals(resourcesOfTypes(template, ["AWS::Lambda::Function"]), {
    Fn: fn,
  });
  assertEquals(resourcesOfTypes({}, ["AWS::Lambda::Function"]), {});
});

Deno.test("inside keeps directories in the checkout", () => {
  assertEquals(inside("/w", "."), "/w");
  assertEquals(inside("/w", "./infra/cdk"), "/w/infra/cdk");
  assertThrows(() => inside("/w", "../other"));
  assertThrows(() => inside("/w", "/etc"));
});

Deno.test("global arguments refuse values git or cdk would read as options", () => {
  const parse = (over: Record<string, unknown>) =>
    GlobalArgsSchema.safeParse({ projectDir: "/p", stack: "App", ...over })
      .success;
  assertEquals(parse({}), true);
  assertEquals(parse({ ref: "upstream/release/1.x" }), true);
  assertEquals(parse({ ref: "--upload-pack=x/y" }), false);
  assertEquals(parse({ ref: "main" }), false);
  assertEquals(parse({ stack: "--all" }), false);
});

/** A project with a remote, and an `npx` that records calls instead of CDK. */
async function project(
  test: (p: {
    context: Context;
    data: Map<string, Record<string, unknown>>;
    calls: () => Promise<string[]>;
    push: (text: string) => Promise<string>;
    clone: string;
    cache: string;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  const names = ["PATH", "XDG_CACHE_HOME", "CALLS", "DIFF"];
  const before = names.map((name) => [name, Deno.env.get(name)] as const);
  const git = async (cwd: string, ...args: string[]) => {
    const out = await new Deno.Command("git", {
      args: [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      cwd,
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  try {
    const [author, clone] = [`${root}/author`, `${root}/clone`];
    await Deno.mkdir(`${root}/bin`);
    await Deno.writeTextFile(
      `${root}/bin/npx`,
      `#!/bin/sh
echo "$(cat ../version) $*" >> "$CALLS"
while [ $# -gt 0 ]; do
  case "$1" in
    synth) command=synth ;;
    diff) printf '%s\\n' "$DIFF" ;;
    --output) mkdir -p "$2"; out="$2" ;;
    --outputs-file) echo '{"app-name":{"Url":"https://example.org"}}' > "$2" ;;
  esac
  shift
done
[ "$command" = synth ] && echo '{"Resources":{"Fn":{"Type":"T::A::B"}}}' > "$out/App.template.json"
exit 0
`,
      { mode: 0o755 },
    );
    await Deno.mkdir(`${author}/infra`, { recursive: true });
    await git(author, "init", "--quiet", "--initial-branch=main");
    const push = async (text: string) => {
      await Deno.writeTextFile(`${author}/version`, text);
      await Deno.writeTextFile(`${author}/infra/cdk.json`, "{}");
      await git(author, "add", ".");
      await git(author, "commit", "--quiet", "--message", `version ${text}`);
      return await git(author, "rev-parse", "HEAD");
    };
    await push("v1");
    await git(root, "clone", "--quiet", author, clone);

    Deno.env.set("PATH", `${root}/bin:${Deno.env.get("PATH")}`);
    Deno.env.set("XDG_CACHE_HOME", `${root}/cache`);
    Deno.env.set("CALLS", `${root}/calls`);
    Deno.env.set("DIFF", DIFF);
    const data = new Map<string, Record<string, unknown>>();
    await test({
      data,
      push,
      clone,
      cache: `${root}/cache/swamp-cdk-deploy`,
      calls: async () =>
        (await Deno.readTextFile(`${root}/calls`)).trim().split("\n"),
      context: {
        globalArgs: GlobalArgsSchema.parse({
          projectDir: clone,
          cdkDir: "infra",
          stack: "App",
          context: { stage: "test" },
          install: [{ run: ["touch", "installed"] }],
          checks: [{ run: ["test", "-f", "installed"] }],
          recordTypes: ["T::A::B"],
        }),
        writeResource: (_spec, name, value) => {
          data.set(name, value);
          return Promise.resolve({ name });
        },
        readResource: (name) => Promise.resolve(data.get(name) ?? null),
        logger: { info: () => {} },
      },
    });
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    await Deno.remove(root, { recursive: true });
  }
}

const { checkout, test: check, plan, deploy, cleanup } = model.methods;

Deno.test("a deployment uses the remote branch and the planned assembly", () =>
  project(async ({ context, data, calls, push, clone, cache }) => {
    const commit = await push("v2");
    await Deno.writeTextFile(`${clone}/version`, "local edit");
    const run = { runId: "r1" };
    await checkout.execute(run, context);
    await check.execute(run, context);
    await plan.execute(run, context);
    await deploy.execute(run, context);

    const [synth, diff, deployed] = await calls();
    assertStringIncludes(synth, "v2 --no-install cdk synth");
    assertStringIncludes(synth, "--context stage=test");
    const assembly = synth.match(/--output (\S+)/)![1];
    assertStringIncludes(diff, `cdk diff App --app ${assembly}`);
    assertStringIncludes(
      deployed,
      `cdk deploy App --exclusively --app ${assembly}`,
    );
    assertEquals(data.get("plan-r1")?.hasChanges, true);
    assertEquals(data.get("plan-r1")?.resources, { Fn: { Type: "T::A::B" } });
    assertEquals(data.get("deployment-r1")?.commit, commit);
    assertEquals(data.get("deployment-r1")?.outputs, {
      Url: "https://example.org",
    });

    await cleanup.execute(run, context);
    assertEquals([...Deno.readDirSync(cache)], []);
    assertEquals(await Deno.readTextFile(`${clone}/version`), "local edit");
  }));

Deno.test("deploy refuses without a plan and when the branch moved", () =>
  project(async ({ context, calls, push }) => {
    const run = { runId: "r1" };
    await assertRejects(() => deploy.execute(run, context), Error, "checkout");
    await checkout.execute(run, context);
    await assertRejects(() => deploy.execute(run, context), Error, "Run plan");
    await plan.execute(run, context);
    await push("v2");
    await assertRejects(() => deploy.execute(run, context), Error, "moved");
    assertEquals((await calls()).some((c) => c.includes("cdk deploy")), false);
  }));

Deno.test("a newer run replaces the files of an older one", () =>
  project(async ({ context, cache }) => {
    await checkout.execute({ runId: "r1" }, context);
    await plan.execute({ runId: "r1" }, context);
    await checkout.execute({ runId: "r2" }, context);
    await assertRejects(
      () => deploy.execute({ runId: "r1" }, context),
      Error,
      "newer run",
    );
    await cleanup.execute({ runId: "r1" }, context);
    assertEquals([...Deno.readDirSync(cache)].length, 1);
    await cleanup.execute({ runId: "r2" }, context);
    assertEquals([...Deno.readDirSync(cache)].length, 0);
  }));

Deno.test("a failing check stops with the command's output", () =>
  project(async ({ context }) => {
    context.globalArgs.checks = [{
      dir: ".",
      run: ["sh", "-c", "echo broken; exit 3"],
    }];
    await checkout.execute({ runId: "r1" }, context);
    const error = await assertRejects(
      () => check.execute({ runId: "r1" }, context),
      Error,
      "exited with 3",
    );
    assertStringIncludes(error.message, "broken");
  }));
