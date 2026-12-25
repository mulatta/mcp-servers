const channel_id = "UCfixture000000000000003";
const link = {
  onTap: { innertubeCommand: { browseEndpoint: { browseId: channel_id } } },
};

type Part = { text: { content: string }; accessibilityLabel?: string };
type Lockup = {
  type?: string;
  channel?: object;
  image?: object;
  published?: Part;
};

export const lockup = (id: string, fields: Lockup = {}) => ({
  lockupViewModel: {
    contentId: id,
    contentType: `LOCKUP_CONTENT_TYPE_${fields.type ?? "VIDEO"}`,
    contentImage: {
      thumbnailViewModel: {
        overlays: [
          {
            thumbnailBottomOverlayViewModel: {
              badges: [{ thumbnailBadgeViewModel: { text: "12:34" } }],
            },
          },
        ],
      },
    },
    metadata: {
      lockupMetadataViewModel: {
        title: { content: `Fixture ${id}` },
        image: fields.image ?? {},
        metadata: {
          contentMetadataViewModel: {
            metadataRows: [
              {
                metadataParts: [
                  { text: { content: "Fixture channel", ...fields.channel } },
                ],
              },
              {
                metadataParts: [
                  { text: { content: "1.2K views" } },
                  fields.published ?? { text: { content: "3 hours ago" } },
                ],
              },
            ],
          },
        },
      },
    },
  },
});
const rich = (content: object) => ({ richItemRenderer: { content } });
export const homeItem = (id: string, type?: string) =>
  rich(
    lockup(id, { ...(type ? { type } : {}), channel: { commandRuns: [link] } }),
  );
export const shelf = {
  richSectionRenderer: {
    content: { richShelfRenderer: { contents: [homeItem("v0000000049")] } },
  },
};
const next = (request: string) => ({
  continuationItemRenderer: {
    continuationEndpoint: {
      continuationCommand: {
        token: "fixture-next",
        request: `CONTINUATION_REQUEST_TYPE_${request}`,
      },
    },
  },
});
export const homeNext = next("BROWSE");
export const homePage = (contents: unknown[]) => ({
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            selected: true,
            content: { richGridRenderer: { contents } },
          },
        },
      ],
    },
  },
});
export const home = homePage([
  homeItem("v0000000041"),
  shelf,
  homeItem("v0000000042"),
]);

export const upNextItem = (id: string, fields: Lockup = {}) =>
  lockup(id, {
    image: {
      decoratedAvatarViewModel: {
        rendererContext: { commandContext: link },
      },
    },
    published: {
      text: { content: "3mo ago" },
      accessibilityLabel: "3 months ago",
    },
    ...fields,
  });
export const watchNext = next("WATCH_NEXT");
export const watchPage = (contents: unknown[]) => ({
  contents: {
    twoColumnWatchNextResults: {
      secondaryResults: {
        secondaryResults: {
          results: [
            { relatedChipCloudRenderer: {} },
            { itemSectionRenderer: { contents } },
          ],
        },
      },
    },
  },
});
export const watch = watchPage([
  upNextItem("v0000000051"),
  upNextItem("v0000000052"),
]);
