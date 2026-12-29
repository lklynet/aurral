export const isProxyAuthEnabled = () => {
  if (process.env.AUTH_PROXY_ENABLED !== undefined) {
    return process.env.AUTH_PROXY_ENABLED === "true";
  }
  return Boolean(process.env.AUTH_PROXY_HEADER);
};
