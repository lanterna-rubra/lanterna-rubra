/**
 * The web UI over a made-up estate, for looking at it while working on it:
 *
 *   bun run ui:demo            # then open the address it prints
 *
 * Everything is in memory and temporary. Runs asked for from the UI are carried out.
 */
import { uiEstate } from "../test/ui-estate.ts";

const estate = await uiEstate({ port: Number(process.env.PORT ?? 8090) });
console.log(`The demo estate is served at ${estate.url}`);
console.log(`Sign in with the token ${estate.token}`);
console.log(`or, to see it as someone who may only read, ${estate.readOnlyToken}`);
const timer = setInterval(() => void estate.drive().catch(() => undefined), 2000);
const stop = async () => {
  clearInterval(timer);
  await estate.close();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
