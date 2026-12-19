// Minimal Prometheus text-format metrics. Labels never carry PHI (route patterns, not URLs).
const counters = new Map<string, number>();
const gauges = new Map<string, number>();
const key = (name: string, labels: Record<string, string>) =>
  `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/"/g, "")}"`).join(",")}}`;

export function inc(name: string, labels: Record<string, string> = {}, by = 1) {
  const k = key(name, labels);
  counters.set(k, (counters.get(k) ?? 0) + by);
}
export function setGauge(name: string, labels: Record<string, string>, v: number) {
  gauges.set(key(name, labels), v);
}
export function render(): string {
  const lines: string[] = [];
  for (const [k, v] of counters) lines.push(`${k} ${v}`);
  for (const [k, v] of gauges) lines.push(`${k} ${v}`);
  return lines.sort().join("\n") + "\n";
}
