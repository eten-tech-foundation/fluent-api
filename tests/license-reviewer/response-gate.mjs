export function responseGate(method, path, matches, record, beforeFetch = false) {
  const arrived = Promise.withResolvers();
  const fetched = Promise.withResolvers();
  const released = Promise.withResolvers();
  let claimed = false;

  return {
    method,
    path,
    arrived: arrived.promise,
    fetched: fetched.promise,
    release: () => released.resolve(false),
    drop: () => released.resolve(true),
    claim(request, url) {
      if (claimed || request.method() !== method || url.pathname !== path || !matches(request, url))
        return false;
      claimed = true;
      return true;
    },
    async hold(route) {
      record('gate: request arrived');
      arrived.resolve();
      let response;
      try {
        if (beforeFetch) await released.promise;
        response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 5_000 });
        // Read the complete response while it is still withheld from the page.
        await response.body();
        record('gate: response held');
        fetched.resolve(response.status());
        if (await released.promise) {
          record('gate: response dropped after fetch');
          await route.abort('connectionreset');
        } else {
          record('gate: response released');
          await route.fulfill({ response });
        }
      } catch {
        record('gate: response handling failed');
        fetched.resolve(null);
        throw new Error('The reviewer response gate could not deliver its response');
      } finally {
        await response?.dispose();
      }
    },
  };
}
