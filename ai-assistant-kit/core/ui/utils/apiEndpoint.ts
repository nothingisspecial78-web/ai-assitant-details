/**
 * Normalizes a host-supplied `apiUrl` and a kit endpoint path so that
 * whether the host passes `""`, `"/api"`, `"/api/assistant"`,
 * `"https://api.example.com"`, or `"https://api.example.com/api/assistant"`,
 * requests never suffer from double `/api/assistant/api/...` prefixes.
 */
export function buildAssistantApiUrl(apiUrl: string | undefined, endpoint: string): string {
  const base = (apiUrl || '').trim().replace(/\/+$/, '');
  const cleanPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  if (!base) {
    return cleanPath;
  }

  if (/\/api\/assistant$/i.test(base)) {
    const stripped = cleanPath.replace(/^\/api(?:\/assistant)?(?=\/|$)/i, '');
    return `${base}${stripped || '/'}`;
  }

  if (/\/api$/i.test(base)) {
    const stripped = cleanPath.replace(/^\/api(?=\/|$)/i, '');
    return `${base}${stripped || '/'}`;
  }

  return `${base}${cleanPath}`;
}
