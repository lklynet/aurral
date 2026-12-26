import * as v from "valibot";
import { isPublicUrl } from "../../../lib/publicUrl.ts";

export const PLUGIN_HOST_FEATURES = [
  "pages",
  "albumGroupPages",
  "userAccess",
  "actionResults",
  "actionForms",
  "personalSettings",
  "sections",
  "homePages",
  "search",
  "libraryEvents",
  "playbackEvents",
  "playerControl",
  "libraryArtwork",
  "downloadReview",
] as const;

export type PluginHostFeature = (typeof PLUGIN_HOST_FEATURES)[number];

export const PLUGIN_SECTION_PLACEMENTS = ["artist", "album", "playlist", "discover"] as const;
export type PluginSectionPlacement = (typeof PLUGIN_SECTION_PLACEMENTS)[number];

export const PLUGIN_SEARCH_KINDS = ["page", "track", "artist", "album", "playlist"] as const;
export type PluginSearchKind = (typeof PLUGIN_SEARCH_KINDS)[number];

export const PLUGIN_PAGE_TIMEOUT_MS = 5_000;
export const PLUGIN_SECTION_TIMEOUT_MS = 5_000;
export const PLUGIN_SEARCH_TIMEOUT_MS = 2_500;
export const PLUGIN_MAX_PAGE_SECTIONS = 12;
export const PLUGIN_MAX_CONTEXT_SECTIONS = 4;
export const PLUGIN_MAX_SECTION_ITEMS = 50;
export const PLUGIN_MAX_ITEM_TRACK_IDS = 200;
export const PLUGIN_MAX_PAGE_TRACK_IDS = 1000;
export const PLUGIN_MAX_ROW_ACTIONS = 3;
export const PLUGIN_MAX_SEARCH_RESULTS = 5;
export const PLUGIN_MAX_FORM_FIELDS = 20;
export const PLUGIN_MAX_PAGE_PAYLOAD_BYTES = 512 * 1024;

export const pluginText = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

export const pluginKey = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/, "use letters, numbers, - or _"),
);

export const pluginPageKey = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(200),
  v.regex(/^[a-zA-Z0-9][a-zA-Z0-9/_.:-]{0,199}$/, "use letters, numbers, /, _, ., :, or -"),
  v.check((value) => !value.includes("..") && !value.includes("//"), "invalid page key"),
);

export const pluginPositiveInt = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

export const pluginMbid = v.pipe(
  v.string(),
  v.trim(),
  v.regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/),
);

export const pluginSafeUrl = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    if (!isPublicUrl(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  }),
);

export const pluginSafeHttpsUrl = v.pipe(
  pluginSafeUrl,
  v.check((value) => new URL(value).protocol === "https:", "use an https URL"),
);

export const pluginArtworkUrl = v.nullish(
  v.pipe(
    v.string(),
    v.maxLength(2048),
    v.check((value) => {
      if (!isPublicUrl(value)) return false;
      const url = new URL(value);
      return !url.username && !url.password;
    }),
  ),
);

export const pluginSettingValue = v.union([v.string(), v.number(), v.boolean()]);
export const pluginSettingValues = v.record(v.string(), pluginSettingValue);

const selectOptionSchema = v.object({
  value: pluginText(120),
  label: pluginText(80),
});

const baseFieldProps = {
  key: pluginKey,
  label: pluginText(60),
  required: v.optional(v.boolean(), false),
  help: v.optional(pluginText(300)),
  placeholder: v.optional(pluginText(60)),
  default: v.optional(pluginSettingValue),
  suggest: v.optional(v.boolean(), false),
  min: v.optional(v.pipe(v.number(), v.finite())),
  max: v.optional(v.pipe(v.number(), v.finite())),
  step: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0.0001))),
  maxLength: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2000))),
  pattern: v.optional(pluginText(200)),
  options: v.optional(v.pipe(v.array(selectOptionSchema), v.minLength(1), v.maxLength(100))),
};

const checkFieldConstraints = <
  T extends { type: string; options?: unknown[]; min?: number; max?: number; pattern?: string },
