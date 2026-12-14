const DIRECT_METADATA_URL = /\b(?:data\.aurral\.org|musicbrainz\.org\/ws\/)/i;

export const noDirectMetadataUrl = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require AurralBrainz and MusicBrainz calls to go through metadataProvider.ts or musicbrainzHttp.ts.",
    },
    messages: {
      directUrl:
        "Do not hardcode AurralBrainz or MusicBrainz API URLs directly. Call through backend/services/providers/metadataProvider.ts or backend/services/apiClients/musicbrainzHttp.ts.",
    },
    schema: [],
  },
  create(context) {
    return {
      Literal(node) {
        if (typeof node.value === "string" && DIRECT_METADATA_URL.test(node.value)) {
          context.report({ node, messageId: "directUrl" });
        }
      },
      TemplateElement(node) {
        if (DIRECT_METADATA_URL.test(node.value.raw)) {
          context.report({ node, messageId: "directUrl" });
        }
      },
    };
  },
};
