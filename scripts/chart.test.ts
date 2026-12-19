/**
 * The Helm chart, rendered and read: that it carries the version of the product, that each role
 * is given what it reads and no more, and that every pod is held to the same limits.
 *
 * Rendering needs `helm`. Where there is none the tests that render are skipped, and say so.
 */
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CHART = join(ROOT, "deploy/helm/lanterna-rubra");
const HELM = Bun.which("helm");
if (!HELM) console.warn("helm is not installed: the tests that render the chart are NOT run.");

interface Env {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string } };
}
interface Container {
  name: string;
  image: string;
  args?: string[];
  env?: Env[];
  securityContext?: Record<string, unknown>;
  volumeMounts?: { name: string; mountPath: string }[];
}
interface Manifest {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string>; labels?: Record<string, string> };
  spec?: any;
  stringData?: Record<string, string>;
}

function helm(...args: string[]): { ok: boolean; out: string; err: string } {
  const result = Bun.spawnSync([HELM as string, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() };
}

/** The chart as a release named `lr` would install it, with the values of a file of `ci/` and more. */
function render(values: "minimal" | "full", ...set: string[]): Manifest[] {
  const result = helm("template", "lr", CHART, "-f", join(CHART, "ci", `${values}-values.yaml`), ...set.flatMap((one) => ["--set", one]));
  if (!result.ok) throw new Error(result.err);
  return (Bun.YAML.parse(result.out) as (Manifest | null)[]).filter((one): one is Manifest => one !== null);
}

const named = (manifests: Manifest[], kind: string, name: string): Manifest => {
  const found = manifests.find((one) => one.kind === kind && one.metadata.name === name);
  if (!found) throw new Error(`No ${kind} ${name} among: ${manifests.map((one) => `${one.kind}/${one.metadata.name}`).join(", ")}`);
  return found;
};
const role = (manifests: Manifest[], name: string): Container =>
  named(manifests, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec.containers[0] as Container;
const envOf = (container: Container): string[] => (container.env ?? []).map((one) => one.name).sort();
const secretKeysOf = (manifests: Manifest[], name: string): string[] => {
  const pod = named(manifests, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec;
  const asEnv = (pod.containers[0].env as Env[]).flatMap((one) => one.valueFrom?.secretKeyRef?.key ?? []);
  const asFiles = ((pod.volumes ?? []) as any[]).flatMap((volume) => (volume.secret?.items ?? []).map((item: { key: string }) => item.key));
  return [...new Set([...asEnv, ...asFiles])].sort();
};

describe("the chart", () => {
  test("carries the version of the product", async () => {
    const chart = Bun.YAML.parse(await Bun.file(join(CHART, "Chart.yaml")).text()) as { version: string; appVersion: string };
    const server = (await Bun.file(join(ROOT, "packages/server/package.json")).json()) as { version: string };
    expect(chart.version).toBe(server.version);
    expect(chart.appVersion).toBe(server.version);
  });
});

describe.skipIf(!HELM)("the chart, rendered", () => {
  test("passes helm's own checks with the least values and with everything on", () => {
    for (const values of ["minimal", "full"]) {
      const result = helm("lint", "--strict", CHART, "-f", join(CHART, "ci", `${values}-values.yaml`));
      expect(result.ok ? "" : result.out + result.err).toBe("");
    }
  });

  test("with the least values: four roles, two Services, and nothing reachable from outside", () => {
    const manifests = render("minimal");
    expect(manifests.map((one) => `${one.kind}/${one.metadata.name}`).sort()).toEqual([
      "Deployment/lr-lanterna-rubra-api",
      "Deployment/lr-lanterna-rubra-remediator",
      "Deployment/lr-lanterna-rubra-scheduler",
      "Deployment/lr-lanterna-rubra-worker",
      "Job/lr-lanterna-rubra-migrate",
      "Service/lr-lanterna-rubra-api",
      "Service/lr-lanterna-rubra-scheduler",
      "ServiceAccount/lr-lanterna-rubra",
    ]);
    // No Secret of the chart's own: the one that was named is read.
    expect(envOf(role(manifests, "worker"))).toEqual([
      "LR_BROKER_URL",
      "LR_DATABASE_URL",
      "LR_INTERNAL_TOKEN",
      "LR_ISOLATION",
      "LR_WORKER_CONCURRENCY",
    ]);
    expect(role(manifests, "worker").env?.find((one) => one.name === "LR_DATABASE_URL")?.valueFrom?.secretKeyRef?.name).toBe(
      "lanterna-rubra",
    );
    expect(role(manifests, "worker").env?.find((one) => one.name === "LR_BROKER_URL")?.value).toBe(
      "http://lr-lanterna-rubra-scheduler:8080",
    );
    // The image of the chart's own version, and an App ID given as a number kept as it was written.
    expect(role(manifests, "api").image).toMatch(/^ghcr\.io\/lanterna-rubra\/lanterna-rubra:\d+\.\d+\.\d+$/);
    expect(role(manifests, "scheduler").env?.find((one) => one.name === "LR_GITHUB_APP_ID")?.value).toBe("1234567");
  });

  test("each role is given the secrets it reads, and no other", () => {
    const manifests = render("full");
    expect(secretKeysOf(manifests, "scheduler")).toEqual(["database-url", "github-private-key", "internal-token"]);
    expect(secretKeysOf(manifests, "worker")).toEqual(["database-url", "internal-token"]);
    expect(secretKeysOf(manifests, "remediator")).toEqual(["database-url", "github-private-key", "github-write-private-key"]);
    expect(secretKeysOf(manifests, "api")).toEqual(["api-tokens", "database-url", "signin-github-client-secret"]);
    // The pod that runs recipes mounts no key, and neither does the one that people reach.
    for (const name of ["worker", "api"])
      expect((role(manifests, name).volumeMounts ?? []).map((mount) => mount.name).sort()).toEqual(["home", "tmp"]);
  });

  test("each role is given the settings it reads", () => {
    const manifests = render("full");
    const everywhere = ["LR_DATABASE_URL", "LR_GITHUB_API_URL", "LR_LOG_LEVEL"];
    const expected: Record<string, string[]> = {
      scheduler: [
        "LR_CONTROL_REF",
        "LR_CONTROL_REPO",
        "LR_GITHUB_APP_ID",
        "LR_GITHUB_INSTALLATION_ID",
        "LR_GITHUB_PRIVATE_KEY_FILE",
        "LR_INTERNAL_TOKEN",
        "LR_PROVIDER_POINTS_PER_MINUTE",
      ],
      worker: ["HTTPS_PROXY", "LR_BROKER_URL", "LR_INTERNAL_TOKEN", "LR_ISOLATION", "LR_WORKER_CONCURRENCY"],
      remediator: [
        "LR_GITHUB_APP_ID",
        "LR_GITHUB_INSTALLATION_ID",
        "LR_GITHUB_PRIVATE_KEY_FILE",
        "LR_GITHUB_WRITE_APP_ID",
        "LR_GITHUB_WRITE_INSTALLATION_ID",
        "LR_GITHUB_WRITE_PRIVATE_KEY_FILE",
        "LR_WRITE_REQUESTS_PER_HOUR",
        "LR_WRITE_REQUESTS_PER_MINUTE",
      ],
      api: [
        "LR_API_TOKENS",
        "LR_BADGES",
        "LR_PUBLIC_URL",
        "LR_SESSION_IDLE_MINUTES",
        "LR_SESSION_MAX_HOURS",
        "LR_SIGNIN_GITHUB_CLIENT_ID",
        "LR_SIGNIN_GITHUB_CLIENT_SECRET",
        "LR_SIGNIN_ORG_MEMBERS",
        "LR_SIGNIN_USERS",
      ],
    };
    for (const [name, names] of Object.entries(expected)) expect(envOf(role(manifests, name))).toEqual([...everywhere, ...names].sort());
    const api = role(manifests, "api").env ?? [];
    expect(api.find((one) => one.name === "LR_SIGNIN_USERS")?.value).toBe("alice,bob");
    expect(api.find((one) => one.name === "LR_SIGNIN_ORG_MEMBERS")?.value).toBe("false");
  });

  test("every pod of the server is held to the same limits", () => {
    const manifests = render("full");
    const pods = [
      ...["scheduler", "worker", "remediator", "api"].map(
        (name) => named(manifests, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec,
      ),
      named(manifests, "Job", "lr-lanterna-rubra-migrate").spec.template.spec,
    ];
    for (const pod of pods) {
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 10001, seccompProfile: { type: "RuntimeDefault" } });
      for (const container of [...(pod.initContainers ?? []), ...pod.containers] as Container[]) {
        expect(container.securityContext).toEqual({
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        });
        expect(container.image).toBe(
          "ghcr.io/lanterna-rubra/lanterna-rubra@sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );
      }
    }
  });

  test("the migration before an upgrade is a hook of the upgrade alone, and every pod migrates for itself besides", () => {
    const manifests = render("minimal");
    const job = named(manifests, "Job", "lr-lanterna-rubra-migrate");
    expect(job.metadata.annotations?.["helm.sh/hook"]).toBe("pre-upgrade");
    expect(job.spec.template.spec.restartPolicy).toBe("OnFailure");
    expect(job.spec.template.spec.containers[0].args).toEqual(["migrate"]);
    for (const name of ["scheduler", "worker", "remediator", "api"])
      expect(named(manifests, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec.initContainers[0].args).toEqual(["migrate"]);
    expect(render("minimal", "migration.beforeUpgrade=false").some((one) => one.kind === "Job")).toBe(false);
  });

  test("without a remediator nothing holds a key that writes", () => {
    const manifests = render("full", "remediator.enabled=false");
    expect(manifests.some((one) => one.metadata.name === "lr-lanterna-rubra-remediator")).toBe(false);
    for (const name of ["scheduler", "worker", "api"]) expect(secretKeysOf(manifests, name)).not.toContain("github-write-private-key");
  });

  test("the chart's own Secret: what is asked for, the trial database's address, and pods that follow its changes", () => {
    const manifests = render("full");
    const secret = named(manifests, "Secret", "lr-lanterna-rubra");
    expect(Object.keys(secret.stringData ?? {}).sort()).toEqual([
      "api-tokens",
      "database-url",
      "github-private-key",
      "github-write-private-key",
      "internal-token",
      "signin-github-client-secret",
    ]);
    expect(secret.stringData?.["database-url"]).toBe("postgres://lanterna:lanterna@lr-lanterna-rubra-postgres:5432/lanterna");
    const checksum = (all: Manifest[]) =>
      named(all, "Deployment", "lr-lanterna-rubra-api").spec.template.metadata.annotations["checksum/secret"];
    expect(checksum(manifests)).toMatch(/^[0-9a-f]{64}$/);
    expect(checksum(render("full", "secrets.apiTokens=admin:another"))).not.toBe(checksum(manifests));
    // A Secret that was named is not the chart's to follow.
    expect(named(render("minimal"), "Deployment", "lr-lanterna-rubra-api").spec.template.metadata.annotations).toBeUndefined();
  });

  test("the values the operations guide shows install the chart", async () => {
    const guide = await Bun.file(join(ROOT, "docs/operations.md")).text();
    const samples = [...guide.matchAll(/```yaml\n(# values\.yaml\n[\s\S]*?)```/g)].map((match) => match[1] as string);
    expect(samples.length).toBeGreaterThanOrEqual(2);
    // The first is whole. Those after it show a part, and are laid over the first as the guide says.
    const whole = join(tmpdir(), `lanterna-rubra-values-${process.pid}.yaml`);
    const part = join(tmpdir(), `lanterna-rubra-values-${process.pid}-part.yaml`);
    await Bun.write(whole, samples[0] as string);
    try {
      for (const sample of samples) {
        await Bun.write(part, sample);
        const result = helm("template", "lanterna", CHART, "-f", whole, "-f", part);
        expect(result.ok ? "" : result.err).toBe("");
        expect(result.out).toContain("kind: Deployment");
      }
      // The sample of secrets for recipes: the workers are given the variable, and no other role is.
      const manifests = Bun.YAML.parse(helm("template", "lr", CHART, "-f", whole, "-f", part).out) as (Manifest | null)[];
      const given = manifests
        .filter((one): one is Manifest => one?.kind === "Deployment")
        .filter((one) => JSON.stringify(one.spec.template.spec).includes("LR_SECRET_"))
        .map((one) => one.metadata.name);
      expect(given).toEqual(["lr-lanterna-rubra-worker"]);
      const worker = role(
        manifests.filter((one): one is Manifest => one !== null),
        "worker",
      );
      expect(worker.env?.find((one) => one.name === "LR_SECRET_QUALITY_TOKEN")).toEqual({
        name: "LR_SECRET_QUALITY_TOKEN",
        valueFrom: { secretKeyRef: { name: "recipe-secrets", key: "quality-token" } },
      });
    } finally {
      rmSync(whole, { force: true });
      rmSync(part, { force: true });
    }
  });

  test("what is missing or wrong is refused, in words", () => {
    const refused = (...args: string[]) => helm("template", "lr", CHART, ...args).err;
    expect(refused()).toContain("is required");
    expect(refused("--set", "existingSecret=x", "--set", "github.appId=1")).toContain("controlRepo.url is required");
    expect(refused("--set", "existingSecret=x", "--set", "controlRepo.url=https://github.com/example/control")).toContain(
      "github.appId is required",
    );
    expect(refused("-f", join(CHART, "ci/minimal-values.yaml"), "--set", "isolation=jail")).toContain("isolation");
    expect(refused("-f", join(CHART, "ci/minimal-values.yaml"), "--set", "wokrer.replicas=3")).toContain("wokrer");
    expect(refused("-f", join(CHART, "ci/full-values.yaml"), "--set", "secrets.githubWritePrivateKey=")).toContain(
      "secrets.githubWritePrivateKey is required",
    );
  });

  test("the network policy lets workers reach the scheduler, anyone the API, and nobody the rest", () => {
    const manifests = render("full");
    const policy = (name: string) => named(manifests, "NetworkPolicy", name).spec;
    expect(policy("lr-lanterna-rubra").ingress).toBeUndefined();
    expect(policy("lr-lanterna-rubra").podSelector.matchLabels["app.kubernetes.io/component"]).toBeUndefined();
    expect(policy("lr-lanterna-rubra-scheduler").ingress[0].from[0].podSelector.matchLabels["app.kubernetes.io/component"]).toBe("worker");
    expect(policy("lr-lanterna-rubra-api").ingress[0].from).toBeUndefined();
    expect(render("minimal").some((one) => one.kind === "NetworkPolicy")).toBe(false);
  });
});