>(
  schema: v.GenericSchema<unknown, T>,
) =>
  v.pipe(
    schema,
    v.check(
      (field) =>
        field.type !== "select" || (Array.isArray(field.options) && field.options.length > 0),
      "select fields require options",
    ),
    v.check(
      (field) => field.min === undefined || field.max === undefined || field.min <= field.max,
      "min must be less than or equal to max",
    ),
    v.check((field) => {
      if (!field.pattern) return true;
      try {
        new RegExp(field.pattern);
        return true;
      } catch {
        return false;
      }
    }, "pattern must be a valid regular expression"),
  );

const tagSuggestion = v.pipe(
  pluginText(60),
  v.excludes(",", "tag suggestions cannot contain commas"),
);

export const pluginAdminSettingSchema = v.pipe(
  checkFieldConstraints(
    v.object({
      ...baseFieldProps,
      type: v.picklist(["text", "password", "number", "boolean", "tags", "select", "folder"]),
      suggestions: v.optional(v.pipe(v.array(tagSuggestion), v.maxLength(200))),
    }),
  ),
  v.check(
    (setting) => !setting.suggestions || setting.type === "tags",
    "suggestions needs type tags",
  ),
);

export const pluginFormFieldSchema = checkFieldConstraints(
  v.object({
    ...baseFieldProps,
    type: v.picklist(["text", "password", "number", "boolean", "tags", "select"]),
  }),
);

export type PluginAdminSetting = v.InferOutput<typeof pluginAdminSettingSchema>;
export type PluginFormField = v.InferOutput<typeof pluginFormFieldSchema>;

export const pluginConfirmSchema = v.object({
  title: v.optional(pluginText(80)),
  message: pluginText(300),
  label: v.optional(pluginText(40)),
  destructive: v.optional(v.boolean(), false),
});

export type PluginConfirm = v.InferOutput<typeof pluginConfirmSchema>;

export const pluginDestinationSchema = v.variant("type", [
  v.object({
    type: v.literal("page"),
    page: pluginPageKey,
  }),
  v.pipe(
    v.object({
      type: v.literal("album"),
      albumId: v.optional(pluginPositiveInt),
      releaseGroupMbid: v.optional(pluginMbid),
    }),
    v.check(
      (dest) => dest.albumId !== undefined || dest.releaseGroupMbid !== undefined,
      "album destination requires albumId or releaseGroupMbid",
    ),
  ),
  v.pipe(
    v.object({
      type: v.literal("artist"),
      artistId: v.optional(pluginPositiveInt),
      mbid: v.optional(pluginMbid),
    }),
    v.check(
      (dest) => dest.artistId !== undefined || dest.mbid !== undefined,
      "artist destination requires artistId or mbid",
    ),
  ),
  v.object({
    type: v.literal("playlist"),
    playlistId: pluginText(120),
  }),
  v.object({
    type: v.literal("playlistPreview"),
    url: pluginSafeHttpsUrl,
  }),
  v.object({
    type: v.literal("url"),
    url: pluginSafeUrl,
  }),
]);

export type PluginDestination = v.InferOutput<typeof pluginDestinationSchema>;

export const pluginItemActionSchema = v.object({
  id: pluginKey,
  label: pluginText(40),
  confirm: v.optional(pluginConfirmSchema),
  payload: v.optional(pluginSettingValues),
});

export type PluginItemAction = v.InferOutput<typeof pluginItemActionSchema>;

const pluginSectionMoreSchema = v.object({
  label: v.optional(pluginText(40)),
  destination: pluginDestinationSchema,
});

const pluginSectionItemSchema = v.object({
  id: pluginText(120),
  title: pluginText(200),
  label: v.optional(pluginText(120)),
  detail: v.optional(pluginText(300)),
  meta: v.optional(pluginText(120)),
  artworkUrl: pluginArtworkUrl,
  artworkAlbumId: v.optional(pluginPositiveInt),
  trackIds: v.optional(v.pipe(v.array(pluginPositiveInt), v.maxLength(PLUGIN_MAX_ITEM_TRACK_IDS))),
  destination: v.optional(pluginDestinationSchema),
  actions: v.optional(v.pipe(v.array(pluginItemActionSchema), v.maxLength(PLUGIN_MAX_ROW_ACTIONS))),
});

export type PluginSectionItem = v.InferOutput<typeof pluginSectionItemSchema>;

const pluginTextFactSchema = v.object({
  id: v.optional(pluginText(120)),
  label: v.optional(pluginText(80)),
  value: pluginText(500),
});

const sectionBase = {
  id: v.optional(pluginText(120)),
  title: v.optional(pluginText(120)),
  detail: v.optional(pluginText(300)),
  more: v.optional(pluginSectionMoreSchema),
};

