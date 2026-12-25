import type { DetailedError } from "tus-js-client";

/**
 * Whether to send a file's failed request again. As tus does by default, except that a 429 is
 * retried too: a visitor adding many small files at once outpaces the server's limit on new
 * uploads, and the retry delays outlast its refill.
 */
export function shouldRetryUpload(error: DetailedError) {
  const status = error.originalResponse?.getStatus() ?? 0;
  const refused = status >= 400 && status < 500;
  return (
    (!refused || [409, 423, 429].includes(status)) && navigator.onLine !== false
  );
}
