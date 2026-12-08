export default {
  async fetch(): Promise<Response> {
    return new Response(JSON.stringify({ ok: true, service: "zerynx-runtime-probe" }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
};
