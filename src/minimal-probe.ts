interface ProbeEnv {
  DB?: D1Database;
  RATE_LIMIT?: KVNamespace;
  BOT_STATE?: KVNamespace;
  ALLOWED_ORIGINS?: string;
}
export default {
  async fetch(request: Request, env: ProbeEnv): Promise<Response> {
    return new Response(JSON.stringify({
      ok: true,
      request_url: request.url,
      env_present: Boolean(env),
      db: Boolean(env?.DB),
      rate_limit: Boolean(env?.RATE_LIMIT),
      bot_state: Boolean(env?.BOT_STATE),
      allowed_origins: env?.ALLOWED_ORIGINS ?? null
    }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
};
