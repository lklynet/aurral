export async function onRequest(context) {
  const url = new URL(context.request.url);
  const response = await context.next();
  if (url.hostname !== "docs.aurral.org") {
    const next = new Response(response.body, response);
    next.headers.set("X-Robots-Tag", "noindex, nofollow");
    return next;
  }
  return response;
}
