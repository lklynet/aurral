import { connect, createServer } from "node:net";

for (const target of process.argv.slice(2)) {
  const [port, host, destination] = target.split(":");
  createServer((incoming) => {
    const outgoing = connect(Number(destination), host);
    incoming.on("error", () => outgoing.destroy());
    outgoing.on("error", () => incoming.destroy());
    incoming.on("close", () => outgoing.destroy());
    outgoing.on("close", () => incoming.destroy());
    incoming.pipe(outgoing).pipe(incoming);
  }).listen(Number(port));
}
