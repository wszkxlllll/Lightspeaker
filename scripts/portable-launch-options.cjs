"use strict";

function parseLaunchOptions(args) {
  const values = Array.from(args ?? []);
  const unsupported = values.filter((value) => value !== "--headless");
  if (unsupported.length) throw new Error(`未知便携启动选项：${unsupported.join(", ")}`);
  return Object.freeze({ headless: values.includes("--headless") });
}

function applyLaunchOptions(config, options) {
  if (options?.headless !== true) return config;
  return { ...config, browserMode: "headless", openBrowser: false };
}

module.exports = { parseLaunchOptions, applyLaunchOptions };
