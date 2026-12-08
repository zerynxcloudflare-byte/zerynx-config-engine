export default {
  async fetch(): Promise<Response> {
    return new Response("ZERYNX_MINIMAL_WORKER_OK", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
};
