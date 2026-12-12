import { Navigate, useSearchParams } from "react-router";

export const discoverPath = (genre?: string | null) =>
  genre ? `/?genre=${encodeURIComponent(genre)}` : "/";

export function LegacyRecommendationsRedirect() {
  const [params] = useSearchParams();
  return <Navigate to={discoverPath(params.get("genre") || params.get("tag"))} replace />;
}
