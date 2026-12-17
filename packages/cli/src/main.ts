import { parseArgs, type ParseArgsConfig } from "node:util";

import pkg from "../package.json" with { type: "json" };
import { fixCommand } from "./commands/fix.ts";
import { initCommand } from "./commands/init.ts";
import { policyNewCommand } from "./commands/policy.ts";
import { recipeNewCommand } from "./commands/recipe.ts";
import { runCommand } from "./commands/run.ts";
import {
  serverFixCommand,
  serverFixesCommand,
  serverRemediationCommand,
  serverRescanCommand,
  serverResultsCommand,
  serverRunCommand,
  serverStatusCommand,
} from "./commands/server.ts";
import { testCommand } from "./commands/test.ts";
import { validateCommand } from "./commands/validate.ts";
import { EXIT, type Io, UsageError } from "./io.ts";

export const VERSION: string = pkg.version;

type Options = NonNullable<ParseArgsConfig["options"]>;

const TARGET_OPTIONS: Options = {
  repo: { type: "string" },
  "control-repo": { type: "string" },
  "no-standard": { type: "boolean" },
  "all-recipes": { type: "boolean" },
  params: { type: "string" },
  context: { type: "string" },
  attr: { type: "string", multiple: true },
  "allow-network": { type: "boolean" },
  format: { type: "string" },
};

const SERVER_OPTIONS: Options = { server: { type: "string" }, format: { type: "string" } };

const SERVER_HELP = `      --server <url>         The server. Default: the LR_SERVER_URL environment variable.
      --format <human|json>  Output format. Default: human.

The token is read from the LR_API_TOKEN environment variable.`;

const TARGET_HELP = `      --repo <path|url>      The checkout to evaluate, or the URL of a repository at GitHub,
                             which is read with the token in GITHUB_TOKEN: its files,
                             settings and organization. Default: the current directory.
      --control-repo <path>  The control repo. Default: found from the current directory;
                             without one, only the standard catalog is used.
      --params <file>        YAML or JSON mapping recipe ids to parameter overrides.
      --context <file>       YAML or JSON with data a checkout does not carry:
                             settings, org (members, teams), attributes.
      --attr <key=value>     Set a repository attribute. Repeatable.
      --allow-network        Let recipes reach the hosts they declare in \`network\`.
      --no-standard          Leave the standard catalog out.
      --all-recipes          Evaluate the whole catalog, whatever the policies apply.
      --format <human|json>  Output format. Default: human.`;

interface Command {
  summary: string;
  usage: string;
  help: string;
  options: Options;
  run(values: Record<string, unknown>, positionals: string[], passthrough: string[], io: Io): Promise<number>;
}

