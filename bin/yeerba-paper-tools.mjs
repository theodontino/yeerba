// The only argument is a private, per-run socket. The CLI has no database or
// teaching API credentials and supplies no filesystem paths to the workbench.
import { createConnection } from "node:net";

const socket = createConnection(process.argv[2]);
socket.on("error", () => process.exit(1));
socket.on("close", () => process.stdin.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
