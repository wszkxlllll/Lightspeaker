"use strict";

function parseLaunchOptions(args) {
  const values = Array.from(args ?? []);
  const valueOptions = new Set(["--backend", "--env-file", "--phone-mode", "--phone-origin", "--bind-host", "--port", "--e2b-template", "--e2b-initial-application", "--e2b-allow-coordinate", "--cua-desktop-mode", "--auto-start-backend", "--public-web"]);
  const unsupported = values.filter((value, index) => !["--headless", "--require-e2b"].includes(value) && !valueOptions.has(value) && !valueOptions.has(values[index - 1] ?? ""));
  if (unsupported.length) throw new Error(`未知便携启动选项：${unsupported.join(", ")}`);
  const value = (name) => { const index = values.indexOf(name); return index < 0 ? undefined : values[index + 1]; };
  const backend = value("--backend")?.toLowerCase();
  if (values.includes("--backend") && (!backend || !/^(?:edge|cua|e2b)$/iu.test(backend))) throw new Error("--backend 需要 edge、cua 或 e2b");
  const phoneMode = value("--phone-mode")?.toLowerCase();
  if (phoneMode !== undefined && !/^(?:loopback|lan-https|public-reverse)$/iu.test(phoneMode)) throw new Error("--phone-mode 需要 loopback、lan-https 或 public-reverse");
  const port = value("--port");
  if (port !== undefined && (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65535)) throw new Error("--port 必须是 1 到 65535 的整数");
  const initialApplication = value("--e2b-initial-application")?.toLowerCase();
  if (initialApplication !== undefined && !/^(?:google-chrome|firefox|libreoffice|libreoffice-writer|libreoffice-calc|libreoffice-impress)$/u.test(initialApplication)) throw new Error("--e2b-initial-application 需要 E2B 白名单应用");
  const e2bAllowCoordinate = value("--e2b-allow-coordinate")?.toLowerCase();
  if (e2bAllowCoordinate !== undefined && e2bAllowCoordinate !== "true" && e2bAllowCoordinate !== "false") throw new Error("--e2b-allow-coordinate 需要 true 或 false");
  const cuaDesktopMode = value("--cua-desktop-mode")?.toLowerCase();
  if (cuaDesktopMode !== undefined && cuaDesktopMode !== "true" && cuaDesktopMode !== "false") throw new Error("--cua-desktop-mode 需要 true 或 false");
  const autoStartBackend = value("--auto-start-backend")?.toLowerCase();
  if (autoStartBackend !== undefined && autoStartBackend !== "true" && autoStartBackend !== "false") throw new Error("--auto-start-backend 需要 true 或 false");
  const publicWeb = value("--public-web")?.toLowerCase();
  if (publicWeb !== undefined && publicWeb !== "true" && publicWeb !== "false") throw new Error("--public-web 需要 true 或 false");
  return Object.freeze({
    headless: values.includes("--headless"),
    requireE2b: values.includes("--require-e2b"),
    ...(backend === undefined ? {} : { backend }),
    ...(value("--env-file") === undefined ? {} : { envFile: value("--env-file") }),
    ...(phoneMode === undefined ? {} : { phoneMode }),
    ...(value("--phone-origin") === undefined ? {} : { phoneOrigin: value("--phone-origin") }),
    ...(value("--bind-host") === undefined ? {} : { bindHost: value("--bind-host") }),
    ...(port === undefined ? {} : { port: Number(port) }),
    ...(value("--e2b-template") === undefined ? {} : { e2bTemplate: value("--e2b-template") }),
    ...(initialApplication === undefined ? {} : { e2bInitialApplication: initialApplication }),
    ...(e2bAllowCoordinate === undefined ? {} : { e2bAllowCoordinateInput: e2bAllowCoordinate === "true" }),
    ...(cuaDesktopMode === undefined ? {} : { cuaDesktopMode: cuaDesktopMode === "true" }),
    ...(autoStartBackend === undefined ? {} : { autoStartBackend: autoStartBackend === "true" }),
    ...(publicWeb === undefined ? {} : { publicWeb: publicWeb === "true" }),
  });
}

function applyLaunchOptions(config, options) {
  const result = options?.headless === true ? { ...config, browserMode: "headless", openBrowser: false } : { ...config };
  return {
    ...result,
    ...(options?.backend === undefined ? {} : { backend: options.backend }),
    ...(options?.envFile === undefined ? {} : { envFile: options.envFile }),
    ...(options?.phoneMode === undefined ? {} : { phoneMode: options.phoneMode }),
    ...(options?.phoneOrigin === undefined ? {} : { phoneOrigin: options.phoneOrigin }),
    ...(options?.bindHost === undefined ? {} : { host: options.bindHost }),
    ...(options?.port === undefined ? {} : { port: options.port }),
    ...(options?.e2bTemplate === undefined ? {} : { e2bTemplate: options.e2bTemplate }),
    ...(options?.e2bInitialApplication === undefined ? {} : { e2bInitialApplication: options.e2bInitialApplication }),
    ...(options?.e2bAllowCoordinateInput === undefined ? {} : { e2bAllowCoordinateInput: options.e2bAllowCoordinateInput }),
    ...(options?.cuaDesktopMode === undefined ? {} : { cuaDesktopMode: options.cuaDesktopMode }),
    ...(options?.autoStartBackend === undefined ? {} : { autoStartBackend: options.autoStartBackend }),
    ...(options?.publicWeb === undefined ? {} : { publicWeb: options.publicWeb }),
  };
}

/**
 * First-use setup is a visible experience by default. Headless is an
 * explicit choice here; the separate --headless launch option remains a
 * per-run override for unattended starts.
 */
function chooseBrowserMode(answer) {
  return String(answer ?? "").trim().toLowerCase() === "headless" ? "headless" : "visible";
}

module.exports = { parseLaunchOptions, applyLaunchOptions, chooseBrowserMode };
