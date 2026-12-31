# @cachehit/cdk-deploy

Deploys a stack of an [AWS CDK](https://aws.amazon.com/cdk/) app from a swamp workflow, with a person's approval between
the diff and the deployment.

- **Clean source:** a deployment uses a fresh checkout of a remote branch. Local edits and the current branch never
  reach AWS.
- **What was approved is what is deployed:** the app is synthesized once, and `deploy` uses that assembly.
- **No old code over new:** `deploy` refuses when the branch moved while the run waited for approval.

## Prerequisites

- [swamp](https://github.com/swamp-club/swamp) CLI, `git` and Node.js with `npx`
- A local clone of the project, with the `aws-cdk` CLI among its dependencies. The extension never downloads another
  version.
- AWS credentials in the environment swamp runs in, and an account that is bootstrapped for CDK

## Installation

```bash
swamp extension pull @cachehit/cdk-deploy
```

## Usage

### Create the model

```bash
swamp model create @cachehit/cdk-deploy my-app \
  --global-arg projectDir=~/code/my-app \
  --global-arg stack=MyStack
```

| Global argument | Default       | Description                                                                                  |
| --------------- | ------------- | -------------------------------------------------------------------------------------------- |
| `projectDir`    | _(required)_  | Local git clone; its branch and local changes are not touched                                |
| `stack`         | _(required)_  | Construct ID of the stack. Stacks inside a `Stage` are not supported                         |
| `ref`           | `origin/main` | Remote branch to deploy, as `<remote>/<branch>`                                              |
| `cdkDir`        | `.`           | Directory of the CDK app, relative to the repository                                         |
| `context`       | `{}`          | CDK context values passed to `synth`                                                         |
| `install`       | `npm ci`      | Commands that install dependencies, run one after another                                    |
| `checks`        | `[]`          | Commands that must pass before planning, run at the same time                                |
| `recordTypes`   | `[]`          | CloudFormation types whose planned properties are stored, to compare with the live resources |

`install` and `checks` are lists of `{dir, run}`, where `run` is a program with its arguments, not a shell command line:

```yaml
globalArguments:
  projectDir: ~/code/my-app
  cdkDir: infra
  stack: MyStack
  install:
    - { dir: infra, run: [npm, ci] }
  checks:
    - { dir: infra, run: [npm, test] }
```

### Methods

Every method takes a `runId` that ties one deployment together. In a workflow, use `run.id`.

| Method     | What it does                                                                       | Data                                                             |
| ---------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `checkout` | Fetches the branch and checks it out into a separate git worktree                  | `checkout-<runId>`: commit and its subject                       |
| `test`     | Installs dependencies and runs the checks                                          |                                                                  |
| `plan`     | Synthesizes the app and diffs the stack. CDK uploads the template to make the diff | `plan-<runId>`: `hasChanges`, `destructive`, `resources`, `diff` |
| `deploy`   | Deploys the planned assembly, only the given stack and not those it depends on     | `deployment-<runId>`: commit, stack `outputs`, time              |
| `cleanup`  | Removes the worktree and the assembly                                              |                                                                  |

`deploy` passes `--require-approval never` to CDK, because the approval belongs in the workflow. Run on its own, it
deploys without asking. `destructive` lists the diff lines that remove or replace something; read the whole diff before
approving.

The recorded diff, resources and outputs are stored as plain swamp data, so keep secrets out of templates and outputs.

### Workflow with an approval

```yaml
jobs:
  - name: deploy
    steps:
      - name: checkout
        task:
          type: model_method
          modelIdOrName: my-app
          methodName: checkout
          inputs: { runId: "${{ run.id }}" }
      - name: test
        dependsOn: [{ step: checkout, condition: { type: succeeded } }]
        task:
          type: model_method
          modelIdOrName: my-app
          methodName: test
          inputs: { runId: "${{ run.id }}" }
      - name: plan
        dependsOn: [{ step: test, condition: { type: succeeded } }]
        task:
          type: model_method
          modelIdOrName: my-app
          methodName: plan
          inputs: { runId: "${{ run.id }}" }
      - name: approve
        guard: ${{ !data.latest("my-app", "plan-" + run.id).attributes.hasChanges }}
        dependsOn: [{ step: plan, condition: { type: succeeded } }]
        task:
          type: manual_approval
          prompt: Deploy the diff in the plan step's log?
      - name: deploy
        dependsOn: [{ step: approve, condition: { type: succeeded } }]
        task:
          type: model_method
          modelIdOrName: my-app
          methodName: deploy
          inputs: { runId: "${{ run.id }}" }
  - name: cleanup
    dependsOn: [{ job: deploy, condition: { type: completed } }]
    steps:
      - name: cleanup
        task:
          type: model_method
          modelIdOrName: my-app
          methodName: cleanup
          inputs: { runId: "${{ run.id }}" }
```

The guard skips the approval when nothing changes, and the deployment with it.

Files are kept in `~/.cache/swamp-cdk-deploy` (or under `XDG_CACHE_HOME`), in one directory per project and stack. A
rejected run leaves its files there until the next run replaces them.

## Commands it runs

The extension starts these programs directly, never through a shell:

- `git` in `projectDir`: `fetch`, `rev-parse`, `log` and `worktree`
- `npx --no-install cdk` in the checkout: `synth`, `diff` and `deploy`
- the commands you configure in `install` and `checks`

They get the environment swamp runs in, including the AWS credentials. That also applies to install scripts of npm
packages, so deploy only branches and dependencies you trust.

## License

Apache-2.0. See [LICENSE.md](LICENSE.md).
