export default {
  async fetch(request: Request): Promise<Response> {
    return new Response(String(request.url), {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
};
