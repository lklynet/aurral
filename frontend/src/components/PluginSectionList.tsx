import { useState } from "react";
import ArtworkImage from "./ArtworkImage";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { ConfirmModal } from "./ConfirmModal";
import { DotLoader } from "./DotLoader";
import { ChevronRight, ExternalLink, Music, Play } from "./icons";
import {
  initialFieldValues,
  PluginFieldRow,
  validatePluginFormFields,
  type PluginFieldValues,
} from "./PluginFieldControls.tsx";
import RouteLink from "./RouteLink";
import TooltipButton from "./TooltipButton";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import {
  pluginDestinationHref,
  runPluginAction,
  useOpenPluginDestination,
  useShowPluginActionResult,
  useTriggerPluginAction,
  type ActionTargetInput,
  type PluginDestinationValue,
  type PluginPageData,
} from "../hooks/usePluginActions.ts";
import { formatDuration } from "../pages/library/libraryShared.tsx";
import { normalizeStreamQueueTrack } from "../utils/audioQueue.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import "./PluginSectionList.css";

export type PluginSectionData = PluginPageData["sections"][number];
type SectionOrigin = { page: string } | { placement: NonNullable<ActionTargetInput["placement"]> };
type SectionTarget = SectionOrigin & { sectionId?: string };
type ItemSection = Extract<
  PluginSectionData,
  { type: "featured" | "recordings" | "links" | "cards" }
>;
type PluginItem = ItemSection["items"][number];
type FormSection = Extract<PluginSectionData, { type: "form" }>;

function totalDurationMs(tracks: PluginItem["tracks"]) {
  return tracks.reduce((sum, track) => sum + Number(track.durationMs ?? 0), 0);
}

function destinationTarget(
  target: PluginItem["actions"][number]["target"],
  destination: PluginDestinationValue | null,
): ActionTargetInput | null {
  if (!destination) return null;
  if (target === "album" && destination.type === "album") {
    const albumId = destination.albumId ?? destination.releaseGroupMbid;
    return albumId !== undefined ? { albumId } : null;
  }
  if (target === "artist" && destination.type === "artist") {
    const artistId = destination.artistId ?? destination.mbid;
    return artistId !== undefined ? { artistId } : null;
  }
  if (target === "playlist" && destination.type === "playlist") {
    return { playlistId: destination.playlistId };
  }
  return null;
}

function buildRowTarget(
  action: PluginItem["actions"][number],
  item: PluginItem,
  target: SectionTarget,
): ActionTargetInput {
  if (action.target === "track" && item.trackIds.length > 0) {
    return { trackIds: item.trackIds };
  }
  const fromDest = destinationTarget(action.target, item.destination);
  if (fromDest) return fromDest;
  return {
    ...target,
    itemId: item.id,
    ...(action.payload && { payload: action.payload }),
  };
}

function DestinationLink({
  destination,
  className,
  children,
  fallbackTitle,
}: {
  destination: PluginDestinationValue | null;
  className?: string;
  children: React.ReactNode;
  fallbackTitle?: string;
}) {
  const openDestination = useOpenPluginDestination();
  if (!destination) return <span className={className}>{children}</span>;
  const href = pluginDestinationHref(destination);
  if (href) {
    return (
      <RouteLink to={href} className={className}>
        {children}
      </RouteLink>
    );
  }
  return (
    <button
      type="button"
      className={className}
      onClick={() => openDestination(destination, fallbackTitle)}
    >
      {children}
    </button>
  );
}

function ItemActions({ item, target }: { item: PluginItem; target: SectionTarget }) {
  const trigger = useTriggerPluginAction();
  const [busyId, setBusyId] = useState<string | null>(null);
  if (!item.actions.length) return null;
  return (
    <div className="plugin-item__actions">
      {item.actions.map((action, index) => (
        <button
          key={`${action.id}-${index}`}
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyId === `${action.id}-${index}`}
          onClick={async () => {
            const key = `${action.id}-${index}`;
            setBusyId(key);
            try {
              await trigger(action, buildRowTarget(action, item, target));
            } finally {
              setBusyId(null);
            }
          }}
        >
          {busyId === `${action.id}-${index}` ? <DotLoader size="xs" label={null} /> : null}
          {action.label}
        </button>
      ))}
    </div>
  );
}

