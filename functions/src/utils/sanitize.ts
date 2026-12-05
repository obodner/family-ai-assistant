export interface SanitizedError {
  name: string;
  code?: string | number;
  status?: number;
  message: string;
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /(access_token|refresh_token|id_token|code|token|secret)=([^&\s]+)/gi,
  /\+[1-9]\d{6,14}/g,
];

/**
 * Scrubs potential tokens, authorization codes, and phone numbers from
 * error strings and strips HTTP library request/response objects.
 *
 * @param {unknown} err Unknown thrown error.
 * @return {SanitizedError} Safe loggable error summary.
 */
export function sanitizeError(err: unknown): SanitizedError {
  if (!(err instanceof Error)) {
    return {
      name: "UnknownError",
      message: "Non-Error exception",
    };
  }

  const anyErr = err as Error & {
    code?: string | number;
    status?: number;
    response?: {status?: number};
  };

  let msg = anyErr.message || "Error";
  for (const pattern of SENSITIVE_PATTERNS) {
    msg = msg.replace(pattern, "[REDACTED]");
  }

  return {
    name: anyErr.name || "Error",
    code: anyErr.code,
    status: anyErr.status ?? anyErr.response?.status,
    message: msg.slice(0, 300),
  };
}
