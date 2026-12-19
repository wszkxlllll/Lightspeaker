import type { HostConfig } from "./config.js";
import type { HostServices } from "./contracts.js";
import { createDefaultHostServices } from "./default-services.js";
import type { HostServiceLoadOptions } from "./backend-contracts.js";

/** The one production composition point owned by Host. */
export async function loadHostServices(config: HostConfig, options: HostServiceLoadOptions = {}): Promise<HostServices> {
  return createDefaultHostServices(config, options);
}
