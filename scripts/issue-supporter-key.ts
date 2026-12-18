import { parseEd25519PrivateJwk } from "../lib/connectTokens.ts";
import {
  issueSupporterKey,
  SUPPORTER_PUBLIC_KEY,
  verifySupporterKey,
} from "../lib/supporterKey.ts";

const issuer = await parseEd25519PrivateJwk(process.env.CONNECT_SIGNING_KEY ?? "");
if (!issuer) throw new Error("Missing or invalid CONNECT_SIGNING_KEY");
const key = await issueSupporterKey(issuer.privateJwk);
if (!(await verifySupporterKey(key, SUPPORTER_PUBLIC_KEY))) {
  throw new Error("The signing key doesn't match Aurral's supporter verification key");
}
console.log(key);
