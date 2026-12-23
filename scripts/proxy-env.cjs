"use strict";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

function applyNodeProxyEnv(environment = process.env) {
  const next = { ...environment };
  const configured = PROXY_KEYS.some((key) => typeof next[key] === "string" && next[key].trim() !== "");
  if (!configured) return next;
  if (next.NODE_USE_ENV_PROXY === undefined) next.NODE_USE_ENV_PROXY = "1";
  next.NO_PROXY = mergeLoopback(next.NO_PROXY);
  next.no_proxy = mergeLoopback(next.no_proxy);
  return next;
}

function mergeLoopback(value) {
  const existing = typeof value === "string" ? value.split(",").map((entry) => entry.trim()).filter(Boolean) : [];
  const seen = new Set(existing.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_HOSTS) {
    if (!seen.has(host)) {
      existing.push(host);
      seen.add(host);
    }
  }
  return existing.join(",");
}

module.exports = { applyNodeProxyEnv, LOOPBACK_HOSTS, PROXY_KEYS };
