export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.pathname === "/docs" || url.pathname === "/docs/" || url.pathname === "/docs.html") {
    return Response.redirect("https://docs.aurral.org/", 301);
  }
  if (
    url.pathname === "/desktop" ||
    url.pathname === "/desktop/" ||
    url.pathname === "/desktop.html"
  ) {
    return Response.redirect(new URL("/download", url).toString(), 301);
  }
  // Shared pages link here so their visits can be counted apart from other downloads.
  if (url.pathname === "/get") return Response.redirect(new URL("/download", url).toString(), 302);
  if (url.hostname === "www.aurral.org") {
    url.protocol = "https:";
    url.hostname = "aurral.org";
    return Response.redirect(url.toString(), 301);
  }
  const response = await context.next();
  if (url.hostname !== "aurral.org") {
    const next = new Response(response.body, response);
    next.headers.set("X-Robots-Tag", "noindex, nofollow");
    return next;
  }
  return response;
}
