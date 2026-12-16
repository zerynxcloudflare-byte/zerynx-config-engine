import type { Env } from "./types";
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const app = await import("./index");
      return await app.default.fetch(request, env, ctx);
    } catch (error) {
      const detail = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) };
      console.error("ZERYNX_MODULE_IMPORT_FAILURE", JSON.stringify(detail));
      return new Response(JSON.stringify({ ok: false, diagnostic: "module_import_failure", ...detail }), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
      });
    }
  }
};