function availabilityNote(item: PluginItem) {
  if (!item.totalTracks) return null;
  if (item.availableTracks === 0) return "Unavailable in Library";
  const parts: string[] = [];
  if (item.unavailableTracks > 0) {
    parts.push(`${item.availableTracks} of ${item.totalTracks} tracks in Library`);
  } else {
    parts.push(`${item.availableTracks} ${item.availableTracks === 1 ? "track" : "tracks"}`);
  }
  const duration = totalDurationMs(item.tracks);
  if (duration > 0) parts.push(formatDuration(duration));
  return parts.join(" · ");
}

function PluginFormSection({
  pluginId,
  pluginName,
  target,
  section,
}: {
  pluginId: string;
  pluginName: string;
  target: SectionTarget;
  section: FormSection;
}) {
  const showResult = useShowPluginActionResult();
  const [values, setValues] = useState<PluginFieldValues>(() =>
    initialFieldValues(section.fields, section.values),
  );
  const [running, setRunning] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState("");

  const execute = async () => {
    setRunning(true);
    setError("");
    try {
      showResult(await runPluginAction({ pluginId, id: section.actionId }, target, { values }));
      setConfirmOpen(false);
    } catch (failure) {
      setError(getApiErrorMessage(failure, `${pluginName} failed`));
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const issue = validatePluginFormFields(section.fields, values);
    if (issue) return setError(issue);
    if (section.confirm) {
      setConfirmOpen(true);
      return;
    }
    void execute();
  };

  return (
    <>
      <form className="plugin-form" onSubmit={handleSubmit}>
        {section.fields.map((field) => (
          <PluginFieldRow
            key={field.key}
            field={field}
            value={values[field.key]}
            disabled={running}
            suggestContext={{ pluginId, actionId: section.actionId, target }}
            onChange={(next) => {
              setValues((previous) => {
                const updated = { ...previous };
                if (next === undefined) delete updated[field.key];
                else updated[field.key] = next;
                return updated;
              });
              setError("");
            }}
          />
        ))}
        {error ? (
          <p className="artist-error-text" role="alert">
            {error}
          </p>
        ) : null}
        <div className="plugin-form__footer">
          <button
            type="submit"
            className={section.confirm?.destructive ? "btn btn-danger" : "btn btn-primary"}
            disabled={running}
          >
            {running ? <DotLoader size="xs" label={null} /> : null}
            {section.submitLabel}
          </button>
        </div>
      </form>
      {confirmOpen && section.confirm ? (
        <ConfirmModal
          open
          title={section.confirm.title || section.submitLabel}
          body={section.confirm.message}
          confirmLabel={section.confirm.label || section.submitLabel}
          tone={section.confirm.destructive ? "danger" : "primary"}
          busyLabel="Running…"
          busy={running}
          onConfirm={() => void execute()}
          onCancel={() => setConfirmOpen(false)}
        />
      ) : null}
    </>
  );
}

function RowLeading({ item, onPlay }: { item: PluginItem; onPlay: (item: PluginItem) => void }) {
  const cover = item.artworkUrl ? (
    <span className="plugin-row__art" aria-hidden="true">
      <ArtworkImage
        src={resolveAuthenticatedApiAssetUrl(item.artworkUrl)}
        sizes="40px"
        alt=""
        loading="lazy"
      />
    </span>
  ) : null;
  if (item.availableTracks === 0) return cover;
  return (
    <TooltipButton
      label={`Play ${item.title}`}
      className={`btn ${cover ? "btn-ghost plugin-row__cover-play" : "btn-secondary plugin-row__play"}`}
      onClick={() => onPlay(item)}
    >
      {cover}
      <Play aria-hidden="true" fill="currentColor" />
    </TooltipButton>
  );
}

function DestinationIcon({ destination }: { destination: PluginDestinationValue | null }) {
  if (!destination) return null;
  if (destination.type === "url") {
    return <ExternalLink aria-hidden="true" className="album-group__chevron" />;
  }
  return <ChevronRight aria-hidden="true" className="album-group__chevron" />;
}

function PluginListItems({
  items,
  target,
  onPlay,
}: {
  items: PluginItem[];
  target: SectionTarget;
  onPlay: (item: PluginItem) => void;
}) {
  return (
    <ul className="plugin-list">
      {items.map((item) => {
        const note = availabilityNote(item);
        const unavailable = item.totalTracks > 0 && item.availableTracks === 0;
        const tailMeta = [item.meta, note].filter(Boolean).join(" · ");
        return (
          <li
            key={item.id}
            className={`plugin-row${unavailable ? " plugin-row--unavailable" : ""}`}
          >
            <RowLeading item={item} onPlay={onPlay} />
            <div className="plugin-row__copy">
              {item.label ? <span className="plugin-item__meta">{item.label}</span> : null}
              <DestinationLink
                destination={item.destination}
                className={item.destination ? "plugin-item__title-link" : "plugin-item__title"}
                fallbackTitle={item.title}
              >
                {item.title}
              </DestinationLink>
              {item.detail ? <span className="plugin-item__detail">{item.detail}</span> : null}
            </div>
            <div className="plugin-row__tail">
              {tailMeta ? <span className="plugin-item__meta">{tailMeta}</span> : null}
              <ItemActions item={item} target={target} />
              <DestinationIcon destination={item.destination} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function PluginFeaturedItems({
  items,
  target,
  onPlay,
}: {
  items: PluginItem[];
  target: SectionTarget;
  onPlay: (item: PluginItem) => void;
}) {
  return (
    <div className="plugin-featured">
      {items.map((item) => {
        const meta = [item.meta, availabilityNote(item)].filter(Boolean).join(" · ");
        return (
          <article key={item.id} className="plugin-featured__card">
            {item.artworkUrl ? (
              <div className="plugin-featured__art">
                <ArtworkImage
                  src={resolveAuthenticatedApiAssetUrl(item.artworkUrl)}
                  sizes="72px"
                  alt=""
                  loading="lazy"
                />
              </div>
            ) : null}
            <div className="plugin-featured__copy">
              {item.label ? <span className="plugin-item__meta">{item.label}</span> : null}
              <DestinationLink
                destination={item.destination}
                className={item.destination ? "plugin-item__title-link" : "plugin-item__title"}
                fallbackTitle={item.title}
              >
                {item.title}
              </DestinationLink>
              {item.detail ? <span className="plugin-item__detail">{item.detail}</span> : null}
              {meta ? <span className="plugin-item__meta">{meta}</span> : null}
              <div className="plugin-item__actions">
                {item.availableTracks > 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onPlay(item)}
                  >
                    <Play aria-hidden="true" fill="currentColor" />
                    Play
                  </button>
                ) : null}
                <ItemActions item={item} target={target} />
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}

function PluginCardItems({
  items,
  shape,
  target,
  onPlay,
}: {
  items: PluginItem[];
  shape: "square" | "round";
  target: SectionTarget;
  onPlay: (item: PluginItem) => void;
}) {
  const round = shape === "round";
  return (
    <div className="plugin-cards">
      {items.map((item) => (
        <article key={item.id} className="plugin-card">
          <div className={`plugin-card__media${round ? " plugin-card__media--round" : ""}`}>
            {item.artworkUrl ? (
              <ArtworkImage
                src={resolveAuthenticatedApiAssetUrl(item.artworkUrl)}
                sizes="200px"
                alt=""
                loading="lazy"
              />
            ) : (
              <Music aria-hidden="true" />
            )}
            {item.availableTracks > 0 ? (
              <TooltipButton
                label={`Play ${item.title}`}
                className="btn btn-primary plugin-card__play"
                onClick={() => onPlay(item)}
              >
                <Play aria-hidden="true" fill="currentColor" />
              </TooltipButton>
            ) : null}
          </div>
          <div className={`plugin-card__caption${round ? " plugin-card__caption--center" : ""}`}>
            <DestinationLink
              destination={item.destination}
              className={item.destination ? "plugin-item__title-link" : "plugin-item__title"}
              fallbackTitle={item.title}
            >
              {item.title}
            </DestinationLink>
            {item.detail ? <span className="plugin-item__detail">{item.detail}</span> : null}
            {item.meta ? <span className="plugin-item__meta">{item.meta}</span> : null}
          </div>
          <ItemActions item={item} target={target} />
        </article>
      ))}
    </div>
  );
}

function PluginSectionBody({
  pluginId,
  pluginName,
  origin,
  section,
  onPlay,
}: {
  pluginId: string;
  pluginName: string;
  origin: SectionOrigin;
  section: PluginSectionData;
  onPlay: (item: PluginItem) => void;
}) {
  if (section.type === "text") {
    return (
      <>
        {section.body ? <p className="plugin-text__body">{section.body}</p> : null}
        {section.items.length > 0 ? (
          <dl className="plugin-facts">
            {section.items.map((fact, index) => (
              <div key={fact.id ?? index} className="plugin-facts__row">
                {fact.label ? <dt className="plugin-facts__label">{fact.label}</dt> : null}
                <dd className="plugin-facts__value">{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </>
    );
  }
  const target = { ...origin, ...(section.id && { sectionId: section.id }) };
  if (section.type === "form") {
    return (
      <PluginFormSection
        pluginId={pluginId}
        pluginName={pluginName}
        target={target}
        section={section}
      />
    );
  }
  if (section.type === "featured") {
    return <PluginFeaturedItems items={section.items} target={target} onPlay={onPlay} />;
  }
  if (section.type === "cards") {
    return (
      <PluginCardItems
        items={section.items}
        shape={section.shape}
        target={target}
        onPlay={onPlay}
      />
    );
  }
  return <PluginListItems items={section.items} target={target} onPlay={onPlay} />;
}

function PluginSectionHeader({
  section,
  pluginName,
  showSourceLabel,
}: {
  section: PluginSectionData;
  pluginName: string;
  showSourceLabel: boolean;
}) {
  if (!section.title && !section.detail && !section.more && !showSourceLabel) return null;
  return (
    <div className="plugin-section__header">
      <div className="plugin-section__heading-group">
        {section.title ? <h2 className="plugin-section__title">{section.title}</h2> : null}
        {section.detail ? <p className="plugin-section__detail">{section.detail}</p> : null}
        {showSourceLabel ? <span className="plugin-section__source">{pluginName}</span> : null}
      </div>
      {section.more ? (
        <DestinationLink
          destination={section.more.destination}
          className="section-show-all"
          fallbackTitle={section.title ?? undefined}
        >
          {section.more.label}
        </DestinationLink>
      ) : null}
    </div>
  );
}

export default function PluginSectionList({
  pluginId,
  pluginName,
  origin,
  sections,
  showSourceLabel = false,
}: {
  pluginId: string;
  pluginName: string;
  origin: SectionOrigin;
  sections: PluginSectionData[];
  showSourceLabel?: boolean;
}) {
  const { playQueue } = useAudioQueueActions();
  const { showError } = useToast();

  const playItem = (item: PluginItem) => {
    const queueTracks = item.tracks.map((track) => normalizeStreamQueueTrack(track));
    if (!queueTracks.length) {
      showError("None of those tracks are available in your Library.");
      return;
    }
    playQueue(queueTracks, {
      source: {
        type: "plugin",
        id: `${pluginId}:${item.id}`,
        label: item.title,
      },
    });
  };

  return (
    <div className="plugin-sections">
      {sections.map((section, sectionIndex) => (
        <section
          key={section.id ?? `${pluginId}-${section.type}-${sectionIndex}`}
          className="plugin-section"
        >
          <PluginSectionHeader
            section={section}
            pluginName={pluginName}
            showSourceLabel={showSourceLabel}
          />
          <PluginSectionBody
            pluginId={pluginId}
            pluginName={pluginName}
            origin={origin}
            section={section}
            onPlay={playItem}
          />
        </section>
      ))}
    </div>
  );
}
