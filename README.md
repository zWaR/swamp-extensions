# swamp-extensions

Extensions for [swamp](https://github.com/swamp-club/swamp), published under the `@cachehit` collective.

| Extension                                   | Description                                                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`@cachehit/agents`](agents/)               | Run AI coding agents (Kiro CLI, Claude Code) headless from workflows and record each run's cost and outcome |
| [`@cachehit/cdk-deploy`](aws/cdk-deploy/)   | Deploy an AWS CDK stack from a clean checkout, with an approval between the diff and the deployment         |
| [`@cachehit/model-catalog`](model-catalog/) | Choose a model per kind of work for `@cachehit/agents` steps, with fallback on rate limits and quota        |
| [`@cachehit/mysql-client`](mysql-client/)   | Read-only MySQL and Aurora MySQL client: check connectivity, run parameterized queries, record schemas      |
| [`@cachehit/techdocs`](techdocs/)           | Search and AI context building for a Hugo documentation site, read from GitLab or a local checkout          |

## Development

Each extension lives in its own directory, or in one grouped by provider such as `aws/`, with a `manifest.yaml`, a
`deno.json` and its code under `extensions/`. From the extension directory:

```bash
deno task check && deno task lint && deno task fmt:check && deno task test
swamp extension quality manifest.yaml
```

## License

Apache-2.0. See [LICENSE](LICENSE).
