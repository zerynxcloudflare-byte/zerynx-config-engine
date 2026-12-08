interface ProbeEnv {
  DB?: D1Database;
  RATE_LIMIT?: KVNamespace;
  BOT_STATE?: KVNamespace;
}

export default {
  async fetch(_request: Request, env: ProbeEnv): Promise<Response> {
    return new Response(JSON.stringify({
      ok: true,
      env_present: Boolean(env),
      db: Boolean(env?.DB),
      rate_limit: Boolean(env?.RATE_LIMIT),
      bot_state: Boolean(env?.BOT_STATE),
      keys: env ? Object.keys(env) : []
    }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
};
