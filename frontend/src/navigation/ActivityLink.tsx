import { Link, useLocation, type LinkProps } from "react-router";
import { activitySearch, type ActivityView } from "./activityNavConfig";

export default function ActivityLink({
  view = "overview",
  ...props
}: Omit<LinkProps, "to"> & { view?: ActivityView }) {
  const location = useLocation();
  const { pathname, search, hash } = location;
  const raw: unknown = location.state;
  const state = raw && typeof raw === "object" ? raw : {};
  return (
    <Link
      {...props}
      to={{ pathname, search: activitySearch(search, view), hash }}
      state={{ ...state, activityOpen: true }}
    />
  );
}
