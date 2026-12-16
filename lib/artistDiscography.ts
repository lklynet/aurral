export const RELEASE_PAGE_SIZE = 24;

type DiscographyKind = "albums" | "singles" | "compilations" | "archive";

export function artistReleaseKind({
  type,
  secondaryTypes = [],
  typeKnown,
}: {
  type?: string;
  secondaryTypes?: readonly string[];
  typeKnown?: boolean;
}): DiscographyKind {
  if (typeKnown === false || secondaryTypes.some((entry) => entry !== "Compilation"))
    return "archive";
  if (type === "Compilation" || secondaryTypes.includes("Compilation")) return "compilations";
  if (type === "Album") return "albums";
  if (type === "EP" || type === "Single") return "singles";
  return "archive";
}
