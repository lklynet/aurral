/** Admins can open every playlist, but their own lists show only these. No owner means only admins can see it. */
export const isOwnOrShared = (
  userId: number | null | undefined,
  ownerUserId: number | null | undefined,
  memberUserIds: readonly number[] = [],
) =>
  ownerUserId == null ||
  (userId != null && (ownerUserId === userId || memberUserIds.includes(userId)));
