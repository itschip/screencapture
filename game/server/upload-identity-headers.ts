const DISABLED_VALUES = new Set(['0', 'false', 'no', 'off']);
const SERVER_NAME_HEADER = 'X-Screencapture-Server-Name';
const SERVER_NAME_HEADER_LOWERCASE = SERVER_NAME_HEADER.toLowerCase();

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers.map(([key, value]) => [key, value]));
  }

  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  return headers as Record<string, string>;
}

function isUploadIdentityHeadersEnabled(): boolean {
  const value = GetConvar('screencapture_upload_identity_headers', 'true').trim().toLowerCase();
  return !DISABLED_VALUES.has(value);
}

export function getUploadHost(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export function formatUploadErrorMessage(kind: 'image' | 'video', url: string, err: unknown): string {
  const host = getUploadHost(url) ?? 'unknown host';
  const httpStatus =
    err && typeof err === 'object' && typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
      ? (err as { httpStatus: number }).httpStatus
      : undefined;
  if (httpStatus) return `${kind} upload failed to ${host} with HTTP ${httpStatus}`;

  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return `${kind} upload failed to ${host}${code ? ` (${code})` : ''}`;
}

function getServerName(): string | undefined {
  const projectName = toAsciiServerName(GetConvar('sv_projectName', ''));
  if (projectName) return projectName;

  const hostname = toAsciiServerName(GetConvar('sv_hostname', ''));
  return hostname || undefined;
}

function toAsciiServerName(value: string): string {
  // Decompose accented letters so their ASCII bases survive the filter.
  return value
    .normalize('NFD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/ +/g, ' ')
    .trim();
}

export function createUploadHeaders(url: string, headers?: HeadersInit): Record<string, string> {
  const customHeaders = { ...normalizeHeaders(headers) };
  let serverName: string | undefined;
  for (const [name, value] of Object.entries(customHeaders)) {
    if (name.toLowerCase() !== SERVER_NAME_HEADER_LOWERCASE) continue;

    serverName = toAsciiServerName(String(value));
    delete customHeaders[name];
  }

  if (!isUploadIdentityHeadersEnabled()) {
    if (serverName) customHeaders[SERVER_NAME_HEADER] = serverName;
    return customHeaders;
  }

  const resourceName = GetCurrentResourceName();
  const resourceVersion = GetResourceMetadata(resourceName, 'version', 0) || 'unknown';
  serverName ??= getServerName();
  const uploadHost = getUploadHost(url);

  return {
    'User-Agent': `screencapture/${resourceVersion}`,
    ...(serverName && { [SERVER_NAME_HEADER]: serverName }),
    ...(uploadHost && { 'X-Screencapture-Upload-Host': uploadHost }),
    'X-Screencapture-Resource': resourceName,
    ...customHeaders,
  };
}