const COMMANDS: Record<string, Command> = {
  init: {
    summary: "Create a control repo",
    usage: "lr init [directory] [--force] [--sdk <dir>]",
    help: `Scaffolds a control repo: lanterna-rubra.yml, recipes/ with one worked example,
templates/, and a package.json that depends on the recipe SDK.

      --force                Write into a directory that is not empty.
      --sdk <dir>            Take the recipe SDK from packed tarballs in this directory
                             instead of the npm registry (for builds that are not published).`,
    options: { force: { type: "boolean" }, sdk: { type: "string" } },
    run: (values, positionals, _rest, io) => initCommand(values, positionals, io),
  },
  "recipe new": {
    summary: "Scaffold a recipe with a test and fixtures",
    usage: "lr recipe new <id> [--yaml]",
    help: `Creates recipes/<id>/ with a recipe, a test and two fixtures. The result passes
\`lr test\` and \`lr validate\` as generated.

      --yaml                 A declarative (YAML) recipe instead of TypeScript.
      --control-repo <path>  The control repo. Default: found from the current directory.`,
    options: { yaml: { type: "boolean" }, "control-repo": { type: "string" } },
    run: (values, positionals, _rest, io) => recipeNewCommand(values, positionals, io),
  },
  "policy new": {
    summary: "Write a policy to start from",
    usage: "lr policy new <name> [--recipe <id>]... [--enforcement <advisory|enforced>] [--priority <n>]",
    help: `Creates policies/<name>.yml, applying the given recipes to every repository. Without
--recipe it takes the recipes no policy mentions yet.

      --recipe <id>          A recipe the policy applies. Repeatable.
      --enforcement <level>  advisory (the default) or enforced.
      --priority <n>         Default: above every policy there is.
      --control-repo <path>  The control repo. Default: found from the current directory.`,
    options: {
      recipe: { type: "string", multiple: true },
      enforcement: { type: "string" },
      priority: { type: "string" },
      "control-repo": { type: "string" },
    },
    run: (values, positionals, _rest, io) => policyNewCommand(values, positionals, io),
  },
  run: {
    summary: "Evaluate a checkout, or a repository at GitHub, against the catalog",
    usage: "lr run [--repo <path|url>] [--recipe <id>]... [options]",
    help: `Evaluates the organization's recipes together with the standard catalog.

      --recipe <id>          Only this recipe and what it depends on. Repeatable.
${TARGET_HELP}

Exit code: 0 when nothing failed, 1 when a recipe failed, 2 when a recipe errored.`,
    options: { ...TARGET_OPTIONS, recipe: { type: "string", multiple: true } },
    run: (values, _positionals, _rest, io) => runCommand(values, io),
  },
  fix: {
    summary: "Show or apply the fix a recipe proposes",
    usage: "lr fix --recipe <id> [--repo <path|url>] [--dry-run | --apply] [options]",
    help: `Produces the recipe's fix and verifies it: the check must pass with the changes applied.
Prints the changes as a diff; nothing is written unless --apply is given.

      --recipe <id>          The recipe to fix. Required.
      --dry-run              Print the diff and write nothing. The default.
      --apply                Write the changes to the working tree. Local checkouts only.
      --force                With --apply: overwrite files that have uncommitted changes.
${TARGET_HELP}`,
    options: {
      ...TARGET_OPTIONS,
      recipe: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      force: { type: "boolean" },
    },
    run: (values, _positionals, _rest, io) => fixCommand(values, io),
  },
  test: {
    summary: "Run recipe tests",
    usage: "lr test [id]... [-- <bun test options>]",
    help: `Runs the tests under recipes/ with Bun's test runner, and exits with its exit code.
With ids, only the tests of those recipes. Anything after -- is passed to the runner.

      --control-repo <path>  The control repo. Default: found from the current directory.`,
    options: { "control-repo": { type: "string" } },
    run: (values, positionals, rest, io) => testCommand(values, positionals, rest, io),
  },
  "server status": {
    summary: "Show what a server is doing",
    usage: "lr server status [--server <url>]",
    help: `Prints the active catalog version, the scheduler and workers, the inventory, the queue,
and the run in progress and the last one that finished.

${SERVER_HELP}`,
    options: SERVER_OPTIONS,
    run: (values, _positionals, _rest, io) => serverStatusCommand(values, io),
  },
  "server run": {
    summary: "Ask a server to start a run",
    usage: "lr server run [--full] [--wait] [--server <url>]",
    help: `Starts a run. It waits behind a run that is already in progress.

      --full                 Ignore fingerprints: evaluate every recipe on every repository.
      --wait                 Wait for the run to end. Exit code 2 when it failed.
${SERVER_HELP}`,
    options: { ...SERVER_OPTIONS, full: { type: "boolean" }, wait: { type: "boolean" } },
    run: (values, _positionals, _rest, io) => serverRunCommand(values, io),
  },
  "server rescan": {
    summary: "Ask a server to evaluate one repository again",
    usage: "lr server rescan <owner>/<name> [--wait] [--server <url>]",
    help: `Evaluates every recipe on one repository, ignoring fingerprints.

      --wait                 Wait for the run to end. Exit code 2 when it failed.
${SERVER_HELP}`,
    options: { ...SERVER_OPTIONS, wait: { type: "boolean" } },
    run: (values, positionals, _rest, io) => serverRescanCommand(values, positionals, io),
  },
  "server results": {
    summary: "Show a repository's results as a server has them",
    usage: "lr server results <owner>/<name> [--status <status>]... [--server <url>]",
    help: `Prints the current result of every recipe for one repository.

      --status <status>      Only results with this status. Repeatable.
${SERVER_HELP}

Exit code: 0 when nothing failed, 1 when a recipe failed, 2 when a recipe errored.`,
    options: { ...SERVER_OPTIONS, status: { type: "string", multiple: true } },
    run: (values, positionals, _rest, io) => serverResultsCommand(values, positionals, io),
  },
  "server fix": {
    summary: "Ask a server for a fix: a pull request, or only the change",
    usage: "lr server fix <owner>/<name> <recipe-id> [--preview] [--wait] [--server <url>]",
    help: `Asks for the fix of one failing recipe on one repository. The server generates the change,
checks that it really fixes, and opens one pull request for it. Nothing is written unless the
connection is declared read-write in the control repo and the provider grants it.

      --preview              Only the change: generate it, check it, print its diff. Nothing is
                             delivered. Works on a read-only connection too.
      --wait                 Wait until the pull request is open, or the fix ended otherwise.
      --diff                 Print the diff of the change as well (with --wait).
      --override             Ask although a pull request for this finding was declined and its
                             cool-down still runs.
${SERVER_HELP}

Exit code: 0; 2 when the fix was rejected or could not be delivered.`,
    options: {
      ...SERVER_OPTIONS,
      preview: { type: "boolean" },
      wait: { type: "boolean" },
      diff: { type: "boolean" },
      override: { type: "boolean" },
    },
    run: (values, positionals, _rest, io) => serverFixCommand(values, positionals, io),
  },
  "server fixes": {
    summary: "List the fixes a server knows of, or show one",
    usage: "lr server fixes [--state <state>]... [--recipe <id>] [--repository <owner>/<name>] [--id <n> [--diff]]",
    help: `Lists fixes, newest first: their state, and their pull request or the reason they have none.

      --state <state>        Only fixes in this state: requested, generating, verified, delivering,
                             open, merged, declined, obsolete, rejected, not_needed, failed,
                             abandoned, dry_run. Repeatable.
      --recipe <id>          Only fixes of this recipe.
      --repository <name>    Only fixes of this repository.
      --id <n>               One fix, with its history.
      --diff                 With --id: its change as a diff.
${SERVER_HELP}`,
    options: {
      ...SERVER_OPTIONS,
      state: { type: "string", multiple: true },
      recipe: { type: "string" },
      repository: { type: "string" },
      id: { type: "string" },
      diff: { type: "boolean" },
    },
    run: (values, _positionals, _rest, io) => serverFixesCommand(values, io),
  },
  "server remediation": {
    summary: "Show what a server may write, and pause or resume it",
    usage: "lr server remediation [status|pause|resume] [--reason <text>] [--server <url>]",
    help: `status (the default) prints whether writing is paused, which connections can be written to and
why the others cannot, and the fixes by state.

pause stops every write to every repository at once, also for work under way; resume lets it go
on, completing what was begun. Both are recorded in the audit log. A pause that the control
repo declares (remediation.paused) cannot be resumed from here.

      --reason <text>        With pause: why, for the audit log and for whoever asks.
${SERVER_HELP}`,
    options: { ...SERVER_OPTIONS, reason: { type: "string" } },
    run: (values, positionals, _rest, io) => serverRemediationCommand(values, positionals, io),
  },
  validate: {
    summary: "Check the whole catalog for problems",
    usage: "lr validate [--format json]",
    help: `Checks lanterna-rubra.yml, every recipe's schema, unique ids, the dependency graph,
parameter defaults and the templates fixes refer to. Reports every problem in one run.

      --control-repo <path>  The control repo. Default: found from the current directory.
      --format <human|json>  Output format. Default: human.

Exit code: 0 only when there are no problems.`,
    options: { "control-repo": { type: "string" }, format: { type: "string" } },
    run: (values, _positionals, _rest, io) => validateCommand(values, io),
  },
};

