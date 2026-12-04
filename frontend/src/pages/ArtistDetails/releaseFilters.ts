import type { ReleaseGroup } from "./utils.ts";
import { artistReleaseKind } from "../../../../lib/artistDiscography.ts";

const hasReleaseGroupType = (releaseGroup: ReleaseGroup | null | undefined, type: string) =>
  releaseGroup?.["primary-type"] === type ||
  (releaseGroup?.["secondary-types"] || []).includes(type);

export const isStudioRelease = (releaseGroup: ReleaseGroup | null | undefined) =>
  releaseGroup?.typeKnown !== false &&
  (releaseGroup?.["secondary-types"] || []).every((type) => type === "Compilation");

export const matchesReleaseGroupTab = (
  releaseGroup: ReleaseGroup | null | undefined,
  tab: string,
  includeOtherReleases = true,
) => {
  if (!includeOtherReleases && !isStudioRelease(releaseGroup)) return false;
  if (tab === "all") return true;
  if (releaseGroup?.typeKnown === false) return false;
  const isCompilation = hasReleaseGroupType(releaseGroup, "Compilation");
  if (tab === "compilations") return isCompilation;
  if (isCompilation) return false;
  if (tab === "singles") {
    const primaryType = releaseGroup?.["primary-type"];
    return primaryType !== undefined && ["EP", "Single"].includes(primaryType);
  }
  return releaseGroup?.["primary-type"] === "Album";
};

export const matchesDiscographyTab = (release: ReleaseGroup, tab: string) =>
  tab === "all" ||
  artistReleaseKind({
    type: release["primary-type"],
    secondaryTypes: release["secondary-types"],
    typeKnown: release.typeKnown,
  }) === tab;

export const matchesReleaseGroupSearch = (
  releaseGroup: ReleaseGroup | null | undefined,
  searchTerm: string | null | undefined,
) =>
  String(releaseGroup?.title || "")
    .toLowerCase()
    .includes(
      String(searchTerm || "")
        .trim()
        .toLowerCase(),
    );
