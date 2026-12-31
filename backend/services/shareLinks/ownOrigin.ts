import * as v from "valibot";
import { isShareOrigin } from "../../../lib/shareOrigin.ts";
import { dbOps } from "../../db/helpers/index.ts";

const SETTINGS_KEY = "shareOrigin";
const storedOrigin = v.nullable(v.custom<string>(isShareOrigin));

let verifying = false;

export const getOwnShareOrigin = () => dbOps.getJSONSetting(SETTINGS_KEY, storedOrigin);

export const saveOwnShareOrigin = (origin: string | null) =>
  dbOps.setJSONSetting(SETTINGS_KEY, origin);

// aurral.org has to reach the share routes before the address can be saved.
export async function whileVerifying<T>(run: () => Promise<T>) {
  verifying = true;
  try {
    return await run();
  } finally {
    verifying = false;
  }
}

export const servesOwnShares = () => verifying || getOwnShareOrigin() !== null;
