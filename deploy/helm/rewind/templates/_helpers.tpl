{{- /* Labels. Use: include "rewind.labels" (list . "api") */ -}}
{{- define "rewind.labels" -}}
{{- $root := index . 0 -}}
app.kubernetes.io/name: {{ index . 1 }}
app.kubernetes.io/instance: {{ $root.Release.Name }}
app.kubernetes.io/part-of: rewind
app.kubernetes.io/managed-by: {{ $root.Release.Service }}
{{- end }}

{{- define "rewind.selector" -}}
{{- $root := index . 0 -}}
app.kubernetes.io/name: {{ index . 1 }}
app.kubernetes.io/instance: {{ $root.Release.Name }}
{{- end }}

{{- define "rewind.image" -}}
image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
imagePullPolicy: {{ .Values.image.pullPolicy }}
{{- end }}

{{- /* What every pod has. Use: include "rewind.pod" (list uid gid) */ -}}
{{- define "rewind.pod" -}}
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  runAsNonRoot: true
  runAsUser: {{ index . 0 }}
  runAsGroup: {{ index . 1 }}
  fsGroup: {{ index . 1 }}
  fsGroupChangePolicy: OnRootMismatch
  seccompProfile:
    type: RuntimeDefault
{{- end }}

{{- /*
What every container has: include "rewind.container" (list . "api")
A third argument sets another user and group than the rest of the pod, or is 0.
A fourth is the CPU to reserve.
*/ -}}
{{- define "rewind.container" -}}
{{- $limits := index (index . 0).Values.resources (index . 1) -}}
securityContext:
  {{- if and (gt (len .) 2) (index . 2) }}
  runAsUser: {{ index . 2 }}
  runAsGroup: {{ index . 2 }}
  {{- end }}
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: [ALL]
resources:
  requests:
    cpu: {{ if gt (len .) 3 }}{{ index . 3 }}{{ else }}20m{{ end }}
    memory: {{ $limits.memory }}
  limits:
    cpu: {{ $limits.cpu | quote }}
    memory: {{ $limits.memory }}
{{- end }}

{{- /* An environment variable from a Secret: include "rewind.secret" (list "NAME" "secret") */ -}}
{{- define "rewind.secret" -}}
- name: {{ index . 0 }}
  valueFrom:
    secretKeyRef:
      name: {{ index . 1 }}
      key: password
{{- end }}

{{- /* The addresses of the queue and Redis, from either namespace. */ -}}
{{- define "rewind.queueEnv" -}}
{{ include "rewind.secret" (list "RABBITMQ_PASSWORD" "rewind-rabbitmq") }}
{{ include "rewind.secret" (list "REDIS_PASSWORD" "rewind-redis") }}
- name: RABBITMQ_URL
  value: amqp://rewind:$(RABBITMQ_PASSWORD)@rabbitmq.{{ .Release.Namespace }}.svc.cluster.local:5672
- name: REDIS_URL
  value: redis://:$(REDIS_PASSWORD)@redis.{{ .Release.Namespace }}.svc.cluster.local:6379
- name: STORAGE_URL
  value: http://recordings.{{ .Release.Namespace }}.svc.cluster.local:8080
{{- end }}

{{- /* Where recordings are kept: a bucket, or the volume mounted at /recordings. */ -}}
{{- define "rewind.storageEnv" -}}
{{- if .Values.storage.bucket -}}
- { name: RECORDINGS_BUCKET, value: {{ .Values.storage.bucket | quote }} }
- { name: STORAGE_URL, value: {{ .Values.storage.endpoint | quote }} }
{{- else -}}
- { name: RECORDINGS_DIRECTORY, value: /recordings/files }
{{- end }}
{{- end }}

{{- define "rewind.databaseEnv" -}}
{{ include "rewind.secret" (list "POSTGRES_PASSWORD" "rewind-postgres") }}
- name: DATABASE_URL
  value: postgres://rewind:$(POSTGRES_PASSWORD)@postgres.{{ .Release.Namespace }}.svc.cluster.local:5432/rewind
{{- end }}

{{- /*
Avoids a few crashes, and the growing pauses after them, while the databases
start. Later on, a process that loses one of them exits and is started again.
*/ -}}
{{- define "rewind.waitForDatabases" -}}
- name: wait
  {{- include "rewind.image" . | nindent 2 }}
  command: [sh, -c, "until nc -z rabbitmq 5672 && nc -z redis 6379 && nc -z postgres 5432; do sleep 1; done"]
  {{- include "rewind.container" (list . "recordings") | nindent 2 }}
{{- end }}

{{- /* For processes that report by refreshing a file. See apps/replayer/src/health.ts. */ -}}
{{- define "rewind.fileProbes" -}}
startupProbe:
  exec:
    command: [test, -f, /tmp/ready]
  periodSeconds: 1
  failureThreshold: 120
livenessProbe:
  exec:
    command: [sh, -c, 'test -n "$(find /tmp/ready -mmin -1)"']
  periodSeconds: 20
  timeoutSeconds: 5
{{- end }}

{{- define "rewind.postgresProbes" -}}
{{- /* TCP, because the image's setup server listens only on a socket. */ -}}
startupProbe:
  exec:
    command: [pg_isready, -h, 127.0.0.1, -U, {{ . }}, -d, {{ . }}]
  periodSeconds: 1
  timeoutSeconds: 3
  failureThreshold: 120
livenessProbe:
  exec:
    command: [pg_isready, -h, 127.0.0.1, -U, {{ . }}, -d, {{ . }}]
  periodSeconds: 20
  timeoutSeconds: 5
{{- end }}
