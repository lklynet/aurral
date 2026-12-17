import * as v from "valibot";
import { LOGIN, paths } from "../state.ts";
import { json, jsonBody, local, until, type Service } from "./service.ts";

const API_KEY_NAME = "Aurral";

const client = (token = "") =>
  `MediaBrowser Client="Eden", Device="Eden", DeviceId="eden", Version="1"${token ? `, Token="${token}"` : ""}`;

const session = v.looseObject({ AccessToken: v.string(), User: v.looseObject({ Id: v.string() }) });
const keys = v.looseObject({
  Items: v.array(v.looseObject({ AccessToken: v.string(), AppName: v.string() })),
});
const items = v.looseObject({
  Items: v.array(
    v.looseObject({
      Id: v.string(),
      Artists: v.optional(v.array(v.string()), []),
      RunTimeTicks: v.optional(v.number(), 0),
    }),
  ),
});
const tasks = v.array(v.looseObject({ Key: v.optional(v.string()), State: v.string() }));
const plugins = v.array(v.looseObject({ Name: v.string(), Status: v.optional(v.string()) }));

export const jellyfin: Service = {
  containers: ["jellyfin"],
  about: (ports) => `${local(ports.jellyfin)}  ${LOGIN.username} / ${LOGIN.password}`,
  async setup({ ports, api }) {
    const base = local(ports.jellyfin);
    const ready = () =>
      until("Jellyfin to start", () => json(`${base}/System/Info/Public`).then(() => true));
    const post = (path: string, body: unknown = {}, token = "") =>
      json(`${base}${path}`, jsonBody("POST", body, { authorization: client(token) }));

    await ready();
    await post("/Startup/Configuration", {
      UICulture: "en-US",
      MetadataCountryCode: "US",
      PreferredMetadataLanguage: "en",
    });
    await json(`${base}/Startup/User`);
    await post("/Startup/User", { Name: LOGIN.username, Password: LOGIN.password });
    await post("/Startup/RemoteAccess", { EnableRemoteAccess: true });
    await post("/Startup/Complete");

    // Jellyfin answers its public endpoints a moment before it accepts logins.
    const signedIn = await until("Jellyfin to accept a login", async () =>
      v.parse(
        session,
        await post("/Users/AuthenticateByName", { Username: LOGIN.username, Pw: LOGIN.password }),
      ),
    );
    const token = signedIn.AccessToken;
    const userId = signedIn.User.Id;
    const withToken = { headers: { authorization: client(token) } };

    const installed = v.parse(plugins, await json(`${base}/Plugins`, withToken));
    if (
      !installed.some(
        (plugin) => plugin.Name === "Playback Reporting" && plugin.Status === "Active",
      )
    ) {
      throw new Error("Jellyfin Playback Reporting is not active");
    }
    await post(
      `/Library/VirtualFolders?${new URLSearchParams({
        name: "Music",
        collectionType: "music",
        paths: paths.library,
        refreshLibrary: "false",
      })}`,
      { LibraryOptions: {} },
      token,
    );
    await until("the initial Jellyfin scan to finish", async () =>
      v
        .parse(tasks, await json(`${base}/ScheduledTasks`, withToken))
        .some((task) => task.Key === "RefreshLibrary" && task.State === "Idle"),
    );
    await post("/Library/Refresh", {}, token);
    const track = await until(
      "Jellyfin to scan the Library",
      async () => {
        const found = v.parse(
          items,
          await json(
            `${base}/Items?${new URLSearchParams({
              userId,
              includeItemTypes: "Audio",
              recursive: "true",
              limit: "50",
            })}`,
            withToken,
          ),
        );
        return found.Items.find((item) => item.Artists.length > 0 && item.RunTimeTicks > 0);
      },
      300_000,
    );

    // Playback Reporting drops sessions that end before its registration timer fires.
    await post("/Sessions/Playing", { ItemId: track.Id, PlayMethod: "DirectPlay" }, token);
    await until("Jellyfin Playback Reporting to record the play", async () => {
      const report = await post(
        "/user_usage_stats/submit_custom_query",
        {
          CustomQueryString: "SELECT ItemId FROM PlaybackActivity WHERE ItemType = 'Audio'",
          ReplaceUserId: false,
        },
        token,
      );
      return v
        .parse(v.object({ results: v.array(v.array(v.string())) }), report)
        .results.some(([id]) => id === track.Id);
    });
    await post(
      "/Sessions/Playing/Stopped",
      { ItemId: track.Id, PositionTicks: track.RunTimeTicks },
      token,
    );

    await post(`/Auth/Keys?app=${API_KEY_NAME}`, {}, token);
    const key = v
      .parse(keys, await json(`${base}/Auth/Keys`, withToken))
      .Items.find((entry) => entry.AppName === API_KEY_NAME);
    if (!key) throw new Error("Jellyfin did not create an API key");
    await api.put("/history-servers/jellyfin", {
      url: base,
      username: LOGIN.username,
      secret: key.AccessToken,
    });
  },
};
