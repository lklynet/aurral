import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { downloadTracker } from "./downloadTracker.ts";
import { readCreditedAliases } from "./trackSearchContext.ts";

export async function withCompilationCredit(jobId: string) {
  const job = downloadTracker.getJob(jobId);
  if (!job || !isVariousArtistsCredit(job.artistName, job.artistMbid)) return job;
  const artistAliases = await readCreditedAliases(job);
  downloadTracker.updateMetadata(job.id, { artistAliases });
  return downloadTracker.getJob(job.id);
}
