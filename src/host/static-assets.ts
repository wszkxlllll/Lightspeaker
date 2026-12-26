export const HOST_STATIC_ASSET_NAMES = [
  "index.html",
  "app.js",
  "styles.css",
  "mobile-feedback.js",
  "mobile-feedback-presenter.js",
  "voice-confirmation.js",
  "mobile-recap.js",
  "result-handoff.js",
  "saved-methods.js",
  "cloud-delivery.js",
  "manage.html",
  "manage.js",
] as const;

export type HostStaticAssetName = (typeof HOST_STATIC_ASSET_NAMES)[number];
export type HostStaticContentType = "text/html; charset=utf-8" | "text/javascript; charset=utf-8" | "text/css; charset=utf-8";

export const PHONE_MODULE_ASSET_NAMES = [
  "app.js",
  "styles.css",
  "mobile-feedback.js",
  "mobile-feedback-presenter.js",
  "voice-confirmation.js",
  "mobile-recap.js",
  "result-handoff.js",
  "saved-methods.js",
  "cloud-delivery.js",
] as const;

export type PhoneModuleAssetName = (typeof PHONE_MODULE_ASSET_NAMES)[number];

const HOST_STATIC_ASSET_SET = new Set<string>(HOST_STATIC_ASSET_NAMES);
const PHONE_MODULE_ASSET_SET = new Set<string>(PHONE_MODULE_ASSET_NAMES);

export function isHostStaticAssetName(value: string): value is HostStaticAssetName {
  return HOST_STATIC_ASSET_SET.has(value);
}

export function isPhoneModuleAssetName(value: string): value is PhoneModuleAssetName {
  return PHONE_MODULE_ASSET_SET.has(value);
}

export function contentTypeForAsset(name: HostStaticAssetName): HostStaticContentType {
  if (name === "index.html" || name === "manage.html") return "text/html; charset=utf-8";
  if (name === "styles.css") return "text/css; charset=utf-8";
  return "text/javascript; charset=utf-8";
}
