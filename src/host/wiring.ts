import type { HostConfig } from "./config.js";
import type { HostServices } from "./contracts.js";
import { createDefaultHostServices } from "./default-services.js";

/** The one production composition point owned by Host. */
export async function loadHostServices(config: HostConfig): Promise<HostServices> {
  return createDefaultHostServices(config);
}
