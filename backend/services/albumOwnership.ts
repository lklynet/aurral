// Aurral keeps the albums it was asked for, with or without files: a requested album still
// downloading, or one unmonitored so artist monitoring leaves it out. A scanned album has a
// row with no monitor mode.
export const albumIsOwned = (alias: string) => `EXISTS (
  SELECT 1 FROM library_management AS owner
  WHERE owner.entity_kind = 'album' AND owner.entity_id = ${alias}.id
    AND owner.monitor_mode IS NOT NULL
)`;

export const albumIsMonitored = (alias: string) => `EXISTS (
  SELECT 1 FROM library_management AS monitor
  WHERE monitor.entity_kind = 'album' AND monitor.entity_id = ${alias}.id
    AND monitor.monitor_mode NOT IN ('none', 'unmonitored')
)`;

export const isAlbumMonitored = (management: { monitorMode: string | null } | null | undefined) =>
  management?.monitorMode != null &&
  management.monitorMode !== "none" &&
  management.monitorMode !== "unmonitored";
