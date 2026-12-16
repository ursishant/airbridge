export interface ApiJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
}

/**
 * Safely parses a Fetch JSON response and extracts server `error` messages
 * on non-2xx responses without throwing on empty or non-JSON bodies.
 */
export async function parseJsonResponse<T = Record<string, unknown>>(
  res: Response,
  fallbackError?: string
): Promise<ApiJsonResult<T>> {
  let data: T | null = null;
  try {
    data = (await res.json()) as T;
  } catch {
    data = null;
  }

  if (res.ok) {
    return { ok: true, status: res.status, data, error: null };
  }

  const serverError =
    data &&
    typeof data === 'object' &&
    'error' in data &&
    typeof (data as { error?: unknown }).error === 'string' &&
    (data as { error: string }).error.trim()
      ? (data as { error: string }).error.trim()
      : null;

  return {
    ok: false,
    status: res.status,
    data,
    error: serverError || fallbackError || `Request failed (HTTP ${res.status})`,
  };
}
