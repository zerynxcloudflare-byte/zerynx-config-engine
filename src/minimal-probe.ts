interface ProbeEnv {
  DB?: D1Database;
  RATE_LIMIT?: KVNamespace;
  BOT_STATE?: KVNamespace;
  ALLOWED_ORIGINS?: string;
}
function safeRead<T>(read: () => T): { ok: true; value: T } | { ok: false; error: string } {
  try { return { ok: true, value: read() }; }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
export default {
  async fetch(request: Request, env: ProbeEnv): Promise<Response> {
    const result = {
      request: safeRead(() => request.url),
      env_present: safeRead(() => Boolean(env)),
      db: safeRead(() => Boolean(env?.DB)),
      rate_limit: safeRead(() => Boolean(env?.RATE_LIMIT)),
      bot_state: safeRead(() => Boolean(env?.BOT_STATE)),
      allowed_origins: safeRead(() => env?.ALLOWED_ORIGINS ?? null)
    };
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
};