const uniqueFieldKey = v.check<PluginFormField[], string>(
  (fields) => new Set(fields.map((field) => field.key)).size === fields.length,
  "each field key must be unique",
);

export const pluginSectionSchema = v.variant("type", [
  v.object({
    ...sectionBase,
    type: v.literal("featured"),
    items: v.pipe(v.array(pluginSectionItemSchema), v.maxLength(6)),
  }),
  v.object({
    ...sectionBase,
    type: v.literal("recordings"),
    items: v.pipe(v.array(pluginSectionItemSchema), v.maxLength(PLUGIN_MAX_SECTION_ITEMS)),
  }),
  v.object({
    ...sectionBase,
    type: v.literal("links"),
    items: v.pipe(v.array(pluginSectionItemSchema), v.maxLength(PLUGIN_MAX_SECTION_ITEMS)),
  }),
  v.object({
    ...sectionBase,
    type: v.literal("cards"),
    shape: v.optional(v.picklist(["square", "round"]), "square"),
    items: v.pipe(v.array(pluginSectionItemSchema), v.maxLength(PLUGIN_MAX_SECTION_ITEMS)),
  }),
  v.object({
    ...sectionBase,
    type: v.literal("text"),
    body: v.optional(pluginText(4000)),
    items: v.optional(v.pipe(v.array(pluginTextFactSchema), v.maxLength(30))),
  }),
  v.object({
    ...sectionBase,
    type: v.literal("form"),
    actionId: pluginKey,
    submitLabel: v.optional(pluginText(40)),
    confirm: v.optional(pluginConfirmSchema),
    fields: v.pipe(
      v.array(pluginFormFieldSchema),
      v.minLength(1),
      v.maxLength(PLUGIN_MAX_FORM_FIELDS),
      uniqueFieldKey,
    ),
    values: v.optional(pluginSettingValues),
  }),
]);

export type PluginSection = v.InferOutput<typeof pluginSectionSchema>;

function countUniqueTrackIds(headerTrackIds: number[] | undefined, sections: PluginSection[]) {
  const unique = new Set<number>(headerTrackIds ?? []);
  for (const section of sections) {
    if (section.type === "text" || section.type === "form") continue;
    for (const item of section.items) {
      for (const trackId of item.trackIds ?? []) unique.add(trackId);
    }
  }
  return unique.size;
}

export const pluginPageResultSchema = v.nullable(
  v.pipe(
    v.object({
      header: v.object({
        title: pluginText(200),
        label: v.optional(pluginText(120)),
        detail: v.optional(pluginText(400)),
        artworkUrl: pluginArtworkUrl,
        artworkAlbumId: v.optional(pluginPositiveInt),
        destination: v.optional(pluginDestinationSchema),
        trackIds: v.optional(
          v.pipe(v.array(pluginPositiveInt), v.maxLength(PLUGIN_MAX_ITEM_TRACK_IDS)),
        ),
        actions: v.optional(
          v.pipe(v.array(pluginItemActionSchema), v.maxLength(PLUGIN_MAX_ROW_ACTIONS)),
        ),
      }),
      sections: v.pipe(v.array(pluginSectionSchema), v.maxLength(PLUGIN_MAX_PAGE_SECTIONS)),
    }),
    v.check(
      (page) =>
        countUniqueTrackIds(page.header.trackIds, page.sections) <= PLUGIN_MAX_PAGE_TRACK_IDS,
      `at most ${PLUGIN_MAX_PAGE_TRACK_IDS} unique trackIds per page`,
    ),
    v.check(
      (page) => Buffer.byteLength(JSON.stringify(page)) <= PLUGIN_MAX_PAGE_PAYLOAD_BYTES,
      "page response exceeds size limit",
    ),
  ),
);

export type PluginPageResult = v.InferOutput<typeof pluginPageResultSchema>;

export const pluginSectionsResultSchema = v.nullable(
  v.pipe(
    v.object({
      sections: v.pipe(v.array(pluginSectionSchema), v.maxLength(PLUGIN_MAX_CONTEXT_SECTIONS)),
    }),
    v.check(
      (result) => countUniqueTrackIds(undefined, result.sections) <= PLUGIN_MAX_PAGE_TRACK_IDS,
      `at most ${PLUGIN_MAX_PAGE_TRACK_IDS} unique trackIds per section response`,
    ),
    v.check(
      (result) => Buffer.byteLength(JSON.stringify(result)) <= PLUGIN_MAX_PAGE_PAYLOAD_BYTES,
      "sections response exceeds size limit",
    ),
  ),
);

