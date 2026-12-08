type AssetEnv = {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
};

export default {
  fetch: (request: Request, env: AssetEnv) => env.ASSETS.fetch(request),
};
