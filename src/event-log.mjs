// Log level of a runtime event in the service journal. An event marked `alert: true` (an escalation request
// refused, a Bridge-owned workspace path repaired, a tool-policy violation) is a warning, so it stands out
// from the routine info lines.
export function eventLevel(event, fields = {}) {
  if (event === 'app_server_stderr') return 'warn'
  if (fields?.alert === true) return 'warn'
  if (event === 'alert_forward_failed') return 'warn'
  return 'info'
}
