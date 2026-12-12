import { dbOps } from "../../db/helpers/index.ts";

export const getTicketmasterApiKey = () => {
  const settings = dbOps.getSettings();
  const configuredValue = settings.integrations.ticketmaster?.apiKey;
  if (configuredValue !== undefined) {
    return String(configuredValue).trim();
  }
  return String(process.env.TICKETMASTER_API_KEY || "").trim();
};
