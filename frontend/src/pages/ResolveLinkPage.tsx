import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  SkeletonAlbumDetail,
  SkeletonLibraryArtist,
  SkeletonPageTitle,
} from "../components/Skeletons";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { RESOLVE_KINDS, resolveLinkQueryOptions } from "../navigation/resolveLinks.ts";

function OpeningSkeleton({ kind, label }: { kind: string | undefined; label: string }) {
  if (kind === "album" || kind === "library-album") return <SkeletonAlbumDetail label={label} />;
  if (kind === "library-artist") return <SkeletonLibraryArtist label={label} />;
  return <SkeletonPageTitle label={label} />;
}

function resolveErrorHeading(invalid: boolean, notFound: boolean, error: Error | null) {
  if (invalid) return "This link isn't valid";
  if (notFound && error) return error.message;
  return "Couldn't open this link";
}

function ResolveNotFoundAction({ name }: { name: string }) {
  if (name) {
    return (
      <Link
        className="native-library-state__action"
        to={`/search?q=${encodeURIComponent(name)}`}
        replace
      >
        Search for {name}
      </Link>
    );
  }
  return (
    <Link className="native-library-state__action" to="/" replace>
      Back to Discover
    </Link>
  );
}

function ResolveErrorView({
  invalid,
  error,
  name,
  isFetching,
  onRetry,
}: {
  invalid: boolean;
  error: Error | null;
  name: string;
  isFetching: boolean;
  onRetry: () => void;
}) {
  const notFound =
    invalid || (error !== null && "resolveNotFound" in error && error.resolveNotFound === true);
  return (
    <div className="library-page native-library-page">
      <div className="native-library-content">
        <div className="native-library-state" role="alert">
          <strong>{resolveErrorHeading(invalid, notFound, error)}</strong>
          <span>
            {notFound
              ? "Try searching for it instead."
              : "Aurral couldn't look this up. Check your connection and try again."}
          </span>
          {notFound ? (
            <ResolveNotFoundAction name={name} />
          ) : (
            <button
              type="button"
              className="native-library-state__action"
              onClick={onRetry}
              disabled={isFetching}
            >
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ResolveLinkPage() {
  const kind = useParams().kind ?? "";
  const { search } = useLocation();
  const navigate = useNavigate();
  const { showInfo } = useToast();
  const { data, error, isFetching, refetch } = useQuery(resolveLinkQueryOptions(kind, search));
  const invalid = !RESOLVE_KINDS.includes(kind);
  const params = new URLSearchParams(search);
  const name = params.get("name") || params.get("artist") || "";
  useDocumentTitle(name || "Opening");

  useEffect(() => {
    if (!data?.to) return;
    if (data.notice) showInfo(data.notice);
    navigate(data.to, { replace: true, state: data.state });
  }, [data, navigate, showInfo]);

  if (error || invalid) {
    return (
      <ResolveErrorView
        invalid={invalid}
        error={error}
        name={name}
        isFetching={isFetching}
        onRetry={() => void refetch()}
      />
    );
  }

  return (
    <div className="library-page native-library-page">
      <div className="native-library-content">
        <OpeningSkeleton kind={kind} label={name ? `Opening ${name}` : "Opening"} />
      </div>
    </div>
  );
}
