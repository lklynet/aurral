import type { LinkProps } from "react-router";
import RouteLink from "../components/RouteLink";
import { activityPath, type ActivityView } from "./activityNavConfig";

export default function ActivityLink({
  view = "queue",
  ...props
}: Omit<LinkProps, "to"> & { view?: ActivityView }) {
  return <RouteLink {...props} to={activityPath(view)} />;
}
