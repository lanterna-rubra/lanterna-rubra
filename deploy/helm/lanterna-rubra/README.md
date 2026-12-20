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

Metrics for Prometheus and traces for an OpenTelemetry collector are off until asked for:
`--set metrics.enabled=true` — and `metrics.serviceMonitor.enabled=true` where the Prometheus
operator runs — and `--set tracing.endpoint=http://otel-collector.observability:4318`.

`values.yaml` says what every value is. The guide is
[Operations](https://github.com/lanterna-rubra/lanterna-rubra/blob/main/docs/operations.md#kubernetes):
what each role does and holds, upgrading, and what must be reachable from the pods.
