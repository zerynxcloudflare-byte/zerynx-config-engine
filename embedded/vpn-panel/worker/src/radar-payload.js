// Read JSON request bodies with a hard streaming byte limit. Content-Length is only
// an early-rejection hint; the stream itself is always counted.
export async function readBoundedJson(request, maxBytes = 24000) {
  const limit = Math.max(1, Math.min(1024 * 1024, Math.floor(Number(maxBytes) || 24000)));
  const declared = request.headers.get('Content-Length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim())) return { ok: false, status: 400, error: 'invalid_content_length' };
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0) return { ok: false, status: 400, error: 'invalid_content_length' };
    if (length > limit) return { ok: false, status: 413, error: 'payload_too_large' };
  }
  const contentType = (request.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return { ok: false, status: 415, error: 'json_content_type_required' };
  if (!request.body) return { ok: false, status: 400, error: 'empty_body' };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel('payload_too_large'); } catch {}
        return { ok: false, status: 413, error: 'payload_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'body_read_failed' };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
}
