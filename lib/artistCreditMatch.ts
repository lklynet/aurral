const text = (value: unknown) => String(value ?? "").trim();
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const creditNamesArtist = (
  credit: string | null | undefined,
  artist: string | null | undefined,
) => {
  const creditKey = text(credit).toLocaleLowerCase();
  const artistKey = text(artist).toLocaleLowerCase();
  if (!creditKey || !artistKey) return false;
  if (creditKey === artistKey) return true;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(artistKey)}([^\\p{L}\\p{N}]|$)`, "u").test(
    creditKey,
  );
};
