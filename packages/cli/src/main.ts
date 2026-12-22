import { parseArgs, type ParseArgsConfig } from "node:util";

import { fixCommand } from "./commands/fix.ts";
import { initCommand } from "./commands/init.ts";
import { policyNewCommand } from "./commands/policy.ts";
import { recipeNewCommand } from "./commands/recipe.ts";
import { runCommand } from "./commands/run.ts";
import {
  previewCommand,
  serverCampaignCommand,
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
import { VERSION } from "./version.ts";

export { VERSION };

type Options = NonNullable<ParseArgsConfig["options"]>;

const TARGET_OPTIONS: Options = {
  repo: { type: "string" },
  "control-repo": { type: "string" },
  "all-recipes": { type: "boolean" },
  params: { type: "string" },
  context: { type: "string" },
  attr: { type: "string", multiple: true },
  "allow-network": { type: "boolean" },
  format: { type: "string" },
};

const SERVER_OPTIONS: Options = { server: { type: "string" }, format: { type: "string" } };

/** For the commands that name a repository. */
const REPOSITORY_HELP = `A repository is named as the server lists it: <owner>/<name>, which at Azure DevOps is
"<project>/<repository>" — in quotes when a name has a space. Its name alone will do when
only one repository has it.

`;

const SERVER_HELP = `      --server <url>         The server. Default: the LR_SERVER_URL environment variable.
      --format <human|json>  Output format. Default: human.

The token is read from the LR_API_TOKEN environment variable.`;

const TARGET_HELP = `      --repo <path|url>      The checkout to evaluate, or the URL of a repository at GitHub
                             or at Azure DevOps, which is read with the token in GITHUB_TOKEN
                             or in AZURE_DEVOPS_EXT_PAT: its files, settings and organization.
                             Default: the current directory.
      --control-repo <path>  The control repo, or a package of recipes. Default: found from
                             the current directory.
      --params <file>        YAML or JSON mapping recipe ids to parameter overrides.
      --context <file>       YAML or JSON with data a checkout does not carry:
                             settings, org (members, teams), attributes.
      --attr <key=value>     Set a repository attribute. Repeatable.
      --allow-network        Let recipes reach the hosts they declare in \`network\`.
                             A secret a recipe declares in \`secrets\` is read from the
                             environment: LR_SECRET_<NAME>.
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
    summary: "Create a control repo, or a package of recipes",
    usage: "lr init [directory] [--package [--name <name>]] [--force] [--sdk <dir>]",
    help: `Scaffolds a control repo: lanterna-rubra.yml, recipes/ with one worked example,
templates/, and a package.json that depends on the recipe SDK.

      --package              A package of recipes instead: what others install and name in
                             their control repo. No lanterna-rubra.yml and no policies; its
                             package.json says what it is.
      --name <name>          With --package: the name it is published under, for example
                             @your-scope/recipes-node. Default: the directory's name.
      --force                Write into a directory that is not empty.
      --sdk <dir>            Take the recipe SDK from packed tarballs in this directory
                             instead of the npm registry (for builds that are not published).`,
    options: { force: { type: "boolean" }, sdk: { type: "string" }, package: { type: "boolean" }, name: { type: "string" } },
    run: (values, positionals, _rest, io) => initCommand(values, positionals, io),
  },
  "recipe new": {
    summary: "Scaffold a recipe with a test and fixtures",
    usage: "lr recipe new <id> [--yaml]",
    help: `Creates recipes/<id>/ with a recipe, a test and two fixtures. The result passes
\`lr test\` and \`lr validate\` as generated.

      --yaml                 A declarative (YAML) recipe instead of TypeScript.
      --control-repo <path>  The control repo, or a package of recipes. Default: found from
                             the current directory.`,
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
    help: `Evaluates the recipes of a control repo, with those of the packages it names, or
the recipes of a package.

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

      --control-repo <path>  The control repo, or a package of recipes. Default: found from
                             the current directory.`,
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

${REPOSITORY_HELP}      --wait                 Wait for the run to end. Exit code 2 when it failed.
${SERVER_HELP}`,
    options: { ...SERVER_OPTIONS, wait: { type: "boolean" } },
    run: (values, positionals, _rest, io) => serverRescanCommand(values, positionals, io),
  },
  "server results": {
    summary: "Show a repository's results as a server has them",
    usage: "lr server results <owner>/<name> [--status <status>]... [--server <url>]",
    help: `Prints the current result of every recipe for one repository.

${REPOSITORY_HELP}      --status <status>      Only results with this status. Repeatable.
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

${REPOSITORY_HELP}      --preview              Only the change: generate it, check it, print its diff. Nothing is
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
    usage: "lr server remediation [status|pause|resume] [--recipe <id>] [--reason <text>] [--server <url>]",
    help: `status (the default) prints whether writing is paused, which connections can be written to and
why the others cannot, the fixes by state, the recipes whose auto mode is suspended, and what the
next nightly run would open by itself.

pause stops every write to every repository at once, also for work under way; resume lets it go
on, completing what was begun. Both are recorded in the audit log. A pause that the control
repo declares (remediation.paused) cannot be resumed from here.

resume --recipe <id> is another thing: it lets one recipe open pull requests by itself again,
after too many of them were declined and its auto mode was suspended.

      --reason <text>        With pause, or with resume --recipe: why, for the audit log and
                             for whoever asks.
      --recipe <id>          With resume: resume this recipe's auto mode, not the pause.
${SERVER_HELP}`,
    options: { ...SERVER_OPTIONS, reason: { type: "string" }, recipe: { type: "string" } },
    run: (values, positionals, _rest, io) => serverRemediationCommand(values, positionals, io),
  },
  preview: {
    summary: "Try a recipe from a branch of the control repo across the estate, recording nothing",
    usage: "lr preview --recipe <id> [--ref <branch>] [--sample <n>] [--fixes <n>] [--server <url>]",
    help: `Asks the server to build the catalog from a ref of the control repo — a branch that was pushed,
a tag or a commit — and to evaluate one recipe of it on every repository its policies, those of
the ref, apply it to. It prints the split by status and which repositories would newly fail or
newly pass, against what is stored now.

Nothing is recorded: no result, no finding, no score and no snapshot changes, and the catalog
the server runs with stays what it was. A preview costs what running one recipe everywhere costs.

      --recipe <id>          The recipe to try.
      --ref <ref>            The branch, tag or commit of the control repo. Default: the control
                             repo as the server tracks it.
      --sample <n>           Evaluate on n of the repositories, spread over the estate.
      --attribute <n>=<v>    Only repositories with this attribute, as in the selector of a
                             policy. Repeatable; all must hold.
      --exclude <repo>       Leave this repository out. Repeatable.
      --fixes <n>            For a recipe with a fix: try the fix on up to n of the failures
                             (at most 50) and say on how many it holds. Nothing is delivered.
      --no-wait              Start it and return; do not wait for the report.
${SERVER_HELP}

What exists only on your machine is tried with \`lr run\`; this needs the ref at the control repo.

Exit code: 0; 2 when the preview could not be made — no such ref, no such recipe, a catalog
that is not valid.`,
    options: {
      ...SERVER_OPTIONS,
      recipe: { type: "string" },
      ref: { type: "string" },
      sample: { type: "string" },
      fixes: { type: "string" },
      attribute: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
      "no-wait": { type: "boolean" },
    },
    run: (values, _positionals, _rest, io) => previewCommand(values, io),
  },
  "server campaign": {
    summary: "Roll a fix out to many repositories at a rate: start, follow, pause, cancel",
    usage: "lr server campaign [list|show <id>|start --recipe <id> --rate <n>|pause <id>|resume <id>|cancel <id>] [--server <url>]",
    help: `A campaign opens pull requests with one recipe's fix for the repositories a selector covers:
so many in every run, and at once when it begins, within the limits of remediation. It is
complete when every failing repository it covers has a pull request or has decided otherwise.

list (the default) prints the campaigns, newest first. show prints one with its progress:
covered, opened, merged, declined, open, rejected, remaining — and the same by day.

start begins one. pause stops it opening more until resume; cancel ends it. None of them closes
a pull request that is open. Each is recorded in the audit log.

      --recipe <id>          With start: the recipe whose fix is rolled out. With list: only
                             its campaigns.
      --rate <n>             With start: new pull requests per run.
      --attribute <n>=<v>    With start: only repositories with this attribute, as in the
                             selector of a policy (topics=payments, visibility=public).
                             Repeatable; all must hold.
      --exclude <repo>       With start: leave this repository out (github:acme/legacy-*).
                             Repeatable.
      --name <text>          With start: what to call it.
      --dry-run              With start: say what it would cover, and begin nothing.
      --reason <text>        With pause, resume and cancel: why, for the audit log.
${SERVER_HELP}`,
    options: {
      ...SERVER_OPTIONS,
      recipe: { type: "string" },
      rate: { type: "string" },
      name: { type: "string" },
      attribute: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
      reason: { type: "string" },
      "dry-run": { type: "boolean" },
    },
    run: (values, positionals, _rest, io) => serverCampaignCommand(values, positionals, io),
  },
  validate: {
    summary: "Check the whole catalog for problems",
    usage: "lr validate [--format json]",
    help: `Checks lanterna-rubra.yml, every recipe's schema, unique ids, the dependency graph,
parameter defaults and the templates fixes refer to. Reports every problem in one run.
In a package of recipes: its recipes, and that its package.json publishes them.

      --control-repo <path>  The control repo, or a package of recipes. Default: found from
                             the current directory.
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
      "server campaign",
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
