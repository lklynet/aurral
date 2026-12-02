import { Hono } from "hono";
import * as v from "valibot";
import { requireAuth, requireRecentAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { getCommunityProfile } from "../services/discovery/browsePlaylists.ts";
import { friendArt } from "../services/friendArt.ts";
import {
  addFriend,
  FriendError,
  friendLists,
  handleOf,
  removeFriend,
  shareListening,
} from "../services/hubFriends.ts";
import {
  forgetHubLink,
  HubLinkError,
  hubLinkStatus,
  setHubLinkSignIn,
  startHubLink,
} from "../services/hubLink.ts";
import {
  makePlaylistPrivate,
  makePlaylistPublic,
  PublicPlaylistError,
  publicPlaylistState,
} from "../services/publicPlaylists.ts";
import { imageSizes } from "../../lib/imageSizes.ts";
import { sendFile } from "../services/fileResponses.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));
const artQuery = v.object({
  artist: name,
  album: v.optional(name),
  mbid: v.optional(name),
  track: v.optional(name),
  w: v.optional(v.string()),
});

export default new Hono<AppEnv>()
  .basePath("/hub-link")
  .use(requireAuth, requireUserAccount)
  .get("/", async (c) => c.json(await hubLinkStatus(c.var.user.id)))
  .post("/", requireRecentAuth(), async (c) => {
    try {
      return c.json(await startHubLink(c.var.user));
    } catch (error) {
      if (error instanceof HubLinkError) {
        return c.json({ error: error.code || error.message, message: error.message }, error.status);
      }
      throw error;
    }
  })
  .delete("/", async (c) => {
    try {
      forgetHubLink(c.var.user.id);
      return c.json(await hubLinkStatus(c.var.user.id));
    } catch (error) {
      if (error instanceof HubLinkError) {
        return c.json({ error: error.code || error.message, message: error.message }, error.status);
      }
      throw error;
    }
  })
  .put(
    "/sign-in",
    requireRecentAuth(),
    validate("json", v.object({ allowSignIn: v.boolean() })),
    async (c) => {
      try {
        return c.json(await setHubLinkSignIn(c.var.user.id, c.req.valid("json").allowSignIn));
      } catch (error) {
        if (error instanceof HubLinkError) {
          return c.json(
            { error: error.code || error.message, message: error.message },
            error.status,
          );
        }
        throw error;
      }
    },
  )
  .get("/friends", async (c) => {
    try {
      return c.json(await friendLists(c.var.user.id));
    } catch (error) {
      if (error instanceof FriendError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  })
  .get("/friends/art", validate("query", artQuery), async (c) => {
    const { w, ...query } = c.req.valid("query");
    const width = Number(w) || 0;
    const art = await friendArt(query, width);
    const missing = () => {
      c.header("Cache-Control", "private, max-age=3600");
      return c.json({ error: "Artwork not found" }, 404);
    };
    if ("file" in art && art.file) {
      c.header("Cache-Control", "private, max-age=86400");
      const sent = await sendViaNode(c, sendFile, art.file.filePath, {
        contentType: art.file.contentType,
        dotfiles: "deny",
      });
      return sent ?? missing();
    }
    if (!("url" in art) || !art.url) return missing();
    c.header("Cache-Control", "private, max-age=86400");
    const sized = width > 0 && imageSizes(art.url).find((size) => size.width >= width)?.url;
    return c.redirect(sized || art.url, 302);
  })
  .get("/profiles/:handle", async (c) => {
    try {
      const profile = await getCommunityProfile(c.var.user, handleOf(c.req.param("handle")));
      return profile
        ? c.json(profile, 200)
        : c.json({ error: "No one on aurral.org has that handle." }, 404);
    } catch (error) {
      if (error instanceof PublicPlaylistError || error instanceof FriendError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .put("/friends/:handle", async (c) => {
    try {
      return c.json(await addFriend(c.var.user.id, c.req.param("handle")));
    } catch (error) {
      if (error instanceof FriendError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  })
  .delete("/friends/:handle", async (c) => {
    try {
      await removeFriend(c.var.user.id, c.req.param("handle"));
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof FriendError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  })
  .put("/sharing", validate("json", v.object({ shared: v.boolean() })), async (c) => {
    try {
      await shareListening(c.var.user.id, c.req.valid("json").shared);
      return c.json(await hubLinkStatus(c.var.user.id));
    } catch (error) {
      if (error instanceof FriendError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  })
  .get("/public-playlists", (c) => c.json(publicPlaylistState(c.var.user.id)))
  .put("/public-playlists/:playlistId", async (c) => {
    try {
      await makePlaylistPublic(c.var.user, c.req.param("playlistId"));
      return c.json(publicPlaylistState(c.var.user.id));
    } catch (error) {
      if (error instanceof PublicPlaylistError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  })
  .delete("/public-playlists/:playlistId", async (c) => {
    try {
      await makePlaylistPrivate(c.var.user, c.req.param("playlistId"));
      return c.json(publicPlaylistState(c.var.user.id));
    } catch (error) {
      if (error instanceof PublicPlaylistError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
  });
