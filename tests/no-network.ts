/** Unit tests must not depend on real servers: anything not mocked fails immediately. */
if (process.env.SKIP_INTEGRATION !== "false") {
  globalThis.fetch = async (input) => {
    throw new Error(`Network disabled in unit tests: ${input instanceof Request ? input.url : input}`);
  };
}
