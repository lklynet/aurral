export default {
  sections: {
    artist({ artist }) {
      const slug =
        String(artist.name || "artist")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "artist";
      return {
        sections: [
          {
            type: "links",
            title: "Recent Setlists",
            items: [
              {
                id: `tour-${slug}`,
                title: `${artist.name} · 2025 Tour`,
                detail: "3 shows available to preview",
                destination: { type: "page", page: `tours/${slug}` },
              },
            ],
          },
        ],
      };
    },
  },
  page({ page }) {
    if (!page.startsWith("tours/")) return null;
    const slug = page.slice("tours/".length);
    return {
      header: {
        title: slug.replace(/-/g, " "),
        label: "Eden Setlists",
        detail: "2025 tour",
      },
      sections: [
        {
          type: "links",
          title: "Shows",
          items: [
            {
              id: "royal-arena",
              title: "Royal Arena",
              detail: "Copenhagen, Denmark",
              destination: {
                type: "playlistPreview",
                url: `https://shows.eden.test/setlist/${slug}/royal-arena`,
              },
            },
          ],
        },
      ],
    };
  },
  importList: {
    fetch({ url }) {
      return {
        name: "Royal Arena Setlist",
        canonicalUrl: url,
        tracks: [
          { artist: "Radiohead", title: "Airbag", album: "OK Computer" },
          { artist: "Radiohead", title: "Paranoid Android", album: "OK Computer" },
          { artist: "Radiohead", title: "Idioteque", album: "Kid A" },
          { artist: "Radiohead", title: "Everything in Its Right Place", album: "Kid A" },
        ],
      };
    },
  },
};
