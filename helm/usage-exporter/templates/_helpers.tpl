{{- define "usage-exporter.name" -}}
{{- .Chart.Name -}}
{{- end }}

{{- define "usage-exporter.selectorLabels" -}}
app.kubernetes.io/name: {{ include "usage-exporter.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "usage-exporter.labels" -}}
{{ include "usage-exporter.selectorLabels" . }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "usage-exporter.image" -}}
{{- $tag := required "image.tag is required (make oci-usage-exporter-deploy sets it from versions.env)" .Values.image.tag -}}
{{- if .Values.image.digest -}}
{{- printf "%s:%s@%s" .Values.image.repository $tag .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end -}}
{{- end }}
