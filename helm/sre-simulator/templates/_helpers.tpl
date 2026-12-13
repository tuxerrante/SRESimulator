{{/*
Expand the name of the chart.
*/}}
{{- define "sre-simulator.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "sre-simulator.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "sre-simulator.labels" -}}
helm.sh/chart: {{ include "sre-simulator.name" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}

{{/*
Frontend selector labels
*/}}
{{- define "sre-simulator.frontend.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sre-simulator.name" . }}
app.kubernetes.io/component: frontend
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Helm test selector labels
*/}}
{{- define "sre-simulator.helmTest.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sre-simulator.name" . }}
app.kubernetes.io/component: helm-test
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Backend selector labels
*/}}
{{- define "sre-simulator.backend.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sre-simulator.name" . }}
app.kubernetes.io/component: backend
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Resolve the public exposure mode.
Legacy boolean flags remain as compatibility fallbacks while callers move to
the explicit exposure.mode contract.
*/}}
{{- define "sre-simulator.exposureMode" -}}
{{- if .Values.exposure.mode -}}
{{- .Values.exposure.mode -}}
{{- else if .Values.route.enabled -}}
{{- print "route" -}}
{{- else if .Values.ingress.enabled -}}
{{- print "ingress" -}}
{{- else if .Values.frontend.service.public.enabled -}}
{{- print "publicService" -}}
{{- else -}}
{{- print "none" -}}
{{- end -}}
{{- end }}

{{/*
Validate gateway-mode exposure settings before rendering dependent resources.
*/}}
{{- define "sre-simulator.validateGatewayExposure" -}}
{{- $mode := include "sre-simulator.exposureMode" . -}}
{{- if eq $mode "gateway" -}}
{{- $host := .Values.exposure.host | default "" | trim -}}
{{- if not $host -}}
{{- fail "exposure.host is required when exposure.mode=gateway" -}}
{{- end -}}
{{- if and .Values.exposure.scheme (ne .Values.exposure.scheme "https") -}}
{{- fail "exposure.scheme must be empty or https when exposure.mode=gateway" -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Resolve the frontend Service port. Public LoadBalancer mode exposes port 80;
all internal modes expose the configured frontend container port.
*/}}
{{- define "sre-simulator.frontendServicePort" -}}
{{- if eq (include "sre-simulator.exposureMode" .) "publicService" -}}
80
{{- else -}}
{{- .Values.frontend.port -}}
{{- end -}}
{{- end }}

{{/*
Resolve the externally visible host.
*/}}
{{- define "sre-simulator.publicHost" -}}
{{- $mode := include "sre-simulator.exposureMode" . -}}
{{- include "sre-simulator.validateGatewayExposure" . -}}
{{- if eq $mode "gateway" -}}
{{- .Values.exposure.host | default "" | trim -}}
{{- else if .Values.exposure.host -}}
{{- .Values.exposure.host -}}
{{- else if .Values.route.host -}}
{{- .Values.route.host -}}
{{- else if .Values.ingress.host -}}
{{- .Values.ingress.host -}}
{{- end -}}
{{- end }}

{{/*
Resolve the externally visible scheme.
*/}}
{{- define "sre-simulator.publicScheme" -}}
{{- $mode := include "sre-simulator.exposureMode" . -}}
{{- include "sre-simulator.validateGatewayExposure" . -}}
{{- if eq $mode "gateway" -}}
{{- print "https" -}}
{{- else if .Values.exposure.scheme -}}
{{- .Values.exposure.scheme -}}
{{- else if eq $mode "route" -}}
{{- print "https" -}}
{{- else if and (eq $mode "ingress") .Values.ingress.tls.enabled -}}
{{- print "https" -}}
{{- else -}}
{{- print "http" -}}
{{- end -}}
{{- end }}

{{/*
Resolve the externally visible origin used by the backend for same-origin checks.
*/}}
{{- define "sre-simulator.publicOrigin" -}}
{{- if .Values.publicOrigin -}}
{{- .Values.publicOrigin -}}
{{- else if include "sre-simulator.publicHost" . -}}
{{- printf "%s://%s" (include "sre-simulator.publicScheme" .) (include "sre-simulator.publicHost" .) -}}
{{- else -}}
{{- printf "http://localhost:%v" .Values.frontend.port -}}
{{- end -}}
{{- end }}

{{/*
Render bool-like values safely even when they arrive via --set-string.
*/}}
{{- define "sre-simulator.boolString" -}}
{{- if eq (lower (printf "%v" .)) "true" -}}
true
{{- else -}}
false
{{- end -}}
{{- end }}

{{/*
Optional image pull secrets for private registries.
*/}}
{{- define "sre-simulator.imagePullSecrets" -}}
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
{{- range . }}
  - name: {{ . }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Pod termination for one component; pass the component's `termination` block.

Kubernetes signals a terminating container and removes the pod from its
EndpointSlices at the same moment, so Traefik and kube-proxy keep routing to
it until they observe the removal, and a server that stops listening on
SIGTERM answers that window with 502s. The preStop sleep holds SIGTERM back
for drainSeconds while the pod still serves; the app then has shutdownSeconds
to finish in-flight requests before SIGKILL. The grace period is counted from
the start of preStop, so it covers both.

The sleep action runs in the kubelet (GA since Kubernetes 1.34), so the image
needs no shell or sleep binary. drainSeconds 0 renders no hook.
*/}}
{{- define "sre-simulator.terminationGracePeriod" -}}
{{- $drain := int .drainSeconds -}}
{{- $shutdown := int .shutdownSeconds -}}
{{- if or (lt $drain 0) (lt $shutdown 0) -}}
{{- fail "termination.drainSeconds and termination.shutdownSeconds must be >= 0" -}}
{{- end -}}
terminationGracePeriodSeconds: {{ add $drain $shutdown }}
{{- end }}

{{- define "sre-simulator.preStopDrain" -}}
{{- $drain := int .drainSeconds -}}
{{- if gt $drain 0 -}}
lifecycle:
  preStop:
    sleep:
      seconds: {{ $drain }}
{{- end -}}
{{- end }}