export function generalHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return `lr — Lanterna Rubra ${VERSION}
Write, test and run repository recipes.

Usage: lr <command> [options]

Commands:
${Object.entries(COMMANDS)
  .map(([name, command]) => `  ${name.padEnd(width)}   ${command.summary}`)
  .join("\n")}

Options:
  -h, --help       Show help, for lr or for a command
  -v, --version    Show the version
      --no-color   Plain output

Run \`lr <command> --help\` for a command's options.`;
}

function commandHelp(name: string): string {
  const command = COMMANDS[name] as Command;
  return `${command.summary}.\n\nUsage: ${command.usage}\n\n${command.help}`;
}

export async function main(argv: string[], io: Io): Promise<number> {
  // Everything after a bare `--` belongs to the wrapped tool (`lr test -- --watch`).
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  const passthrough = split === -1 ? [] : argv.slice(split + 1);

  const args = own.filter((arg) => arg !== "--no-color");
  if (args.length !== own.length) io = { ...io, color: false };

  const first = args[0];
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    const topic = first === "help" ? args.slice(1).join(" ") : "";
    if (topic && COMMANDS[topic]) io.out(commandHelp(topic));
    else io.out(generalHelp());
    return EXIT.ok;
  }
  if (first === "-v" || first === "--version") {
    io.out(VERSION);
    return EXIT.ok;
  }

  const two = `${first} ${args[1] ?? ""}`.trim();
  const name = COMMANDS[two] ? two : first;
  const command = COMMANDS[name];
  if (!command) {
    const group = Object.keys(COMMANDS).filter((candidate) => candidate.startsWith(`${first} `));
    io.err(
      group.length > 0
        ? `Usage: ${group.map((candidate) => (COMMANDS[candidate] as Command).usage).join("\n       ")}`
        : `Unknown command "${first}".`,
    );
    io.err("");
    io.err(group.length > 0 ? "Run `lr --help` for all commands." : generalHelp());
    return EXIT.usage;
  }
  const rest = args.slice(name.split(" ").length);

  try {
    const parsed = parseArgs({
      args: rest,
      options: { ...command.options, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
      strict: true,
    });
    if (parsed.values.help) {
      io.out(commandHelp(name));
      return EXIT.ok;
    }
    const positionalsAllowed = [
      "init",
      "recipe new",
      "policy new",
      "test",
      "server rescan",
      "server results",
      "server fix",
      "server remediation",
    ].includes(name);
    if (!positionalsAllowed && parsed.positionals.length > 0) {
      throw new UsageError(`Unexpected argument ${JSON.stringify(parsed.positionals[0])}`);
    }
    return await command.run(parsed.values as Record<string, unknown>, parsed.positionals, passthrough, io);
  } catch (error) {
    const usage = error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    if (!usage) {
      io.err(`lr: unexpected error: ${(error as Error).stack ?? String(error)}`);
      return EXIT.errors;
    }
    // parseArgs appends advice about positional arguments that only confuses here.
    io.err(`lr ${name}: ${(error as Error).message.split(". To specify")[0]}`);
    io.err("");
    io.err(`Usage: ${command.usage}`);
    io.err(`Run \`lr ${name} --help\` for details.`);
    return EXIT.usage;
  }
}
