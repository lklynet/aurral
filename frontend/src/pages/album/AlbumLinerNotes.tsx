import { useMemo, useState } from "react";
import RouteLink from "../../components/RouteLink";
import "./AlbumLinerNotes.css";

type CreditEntry = {
  role: string;
  artistId: string;
  artistName: string;
  attributes: string[];
};

type RelationTarget = {
  recordingId: string;
  title: string;
  artistId: string | null;
  artistName: string;
};

type RecordingRelationEntry = {
  samples: RelationTarget[];
  sampledBy: RelationTarget[];
  remixOf: RelationTarget[];
  isCover: boolean;
};

const ROLE_GROUPS: { key: string; label: string; roles: Set<string> }[] = [
  {
    key: "producers",
    label: "Produced by",
    roles: new Set(["producer", "co-producer", "executive producer"]),
  },
  {
    key: "writers",
    label: "Written by",
    roles: new Set(["writer", "composer", "lyricist", "arranger"]),
  },
  {
    key: "mix",
    label: "Mixed & mastered",
    roles: new Set(["mix", "mastering"]),
  },
  {
    key: "engineers",
    label: "Engineered by",
    roles: new Set(["recording", "engineer"]),
  },
];

const VISIBLE_LIMIT = 8;

function collectCreditGroups(recordingCredits: Record<string, CreditEntry[]> | undefined) {
  if (!recordingCredits) return [];
  const buckets = new Map<string, Map<string, string>>();
  for (const entries of Object.values(recordingCredits)) {
    for (const credit of entries) {
      const group = ROLE_GROUPS.find((item) => item.roles.has(credit.role));
      if (!group) continue;
      let people = buckets.get(group.key);
      if (!people) {
        people = new Map();
        buckets.set(group.key, people);
      }
      if (!people.has(credit.artistId)) people.set(credit.artistId, credit.artistName);
    }
  }
  return ROLE_GROUPS.flatMap((group) => {
    const people = buckets.get(group.key);
    if (!people || people.size === 0) return [];
    const items = [...people.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return [{ key: group.key, label: group.label, items }];
  });
}

function collectRelationGroups(
  recordingRelations: Record<string, RecordingRelationEntry> | undefined,
) {
  if (!recordingRelations) return [];
  const kinds: { key: "samples" | "sampledBy" | "remixOf"; label: string }[] = [
    { key: "samples", label: "Samples" },
    { key: "sampledBy", label: "Sampled by" },
    { key: "remixOf", label: "Remixes" },
  ];
  return kinds.flatMap(({ key, label }) => {
    const seen = new Map<string, RelationTarget>();
    for (const entry of Object.values(recordingRelations)) {
      for (const target of entry[key]) {
        if (!seen.has(target.recordingId)) seen.set(target.recordingId, target);
      }
    }
    if (seen.size === 0) return [];
    return [{ key, label, items: [...seen.values()] }];
  });
}

export function AlbumLinerNotes({
  details,
}: {
  details?: {
    recordingCredits?: Record<string, CreditEntry[]>;
    recordingRelations?: Record<string, RecordingRelationEntry>;
  } | null;
}) {
  const recordingCredits = details?.recordingCredits;
  const recordingRelations = details?.recordingRelations;
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const creditGroups = useMemo(() => collectCreditGroups(recordingCredits), [recordingCredits]);
  const relationGroups = useMemo(
    () => collectRelationGroups(recordingRelations),
    [recordingRelations],
  );

  if (creditGroups.length === 0 && relationGroups.length === 0) return null;

  const expand = (key: string) =>
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });

  return (
    <section className="album-liner-notes" aria-label="Credits and connections">
      <h2 className="album-liner-notes__heading">Credits</h2>
      <dl className="album-liner-notes__facts">
        {creditGroups.map((group) => {
          const isOpen = expandedKeys.has(group.key);
          const visible = isOpen ? group.items : group.items.slice(0, VISIBLE_LIMIT);
          const hidden = group.items.length - visible.length;
          return (
            <div key={group.key} className="album-liner-notes__row">
              <dt>{group.label}</dt>
              <dd className="album-liner-notes__list">
                {visible.map((person) => (
                  <RouteLink
                    key={person.id}
                    to={`/artist/${encodeURIComponent(person.id)}`}
                    state={{ artistName: person.name }}
                  >
                    {person.name}
                  </RouteLink>
                ))}
                {hidden > 0 ? (
                  <button
                    type="button"
                    className="album-liner-notes__more"
                    onClick={() => expand(group.key)}
                  >
                    {hidden} more
                  </button>
                ) : null}
              </dd>
            </div>
          );
        })}
        {relationGroups.map((group) => {
          const isOpen = expandedKeys.has(group.key);
          const visible = isOpen ? group.items : group.items.slice(0, VISIBLE_LIMIT);
          const hidden = group.items.length - visible.length;
          return (
            <div key={group.key} className="album-liner-notes__row">
              <dt>{group.label}</dt>
              <dd className="album-liner-notes__list">
                {visible.map((target) => {
                  const text = target.artistName
                    ? `${target.title} (${target.artistName})`
                    : target.title;
                  const destination = target.artistId
                    ? `/artist/${encodeURIComponent(target.artistId)}`
                    : `/search?q=${encodeURIComponent(target.title)}`;
                  return (
                    <RouteLink key={target.recordingId} to={destination}>
                      {text}
                    </RouteLink>
                  );
                })}
                {hidden > 0 ? (
                  <button
                    type="button"
                    className="album-liner-notes__more"
                    onClick={() => expand(group.key)}
                  >
                    {hidden} more
                  </button>
                ) : null}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
