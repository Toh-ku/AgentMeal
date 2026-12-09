const ALLOWED_BIND_HOSTS = new Set([
  "127.0.0.1",
  "0.0.0.0",
  "localhost",
  "::1",
  "::",
]);

export const DEFAULT_BIND_HOST = "127.0.0.1";

/**
 * Resolves the HTTP listen hostname safely.
 * Defaults to loopback `127.0.0.1` on bare metal; containerized deployments
 * can explicitly set `HOST=0.0.0.0` while publishing `127.0.0.1:3000:3000` on the host.
 */
export function resolveBindHost(rawHost: string | undefined): string {
  const trimmed = rawHost?.trim();
  if (!trimmed) {
    return DEFAULT_BIND_HOST;
  }
  if (ALLOWED_BIND_HOSTS.has(trimmed)) {
    return trimmed;
  }
  return DEFAULT_BIND_HOST;
}