export type PluginSectionsResult = v.InferOutput<typeof pluginSectionsResultSchema>;

export const pluginPlaybackActionSchema = v.object({
  mode: v.picklist(["play", "queueNext", "addToQueue"]),
  trackIds: v.pipe(
    v.array(pluginPositiveInt),
    v.minLength(1),
    v.maxLength(PLUGIN_MAX_ITEM_TRACK_IDS),
  ),
  label: v.optional(pluginText(120)),
});

export const pluginRefreshTargetSchema = v.union([
  v.picklist(["page", "library", "playlists"]),
  v.object({ section: pluginText(120) }),
]);

export type PluginRefreshTarget = v.InferOutput<typeof pluginRefreshTargetSchema>;

const pluginLinkSchema = v.object({
  title: pluginText(300),
  url: pluginSafeUrl,
  subtitle: v.optional(v.pipe(v.string(), v.maxLength(100))),
  timestamp: v.optional(v.pipe(v.number(), v.safeInteger())),
});

export const pluginActionResultSchema = v.nullish(
  v.pipe(
    v.object({
      message: v.optional(v.pipe(v.string(), v.maxLength(500))),
      links: v.optional(v.pipe(v.array(pluginLinkSchema), v.maxLength(20))),
      open: v.optional(pluginSafeUrl),
      destination: v.optional(pluginDestinationSchema),
      playback: v.optional(pluginPlaybackActionSchema),
      refresh: v.optional(pluginRefreshTargetSchema),
    }),
    v.check((result) => {
      const hasLegacyEffect = Boolean(result.open || result.links?.length);
      return (
        [hasLegacyEffect, Boolean(result.destination), Boolean(result.playback)].filter(Boolean)
          .length <= 1
      );
    }, "return at most one primary effect (open/links, destination, or playback)"),
  ),
);

export type PluginActionResultPayload = v.InferOutput<typeof pluginActionResultSchema>;

export const pluginSearchItemSchema = v.variant("type", [
  v.object({
    type: v.literal("page"),
    id: pluginText(120),
    title: pluginText(200),
    detail: v.optional(pluginText(300)),
    artworkUrl: pluginArtworkUrl,
    page: pluginPageKey,
  }),
  v.object({
    type: v.literal("track"),
    id: pluginText(120),
    title: pluginText(200),
    artist: pluginText(200),
    album: v.optional(pluginText(200)),
    durationMs: v.nullish(v.pipe(v.number(), v.minValue(0))),
    mbid: v.nullish(pluginMbid),
    artistMbid: v.nullish(pluginMbid),
    albumMbid: v.nullish(pluginMbid),
    trackId: v.nullish(pluginPositiveInt),
    artworkUrl: pluginArtworkUrl,
    previewUrl: v.nullish(pluginSafeUrl),
  }),
  v.object({
    type: v.literal("artist"),
    id: pluginText(120),
    name: pluginText(200),
    mbid: v.nullish(pluginMbid),
    artistId: v.nullish(pluginPositiveInt),
    detail: v.optional(pluginText(300)),
    artworkUrl: pluginArtworkUrl,
  }),
  v.object({
    type: v.literal("album"),
    id: pluginText(120),
    title: pluginText(200),
    artist: pluginText(200),
    releaseGroupMbid: v.nullish(pluginMbid),
    albumId: v.nullish(pluginPositiveInt),
    year: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(3000))),
    detail: v.optional(pluginText(300)),
    artworkUrl: pluginArtworkUrl,
  }),
  v.object({
    type: v.literal("playlist"),
    id: pluginText(120),
    name: pluginText(200),
    detail: v.optional(pluginText(300)),
    trackCount: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(0))),
    artworkUrl: pluginArtworkUrl,
    url: pluginSafeHttpsUrl,
  }),
]);

export type PluginSearchItem = v.InferOutput<typeof pluginSearchItemSchema>;

export const pluginSearchResultSchema = v.pipe(
  v.array(pluginSearchItemSchema),
  v.maxLength(PLUGIN_MAX_SEARCH_RESULTS),
);
