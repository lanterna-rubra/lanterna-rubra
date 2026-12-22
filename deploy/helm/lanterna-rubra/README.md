# Lanterna Rubra

The server of [Lanterna Rubra](https://github.com/lanterna-rubra/lanterna-rubra) on Kubernetes,
with each role in a Deployment of its own: one scheduler, any number of workers, one remediator
and one API server. PostgreSQL is yours to provide.

```bash
kubectl create namespace lanterna-rubra
kubectl -n lanterna-rubra create secret generic lanterna-rubra \
  --from-literal=database-url='postgres://user:password@host:5432/lanterna' \
  --from-literal=internal-token="$(openssl rand -hex 24)" \
  --from-literal=api-tokens="admin:$(openssl rand -hex 24)" \
  --from-file=github-private-key=./github-app.pem

helm install lanterna oci://ghcr.io/lanterna-rubra/charts/lanterna-rubra \
  --namespace lanterna-rubra \
  --set controlRepo.url=https://github.com/your-organization/lanterna-control \
  --set github.appId=1234567 \
  --set existingSecret=lanterna-rubra
```

With a connection at Azure DevOps, the Secret holds its two tokens — `azure-devops-token`,
which the scheduler reads with, and `azure-devops-write-token`, which the remediator alone is
given — and the chart is told so: `--set azureDevOps.enabled=true --set azureDevOps.write=true`.
Where every connection is there, `github.appId` and the App's key are left out. A service
principal of Microsoft Entra ID takes the place of either token: `azureDevOps.principal.tenantId`
and `.clientId` with `azure-devops-client-secret` in the Secret — or, with
`azureDevOps.principal.certificate=true`, `azure-devops-certificate` — and
`azureDevOps.writePrincipal` with `azure-devops-write-client-secret` or
`azure-devops-write-certificate` for the remediator.

Metrics for Prometheus and traces for an OpenTelemetry collector are off until asked for:
`--set metrics.enabled=true` — and `metrics.serviceMonitor.enabled=true` where the Prometheus
operator runs — and `--set tracing.endpoint=http://otel-collector.observability:4318`.

The number of workers is `worker.replicas`. Where the cluster has [KEDA](https://keda.sh) and
a Prometheus that reads the metrics, it can follow the work there is instead — none or one
between runs, more during one: `--set worker.autoscaling.enabled=true` and
`--set worker.autoscaling.prometheus.serverAddress=http://prometheus-operated.monitoring:9090`.

Where TLS is inspected on the way out of the cluster, or a server the installation talks to
has a certificate of an authority of your own, every role is given that authority's
certificates: `--set-file caCertificates.pem=./your-authority.pem`, or
`--set caCertificates.existingConfigMap=<name>` for a ConfigMap that already holds them.

`values.yaml` says what every value is. The guide is
[Operations](https://github.com/lanterna-rubra/lanterna-rubra/blob/main/docs/operations.md#kubernetes):
what each role does and holds, upgrading, and what must be reachable from the pods.
