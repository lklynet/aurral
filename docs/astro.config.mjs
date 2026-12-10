import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const gitLastmod = (slug) => {
  const rel = slug ? `src/content/docs/${slug}` : "src/content/docs/index";
  const file = [".mdx", ".md"]
    .map((ext) => `${rel}${ext}`)
    .find((candidate) => existsSync(candidate));
  if (!file) return null;
  try {
    const iso = execFileSync("git", ["log", "-1", "--format=%cI", "--", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return iso || null;
  } catch {
    return null;
  }
};

const sitemapLastmod = {
  name: "sitemap-lastmod",
  hooks: {
    "astro:build:done": ({ dir }) => {
      const sitemapPath = path.join(fileURLToPath(dir), "sitemap-0.xml");
      if (!existsSync(sitemapPath)) return;
      const xml = readFileSync(sitemapPath, "utf8");
      const updated = xml.replace(
        /<url><loc>(https:\/\/docs\.aurral\.org\/([^<]*?))<\/loc><\/url>/g,
        (match, url, rawSlug) => {
          const slug = rawSlug.replace(/\/$/, "");
          const lastmod = gitLastmod(slug);
          return lastmod ? `<url><loc>${url}</loc><lastmod>${lastmod}</lastmod></url>` : match;
        },
      );
      writeFileSync(sitemapPath, updated);
    },
  },
};

export default defineConfig({
  site: "https://docs.aurral.org",
  image: {
    layout: "constrained",
  },
  integrations: [
    starlight({
      title: "Aurral",
      description:
        "Aurral docs. Own your music. Skip the busywork. Discover, download, and listen anywhere. Desktop app or Docker container.",
      lastUpdated: true,
      head: [
        {
          tag: "link",
          attrs: {
            rel: "icon",
            href: "/favicon.ico",
            sizes: "any",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "icon",
            type: "image/svg+xml",
            href: "/favicon.svg",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "icon",
            type: "image/png",
            sizes: "192x192",
            href: "/icon-192.png",
          },
        },
        {
          tag: "link",
          attrs: {
            rel: "apple-touch-icon",
            sizes: "180x180",
            href: "/apple-touch-icon.png",
          },
        },
        {
          tag: "meta",
          attrs: {
            property: "og:image",
            content: "https://aurral.org/screenshots/discover.webp",
          },
        },
        {
          tag: "meta",
          attrs: {
            property: "og:image:alt",
            content: "The Aurral Discover page",
          },
        },
      ],
      logo: {
        alt: "Aurral",
        src: "./src/assets/logo.svg",
      },
      favicon: "/favicon.svg",
      customCss: ["./src/styles/custom.css"],
      expressiveCode: { themes: ["starlight-dark"] },
      editLink: {
        baseUrl: "https://github.com/lklynet/aurral/edit/main/docs/",
      },
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/lklynet/aurral",
        },
        {
          icon: "discord",
          label: "Discord",
          href: "https://discord.gg/cpPYfgVURJ",
        },
      ],
      components: {
        Head: "./src/components/Head.astro",
        Footer: "./src/components/Footer.astro",
        PageTitle: "./src/components/PageTitle.astro",
        ThemeSelect: "./src/components/Hidden.astro",
        ThemeProvider: "./src/components/Hidden.astro",
      },
      sidebar: [
        { label: "Aurral Docs", slug: "index" },
        { label: "Product scope", slug: "scope" },
        {
          label: "Get started",
          collapsed: true,
          items: [
            { slug: "getting-started/docker" },
            { slug: "getting-started/storage" },
            { slug: "getting-started/first-run" },
          ],
        },
        {
          label: "Use Aurral",
          collapsed: true,
          items: [
            { slug: "using/overview" },
            { slug: "using/inbox" },
            { slug: "using/discover" },
            { slug: "using/library" },
            { slug: "using/player" },
            { slug: "using/playlists" },
            { slug: "using/flows" },
            { slug: "using/playlist-imports" },
            { slug: "using/activity" },
            { slug: "using/friends" },
            { slug: "using/sharing" },
            { slug: "using/accounts" },
            { slug: "using/music-aurral-org" },
            { slug: "using/connect" },
            { slug: "using/desktop" },
          ],
        },
        {
          label: "Integrations",
          collapsed: true,
          items: [
            { slug: "integrations/slskd" },
            { slug: "integrations/ytdlp" },
            { slug: "integrations/qbittorrent" },
            { slug: "integrations/usenet" },
            { slug: "integrations/deemix" },
            { slug: "integrations/tidarr" },
            { slug: "integrations/navidrome" },
            { slug: "integrations/plex" },
            { slug: "integrations/jellyfin" },
            { slug: "integrations/listenbrainz" },
            { slug: "integrations/koito" },
            { slug: "integrations/ticketmaster" },
            { slug: "integrations/metadata" },
            { slug: "integrations/notifications" },
            { slug: "integrations/lidarr" },
          ],
        },
        {
          label: "Administration",
          collapsed: true,
          items: [
            { slug: "admin/storage" },
            { slug: "admin/users" },
            { slug: "admin/environment" },
            { slug: "admin/plugins" },
            { slug: "admin/troubleshooting" },
          ],
        },
        {
          label: "API",
          collapsed: true,
          items: [
            { slug: "api/overview" },
            { slug: "api/app-contract" },
            { slug: "api/plugins" },
            { slug: "api/endpoints" },
          ],
        },
        {
          label: "Development",
          collapsed: true,
          items: [
            { slug: "development/eden" },
            { slug: "development/hub" },
            { slug: "development/logs" },
            { slug: "development/track-matching" },
            { slug: "development/ui-design-system" },
          ],
        },
        { label: "FAQ", slug: "faq" },
        { label: "Sponsorship", slug: "sponsorship" },
      ],
    }),
    sitemapLastmod,
  ],
});
