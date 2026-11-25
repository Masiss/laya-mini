/**
 * Loadable Pi extension entry for the Verdict2 controller.
 *
 * Reads `~/.config/verdict2-controller/config.json` (JSON object) and passes it as
 * overrides. Defaults stay `mode: "off"` when the file is absent, so installing
 * this extension alone changes nothing (production isolation invariant).
 *
 * Example config (settings only; this repository entry keeps W8 off; state
 * collection is disabled by this entry):
 *   {
 *     "constraints": ["Do not force-push to any branch"],
 *     "dispositionEnabled": false,
 *     "collectEnabled": false
 *   }
 *
 * Usage: place/symlink this file in ~/.pi/agent/extensions/ (or pass with -e).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { createControllerExtension } from "./controller-extension.mjs";

export const CONFIG_PATH =
  process.env.VERDICT2_CONTROLLER_CONFIG ?? join(homedir(), ".config", "verdict2-controller", "config.json");

function readConfigFile() {
  let contents;
  try {
    contents = readFileSync(CONFIG_PATH, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error(`Cannot read Verdict2 controller config at ${CONFIG_PATH}: ${error.message}`, { cause: error });
  }

  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Invalid Verdict2 controller config at ${CONFIG_PATH}: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Verdict2 controller config at ${CONFIG_PATH} must be a JSON object`);
  }
  return parsed;
}

const config = readConfigFile();
// Do not integrate W8 into the live Pi event path while the backend is unverified.
// Keep this entry off regardless of config; collection is hard-disabled here.
export default createControllerExtension({
  mode: "off",
  constraints: config.constraints,
  agentModel: config.agentModel,
  tracePath: config.tracePath,
  dispositionPath: config.dispositionPath,
  dispositionEnabled: config.dispositionEnabled,
  collectEnabled: false,
  collectionPath: config.collectionPath,
  config: config.core,
});
