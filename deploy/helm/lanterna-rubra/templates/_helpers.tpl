{{/* The chart's name, and the name of everything a release makes. */}}
{{- define "lanterna-rubra.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 50 | trimSuffix "-" }}
{{- end }}

{{- define "lanterna-rubra.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 50 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 50 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "lanterna-rubra.selectorLabels" -}}
app.kubernetes.io/name: {{ include "lanterna-rubra.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "lanterna-rubra.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "lanterna-rubra.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* By digest when one is given, else by tag; the tag is the chart's own version unless named. */}}
{{- define "lanterna-rubra.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}
{{- end }}

{{- define "lanterna-rubra.secretName" -}}
{{- .Values.existingSecret | default (include "lanterna-rubra.fullname" .) }}
{{- end }}

{{- define "lanterna-rubra.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- .Values.serviceAccount.name | default (include "lanterna-rubra.fullname" .) }}
{{- else }}
{{- .Values.serviceAccount.name | default "default" }}
{{- end }}
{{- end }}

{{/* An ID as text: `--set github.appId=1234567` arrives as a number, and must not become 1.234567e+06. */}}
{{- define "lanterna-rubra.id" -}}
{{- if kindIs "string" . }}{{ . }}{{ else }}{{ int64 . }}{{ end }}
{{- end }}

{{- define "lanterna-rubra.trialDatabaseUrl" -}}
postgres://lanterna:lanterna@{{ include "lanterna-rubra.fullname" . }}-postgres:5432/lanterna
{{- end }}

{{/* What every pod is held to: not root, and no token for the cluster's API. */}}
{{- define "lanterna-rubra.podSpec" -}}
serviceAccountName: {{ include "lanterna-rubra.serviceAccountName" . }}
# Nothing here talks to the cluster's API, and recipe code must not find a token for it.
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  fsGroup: 10001
  seccompProfile: { type: RuntimeDefault }
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}

{{- define "lanterna-rubra.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end }}

{{/* Brings the schema up to date. Migrations take turns: whichever comes first migrates. */}}
{{- define "lanterna-rubra.migrateContainer" -}}
- name: migrate
  image: {{ include "lanterna-rubra.image" . }}
  imagePullPolicy: {{ .Values.image.pullPolicy }}
  args: [migrate]
  env:
    - name: LR_DATABASE_URL
      valueFrom:
        secretKeyRef: { name: {{ include "lanterna-rubra.secretName" . }}, key: database-url }
  securityContext:
    {{- include "lanterna-rubra.containerSecurityContext" . | nindent 4 }}
{{- end }}

{{/*
The ConfigMap that holds certificate authorities of the installation's own: the one that is
named, or the chart's. Nothing where none are given.
*/}}
{{- define "lanterna-rubra.caConfigMap" -}}
{{- if and .Values.caCertificates.pem .Values.caCertificates.existingConfigMap -}}
{{- fail "caCertificates: give pem or existingConfigMap, not both" -}}
{{- end -}}
{{- if .Values.caCertificates.existingConfigMap -}}
{{- .Values.caCertificates.existingConfigMap -}}
{{- else if .Values.caCertificates.pem -}}
{{- if not (contains "-----BEGIN CERTIFICATE-----" .Values.caCertificates.pem) -}}
{{- fail "caCertificates.pem holds no certificate: it must be PEM text, one or more blocks that begin with -----BEGIN CERTIFICATE-----" -}}
{{- end -}}
{{- include "lanterna-rubra.fullname" . }}-ca
{{- end -}}
{{- end }}

{{/* The settings of each role. A role is given only the ones it reads. */}}
{{- define "lanterna-rubra.env.common" -}}
- name: LR_DATABASE_URL
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" . }}, key: database-url }
{{- if include "lanterna-rubra.caConfigMap" . }}
# Read by the runtime when the process starts, and checked by the server: one that cannot be
# read stops the start.
- name: NODE_EXTRA_CA_CERTS
  value: /etc/lanterna-rubra/ca/ca.pem
{{- end }}
{{- with .Values.github.apiUrl }}
- name: LR_GITHUB_API_URL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.logLevel }}
- name: LR_LOG_LEVEL
  value: {{ . | quote }}
{{- end }}
{{- if .Values.metrics.enabled }}
- name: LR_METRICS_PORT
  value: {{ .Values.metrics.port | quote }}
{{- end }}
{{- with .Values.tracing.endpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . | quote }}
# What the collector asks for, where it asks for anything: a key of the Secret that need not be there.
- name: OTEL_EXPORTER_OTLP_HEADERS
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" $ }}, key: otlp-headers, optional: true }
{{- if not (kindIs "invalid" $.Values.tracing.jobRatio) }}
- name: LR_TRACE_JOB_RATIO
  value: {{ $.Values.tracing.jobRatio | quote }}
{{- end }}
{{- with $.Values.tracing.serviceName }}
- name: OTEL_SERVICE_NAME
  value: {{ . | quote }}
{{- end }}
{{- with $.Values.tracing.resourceAttributes }}
- name: OTEL_RESOURCE_ATTRIBUTES
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/* The App is required, unless every connection is at Azure DevOps. */}}
{{- define "lanterna-rubra.env.githubApp" -}}
{{- if or .Values.github.appId (not .Values.azureDevOps.enabled) -}}
- name: LR_GITHUB_APP_ID
  value: {{ include "lanterna-rubra.id" (required "github.appId is required: the ID of the GitHub App (or azureDevOps.enabled, where every connection is at Azure DevOps)" .Values.github.appId) | quote }}
{{- with .Values.github.installationId }}
- name: LR_GITHUB_INSTALLATION_ID
  value: {{ include "lanterna-rubra.id" . | quote }}
{{- end }}
- name: LR_GITHUB_PRIVATE_KEY_FILE
  value: /run/secrets/lanterna-rubra/github-private-key
{{- end }}
{{- end }}

{{/*
The service principal Azure DevOps is asked as, where one is named in place of a token: the one
that reads, or with "write" the remediator's.
*/}}
{{- define "lanterna-rubra.azurePrincipal" -}}
{{- $principal := (ternary .root.Values.azureDevOps.writePrincipal .root.Values.azureDevOps.principal .write) | default dict }}
{{- if $principal.clientId }}
{{- $where := ternary "azureDevOps.writePrincipal" "azureDevOps.principal" .write }}
{{- $tenant := required (printf "%s.tenantId is required with %s.clientId: the directory the principal is of" $where $where) $principal.tenantId }}
{{- toJson (dict "tenantId" $tenant "clientId" $principal.clientId "certificate" (eq (toString $principal.certificate) "true")) }}
{{- end }}
{{- end }}

{{/* The key of the Secret that holds what Azure DevOps is asked with: a token, or a principal's secret or certificate. */}}
{{- define "lanterna-rubra.azureKey" -}}
{{- $principal := include "lanterna-rubra.azurePrincipal" . }}
{{- $what := "token" }}
{{- if $principal }}
{{- $what = ternary "certificate" "client-secret" (fromJson $principal).certificate }}
{{- end }}
{{- printf "azure-devops-%s%s" (ternary "write-" "" .write) $what }}
{{- end }}

{{/* What a role is told of Azure DevOps' credentials: where the file is, and for a principal who it is. */}}
{{- define "lanterna-rubra.env.azureDevOps" -}}
{{- $prefix := ternary "LR_AZURE_DEVOPS_WRITE" "LR_AZURE_DEVOPS" .write }}
{{- $file := printf "/run/secrets/lanterna-rubra/%s" (include "lanterna-rubra.azureKey" .) }}
{{- $principal := include "lanterna-rubra.azurePrincipal" . }}
{{- if $principal }}
{{- $who := fromJson $principal }}
- name: {{ $prefix }}_TENANT_ID
  value: {{ $who.tenantId | quote }}
- name: {{ $prefix }}_CLIENT_ID
  value: {{ $who.clientId | quote }}
- name: {{ $prefix }}_{{ ternary "CERTIFICATE" "CLIENT_SECRET" $who.certificate }}_FILE
  value: {{ $file }}
{{- with .root.Values.azureDevOps.loginUrl }}
- name: LR_AZURE_DEVOPS_LOGIN_URL
  value: {{ . | quote }}
{{- end }}
{{- else }}
- name: {{ $prefix }}_TOKEN_FILE
  value: {{ $file }}
{{- end }}
{{- end }}

{{/* The files of the Secret a role mounts: the scheduler's, and with "write" the remediator's. */}}
{{- define "lanterna-rubra.keys" -}}
{{- $keys := list }}
{{- if or .root.Values.github.appId (not .root.Values.azureDevOps.enabled) }}
{{- $keys = append $keys "github-private-key" }}
{{- end }}
{{- if .write }}
{{- if .root.Values.github.write.appId }}
{{- $keys = append $keys "github-write-private-key" }}
{{- end }}
{{- if and .root.Values.azureDevOps.enabled .root.Values.azureDevOps.write }}
{{- $keys = append $keys (include "lanterna-rubra.azureKey" (dict "root" .root "write" true)) }}
{{- end }}
{{- else if .root.Values.azureDevOps.enabled }}
{{- $keys = append $keys (include "lanterna-rubra.azureKey" (dict "root" .root "write" false)) }}
{{- end }}
{{- toJson $keys }}
{{- end }}

{{- define "lanterna-rubra.env.scheduler" -}}
- name: LR_CONTROL_REPO
  value: {{ required "controlRepo.url is required: the repository that holds lanterna-rubra.yml" .Values.controlRepo.url | quote }}
{{- with .Values.controlRepo.ref }}
- name: LR_CONTROL_REF
  value: {{ . | quote }}
{{- end }}
{{ include "lanterna-rubra.env.githubApp" . }}
- name: LR_INTERNAL_TOKEN
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" . }}, key: internal-token }
{{- with .Values.scheduler.providerPointsPerMinute }}
- name: LR_PROVIDER_POINTS_PER_MINUTE
  value: {{ . | quote }}
{{- end }}
{{- if .Values.azureDevOps.enabled }}
{{ include "lanterna-rubra.env.azureDevOps" (dict "root" . "write" false) }}
{{- with .Values.azureDevOps.requestsPerMinute }}
- name: LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- end }}

{{- define "lanterna-rubra.env.worker" -}}
- name: LR_BROKER_URL
  value: http://{{ include "lanterna-rubra.fullname" . }}-scheduler:8080
- name: LR_INTERNAL_TOKEN
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" . }}, key: internal-token }
- name: LR_WORKER_CONCURRENCY
  value: {{ .Values.worker.concurrency | quote }}
{{- /* The pod is killed when its grace period is over: the worker gives back what it holds a little before. */}}
- name: LR_WORKER_STOP_SECONDS
  value: {{ max 1 (sub (int (.Values.worker.terminationGracePeriodSeconds | default 30)) 30) | quote }}
- name: LR_ISOLATION
  value: {{ .Values.isolation | quote }}
{{- end }}

{{- define "lanterna-rubra.env.remediator" -}}
{{ include "lanterna-rubra.env.githubApp" . }}
{{- with .Values.github.write.appId }}
- name: LR_GITHUB_WRITE_APP_ID
  value: {{ include "lanterna-rubra.id" . | quote }}
{{- with $.Values.github.write.installationId }}
- name: LR_GITHUB_WRITE_INSTALLATION_ID
  value: {{ include "lanterna-rubra.id" . | quote }}
{{- end }}
- name: LR_GITHUB_WRITE_PRIVATE_KEY_FILE
  value: /run/secrets/lanterna-rubra/github-write-private-key
{{- end }}
{{- if and .Values.azureDevOps.enabled .Values.azureDevOps.write }}
{{ include "lanterna-rubra.env.azureDevOps" (dict "root" . "write" true) }}
{{- end }}
{{- with .Values.remediator.writeRequestsPerMinute }}
- name: LR_WRITE_REQUESTS_PER_MINUTE
  value: {{ . | quote }}
{{- end }}
{{- with .Values.remediator.writeRequestsPerHour }}
- name: LR_WRITE_REQUESTS_PER_HOUR
  value: {{ . | quote }}
{{- end }}
{{- end }}

{{- define "lanterna-rubra.env.api" -}}
- name: LR_API_TOKENS
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" . }}, key: api-tokens }
{{- with .Values.publicUrl }}
- name: LR_PUBLIC_URL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.signIn.github.clientId }}
- name: LR_SIGNIN_GITHUB_CLIENT_ID
  value: {{ . | quote }}
- name: LR_SIGNIN_GITHUB_CLIENT_SECRET
  valueFrom:
    secretKeyRef: { name: {{ include "lanterna-rubra.secretName" $ }}, key: signin-github-client-secret }
{{- end }}
{{- with .Values.signIn.users }}
- name: LR_SIGNIN_USERS
  value: {{ join "," . | quote }}
{{- end }}
{{- if not (kindIs "invalid" .Values.signIn.organizationMembers) }}
- name: LR_SIGNIN_ORG_MEMBERS
  value: {{ .Values.signIn.organizationMembers | quote }}
{{- end }}
{{- with .Values.signIn.sessionIdleMinutes }}
- name: LR_SESSION_IDLE_MINUTES
  value: {{ . | quote }}
{{- end }}
{{- with .Values.signIn.sessionMaxHours }}
- name: LR_SESSION_MAX_HOURS
  value: {{ . | quote }}
{{- end }}
{{- if not (kindIs "invalid" .Values.badges) }}
- name: LR_BADGES
  value: {{ .Values.badges | quote }}
{{- end }}
{{- end }}

{{/*
The Deployment of one role. Given: `root`, the chart's context; `role`, which is also the
server's argument and the key of the role's values; `keys`, the keys of the Secret the role
reads as files.
*/}}
{{- define "lanterna-rubra.deployment" -}}
{{- $root := .root -}}
{{- $role := .role -}}
{{- $values := index $root.Values $role -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "lanterna-rubra.fullname" $root }}-{{ $role }}
  labels:
    {{- include "lanterna-rubra.labels" $root | nindent 4 }}
    app.kubernetes.io/component: {{ $role }}
spec:
  {{- /* A number that something else changes is not set back by an upgrade in the middle of a run. */}}
  {{- if not (and (eq $role "worker") $root.Values.worker.autoscaling.enabled) }}
  replicas: {{ $values.replicas }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "lanterna-rubra.selectorLabels" $root | nindent 6 }}
      app.kubernetes.io/component: {{ $role }}
  template:
    metadata:
      labels:
        {{- include "lanterna-rubra.labels" $root | nindent 8 }}
        app.kubernetes.io/component: {{ $role }}
        {{- with $root.Values.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- if or $root.Values.podAnnotations (not $root.Values.existingSecret) $root.Values.caCertificates.pem }}
      annotations:
        {{- if not $root.Values.existingSecret }}
        # A change to a secret the chart makes starts the pods again.
        checksum/secret: {{ include (print $root.Template.BasePath "/secret.yaml") $root | sha256sum }}
        {{- end }}
        {{- if $root.Values.caCertificates.pem }}
        # So does a change to the certificates the chart keeps: a process reads them once.
        checksum/ca-certificates: {{ $root.Values.caCertificates.pem | sha256sum }}
        {{- end }}
        {{- with $root.Values.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- end }}
    spec:
      {{- include "lanterna-rubra.podSpec" $root | nindent 6 }}
      terminationGracePeriodSeconds: {{ $values.terminationGracePeriodSeconds | default 30 }}
      initContainers:
        {{- include "lanterna-rubra.migrateContainer" $root | nindent 8 }}
      containers:
        - name: {{ $role }}
          image: {{ include "lanterna-rubra.image" $root }}
          imagePullPolicy: {{ $root.Values.image.pullPolicy }}
          args: [{{ $role }}]
          env:
            {{- include "lanterna-rubra.env.common" $root | nindent 12 }}
            {{- include (printf "lanterna-rubra.env.%s" $role) $root | nindent 12 }}
            {{- with $values.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          ports:
            - { name: http, containerPort: 8080 }
            {{- if $root.Values.metrics.enabled }}
            - { name: metrics, containerPort: {{ $root.Values.metrics.port }} }
            {{- end }}
          readinessProbe:
            httpGet: { path: /readyz, port: http }
            periodSeconds: 5
          livenessProbe:
            httpGet: { path: /healthz, port: http }
            initialDelaySeconds: 10
            periodSeconds: 20
          {{- with $values.resources }}
          resources:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          securityContext:
            {{- include "lanterna-rubra.containerSecurityContext" $root | nindent 12 }}
          volumeMounts:
            - { name: home, mountPath: /var/lib/lanterna-rubra }
            - { name: tmp, mountPath: /tmp }
            {{- if .keys }}
            - { name: keys, mountPath: /run/secrets/lanterna-rubra, readOnly: true }
            {{- end }}
            {{- if include "lanterna-rubra.caConfigMap" $root }}
            - { name: ca-certificates, mountPath: /etc/lanterna-rubra/ca, readOnly: true }
            {{- end }}
      volumes:
        # The only place the server writes: downloaded repositories, catalog builds, caches.
        - name: home
          emptyDir: {}
        - name: tmp
          emptyDir: {}
        {{- if .keys }}
        - name: keys
          secret:
            secretName: {{ include "lanterna-rubra.secretName" $root }}
            defaultMode: 0440
            items:
              {{- range .keys }}
              - { key: {{ . }}, path: {{ . }} }
              {{- end }}
        {{- end }}
        {{- with include "lanterna-rubra.caConfigMap" $root }}
        - name: ca-certificates
          configMap:
            name: {{ . }}
            items:
              - { key: {{ $root.Values.caCertificates.key | quote }}, path: ca.pem }
        {{- end }}
{{- end }}

{{/*
The values that are set and whose setting is now a field of the control repo's file: each with
the field it became. For the notes shown after an install.
*/}}
{{- define "lanterna-rubra.going" -}}
{{- with .Values.scheduler.providerPointsPerMinute }}
scheduler.providerPointsPerMinute: pacePerMinute of a connection
{{- end }}
{{- if and .Values.azureDevOps.enabled .Values.azureDevOps.requestsPerMinute }}
azureDevOps.requestsPerMinute: pacePerMinute of a connection
{{- end }}
{{- if and .Values.remediator.enabled .Values.remediator.writeRequestsPerMinute }}
remediator.writeRequestsPerMinute: remediation.requestsPerMinute
{{- end }}
{{- if and .Values.remediator.enabled .Values.remediator.writeRequestsPerHour }}
remediator.writeRequestsPerHour: remediation.requestsPerHour
{{- end }}
{{- with .Values.signIn.users }}
signIn.users: access.signIn.users
{{- end }}
{{- if not (kindIs "invalid" .Values.signIn.organizationMembers) }}
signIn.organizationMembers: access.signIn.organizationMembers
{{- end }}
{{- with .Values.signIn.sessionIdleMinutes }}
signIn.sessionIdleMinutes: access.session.idleMinutes
{{- end }}
{{- with .Values.signIn.sessionMaxHours }}
signIn.sessionMaxHours: access.session.maxHours
{{- end }}
{{- if not (kindIs "invalid" .Values.badges) }}
badges: access.badges
{{- end }}
{{- end }}
