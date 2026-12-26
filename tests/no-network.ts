import https from "node:https";

/** Unit tests must not depend on real servers: anything not mocked fails immediately. */
if (process.env.SKIP_INTEGRATION !== "false") {
  const blocked = (target: unknown) => new Error(`Network disabled in unit tests: ${target}`);
  globalThis.fetch = async (input) => {
    throw blocked(input instanceof Request ? input.url : input);
  };
  https.request = ((url: unknown) => {
    throw blocked(url);
  }) as typeof https.request;
}
