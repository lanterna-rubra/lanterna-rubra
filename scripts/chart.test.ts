/**
 * The Helm chart, rendered and read: that it carries the version of the product, that each role
 * is given what it reads and no more, and that every pod is held to the same limits.
 *
 * Rendering needs `helm`. Where there is none the tests that render are skipped, and say so.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CHART = join(ROOT, "deploy/helm/lanterna-rubra");
const HELM = Bun.which("helm");
if (!HELM) console.warn("helm is not installed: the tests that render the chart are NOT run.");
const KUBECTL = Bun.which("kubectl");
if (!KUBECTL) console.warn("kubectl is not installed: the tests that build the Kubernetes files are NOT run.");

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
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean }[];
}
interface Manifest {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string>; labels?: Record<string, string> };
  spec?: any;
  data?: Record<string, string>;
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
      "LR_WORKER_STOP_SECONDS",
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
    // The headers the collector of traces asks for go to every role: every role sends it spans.
    expect(secretKeysOf(manifests, "scheduler")).toEqual(["database-url", "github-private-key", "internal-token", "otlp-headers"]);
    expect(secretKeysOf(manifests, "worker")).toEqual(["database-url", "internal-token", "otlp-headers"]);
    expect(secretKeysOf(manifests, "remediator")).toEqual([
      "database-url",
      "github-private-key",
      "github-write-private-key",
      "otlp-headers",
    ]);
    expect(secretKeysOf(manifests, "api")).toEqual(["api-tokens", "database-url", "otlp-headers", "signin-github-client-secret"]);
    // The pod that runs recipes mounts no key, and neither does the one that people reach.
    for (const name of ["worker", "api"])
      expect((role(manifests, name).volumeMounts ?? []).map((mount) => mount.name).sort()).toEqual(["home", "tmp"]);
  });

  test("each role is given the settings it reads", () => {
    const manifests = render("full");
    const everywhere = [
      "LR_DATABASE_URL",
      "LR_GITHUB_API_URL",
      "LR_LOG_LEVEL",
      "LR_METRICS_PORT",
      "LR_TRACE_JOB_RATIO",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "OTEL_RESOURCE_ATTRIBUTES",
      "OTEL_SERVICE_NAME",
    ];
    const expected: Record<string, string[]> = {
      scheduler: [
        "LR_CONTROL_REF",
        "LR_CONTROL_REPO",
        "LR_GITHUB_APP_ID",
        "LR_GITHUB_INSTALLATION_ID",
        "LR_GITHUB_PRIVATE_KEY_FILE",
        "LR_INTERNAL_TOKEN",
      ],
      worker: ["HTTPS_PROXY", "LR_BROKER_URL", "LR_INTERNAL_TOKEN", "LR_ISOLATION", "LR_WORKER_CONCURRENCY", "LR_WORKER_STOP_SECONDS"],
      remediator: [
        "LR_GITHUB_APP_ID",
        "LR_GITHUB_INSTALLATION_ID",
        "LR_GITHUB_PRIVATE_KEY_FILE",
        "LR_GITHUB_WRITE_APP_ID",
        "LR_GITHUB_WRITE_INSTALLATION_ID",
        "LR_GITHUB_WRITE_PRIVATE_KEY_FILE",
      ],
      api: ["LR_API_TOKENS", "LR_PUBLIC_URL", "LR_SIGNIN_GITHUB_CLIENT_ID", "LR_SIGNIN_GITHUB_CLIENT_SECRET"],
    };
    for (const [name, names] of Object.entries(expected)) expect(envOf(role(manifests, name))).toEqual([...everywhere, ...names].sort());
  });

  test("the nine settings that are the control repo's: no role is given one, and a value that used to set one is refused", () => {
    const MOVED = [
      "LR_PROVIDER_POINTS_PER_MINUTE",
      "LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE",
      "LR_WRITE_REQUESTS_PER_MINUTE",
      "LR_WRITE_REQUESTS_PER_HOUR",
      "LR_SIGNIN_USERS",
      "LR_SIGNIN_ORG_MEMBERS",
      "LR_SESSION_IDLE_MINUTES",
      "LR_SESSION_MAX_HOURS",
      "LR_BADGES",
    ];
    // A process that is given one does not start: the chart must never hand one over.
    for (const values of ["minimal", "full"] as const)
      for (const name of ["scheduler", "worker", "remediator", "api"])
        expect(envOf(role(render(values), name)).filter((one) => MOVED.includes(one))).toEqual([]);

    const refused = (set: string) => helm("template", "lr", CHART, "-f", join(CHART, "ci/minimal-values.yaml"), "--set", set).err;
    // The schema knows none of these any more.
    for (const [set, where] of [
      ["badges=true", "'badges'"],
      ["signIn.users={alice}", "'users'"],
      ["signIn.organizationMembers=false", "'organizationMembers'"],
      ["signIn.sessionIdleMinutes=60", "'sessionIdleMinutes'"],
      ["signIn.sessionMaxHours=24", "'sessionMaxHours'"],
      ["azureDevOps.requestsPerMinute=120", "'requestsPerMinute'"],
    ] as const) {
      expect(refused(set)).toContain("additional properties");
      expect(refused(set)).toContain(where);
    }
    // A role takes any key, so these are refused in words of the chart's own, with where the setting is.
    for (const [set, field] of [
      ["scheduler.providerPointsPerMinute=300", "pacePerMinute of a connection"],
      ["remediator.writeRequestsPerMinute=10", "remediation.requestsPerMinute"],
      ["remediator.writeRequestsPerHour=100", "remediation.requestsPerHour"],
    ] as const)
      expect(refused(set)).toContain(
        `${set.split("=")[0]}: no longer a value of the chart. This setting is ${field} in the control repo's lanterna-rubra.yml`,
      );
  });

  test("metrics and traces: off unless asked for; asked for, a port on every role, one name for all of them, and a rule for who may read", () => {
    const off = render("minimal");
    expect(off.some((one) => one.kind === "ServiceMonitor" || one.metadata.name.endsWith("-metrics"))).toBe(false);
    for (const name of ["scheduler", "worker", "remediator", "api"]) {
      expect(
        envOf(role(off, name)).filter((one) => one.startsWith("OTEL_") || one === "LR_METRICS_PORT" || one === "LR_TRACE_JOB_RATIO"),
      ).toEqual([]);
      expect(named(off, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec.containers[0].ports).toEqual([
        { name: "http", containerPort: 8080 },
      ]);
    }

    const on = render("full");
    for (const name of ["scheduler", "worker", "remediator", "api"]) {
      const container = named(on, "Deployment", `lr-lanterna-rubra-${name}`).spec.template.spec.containers[0];
      expect(container.ports).toEqual([
        { name: "http", containerPort: 8080 },
        { name: "metrics", containerPort: 9464 },
      ]);
      const env = (container as Container).env ?? [];
      expect(env.find((one) => one.name === "LR_METRICS_PORT")?.value).toBe("9464");
      expect(env.find((one) => one.name === "OTEL_EXPORTER_OTLP_ENDPOINT")?.value).toBe("http://otel-collector.observability:4318");
      expect(env.find((one) => one.name === "LR_TRACE_JOB_RATIO")?.value).toBe("0");
      expect(env.find((one) => one.name === "OTEL_SERVICE_NAME")?.value).toBe("standards");
      // The headers may hold a key: they come from the Secret, and are written in no Deployment.
      expect(env.find((one) => one.name === "OTEL_EXPORTER_OTLP_HEADERS")?.valueFrom?.secretKeyRef?.key).toBe("otlp-headers");
    }
    // The migration serves and sends nothing.
    expect(envOf(named(on, "Job", "lr-lanterna-rubra-migrate").spec.template.spec.containers[0])).toEqual(["LR_DATABASE_URL"]);

    // A Service with no address of its own: asked for by name, it gives every pod, and a pod is what is read.
    const service = named(on, "Service", "lr-lanterna-rubra-metrics");
    expect(service.spec.clusterIP).toBe("None");
    expect(service.spec.ports).toEqual([{ name: "metrics", port: 9464, targetPort: "metrics" }]);
    const monitor = named(on, "ServiceMonitor", "lr-lanterna-rubra");
    expect(monitor.metadata.labels?.release).toBe("prometheus");
    expect(monitor.spec.endpoints).toEqual([{ port: "metrics", path: "/metrics", interval: "30s" }]);
    for (const [label, value] of Object.entries(monitor.spec.selector.matchLabels as Record<string, string>))
      expect(service.metadata.labels?.[label]).toBe(value);
    // With the policies on, whoever was named reaches the metrics port, and that rule opens no other.
    const policy = named(on, "NetworkPolicy", "lr-lanterna-rubra-metrics");
    expect(policy.spec.policyTypes).toEqual(["Ingress"]);
    expect(policy.spec.ingress).toEqual([
      {
        ports: [{ port: "metrics" }],
        from: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } },
            podSelector: { matchLabels: { "app.kubernetes.io/name": "prometheus" } },
          },
        ],
      },
    ]);
    // Without the operator's kind, no ServiceMonitor is asked of the cluster.
    expect(render("full", "metrics.serviceMonitor.enabled=false").some((one) => one.kind === "ServiceMonitor")).toBe(false);
  });

  test("the number of workers: set by hand unless asked; asked, KEDA's to change, on the work there is", () => {
    const byHand = render("minimal");
    expect(byHand.some((one) => one.kind === "ScaledObject")).toBe(false);
    expect(named(byHand, "Deployment", "lr-lanterna-rubra-worker").spec.replicas).toBe(2);
    // A pod is given 120 seconds to go in; the worker gives back what it holds thirty before.
    const stopSeconds = (manifests: Manifest[]) =>
      role(manifests, "worker").env?.find((one) => one.name === "LR_WORKER_STOP_SECONDS")?.value;
    expect(named(byHand, "Deployment", "lr-lanterna-rubra-worker").spec.template.spec.terminationGracePeriodSeconds).toBe(120);
    expect(stopSeconds(byHand)).toBe("90");
    expect(stopSeconds(render("minimal", "worker.terminationGracePeriodSeconds=600"))).toBe("570");
    expect(stopSeconds(render("minimal", "worker.terminationGracePeriodSeconds=10"))).toBe("1");

    const scaled = render("full");
    const object = named(scaled, "ScaledObject", "lr-lanterna-rubra-worker");
    expect(object.spec).toEqual({
      scaleTargetRef: { name: "lr-lanterna-rubra-worker" },
      minReplicaCount: 0,
      maxReplicaCount: 20,
      pollingInterval: 15,
      cooldownPeriod: 300,
      // The number set by hand is what there is while the metric cannot be read.
      fallback: { failureThreshold: 3, replicas: 5 },
      advanced: { horizontalPodAutoscalerConfig: { behavior: { scaleDown: { stabilizationWindowSeconds: 300 } } } },
      triggers: [
        {
          type: "prometheus",
          metricType: "AverageValue",
          metadata: {
            serverAddress: "http://prometheus-operated.monitoring:9090",
            query: 'max(lr_worker_slots_wanted{namespace="lanterna-rubra"})',
            // A worker for every `worker.concurrency` of them.
            threshold: "8",
            // No answer is an error, not a nought.
            ignoreNullValues: "false",
            authModes: "bearer",
          },
          authenticationRef: { name: "prometheus-reader" },
        },
      ],
    });
    // Nothing an upgrade would set the number back with — and only the workers are anybody else's to count.
    expect("replicas" in named(scaled, "Deployment", "lr-lanterna-rubra-worker").spec).toBe(false);
    expect(named(scaled, "Deployment", "lr-lanterna-rubra-scheduler").spec.replicas).toBe(2);

    const refused = (...set: string[]) =>
      helm("template", "lr", CHART, "-f", join(CHART, "ci/minimal-values.yaml"), ...set.flatMap((one) => ["--set", one])).err;
    const on = [
      "worker.autoscaling.enabled=true",
      "metrics.enabled=true",
      "worker.autoscaling.prometheus.serverAddress=http://prometheus:9090",
    ];
    expect(refused(...on)).toBe("");
    expect(refused(on[0] as string, on[2] as string)).toContain("worker.autoscaling.enabled needs metrics.enabled");
    expect(refused(on[0] as string, on[1] as string)).toContain("worker.autoscaling.prometheus.serverAddress is required");
    expect(refused(...on, "worker.autoscaling.minReplicas=11")).toContain("minReplicas (11) is above worker.autoscaling.maxReplicas (10)");
    expect(refused(...on, "worker.autoscaling.minReplica=0")).toContain("minReplica");
  });

  test.skipIf(!KUBECTL)("the Kubernetes files with the autoscaling component say what the chart renders", () => {
    // A kustomization names what it builds on by a path relative to itself.
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "lr-kustomize-")));
    try {
      const kubernetes = relative(directory, join(ROOT, "deploy/kubernetes"));
      const build = (base: string, component: boolean): Manifest[] => {
        writeFileSync(
          join(directory, "kustomization.yaml"),
          `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [${kubernetes}/${base}]\n${
            component ? `components: [${kubernetes}/components/worker-autoscaling]\n` : ""
          }`,
        );
        const result = Bun.spawnSync([KUBECTL as string, "kustomize", directory, "--load-restrictor", "LoadRestrictionsNone"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        return (Bun.YAML.parse(result.stdout.toString()) as (Manifest | null)[]).filter((one): one is Manifest => one !== null);
      };
      for (const base of ["base", "trial"]) {
        const plain = build(base, false);
        expect(plain.some((one) => one.kind === "ScaledObject")).toBe(false);
        expect(named(plain, "Deployment", "worker").spec.replicas).toBe(2);

        const scaled = build(base, true);
        expect("replicas" in named(scaled, "Deployment", "worker").spec).toBe(false);
        expect(named(scaled, "Deployment", "scheduler").spec.replicas).toBe(1);
        // Everything else is as it was.
        expect(scaled.filter((one) => one.kind !== "ScaledObject").length).toBe(plain.length);

        // What the chart renders by default, for the Prometheus these files name.
        const chart = render(
          "minimal",
          "worker.autoscaling.enabled=true",
          "metrics.enabled=true",
          "worker.autoscaling.prometheus.serverAddress=http://prometheus.monitoring:9090",
        );
        const rendered = named(chart, "ScaledObject", "lr-lanterna-rubra-worker").spec;
        expect(named(scaled, "ScaledObject", "worker").spec).toEqual({ ...rendered, scaleTargetRef: { name: "worker" } });
        // The time a worker stops in, where it is set, comes from the same ConfigMap as its other settings.
        const env = named(scaled, "Deployment", "worker").spec.template.spec.containers[0].env as Env[];
        expect(env.some((one) => one.name === "LR_WORKER_STOP_SECONDS")).toBe(true);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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

  test("certificate authorities of the installation's own: none unless given; given, a file and its name for every role", () => {
    const ROLES = ["scheduler", "worker", "remediator", "api"];
    const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    const pod = (manifests: Manifest[], name: string) => named(manifests, "Deployment", `lr-lanterna-rubra-${name}`).spec.template;
    const given = (manifests: Manifest[], name: string) =>
      (role(manifests, name).env ?? []).find((one) => one.name === "NODE_EXTRA_CA_CERTS");

    const plain = render("minimal");
    expect(plain.some((one) => one.kind === "ConfigMap")).toBe(false);
    for (const name of ROLES) {
      expect(given(plain, name)).toBeUndefined();
      expect((pod(plain, name).spec.volumes as { name: string }[]).map((one) => one.name)).not.toContain("ca-certificates");
    }

    // As text: the chart keeps it, and a change to it starts the pods again.
    const kept = render("minimal", `caCertificates.pem=${PEM}`);
    expect(named(kept, "ConfigMap", "lr-lanterna-rubra-ca").data).toEqual({ "ca.pem": `${PEM}\n` });
    const other = render("minimal", `caCertificates.pem=${PEM.replace("MIIB", "MIIC")}`);
    for (const name of ROLES) {
      expect(given(kept, name)?.value).toBe("/etc/lanterna-rubra/ca/ca.pem");
      expect(role(kept, name).volumeMounts).toContainEqual({
        name: "ca-certificates",
        mountPath: "/etc/lanterna-rubra/ca",
        readOnly: true,
      });
      expect(pod(kept, name).spec.volumes).toContainEqual({
        name: "ca-certificates",
        configMap: { name: "lr-lanterna-rubra-ca", items: [{ key: "ca.pem", path: "ca.pem" }] },
      });
      const sum = pod(kept, name).metadata.annotations["checksum/ca-certificates"];
      expect(sum).toMatch(/^[0-9a-f]{64}$/);
      expect(pod(other, name).metadata.annotations["checksum/ca-certificates"]).not.toBe(sum);
    }

    // As a ConfigMap of the installation's: named, under its own key, and none made.
    const named_ = render("minimal", "caCertificates.existingConfigMap=corporate-ca", "caCertificates.key=bundle.crt");
    expect(named_.some((one) => one.kind === "ConfigMap")).toBe(false);
    for (const name of ROLES) {
      expect(given(named_, name)?.value).toBe("/etc/lanterna-rubra/ca/ca.pem");
      expect(pod(named_, name).spec.volumes).toContainEqual({
        name: "ca-certificates",
        configMap: { name: "corporate-ca", items: [{ key: "bundle.crt", path: "ca.pem" }] },
      });
    }

    const refused = (...set: string[]) =>
      helm("template", "lr", CHART, "-f", join(CHART, "ci/minimal-values.yaml"), ...set.flatMap((one) => ["--set", one])).err;
    expect(refused(`caCertificates.pem=${PEM}`, "caCertificates.existingConfigMap=corporate-ca")).toContain(
      "caCertificates: give pem or existingConfigMap, not both",
    );
    expect(refused("caCertificates.pem=not a certificate")).toContain("caCertificates.pem holds no certificate");
  });

  test.skipIf(!KUBECTL)("the Kubernetes files with the certificates component hand every role the same file", () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "lr-kustomize-")));
    try {
      const kubernetes = relative(directory, join(ROOT, "deploy/kubernetes"));
      for (const base of ["base", "trial"]) {
        writeFileSync(
          join(directory, "kustomization.yaml"),
          `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [${kubernetes}/${base}]\ncomponents: [${kubernetes}/components/ca-certificates]\n`,
        );
        const result = Bun.spawnSync([KUBECTL as string, "kustomize", directory, "--load-restrictor", "LoadRestrictionsNone"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        const built = (Bun.YAML.parse(result.stdout.toString()) as (Manifest | null)[]).filter((one): one is Manifest => one !== null);
        for (const name of ["scheduler", "worker", "remediator", "api"]) {
          const spec = named(built, "Deployment", name).spec.template.spec;
          const container = spec.containers[0] as Container;
          expect(container.env).toContainEqual({ name: "NODE_EXTRA_CA_CERTS", value: "/etc/lanterna-rubra/ca/ca.pem" });
          expect(container.volumeMounts).toContainEqual({ name: "ca-certificates", mountPath: "/etc/lanterna-rubra/ca", readOnly: true });
          expect(spec.volumes).toContainEqual({ name: "ca-certificates", configMap: { name: "lanterna-rubra-ca" } });
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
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

  test("Azure DevOps: the token that reads goes to the scheduler, the one that writes to the remediator, and neither to anybody else", () => {
    const ado = ["azureDevOps.enabled=true", "azureDevOps.write=true"];
    const tokens = ["secrets.azureDevOpsToken=not-a-token", "secrets.azureDevOpsWriteToken=not-a-token"];
    const manifests = render("full", ...ado, ...tokens);
    const azure = (name: string) => secretKeysOf(manifests, name).filter((key) => key.startsWith("azure-devops"));
    expect(azure("scheduler")).toEqual(["azure-devops-token"]);
    expect(azure("remediator")).toEqual(["azure-devops-write-token"]);
    expect(azure("worker")).toEqual([]);
    expect(azure("api")).toEqual([]);
    const settings = (name: string) => envOf(role(manifests, name)).filter((one) => one.startsWith("LR_AZURE_DEVOPS"));
    expect(settings("scheduler")).toEqual(["LR_AZURE_DEVOPS_TOKEN_FILE"]);
    expect(settings("remediator")).toEqual(["LR_AZURE_DEVOPS_WRITE_TOKEN_FILE"]);
    expect([...settings("worker"), ...settings("api")]).toEqual([]);
    expect(Object.keys(named(manifests, "Secret", "lr-lanterna-rubra").stringData ?? {})).toEqual(
      expect.arrayContaining(["azure-devops-token", "azure-devops-write-token", "github-private-key"]),
    );

    // Service principals in place of the tokens: one that signs in with a secret, one with a certificate.
    const principals = render(
      "full",
      ...ado,
      "azureDevOps.principal.tenantId=tenant",
      "azureDevOps.principal.clientId=reader",
      "azureDevOps.writePrincipal.tenantId=tenant",
      "azureDevOps.writePrincipal.clientId=writer",
      "azureDevOps.writePrincipal.certificate=true",
      "azureDevOps.loginUrl=https://login.example",
      "secrets.azureDevOpsClientSecret=not-a-secret",
      "secrets.azureDevOpsWriteCertificate=not-a-certificate",
    );
    const held = (name: string) => secretKeysOf(principals, name).filter((key) => key.startsWith("azure-devops"));
    expect(held("scheduler")).toEqual(["azure-devops-client-secret"]);
    expect(held("remediator")).toEqual(["azure-devops-write-certificate"]);
    expect([...held("worker"), ...held("api")]).toEqual([]);
    const told = (name: string) =>
      Object.fromEntries(
        ((role(principals, name).env ?? []) as Array<{ name: string; value?: string }>)
          .filter((one) => one.name.startsWith("LR_AZURE_DEVOPS") && !one.name.endsWith("REQUESTS_PER_MINUTE"))
          .map((one) => [one.name, one.value]),
      );
    expect(told("scheduler")).toEqual({
      LR_AZURE_DEVOPS_TENANT_ID: "tenant",
      LR_AZURE_DEVOPS_CLIENT_ID: "reader",
      LR_AZURE_DEVOPS_CLIENT_SECRET_FILE: "/run/secrets/lanterna-rubra/azure-devops-client-secret",
      LR_AZURE_DEVOPS_LOGIN_URL: "https://login.example",
    });
    expect(told("remediator")).toEqual({
      LR_AZURE_DEVOPS_WRITE_TENANT_ID: "tenant",
      LR_AZURE_DEVOPS_WRITE_CLIENT_ID: "writer",
      LR_AZURE_DEVOPS_WRITE_CERTIFICATE_FILE: "/run/secrets/lanterna-rubra/azure-devops-write-certificate",
      LR_AZURE_DEVOPS_LOGIN_URL: "https://login.example",
    });
    expect([...Object.keys(told("worker")), ...Object.keys(told("api"))]).toEqual([]);
    const kept = Object.keys(named(principals, "Secret", "lr-lanterna-rubra").stringData ?? {}).filter((key) =>
      key.startsWith("azure-devops"),
    );
    expect(kept.sort()).toEqual(["azure-devops-client-secret", "azure-devops-write-certificate"]);

    // Read only: nothing anywhere holds a token that writes there.
    const reads = render("full", "azureDevOps.enabled=true", "secrets.azureDevOpsToken=not-a-token");
    for (const name of ["scheduler", "worker", "remediator", "api"])
      expect(secretKeysOf(reads, name)).not.toContain("azure-devops-write-token");
    expect(Object.keys(named(reads, "Secret", "lr-lanterna-rubra").stringData ?? {})).not.toContain("azure-devops-write-token");

    // Every connection there: no App is asked for, and no key of one is mounted.
    const alone = helm(
      "template",
      "lr",
      CHART,
      ...["controlRepo.url=https://dev.azure.com/example/standards/_git/control", "existingSecret=lanterna-rubra", ...ado].flatMap(
        (one) => ["--set", one],
      ),
    );
    expect(alone.err).toBe("");
    const only = (Bun.YAML.parse(alone.out) as (Manifest | null)[]).filter((one): one is Manifest => one !== null);
    expect(secretKeysOf(only, "scheduler")).toEqual(["azure-devops-token", "database-url", "internal-token"]);
    expect(secretKeysOf(only, "remediator")).toEqual(["azure-devops-write-token", "database-url"]);
    for (const name of ["scheduler", "remediator"]) expect(envOf(role(only, name)).filter((one) => one.includes("GITHUB"))).toEqual([]);

    // Unless told, nothing of it is there at all.
    const without = render("full");
    for (const name of ["scheduler", "worker", "remediator", "api"]) {
      expect(envOf(role(without, name)).filter((one) => one.includes("AZURE"))).toEqual([]);
      expect(secretKeysOf(without, name).filter((key) => key.startsWith("azure"))).toEqual([]);
    }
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
      "otlp-headers",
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
      const laidOver = async (holding: string): Promise<Manifest[]> => {
        const sample = samples.find((one) => one.includes(holding));
        expect(sample, holding).toBeDefined();
        await Bun.write(part, sample as string);
        return (Bun.YAML.parse(helm("template", "lr", CHART, "-f", whole, "-f", part).out) as (Manifest | null)[]).filter(
          (one): one is Manifest => one !== null,
        );
      };
      // The sample of metrics: every role serves them, and there is something to point a Prometheus at.
      const measured = await laidOver("serviceMonitor:");
      expect(measured.filter((one) => one.kind === "ServiceMonitor").map((one) => one.metadata.name)).toEqual(["lr-lanterna-rubra"]);
      for (const name of ["scheduler", "worker", "remediator", "api"])
        expect(role(measured, name).env?.find((one) => one.name === "LR_METRICS_PORT")?.value).toBe("9464");
      // The sample of traces: every role is told where the collector is.
      const traced = await laidOver("tracing:");
      for (const name of ["scheduler", "worker", "remediator", "api"])
        expect(role(traced, name).env?.find((one) => one.name === "OTEL_EXPORTER_OTLP_ENDPOINT")?.value).toBe(
          "http://otel-collector.observability:4318",
        );
      // The sample of workers that follow the work: KEDA is told what to scale, and where to read.
      const scaled = await laidOver("autoscaling:");
      const object = named(scaled, "ScaledObject", "lr-lanterna-rubra-worker").spec;
      expect(object.triggers[0].metadata.serverAddress).toBe("http://prometheus-operated.monitoring:9090");
      expect([object.minReplicaCount, object.maxReplicaCount, object.fallback.replicas]).toEqual([1, 10, 2]);
      // The sample of secrets for recipes: the workers are given the variable, and no other role is.
      const manifests = await laidOver("LR_SECRET_");
      const given = manifests
        .filter((one): one is Manifest => one?.kind === "Deployment")
        .filter((one) => JSON.stringify(one.spec.template.spec).includes("LR_SECRET_"))
        .map((one) => one.metadata.name);
      expect(given).toEqual(["lr-lanterna-rubra-worker"]);
      const worker = role(manifests, "worker");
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
    const azure = ["-f", join(CHART, "ci/full-values.yaml"), "--set", "azureDevOps.enabled=true"];
    expect(refused(...azure)).toContain("secrets.azureDevOpsToken is required with azureDevOps.enabled");
    expect(refused(...azure, "--set", "secrets.azureDevOpsToken=x", "--set", "azureDevOps.write=true")).toContain(
      "secrets.azureDevOpsWriteToken is required with azureDevOps.write",
    );
    expect(refused(...azure, "--set", "azureDevOps.principal.clientId=reader")).toContain(
      "azureDevOps.principal.tenantId is required with azureDevOps.principal.clientId",
    );
    expect(refused(...azure, "--set", "azureDevOps.principal.clientId=reader", "--set", "azureDevOps.principal.tenantId=tenant")).toContain(
      "secrets.azureDevOpsClientSecret is required with azureDevOps.enabled",
    );
    // A remediator with nothing to write with would not start: said here, not in a pod's log.
    expect(
      refused(
        "--set",
        "existingSecret=x",
        "--set",
        "controlRepo.url=https://dev.azure.com/o/p/_git/c",
        "--set",
        "azureDevOps.enabled=true",
      ),
    ).toContain("remediator.enabled needs credentials that write");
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
