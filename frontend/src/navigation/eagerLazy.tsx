import { lazy, type ComponentType } from "react";
import type { TrackedModule } from "./routeModules.ts";

export function eagerLazy<Props extends object>(
  loader: TrackedModule<{ default: ComponentType<Props> }>,
): ComponentType<Props> {
  const LazyComponent = lazy(loader);
  const EagerComponent: ComponentType<Props> = (props) => {
    const Resolved = loader.getResolved()?.default;
    return Resolved ? <Resolved {...props} /> : <LazyComponent {...props} />;
  };
  EagerComponent.displayName = "EagerLazy";
  return EagerComponent;
}
