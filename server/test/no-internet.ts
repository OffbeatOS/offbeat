/** Tests only talk to servers on this computer: anything else fails at once, instead of quietly depending on it. */
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') throw new TypeError(`Tests cannot reach ${hostname}`);
  return real(input, init);
};
