import * as v from "valibot";
import { isShareOrigin } from "../../../lib/shareOrigin.ts";
import { dbOps } from "../../db/helpers/index.ts";

const SETTINGS_KEY = "shareOrigin";
const storedOrigin = v.nullable(v.custom<string>(isShareOrigin));

let verifying = 0;

export const getOwnShareOrigin = () => dbOps.getJSONSetting(SETTINGS_KEY, storedOrigin);

export const saveOwnShareOrigin = (origin: string | null) =>
  dbOps.setJSONSetting(SETTINGS_KEY, origin);

// aurral.org has to reach the share routes before the address can be saved.
export async function whileVerifying<T>(run: () => Promise<T>) {
  verifying += 1;
  try {
    return await run();
  } finally {
    verifying -= 1;
  }
}

export const servesOwnShares = () => verifying > 0 || getOwnShareOrigin() !== null;
