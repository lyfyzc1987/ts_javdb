import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { beforeEach } from "node:test";

import {
  applyReplicaOverrides,
  handleProxy,
  isAllowedMediaHost,
  resolverPayloadHasUsableSource,
  resolveUpstreamTarget,
  rewriteText,
} from "../src/proxy.js";
import {
  createJavdbSignature,
  createJavdbXjdSignatureForTests,
  createEmbyConcurrencyGateForTests,
  createMediaParallelRangeCoordinatorForTests,
  createMediaUpstreamSchedulerForTests,
  dedupeGetavQualityVariantsForTests,
  dedupeSameStreamVariantsForTests,
  mediaParallelRangeCoordinatorStatsForTests,
  mediaSegmentCacheKeyForTests,
  mediaSourceDisplayNameForTests,
  mediaSourceIdForIndexForTests,
  mediaSourceIdsForVariantsForTests,
  javdbRequestForTests,
  parseJavdbPublicMovieDetailForTests,
  parseJavdbPublicSearchPageForTests,
  rewriteHlsManifestCachedForTests,
  resolvedVideoCacheKeyForTests,
  resolvedVideoCacheIsTrustworthyForTests,
  rewrittenHlsEntryBytesForTests,
  rewrittenHlsCacheStatsForTests,
  resetEmbyCachesForTests,
  resolverVariantDroppedSyncForTests,
  selectedPlaybackVideoForTests,
  validatedVideoVariantsForTests,
} from "../src/emby.js";
import {
  memoQualityLabel,
  memoSourceName,
  parseMp4TrackDimensions,
  resetMemoJavCachesForTests,
} from "../src/memojav.js";

const UPSTREAM = "https://catembylegacy.fastcdn.dpdns.org";
const RESOLVER = "https://catembylegacy.fastcdn.dpdns.org";
const RESOLVER_REGRESSION_DELAY_MS = 1900;

test("recognizes upstream-relative resolver sources as usable", () => {
  const env = { UPSTREAM_ORIGIN: UPSTREAM };

  assert.equal(
    resolverPayloadHasUsableSource({
      variants: [{ variant: "original", sourceUrl: "/video/fresh.mp4" }],
    }, env),
    true,
  );
  assert.equal(
    resolverPayloadHasUsableSource({
      variants: [{ variant: "original", sourceUrl: `${UPSTREAM}/video/fresh.mp4` }],
    }, env),
    true,
  );
  assert.equal(
    resolverPayloadHasUsableSource({
      variants: [{
        variant: "pseudo",
        sourceUrl: "data:application/vnd.apple.mpegurl,%23EXTM3U",
      }],
    }, env),
    false,
  );
  assert.equal(
    resolverPayloadHasUsableSource({
      variants: [{
        variant: "untrusted",
        sourceUrl: "https://cdn-a.example/stream/index.m3u8",
      }],
    }, env),
    false,
  );
});

function delayedResolverResponse(delayMs = RESOLVER_REGRESSION_DELAY_MS) {
  const fakePlaylist = [
    "#EXTM3U",
    "#EXTINF:1,",
    "https://lh3.googleusercontent.com/not-a-video.jpg",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fakeSource = `data:application/vnd.apple.mpegurl,${encodeURIComponent(fakePlaylist)}`;
  const earlyVariants = [
    { variant: "fcjav_original", sourceUrl: fakeSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "fcjav_reducing_mosaic", sourceUrl: fakeSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "javgg_original", sourceUrl: fakeSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "javgg_reducing_mosaic", sourceUrl: fakeSource, sourceType: "application/vnd.apple.mpegurl" },
  ];
  const lateVariants = [
    {
      variant: "getav_raw_4k",
      sourceUrl: "https://fast-stream.jav.si/video/rctd-740-4k.mp4",
      sourceType: "video/mp4",
      quality: 2160,
    },
    {
      variant: "getav_raw_1080p",
      sourceUrl: "https://fast-stream.jav.si/video/rctd-740-1080p.mp4",
      sourceType: "video/mp4",
      quality: 1080,
    },
  ];
  const fragments = [
    `{"variants":[${earlyVariants.map(JSON.stringify).join(",")}`,
    `,${lateVariants.map(JSON.stringify).join(",")}]}`,
  ];
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (index >= fragments.length) {
        controller.close();
        return;
      }
      const fragment = fragments[index];
      index += 1;
      if (index > 1 && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      controller.enqueue(encoder.encode(fragment));
    },
  }), {
    headers: { "content-type": "application/json" },
  });
}

async function encryptAes128Cbc(plaintext, keyBytes, iv) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CBC" },
    false,
    ["encrypt"],
  );
  return new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-CBC", iv },
    key,
    plaintext,
  ));
}

beforeEach(() => {
  resetEmbyCachesForTests();
  resetMemoJavCachesForTests();
});

test("scopes resolved-video caches to the Worker or Pages deployment", () => {
  const movie = { id: 42, number: "TEST-001" };
  const workerKey = resolvedVideoCacheKeyForTests(movie, {
    PLAYBACK_DEPLOY_TAG: "worker",
  });
  const pagesKey = resolvedVideoCacheKeyForTests(movie, {
    PLAYBACK_DEPLOY_TAG: "pages",
  });

  // 版本号随“播放源结构变更”递增，这里只要求带上版本段，避免每次升级都要改测试。
  assert.match(workerKey, /sources-v\d+\|worker\|TEST-001$/);
  assert.match(pagesKey, /sources-v\d+\|pages\|TEST-001$/);
  assert.notEqual(workerKey, pagesKey);
});

test("keeps every resolver line when source validation is temporarily unknown", async () => {
  const transientOutcomes = [
    { status: 401 },
    { status: 403 },
    { status: 429 },
    { status: 500 },
    { status: 502 },
    { status: 503 },
    { status: 504 },
    { networkError: true },
    { status: 408 },
    { status: 425 },
  ];
  const variants = transientOutcomes.map((_, index) => ({
    variant: `transient-${index + 1}`,
    label: `线路 ${index + 1}`,
    sourceUrl: `https://fast-stream.jav.si/transient/line-${index + 1}.m3u8`,
    sourceType: "application/vnd.apple.mpegurl",
    quality: 1080 - index,
  }));
  const video = { ...variants[0], alternates: variants.slice(1) };
  const requests = new Map();

  const result = await validatedVideoVariantsForTests(
    video,
    async (url) => {
      const target = String(url);
      const index = variants.findIndex((variant) =>
        variant.sourceUrl === target
      );
      assert.notEqual(index, -1, `unexpected validation request: ${target}`);
      const outcome = transientOutcomes[index];
      requests.set(target, (requests.get(target) || 0) + 1);
      if (outcome.networkError) {
        throw new Error("simulated transient timeout");
      }
      return new Response("temporary upstream failure", {
        status: outcome.status,
        headers: { "content-type": "text/plain" },
      });
    },
    2000,
  );

  assert.equal(result.length, variants.length);
  assert.deepEqual(
    result.map((variant) => variant.sourceUrl).sort(),
    variants.map((variant) => variant.sourceUrl).sort(),
  );
});

test("removes only sources with definitive dead-media evidence", async () => {
  const notFoundUrl = "https://fast-stream.jav.si/dead/not-found.m3u8";
  const goneUrl = "https://fast-stream.jav.si/dead/gone.m3u8";
  const imageSegmentUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/real-poster.image?token=dead";
  const fontSourceUrl =
    "https://static.worldstatic.com/dead/font/index.m3u8";
  const fontSegmentUrl =
    "https://static.worldstatic.com/dead/font/seg-0.woff2";
  const imagePlaylist = [
    "#EXTM3U",
    "#EXTINF:6,",
    imageSegmentUrl,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fontPlaylist = [
    "#EXTM3U",
    "#EXTINF:6,",
    fontSegmentUrl,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const expiredPlaylist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:6",
    "#EXTINF:6,",
    "https://sn3k.summitdigitalhub.space/v4/cvo/dead/seg-1.ts?kx=1791245139",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const variants = [
    {
      variant: "not-found",
      sourceUrl: notFoundUrl,
      sourceType: "application/vnd.apple.mpegurl",
    },
    {
      variant: "gone",
      sourceUrl: goneUrl,
      sourceType: "application/vnd.apple.mpegurl",
    },
    {
      variant: "image-inline",
      sourceUrl: "",
      inlinePlaylist: imagePlaylist,
      sourceType: "application/vnd.apple.mpegurl",
    },
    {
      variant: "font-remote",
      sourceUrl: fontSourceUrl,
      sourceType: "application/vnd.apple.mpegurl",
    },
    {
      variant: "expired-inline",
      sourceUrl: "",
      inlinePlaylist: expiredPlaylist,
      sourceType: "application/vnd.apple.mpegurl",
    },
  ];
  const video = { ...variants[0], alternates: variants.slice(1) };
  const pngBytes = new Uint8Array(512);
  pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fontBytes = Uint8Array.from([
    0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00,
  ]);

  const result = await validatedVideoVariantsForTests(
    video,
    async (url) => {
      const target = String(url);
      if (target === notFoundUrl) return new Response(null, { status: 404 });
      if (target === goneUrl) return new Response(null, { status: 410 });
      if (target === imageSegmentUrl) {
        return new Response(pngBytes, {
          status: 206,
          headers: { "content-type": "image/png" },
        });
      }
      if (target === fontSourceUrl) {
        return new Response(fontPlaylist, {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === fontSegmentUrl) {
        return new Response(fontBytes, {
          status: 206,
          headers: { "content-type": "font/woff2" },
        });
      }
      throw new Error(`expired source must not be fetched: ${target}`);
    },
    2000,
  );

  assert.deepEqual(result, []);
});

test("drops expired-signature sources from the first-screen snapshot", () => {
  const nowMs = Date.UTC(2026, 9, 21);
  const inline = (...segmentUrls) => ({
    variant: "probe",
    sourceType: "application/vnd.apple.mpegurl",
    inlinePlaylist: [
      "#EXTM3U",
      ...segmentUrls.flatMap((url) => ["#EXTINF:6,", url]),
      "#EXT-X-ENDLIST",
    ].join("\n"),
  });

  // fcjav 去码版线上就是这样：kx 已过期（分片必然 403/410）。首屏必须先剔除，
  // 否则客户端会看到“第一次 8 条、缓存后 7 条”的源数倒退。
  assert.equal(
    resolverVariantDroppedSyncForTests(
      inline(
        "https://sn3k.summitdigitalhub.space/v4/cvo/x/seg-1-f2-v1-a1.woff2?k=abc&kx=1791245139",
        "https://sn3k.summitdigitalhub.space/v4/cvo/x/seg-2-f2-v1-a1.woff2?k=abc&kx=1791245139",
      ),
      nowMs,
    ),
    true,
  );
  // 签名仍然有效：必须保留。
  assert.equal(
    resolverVariantDroppedSyncForTests(
      inline(
        "https://p16-ad-site-sign-sg.tiktokcdn.com/a/seg-1.ts?x-expires=1814258524",
      ),
      nowMs,
    ),
    false,
  );
  // GetAV 的 AES 分片同样使用 .woff2 伪装，但 expires=1999999999 有效；
  // 不能把扩展名当成过期证据，也不能误删这类真实线路。
  assert.equal(
    resolverVariantDroppedSyncForTests(
      inline(
        "https://static.worldstatic.com/rctd-740/2160/seg-0.woff2?expires=1999999999",
      ),
      nowMs,
    ),
    false,
  );
  // 没有过期参数：无法判定，fail-open 保留。
  assert.equal(
    resolverVariantDroppedSyncForTests(
      inline("https://p19-ad-site-sign-sg.tiktokcdn.com/a/seg-1.ts?token=abc"),
      nowMs,
    ),
    false,
  );
  // 远端清单 URL 自身签名过期：同样直接剔除。
  assert.equal(
    resolverVariantDroppedSyncForTests({
      variant: "remote",
      sourceType: "application/vnd.apple.mpegurl",
      sourceUrl: "https://fast-stream.jav.si/x/index.m3u8?expires=1700000000",
    }, nowMs),
    true,
  );
});

test("keeps four AES GetAV qualities disguised as signed woff2 segments", async () => {
  const qualities = [2160, 1080, 720, 480];
  const signedQuery =
    `?token=${"a".repeat(280)}&expires=1999999999&signature=${"b".repeat(40)}`;
  const keyBytes = Uint8Array.from([
    0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
    0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
  ]);
  const iv = Uint8Array.from([
    0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87,
    0x98, 0xa9, 0xba, 0xcb, 0xdc, 0xed, 0xfe, 0x0f,
  ]);
  const resources = new Map();
  const variants = [];

  for (let index = 0; index < qualities.length; index += 1) {
    const quality = qualities[index];
    const playlistUrl =
      `https://static.worldstatic.com/rctd-740/${quality}/index.txt${signedQuery}`;
    const keyUrl =
      `https://static.worldstatic.com/rctd-740/${quality}/key.woff${signedQuery}`;
    const segmentUrl =
      `https://static.worldstatic.com/rctd-740/${quality}/seg-0.woff2${signedQuery}`;
    const plaintext = new Uint8Array(376 + index * 188);
    for (let offset = 0; offset < plaintext.length; offset += 188) {
      plaintext[offset] = 0x47;
    }
    const encrypted = await encryptAes128Cbc(plaintext, keyBytes, iv);
    resources.set(playlistUrl, {
      body: [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:8",
        "#EXT-X-MEDIA-SEQUENCE:0",
        `#EXT-X-KEY:METHOD=AES-128,URI="${keyUrl}",IV=0x102132435465768798a9bacbdcedfe0f`,
        "#EXTINF:8,",
        segmentUrl,
        "#EXT-X-ENDLIST",
      ].join("\n"),
      contentType: "application/vnd.apple.mpegurl",
      status: 200,
    });
    resources.set(keyUrl, {
      body: keyBytes,
      contentType: "application/octet-stream",
      status: 200,
    });
    resources.set(segmentUrl, {
      body: encrypted,
      contentType: "font/woff2",
      status: 206,
    });
    variants.push({
      variant: `getav_raw_${quality === 2160 ? "4k" : `${quality}p`}`,
      label: `原版 (GetAV) ${quality}`,
      sourceUrl: playlistUrl,
      sourceType: "application/vnd.apple.mpegurl",
      quality,
    });
  }

  const video = { ...variants[0], alternates: variants.slice(1) };
  const result = await validatedVideoVariantsForTests(
    video,
    async (url) => {
      const target = String(url);
      const resource = resources.get(target);
      assert.ok(resource, `unexpected validation request: ${target}`);
      return new Response(resource.body, {
        status: resource.status,
        headers: { "content-type": resource.contentType },
      });
    },
    5000,
  );

  assert.deepEqual(
    result.map((variant) => variant.quality),
    qualities,
  );
});

test("keeps same-fingerprint streams when their provider semantics differ", () => {
  const original = {
    variant: "fcjav_original",
    label: "原版",
    quality: 720,
    streamIdentity: "same-first-segment",
  };
  const reducingMosaic = {
    variant: "fcjav_reducing_mosaic",
    label: "去码版",
    quality: 1080,
    streamIdentity: "same-first-segment",
  };

  assert.deepEqual(
    dedupeSameStreamVariantsForTests([original, reducingMosaic]),
    [original, reducingMosaic],
  );
  const renamedDuplicate = dedupeSameStreamVariantsForTests([
    original,
    { ...original, sourceName: "fcjav 原版" },
  ]);
  assert.equal(renamedDuplicate.length, 1);
  assert.equal(renamedDuplicate[0].variant, "fcjav_original");
});

test("collapses rotated signed URLs for the same GetAV family and quality", () => {
  const signed = (quality, token) => ({
    variant: `getav_raw_${quality === 2160 ? "4k" : `${quality}p`}`,
    label: `原版 (GetAV) ${quality}`,
    quality,
    sourceUrl:
      `https://static.worldstatic.com/rctd-740/${quality}/index.txt` +
      `?token=${token}&expires=1999999999`,
  });
  const result = dedupeSameStreamVariantsForTests([
    signed(2160, "first"),
    signed(1080, "first"),
    signed(2160, "second"),
    signed(1080, "second"),
    signed(720, "first"),
    signed(480, "first"),
  ]);

  assert.deepEqual(result.map((variant) => variant.quality), [
    2160,
    1080,
    720,
    480,
  ]);
});

test("keeps one GetAV line per quality when signed paths rotate", () => {
  const signed = (quality, delivery) => ({
    variant: `getav_raw_${quality === 2160 ? "4k" : `${quality}p`}`,
    label: "原版",
    quality,
    sourceUrl:
      `https://static.worldstatic.com/cdn/assets/deliveries/v2/${delivery}/index.txt` +
      `?t=1e7007c3ce&e=1829088000`,
  });
  const deduped = dedupeGetavQualityVariantsForTests([
    signed(2160, "first-delivery"),
    signed(1080, "first-delivery"),
    signed(2160, "second-delivery"),
    signed(1080, "second-delivery"),
    signed(720, "third-delivery"),
    signed(480, "fourth-delivery"),
  ]);

  assert.deepEqual(deduped.map((variant) => variant.quality), [
    2160,
    1080,
    720,
    480,
  ]);
  // 其它提供方的线路不能被 GetAV 的语义去重影响。
  const fcjav = {
    variant: "fcjav_original",
    label: "fcjav 原版",
    sourceUrl: "https://cdn.example.com/fcjav/index.m3u8",
  };
  const mixed = dedupeGetavQualityVariantsForTests([
    signed(1080, "first-delivery"),
    fcjav,
  ]);
  assert.equal(mixed.length, 2);
});

test("only trusts complete resolved-video cache entries from the current capability", () => {
  const partial = {
    variant: "fcjav_original",
    sourceUrl: "https://cdn.example/first.m3u8",
    alternates: [{
      variant: "fcjav_reducing_mosaic",
      sourceUrl: "https://cdn.example/second.m3u8",
    }],
  };

  assert.equal(resolvedVideoCacheIsTrustworthyForTests(partial), false);
  assert.equal(
    resolvedVideoCacheIsTrustworthyForTests({
      ...partial,
      resolveComplete: true,
    }),
    false,
  );
  assert.equal(
    resolvedVideoCacheIsTrustworthyForTests({
      ...partial,
      resolveComplete: true,
      resolveCapability: "getav-all-qualities-v7",
    }),
    true,
  );
  const incompleteGetav = {
    variant: "getav_raw_4k",
    quality: 2160,
    sourceUrl: "https://cdn.example/getav-4k.m3u8",
    alternates: [{
      variant: "getav_raw_1080p",
      quality: 1080,
      sourceUrl: "https://cdn.example/getav-1080p.m3u8",
    }],
    resolveComplete: true,
    resolveCapability: "getav-all-qualities-v7",
  };
  assert.equal(
    resolvedVideoCacheIsTrustworthyForTests(incompleteGetav),
    false,
  );
  assert.equal(
    resolvedVideoCacheIsTrustworthyForTests({
      ...incompleteGetav,
      alternates: [
        ...incompleteGetav.alternates,
        {
          variant: "getav_raw_720p",
          quality: 720,
          sourceUrl: "https://cdn.example/getav-720p.m3u8",
        },
        {
          variant: "getav_raw_480p",
          quality: 480,
          sourceUrl: "https://cdn.example/getav-480p.m3u8",
        },
      ],
    }),
    true,
  );
});

test("keeps mediaSourceIds attached to the same source when upstream reorders variants", () => {
  const original = {
    variant: "fcjav_original",
    label: "原版",
    quality: 720,
    sourceType: "application/vnd.apple.mpegurl",
    inlinePlaylist: "#EXTM3U\n# original\n",
  };
  const uncensored = {
    variant: "fcjav_reducing_mosaic",
    label: "去码版",
    quality: 1080,
    sourceType: "application/vnd.apple.mpegurl",
    inlinePlaylist: "#EXTM3U\n# uncensored\n",
  };
  const before = [original, uncensored];
  const after = [uncensored, original];
  const idsBefore = mediaSourceIdsForVariantsForTests("42", before);
  const idsAfter = mediaSourceIdsForVariantsForTests("42", after);

  assert.equal(idsBefore[0], idsAfter[1]);
  assert.equal(idsBefore[1], idsAfter[0]);

  const selected = selectedPlaybackVideoForTests(
    { ...after[0], alternates: [after[1]] },
    "42",
    new URL(
      `https://clone.example/Videos/42/stream.m3u8?mediaSourceId=${idsBefore[1]}`,
    ),
  );
  assert.equal(selected.inlinePlaylist, uncensored.inlinePlaylist);
});

test("keeps duplicate display labels stable when source order changes", () => {
  const first = {
    variant: "javgg_reducing_mosaic",
    label: "去码版 (服务器GG)",
    sourceUrl: "https://media.example/a/index.m3u8",
  };
  const second = {
    variant: "javgg_reducing_mosaic",
    label: "去码版 (服务器GG)",
    sourceUrl: "https://media.example/b/index.m3u8",
  };
  const idsBefore = mediaSourceIdsForVariantsForTests("42", [first, second]);
  const idsAfter = mediaSourceIdsForVariantsForTests("42", [second, first]);

  assert.equal(idsBefore[0], idsAfter[1]);
  assert.equal(idsBefore[1], idsAfter[0]);
});

test("never falls back to the default source for an unknown explicit mediaSourceId", () => {
  const firstSource = "https://fast-stream.jav.si/video/default.mp4";
  const secondSource = "https://fast-stream.jav.si/video/second.mp4";
  const video = {
    sourceUrl: firstSource,
    alternates: [{ sourceUrl: secondSource }],
  };
  const secondId = mediaSourceIdForIndexForTests("42", 1);

  const unknown = new URL(
    "https://clone.example/Videos/42/stream.mp4?mediaSourceId=missing",
  );
  assert.equal(selectedPlaybackVideoForTests(video, "42", unknown), null);

  const selectedUrl = new URL(
    `https://clone.example/Videos/42/stream.mp4?mediaSourceId=${secondId}`,
  );
  assert.equal(
    selectedPlaybackVideoForTests(video, "42", selectedUrl).sourceUrl,
    secondSource,
  );
});

function embyJsonRequest(path, body, method = "POST") {
  const init = {
    method,
    headers: { "content-type": "application/json" },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(`https://clone.example/emby${path}`, init);
}

function callLocalEmby(request, env = {}) {
  return handleProxy(request, env, {}, async () => {
    throw new Error("fetch must not be called");
  });
}

function createPlaybackD1(options = {}) {
  const rows = new Map();
  const failWrites = options.failWrites === true;
  const firstDelayMs = Math.max(0, Number(options.firstDelayMs) || 0);
  const firstDelayKey = String(options.firstDelayKey || "");
  const rowKey = (namespace, key) => `${namespace}\u0000${key}`;
  return {
    rows,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              if (
                firstDelayMs > 0 &&
                (!firstDelayKey || String(values[1] || "") === firstDelayKey)
              ) {
                await new Promise((resolve) => setTimeout(resolve, firstDelayMs));
              }
              if (!/SELECT value FROM playback_json/i.test(sql)) {
                throw new Error(`Unexpected D1 first() query: ${sql}`);
              }
              const value = rows.get(rowKey(values[0], values[1]));
              return value === undefined ? null : { value };
            },
            async all() {
              const simpleLike = /SELECT key FROM playback_json WHERE namespace = \? AND key LIKE \? LIMIT 2/i
                .test(sql);
              const fullLike = /SELECT key, value FROM playback_json WHERE namespace = \? AND key LIKE \? LIMIT \?/i
                .test(sql);
              if (!simpleLike && !fullLike) {
                throw new Error(`Unexpected D1 all() query: ${sql}`);
              }
              const likePattern = String(values[1] || "");
              const likeRegex = new RegExp(
                "^" + likePattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$",
              );
              const limit = fullLike ? Math.max(0, Number(values[2]) || 0) : 2;
              const results = [];
              for (const [id, value] of rows.entries()) {
                const separator = id.indexOf("\u0000");
                const namespace = id.slice(0, separator);
                const key = id.slice(separator + 1);
                if (namespace === values[0] && likeRegex.test(key)) {
                  results.push(fullLike ? { key, value } : { key });
                  if (results.length >= limit) break;
                }
              }
              return { results };
            },
            async run() {
              if (failWrites) {
                throw new Error("simulated D1 write failure");
              }
              if (/INSERT INTO playback_json/i.test(sql)) {
                rows.set(rowKey(values[0], values[1]), values[2]);
                return { success: true };
              }
              if (/DELETE FROM playback_json/i.test(sql)) {
                rows.delete(rowKey(values[0], values[1]));
                return { success: true };
              }
              throw new Error(`Unexpected D1 run() query: ${sql}`);
            },
          };
        },
      };
    },
  };
}

function createGatedMultiSourceResolve() {
  const mediaUrls = [2160, 1080, 720, 480].map((quality) =>
    `https://fast-stream.jav.si/rctd-740/gated-${quality}.mp4`
  );
  let releaseResolver;
  let markResolverStarted;
  const resolverGate = new Promise((resolve) => {
    releaseResolver = resolve;
  });
  const resolverStarted = new Promise((resolve) => {
    markResolverStarted = resolve;
  });
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "RCTD-740",
              title: "RCTD-740 Gated result",
              can_play: true,
              has_cnsub: true,
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
      markResolverStarted();
      await resolverGate;
      return new Response(
        JSON.stringify({
          variants: mediaUrls.map((sourceUrl, index) => ({
            variant: `gated-${index + 1}`,
            label: `线路 ${index + 1}`,
            sourceUrl,
            sourceType: "video/mp4",
            quality: [2160, 1080, 720, 480][index],
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (mediaUrls.includes(target)) {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(
        Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        {
          status: 206,
          headers: {
            "content-range": "bytes 0-7/8",
            "content-type": "video/mp4",
          },
        },
      );
    }
    if (/\/api\/subtitle\?name=RCTD-740/.test(target)) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected gated request: ${target}`);
  };
  return {
    fetchImpl,
    mediaUrls,
    releaseResolver,
    resolverStarted,
  };
}

function expectedItemEtag(payload, options = {}) {
  const userData = payload?.UserData || {};
  const sources = Array.isArray(payload?.MediaSources)
    ? payload.MediaSources.map((source) => ({
      Id: source?.Id || "",
      MediaSourceId: source?.MediaSourceId || "",
      Name: source?.Name || "",
      Container: source?.Container || "",
      Type: source?.Type || "",
      RunTimeTicks: Number(source?.RunTimeTicks) || 0,
    }))
    : [];
  const stableDto = {
    // 与 src/emby.js 的 ITEM_DTO_ETAG_VERSION 保持同步：版本号一升，客户端
    // 才会丢掉旧 DTO 缓存重新拉详情（例如新增/修正播放源时的必须动作）。
    version: "item-dto-v41",
    // 详情 DTO（无论解析中还是解析完成）都会把 20 秒时间桶拼进指纹，
    // 生产代码见 itemEtag，这里同步复现。
    ...(options.pendingSources === true || options.refreshSources === true
      ? { SourcesRefreshBucket: Math.floor(Date.now() / (20 * 1000)) }
      : {}),
    Id: payload?.Id || "",
    Name: payload?.Name || "",
    OriginalTitle: payload?.OriginalTitle || "",
    Overview: payload?.Overview || "",
    PremiereDate: payload?.PremiereDate || "",
    ProductionYear: payload?.ProductionYear || 0,
    RunTimeTicks: Number(payload?.RunTimeTicks) || 0,
    Genres: payload?.Genres || [],
    Tags: payload?.Tags || [],
    People: payload?.People || [],
    Studios: payload?.Studios || [],
    ImageTags: payload?.ImageTags || {},
    BackdropImageTags: payload?.BackdropImageTags || [],
    MediaSourceCount: Number(payload?.MediaSourceCount) || sources.length,
    MediaSources: sources,
    Played: Boolean(userData.Played),
    PlayCount: Number(userData.PlayCount) || 0,
    IsFavorite: Boolean(userData.IsFavorite),
    PlaybackPositionTicks: Number(userData.PlaybackPositionTicks) || 0,
    PlayedPercentage: Number(userData.PlayedPercentage) || 0,
  };
  const digest = createHash("md5")
    .update(JSON.stringify(stableDto))
    .digest("hex");
  return `"${digest}"`;
}

test("maps application routes to the source site", () => {
  const target = resolveUpstreamTarget(
    "https://clone.example/movie/z4VJpy?page=2",
  );

  assert.equal(target.kind, "application");
  assert.equal(
    target.url.toString(),
    `${UPSTREAM}/movie/z4VJpy?page=2`,
  );
});

test("allows only known media hosts", () => {
  assert.equal(isAllowedMediaHost("jdforrepam.com"), true);
  assert.equal(isAllowedMediaHost("fast-stream.jav.si"), true);
  assert.equal(isAllowedMediaHost("h7.gzankun.com"), true);
  assert.equal(isAllowedMediaHost("s6pb.vendorconnection.shop"), true);
  assert.equal(isAllowedMediaHost("smhx.summitdigitalhub.space"), true);
  assert.equal(isAllowedMediaHost("evil.example"), false);

  const target = resolveUpstreamTarget(
    "https://clone.example/__media/h7.gzankun.com/video/seg.ts?sign=abc",
  );

  assert.equal(target.kind, "media");
  assert.equal(
    target.url.toString(),
    "https://h7.gzankun.com/video/seg.ts?sign=abc",
  );
});

test("keeps signed external URLs direct by default", () => {
  const source = [
    `${UPSTREAM}/assets/app.js`,
    "https://jdforrepam.com/api/v1/movies/latest",
    "https://tp.spfcas.com/covers/a.jpg",
    "https://h1.gzankun.com/video/seg.ts",
  ].join("\n");

  assert.equal(
    rewriteText(source, "https://clone.example", UPSTREAM),
    [
      "https://clone.example/assets/app.js",
      "https://jdforrepam.com/api/v1/movies/latest",
      "https://tp.spfcas.com/covers/a.jpg",
      "https://h1.gzankun.com/video/seg.ts",
    ].join("\n"),
  );
});

test("renames the visible site brand", () => {
  const source = 'children:"catemby\u9057\u4ea7"';
  const result = applyReplicaOverrides(source);

  assert.equal(result, 'children:"月影emby"');
  assert.doesNotMatch(result, /catemby/);
});

test("keeps five desktop columns and 32 movies per page", () => {
  const source = [
    "--container-7xl:80rem",
    "grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8",
    "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5",
    'pathname:"/v1/movies/latest",query:{page:t,filter_by:n}',
    "function bG(t,n=1,e=24,r=",
    "function CG(t,{filterByTags:n,page:e=1,limit:r=24,sortBy:",
    "movie_filter_by:r.movieFilterBy,movie_sort_by:r.sortBy,limit:r.limit",
    "const jx=24,pK=5",
  ].join("\n");

  const result = applyReplicaOverrides(source);

  assert.match(result, /--container-7xl:100rem/);
  assert.match(result, /grid-cols-2 sm:grid-cols-4\n/);
  assert.match(
    result,
    /grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5/,
  );
  assert.match(result, /filter_by:n,limit:32/);
  assert.match(result, /function bG\(t,n=1,e=32,r=/);
  assert.match(result, /limit:r=32,sortBy:/);
  assert.match(result, /limit:r\.limit\|\|32/);
  assert.match(result, /const jx=32,pK=5/);
  assert.doesNotMatch(result, /lg:grid-cols-8/);
  assert.doesNotMatch(result, /--container-7xl:80rem/);
});

test("adds copy controls beside mobile and desktop magnet links", () => {
  const source = [
    "function dY({magnet:t})",
    't.downloadUrl?f.jsx("a",{href:t.downloadUrl,target:"_blank",rel:"noreferrer",className:"text-sm font-medium text-primary hover:underline break-all",children:t.name}):f.jsx("span",{className:"text-sm font-medium break-all",children:t.name})',
    'f.jsx(ff,{className:"max-w-md truncate font-medium",children:e.downloadUrl?f.jsx("a",{href:e.downloadUrl,target:"_blank",rel:"noreferrer",className:"text-primary hover:underline",children:e.name}):e.name})',
  ].join("\n");

  const result = applyReplicaOverrides(source);

  assert.match(result, /magnet:\?xt=urn:btih:/);
  assert.match(result, /navigator\.clipboard/);
  assert.match(result, /"aria-label":"\u590d\u5236\u78c1\u529b\u94fe\u63a5"/);
  assert.match(result, /bbCopyButton\(t\.hash\)/);
  assert.match(result, /bbCopyButton\(e\.hash\)/);
  assert.doesNotMatch(result, /max-w-md truncate font-medium/);
});

test("can rewrite external media URLs when explicitly enabled", () => {
  const source = [
    "https://jdforrepam.com/api/v1/movies/latest",
    "https://tp.spfcas.com/covers/a.jpg",
    "https://h1.gzankun.com/video/seg.ts",
  ].join("\n");

  assert.equal(
    rewriteText(source, "https://clone.example", UPSTREAM, {
      PROXY_EXTERNAL_MEDIA: "true",
    }),
    [
      "https://clone.example/__media/jdforrepam.com/api/v1/movies/latest",
      "https://clone.example/__media/tp.spfcas.com/covers/a.jpg",
      "https://clone.example/__media/h1.gzankun.com/video/seg.ts",
    ].join("\n"),
  );
});

test("forwards Range requests and streams binary responses unchanged", async () => {
  const payload = new Uint8Array([0, 1, 2, 3]);
  let received;
  const response = await handleProxy(
    new Request("https://clone.example/preview.mp4?number=MBMA-279", {
      headers: { range: "bytes=0-3" },
    }),
    {},
    {},
    async (url, init) => {
      received = { url, init };
      return new Response(payload, {
        status: 206,
        headers: {
          "accept-ranges": "bytes",
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(received.url, `${UPSTREAM}/preview.mp4?number=MBMA-279`);
  assert.equal(received.init.headers.get("range"), "bytes=0-3");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-3/4");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), payload);
});

test("rewrites text, redirects, and cookie domains", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/login", {
      headers: {
        origin: "https://clone.example",
        referer: "https://clone.example/login",
      },
    }),
    {},
    {},
    async (_url, init) => {
      assert.equal(init.headers.get("origin"), UPSTREAM);
      assert.equal(init.headers.get("referer"), `${UPSTREAM}/`);

      return new Response(`location = '${UPSTREAM}/account'`, {
        status: 302,
        headers: {
          "content-type": "text/html; charset=utf-8",
          location: `${UPSTREAM}/account`,
          "set-cookie":
            "session=abc; Domain=catembylegacy.fastcdn.dpdns.org; Path=/; Secure; HttpOnly",
        },
      });
    },
  );

  assert.equal(response.headers.get("location"), "https://clone.example/account");
  assert.equal(
    response.headers.get("set-cookie"),
    "session=abc; Path=/; Secure; HttpOnly",
  );
  assert.match(await response.text(), /https:\/\/clone\.example\/account/);
});

test("forwards login methods, headers, and request bodies", async () => {
  let forwarded;
  const response = await handleProxy(
    new Request("https://clone.example/api/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "device=web",
      },
      body: "username=test&password=secret",
    }),
    {},
    {},
    async (url, init) => {
      forwarded = {
        url,
        method: init.method,
        cookie: init.headers.get("cookie"),
        body: await new Response(init.body).text(),
      };
      return new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      });
    },
  );

  assert.deepEqual(forwarded, {
    url: `${UPSTREAM}/api/login`,
    method: "POST",
    cookie: "device=web",
    body: "username=test&password=secret",
  });
  assert.deepEqual(await response.json(), { ok: true });
});

test("blocks arbitrary proxy targets", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/__media/127.0.0.1/admin"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 403);
});

test("creates the same JavDB MD5 signature format as the web client", () => {
  assert.equal(
    createJavdbSignature(1700000000),
    "1700000000.lpw6vgqzsp.dacaffcd8b4e1b35c2752f065e906f3a",
  );
});

test("creates the current X-JD v2 signature format", async () => {
  assert.equal(
    await createJavdbXjdSignatureForTests(
      "zgderkluz0",
      "e1184d85e8e82e466ecc6d6932462eeae0ef6856f15288222234d107b1f812b6",
      "POST",
      "/api/v2/devices",
      "",
      "",
      1784134914,
      "abcdefghijklmnop",
    ),
    "46a2d29d2c75c50bb24ab8e1aad8409427f767863d61a2e4a442013c379a0f07",
  );
});

test("registers one anonymous device after UpgradeRequired and retries the catalog without a user token", async () => {
  resetEmbyCachesForTests();
  const env = { JAVDB_API_ORIGIN: "https://xjd-test.example/api" };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    calls.push({ path: target.pathname, headers, query: target.searchParams });
    if (target.pathname === "/api/v2/devices") {
      assert.equal(init.method, "POST");
      assert.equal(headers.get("x-jd-key"), "zgderkluz0");
      assert.ok(headers.get("x-jd-sign"));
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fixture-device", device_secret: "fixture-secret" },
      }));
    }
    if (target.pathname === "/api/v1/movies/latest") {
      if (headers.has("jdsignature")) {
        return new Response(JSON.stringify({
          success: 0,
          action: "UpgradeRequired",
          message: "UpgradeRequired",
        }));
      }
      assert.equal(headers.get("x-jd-device"), "fixture-device");
      assert.ok(headers.get("x-jd-sign"));
      assert.equal(headers.has("authorization"), false);
      assert.equal(target.searchParams.get("app_version"), "1.9.44");
      return new Response(JSON.stringify({
        success: 1,
        data: { movies: [{ id: "fixture-id", number: "TEST-901" }] },
      }));
    }
    throw new Error(`unexpected JavDB request: ${target}`);
  };

  const first = await javdbRequestForTests(
    "/v1/movies/latest",
    env,
    fetchImpl,
    { query: { page: 1, limit: 1 } },
  );
  const second = await javdbRequestForTests(
    "/v1/movies/latest",
    env,
    fetchImpl,
    { query: { page: 2, limit: 1 } },
  );

  assert.equal(first.movies[0].number, "TEST-901");
  assert.equal(second.movies[0].number, "TEST-901");
  assert.equal(calls.filter((call) => call.path === "/api/v2/devices").length, 1);
  assert.equal(calls.filter((call) => call.path === "/api/v1/movies/latest").length, 3);
});

test("re-registers an anonymous JavDB device when persisted X-JD credentials go stale", async () => {
  resetEmbyCachesForTests();
  const apiOrigin = "https://stale-xjd.example/api";
  const db = createPlaybackD1();
  const namespace = "javdb-anonymous-device-v1";
  db.rows.set(
    `${namespace}\u0000${apiOrigin}`,
    JSON.stringify({
      device_id: "stale-device",
      device_secret: "stale-secret",
      device_uuid: "persisted-uuid",
    }),
  );
  const env = { JAVDB_API_ORIGIN: apiOrigin, PLAYBACK_DB: db };
  let deviceRegistrations = 0;
  let catalogCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    if (target.pathname === "/api/v2/devices") {
      deviceRegistrations += 1;
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fresh-device", device_secret: "fresh-secret" },
      }));
    }
    if (target.pathname === "/api/v2/search") {
      catalogCalls += 1;
      if (headers.get("x-jd-device") === "stale-device") {
        return new Response(JSON.stringify({
          success: 0,
          action: "JWTVerificationError",
          message: "Invalid Signature",
        }));
      }
      assert.equal(headers.get("x-jd-device"), "fresh-device");
      return new Response(JSON.stringify({
        success: 1,
        data: { movies: [{ id: "fresh-movie", number: "TEST-901" }] },
      }));
    }
    throw new Error(`unexpected stale-device request: ${target}`);
  };

  const payload = await javdbRequestForTests(
    "/v2/search",
    env,
    fetchImpl,
    { query: { q: "TEST-901", page: 1, type: "movie", limit: 50 } },
  );
  const saved = JSON.parse(db.rows.get(`${namespace}\u0000${apiOrigin}`));

  assert.equal(payload.movies[0].id, "fresh-movie");
  assert.equal(deviceRegistrations, 1);
  assert.equal(catalogCalls, 2);
  assert.equal(saved.device_id, "fresh-device");
  assert.equal(saved.device_uuid, "persisted-uuid");
});

test("parses public JavDB search cards and pagination without authentication", () => {
  const html = `
    <div class="movie-list">
      <div class="item">
        <a href="/v/DR50v3" class="box" title="Public movie title">
          <div class="cover"><span class="tag-can-play crack">Playable</span>
            <img src="https://c0.jdbstatic.com/covers/dr/DR50v3.jpg" />
          </div>
          <div class="video-title"><strong>HAWA-391</strong> Public movie title</div>
          <div class="meta">2026-12-17</div>
          <div class="tags"><span class="tag">中文字幕</span><span class="tag">Drama</span></div>
        </a>
      </div>
    </div>
    <a href="/?page=2&amp;q=HAWA-391">Next</a>`;
  const result = parseJavdbPublicSearchPageForTests(html, 1);

  assert.equal(result.hasNextPage, true);
  assert.equal(result.isSearchPage, true);
  assert.equal(result.movies.length, 1);
  assert.equal(result.movies[0].id, "DR50v3");
  assert.equal(result.movies[0].number, "HAWA-391");
  assert.equal(result.movies[0].can_play, true);
  assert.equal(result.movies[0].has_cnsub, true);
  assert.deepEqual(result.movies[0].tags, ["中文字幕", "Drama"]);
  assert.equal(result.movies[0].cover_url, "https://c0.jdbstatic.com/covers/dr/DR50v3.jpg");
  assert.equal(
    parseJavdbPublicSearchPageForTests('<div class="empty-message">No results</div>').isSearchPage,
    true,
  );
  assert.equal(
    parseJavdbPublicSearchPageForTests('<div class="movie-list"></div>').isSearchPage,
    false,
  );
  assert.equal(
    parseJavdbPublicSearchPageForTests('<html><title>Login</title></html>').isSearchPage,
    false,
  );
});

test("parses public JavDB detail metadata and preview images without authentication", () => {
  const html = `
    <link rel="canonical" href="https://javdb.com/v/DR50v3" />
    <div class="video-detail">
      <h2 class="title is-4"><strong class="current-title">Public movie title</strong></h2>
      <img class="video-cover" src="https://c0.jdbstatic.com/covers/dr/DR50v3.jpg" />
      <div class="play-button"></div>
      <nav class="panel movie-panel-info">
        <div class="panel-block first-block"><strong>番號:</strong>
          <span class="value"><a>HAWA-391</a></span>
          <a data-clipboard-text="HAWA-391"></a>
        </div>
        <div class="panel-block"><strong>日期:</strong><span class="value">2026-12-17</span></div>
        <div class="panel-block"><strong>時長:</strong><span class="value">120 分鐘</span></div>
        <div class="panel-block"><strong>導演:</strong><span class="value"><a>Director</a></span></div>
        <div class="panel-block"><strong>片商:</strong><span class="value"><a>Studio</a></span></div>
        <div class="panel-block"><strong>系列:</strong><span class="value"><a>Series</a></span></div>
        <div class="panel-block"><strong>類別:</strong><span class="value"><a>Drama</a></span></div>
        <div class="panel-block"><strong>演員:</strong><span class="value"><a>Actor One</a></span></div>
      </nav>
      <div class="tile-images preview-images">
        <a class="tile-item" href="https://c0.jdbstatic.com/samples/dr/DR50v3_l_1.jpg"><img /></a>
      </div>
    </div>`;
  const movie = parseJavdbPublicMovieDetailForTests(html, "fallback-id");

  assert.equal(movie.id, "DR50v3");
  assert.equal(movie.number, "HAWA-391");
  assert.equal(movie.title, "Public movie title");
  assert.equal(movie.release_date, "2026-12-17");
  assert.equal(movie.duration, 120);
  assert.equal(movie.director_name, "Director");
  assert.equal(movie.maker_name, "Studio");
  assert.equal(movie.series_name, "Series");
  assert.deepEqual(movie.tags, ["Drama"]);
  assert.deepEqual(movie.actors, [{ name: "Actor One" }]);
  assert.equal(movie.preview_images.length, 1);
});

test("falls back to anonymous public JavDB HTML when API search requires a JWT", async () => {
  resetEmbyCachesForTests();
  const html = `
    <div class="movie-list"><div class="item">
      <a href="/v/DR50v3" class="box" title="Public movie title">
        <div class="cover"><span class="tag-can-play">Playable</span>
          <img src="https://c0.jdbstatic.com/covers/dr/DR50v3.jpg" />
        </div>
        <div class="video-title"><strong>HAWA-391</strong> Public movie title</div>
        <div class="meta">2026-12-17</div>
        <div class="tags"><span class="tag">中文字幕</span></div>
      </a>
    </div></div>`;
  assert.equal(parseJavdbPublicSearchPageForTests(html, 1).hasNextPage, false);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    calls.push({ host: target.hostname, path: target.pathname, query: target.search, headers });
    if (target.hostname === "html-fallback.example" && target.pathname === "/api/v2/search") {
      if (headers.has("jdsignature")) {
        return new Response(JSON.stringify({ action: "UpgradeRequired", success: 0 }));
      }
      return new Response(JSON.stringify({
        action: "JWTVerificationError",
        message: "Invalid Signature",
        success: 0,
      }));
    }
    if (target.hostname === "html-fallback.example" && target.pathname === "/api/v2/devices") {
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fixture-device", device_secret: "fixture-secret" },
      }));
    }
    if (target.hostname === "javdb.com" && target.pathname === "/search") {
      assert.equal(headers.has("cookie"), false);
      assert.equal(headers.has("authorization"), false);
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    throw new Error(`unexpected anonymous lookup: ${target}`);
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items?ParentId=bbjavdb-censored&SearchTerm=HAWA-391&Limit=10"),
    { JAVDB_API_ORIGIN: "https://html-fallback.example/api" },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.Items[0].Id, "DR50v3");
  assert.match(payload.Items[0].Name, /HAWA-391/);
  assert.equal(
    calls.filter((call) => call.host === "javdb.com").length,
    1,
    calls.filter((call) => call.host === "javdb.com")
      .map((call) => `${call.path}${call.query}`).join(", "),
  );
});

test("searches anonymous JavDB HTML when the API succeeds with an empty result", async () => {
  resetEmbyCachesForTests();
  const htmlByPage = new Map([
    [1, `
      <div class="movie-list"><div class="item">
        <a href="/v/mother-1" class="box" title="Mother playable">
          <div class="cover"><span class="tag-can-play">Playable</span>
            <img src="https://c0.jdbstatic.com/covers/mo/mother-1.jpg" />
          </div>
          <div class="video-title"><strong>MOTHER-001</strong> Playable result</div>
        </a>
      </div><div class="item">
        <a href="/v/mother-locked" class="box" title="Mother unavailable">
          <div class="cover"><img src="https://c0.jdbstatic.com/covers/mo/mother-locked.jpg" /></div>
          <div class="video-title"><strong>MOTHER-002</strong> No source</div>
        </a>
      </div></div>
      <a href="/?page=2&amp;q=%E6%AF%8D">Next</a>`,
    ],
    [2, `
      <div class="movie-list"><div class="item">
        <a href="/v/mother-3" class="box" title="Mother playable two">
          <div class="cover"><span class="tag-can-play">Playable</span>
            <img src="https://c0.jdbstatic.com/covers/mo/mother-3.jpg" />
          </div>
          <div class="video-title"><strong>MOTHER-003</strong> Playable result two</div>
        </a>
      </div></div>`,
    ],
  ]);
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    requests.push({ host: target.hostname, path: target.pathname, query: target.search });
    if (target.hostname === "html-empty-api.example" && target.pathname === "/api/v2/devices") {
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fixture-device", device_secret: "fixture-secret" },
      }));
    }
    if (target.hostname === "html-empty-api.example" && target.pathname === "/api/v2/search") {
      if (headers.has("jdsignature")) {
        return new Response(JSON.stringify({ action: "UpgradeRequired", success: 0 }));
      }
      return new Response(JSON.stringify({ success: 1, data: { movies: [] } }));
    }
    if (target.hostname === "javdb.com") {
      return new Response(
        "<html><title>Login | JavDB</title><body>Login required</body></html>",
        { headers: { "content-type": "text/html" } },
      );
    }
    if (target.hostname === "r.jina.ai") {
      const page = Number(target.searchParams.get("page") || 1);
      return new Response(htmlByPage.get(page) || "<html><div class=movie-list></div></html>", {
        headers: { "content-type": "text/html" },
      });
    }
    throw new Error(`unexpected anonymous search request: ${target}`);
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    { JAVDB_API_ORIGIN: "https://html-empty-api.example/api" },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.TotalRecordCount, 2);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["mother-1", "mother-3"]);
  assert.equal(
    requests.some((request) => request.host === "r.jina.ai" && /page=2/.test(request.query)),
    true,
  );
});

test("uses public JavDB HTML directly for guest searches when configured", async () => {
  resetEmbyCachesForTests();
  let apiCalls = 0;
  let publicCalls = 0;
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.hostname === "guest-api.example") {
      apiCalls += 1;
      throw new Error("anonymous API should be skipped");
    }
    if (target.hostname === "javdb.com") {
      publicCalls += 1;
      return new Response(`
        <!doctype html><html><body><div class="movie-list"><div class="item">
          <a href="/v/guest-1" class="box" title="Guest public result">
            <div class="cover"><span class="tag-can-play">Playable</span>
              <img src="https://c0.jdbstatic.com/covers/gu/guest-1.jpg" />
            </div>
            <div class="video-title"><strong>GUEST-001</strong> Public result</div>
          </a>
        </div></div></body></html>`);
    }
    throw new Error(`unexpected guest search request: ${target}`);
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=GUEST-001&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    {
      JAVDB_API_ORIGIN: "https://guest-api.example/api",
      JAVDB_PUBLIC_SEARCH_ONLY: "true",
    },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.TotalRecordCount, 1);
  assert.equal(payload.Items[0].Id, "guest-1");
  assert.equal(apiCalls, 0);
  assert.equal(publicCalls, 1);
});

test("uses the optional Pages search bridge without copying its playback state", async () => {
  let bridgeCalls = 0;
  const response = await handleProxy(
    new Request(
      "https://worker.example/emby/Items?SearchTerm=RCTD-740&IncludeItemTypes=Movie&Limit=5",
    ),
    { JAVDB_SEARCH_BRIDGE_ORIGIN: "https://pages-search.example" },
    {},
    async (url) => {
      const target = new URL(String(url));
      bridgeCalls += 1;
      assert.equal(target.hostname, "pages-search.example");
      assert.equal(target.pathname, "/emby/Items");
      assert.equal(target.searchParams.get("SearchTerm"), "RCTD-740");
      return new Response(JSON.stringify({
        Items: [{
          Id: "NQ7Mdg",
          Name: "RCTD-740 result",
          UserData: { PlaybackPositionTicks: 9_000_000_000, IsFavorite: true },
        }],
        TotalRecordCount: 1,
        StartIndex: 0,
      }));
    },
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(bridgeCalls, 1);
  assert.equal(payload.Items[0].UserData.PlaybackPositionTicks, 0);
  assert.equal(payload.Items[0].UserData.IsFavorite, false);
});

test("uses complete JavDB API pages without adding a Jina request for each page", async () => {
  resetEmbyCachesForTests();
  const publicPages = [];
  const apiMoviesForPage = (page) => Array.from({ length: 50 }, (_, index) => ({
    id: `api-${page}-${index}`,
    number: `MOTHER-${String((page - 1) * 50 + index + 1).padStart(3, "0")}`,
    title: `Playable result ${(page - 1) * 50 + index + 1}`,
    can_play: true,
  }));
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    if (target.hostname === "full-page-api.example" && target.pathname === "/api/v2/devices") {
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fixture-device", device_secret: "fixture-secret" },
      }));
    }
    if (target.hostname === "full-page-api.example" && target.pathname === "/api/v2/search") {
      if (headers.has("jdsignature")) {
        return new Response(JSON.stringify({ action: "UpgradeRequired", success: 0 }));
      }
      const page = Number(target.searchParams.get("page") || 1);
      return new Response(JSON.stringify({
        success: 1,
        data: { movies: page <= 2 ? apiMoviesForPage(page) : [] },
      }));
    }
    if (target.hostname === "javdb.com") {
      publicPages.push(Number(target.searchParams.get("page") || 1));
      return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    throw new Error(`unexpected full-page search request: ${target}`);
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=5&SortBy=SortName&SortOrder=Ascending",
    ),
    { JAVDB_API_ORIGIN: "https://full-page-api.example/api" },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.TotalRecordCount, 100);
  assert.equal(publicPages.includes(1), false);
  assert.equal(publicPages.includes(2), false);
  assert.equal(publicPages.length > 0, true);
});

test("does not turn a JavDB login page and reader outage into a zero-result search", async () => {
  resetEmbyCachesForTests();
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const headers = new Headers(init.headers);
    if (target.hostname === "search-outage.example" && target.pathname === "/api/v2/devices") {
      return new Response(JSON.stringify({
        success: 1,
        data: { device_id: "fixture-device", device_secret: "fixture-secret" },
      }));
    }
    if (target.hostname === "search-outage.example" && target.pathname === "/api/v2/search") {
      if (headers.has("jdsignature")) {
        return new Response(JSON.stringify({ action: "UpgradeRequired", success: 0 }));
      }
      return new Response(JSON.stringify({ success: 1, data: { movies: [] } }));
    }
    if (target.hostname === "javdb.com") {
      return new Response(
        "<html><title>Login | JavDB</title><body>Login required</body></html>",
        { headers: { "content-type": "text/html" } },
      );
    }
    if (target.hostname === "r.jina.ai") {
      return new Response("Reader temporarily unavailable", { status: 503 });
    }
    if (target.hostname === "api.microlink.io") {
      return new Response("Microlink temporarily unavailable", { status: 503 });
    }
    throw new Error(`unexpected search outage request: ${target}`);
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%97%A0%E6%AD%A4%E8%B5%84%E6%BA%90&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    { JAVDB_API_ORIGIN: "https://search-outage.example/api" },
    {},
    fetchImpl,
  );

  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.match(payload.Message, /temporarily unavailable/i);
  assert.match(payload.Message, /Self-hosted resolver HTTP 503/i);
});

test("falls back to Microlink when Jina rate-limits public JavDB search", async () => {
  resetEmbyCachesForTests();
  let jinaCalls = 0;
  let microlinkCalls = 0;
  const html = `<!doctype html><html><body><div class="movie-list">
    <a href="/v/guest-1" class="box"><div class="cover"><span class="tag-can-play">Playable</span></div>
      <div class="video-title"><strong>GUEST-001</strong> Guest fallback result</div>
    </a></div></body></html>`;
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.hostname === "javdb.com") {
      return new Response("<html><title>Login | JavDB</title></html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.hostname === "r.jina.ai") {
      jinaCalls += 1;
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "10" },
      });
    }
    if (target.hostname === "api.microlink.io") {
      microlinkCalls += 1;
      return new Response(JSON.stringify({ status: "success", data: { html } }), {
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected Microlink fallback request: ${target}`);
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/Items?SearchTerm=GUEST-001&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    { JAVDB_PUBLIC_SEARCH_ONLY: "true" },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.Items[0].Id, "guest-1");
  assert.equal(jinaCalls, 1);
  assert.equal(microlinkCalls, 1);
});

test("finds an exact code from cached series-prefix pages when readers are throttled", async () => {
  resetEmbyCachesForTests();
  const prefixHtml = `<!doctype html><html><body><div class="movie-list">
    <a href="/v/NQ7Mdg" class="box"><div class="cover"><span class="tag-can-play">Playable</span></div>
      <div class="video-title"><strong>RCTD-740</strong> Exact result</div>
    </a></div></body></html>`;
  const prefixResponse = await handleProxy(
    new Request(
      "https://clone.example/Items?SearchTerm=rctd&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    { JAVDB_PUBLIC_SEARCH_ONLY: "true" },
    {},
    async () => new Response(prefixHtml, {
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  );
  assert.equal(prefixResponse.status, 200);

  let readerCalls = 0;
  const exactResponse = await handleProxy(
    new Request(
      "https://clone.example/Items?SearchTerm=RCTD-740&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    { JAVDB_PUBLIC_SEARCH_ONLY: "true" },
    {},
    async (url) => {
      const target = new URL(String(url));
      if (target.hostname === "javdb.com") {
        return new Response("<html><title>Login | JavDB</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target.hostname === "r.jina.ai" || target.hostname === "api.microlink.io") {
        readerCalls += 1;
        return new Response("reader rate limited", { status: 429 });
      }
      throw new Error(`unexpected exact-code fallback request: ${target}`);
    },
  );
  const payload = await exactResponse.json();

  assert.equal(exactResponse.status, 200);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["NQ7Mdg"]);
  assert.equal(readerCalls > 0, true);
});

test("serves Emby system metadata without contacting the upstream", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/System/Info/Public"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("x-bbjavdb-build"),
    response.headers.get("x-emby-build"),
  );
  // 只断言构建号格式（YYYY-MM-DD-<slug>），不再钉死具体版本：
  // 每次修复都会 bump SERVER_BUILD_ID，钉死具体串只会让无关改动打挂测试。
  assert.match(
    response.headers.get("x-bbjavdb-build") || "",
    /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/,
  );
  assert.equal((await response.json()).ProductName, "Emby Compatible Server");
});

test("advertises an auto-login Emby guest without a password", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/Users/Public"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const [user] = await response.json();
  assert.equal(response.status, 200);
  assert.equal(user.Name, "JAVDB Guest");
  assert.equal(user.HasPassword, false);
  assert.equal(user.HasConfiguredPassword, false);
  assert.equal(user.EnableAutoLogin, true);
});

test("authenticates an empty Emby login as the local guest", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/Users/AuthenticateByName", {
      method: "POST",
    }),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.AccessToken, "bbjavdb-guest");
  assert.equal(payload.User.Name, "JAVDB Guest");
  assert.equal(payload.User.HasPassword, false);
});

test("can disable passwordless Emby guest access", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/Users/AuthenticateByName", {
      method: "POST",
    }),
    { EMBY_GUEST_ACCESS: "false" },
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 401);
});

test("advertises the configured Emby server version", async () => {
  const response = await callLocalEmby(
    new Request("https://clone.example/emby/System/Info/Public"),
    { EMBY_SERVER_VERSION: "4.11.0.4" },
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).Version, "4.11.0.4");
});

test("accepts the official POST PlayedItems Delete form and returns UserData", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));

  const response = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/PlayedItems/42/Delete",
  ));
  const userData = await response.json();
  assert.equal(response.status, 200);
  assert.equal(userData.Played, false);
  assert.equal(userData.PlaybackPositionTicks, 0);

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("accepts DELETE PlayedItems and returns UserData JSON", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));

  const response = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/PlayedItems/42",
    undefined,
    "DELETE",
  ));
  const userData = await response.json();
  assert.equal(response.status, 200);
  assert.equal(userData.Played, false);
  assert.equal(userData.PlaybackPositionTicks, 0);
});

test("accepts the official POST FavoriteItems Delete form", async () => {
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/FavoriteItems/42"));
  const response = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/FavoriteItems/42/Delete",
  ));
  const userData = await response.json();

  assert.equal(response.status, 200);
  assert.equal(userData.IsFavorite, false);
});

test("HideFromResume true removes the record and false clears the tombstone", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));

  const hidden = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/Items/42/HideFromResume?Hide=true",
  ));
  assert.equal((await hidden.json()).PlaybackPositionTicks, 0);

  const shown = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/Items/42/HideFromResume?Hide=false",
  ));
  assert.equal((await shown.json()).PlaybackPositionTicks, 0);

  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-new",
    PositionTicks: 10_000_000,
  }));
  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 10_000_000);
});

test("does not resurrect a deleted record from late playback progress", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));
  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("keeps a D1-backed deletion across a fresh instance cache", async () => {
  const env = { PLAYBACK_DB: createPlaybackD1() };
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-d1-old",
    PositionTicks: 120_000_000,
  }), env);
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"), env);

  // 模拟请求落到一个全新的 Worker 实例：内存缓存全空，只能相信 D1。
  resetEmbyCachesForTests();

  const lateProgress = await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-d1-old",
    PositionTicks: 120_000_000,
  }), env);
  assert.equal(lateProgress.status, 204);

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ), env);
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("recovers the sole username playback bucket when the session mapping was lost", async () => {
  const db = createPlaybackD1();
  const env = { PLAYBACK_DB: db };
  const username = "recovery-user";
  const stateKey =
    `playback-state-v1:u:${createHash("md5").update(username).digest("hex")}`;
  db.rows.set(
    `playback\u0000${stateKey}`,
    JSON.stringify({
      "42": {
        positionTicks: 345_000_000,
        played: false,
      },
    }),
  );

  const readBack = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData", {
      headers: { "X-MediaBrowser-Token": "old-token-without-session-map" },
    }),
    env,
  );
  assert.equal(readBack.status, 200);
  assert.equal((await readBack.json()).PlaybackPositionTicks, 345_000_000);

  const sessionKey = `session-user:v1:${
    createHash("md5").update("old-token-without-session-map").digest("hex")
  }`;
  const sessionRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("session-user", sessionKey)
    .first();
  assert.ok(sessionRow && sessionRow.value.includes(stateKey));
});

test("merges legacy token playback buckets into the username bucket without reviving removed items", async () => {
  const db = createPlaybackD1();
  const env = { PLAYBACK_DB: db };
  const username = "migration-user";
  const usernameHash = createHash("md5").update(username).digest("hex");
  const usernameKey = `playback-state-v1:u:${usernameHash}`;
  const token = "fresh-login-token";
  const tokenHash = createHash("md5").update(token).digest("hex");
  const legacyHash = "1f8984e04c580dff1da18f103d8ed9d5";

  // 新 token 能解析出用户名，但历史映射丢失，用户名分桶还是空的。
  db.rows.set(
    `session-user\u0000session-user:v1:${tokenHash}`,
    JSON.stringify({ at: 1791131217921, username, trusted: true }),
  );
  // 旧部署把进度写在 token 分桶里。
  db.rows.set(
    `playback\u0000playback-state-v1:${legacyHash}`,
    JSON.stringify({
      "42": {
        itemId: "42",
        positionTicks: 700_000_000,
        played: false,
        lastPlayedDate: "2026-10-03T20:05:11.025Z",
      },
      "77": {
        itemId: "77",
        positionTicks: 100_000_000,
        played: false,
        lastPlayedDate: "2026-10-03T19:00:00.000Z",
      },
    }),
  );
  // 用户此前“移除播放记录”的条目必须继续被墓碑挡住。
  db.rows.set(
    `tombstone\u0000${usernameKey}:removed-v2`,
    JSON.stringify({
      "77": {
        // 墓碑只保留 30 天。这里必须用相对时间，否则用例会随着日历腐坏：
        // 固定时间戳一旦超过保留期，迁移前的合法清理就会让它消失。
        at: Date.now() - 60_000,
        positionTicks: 100_000_000,
        played: false,
        playSessionId: "",
        pendingPlaySessionId: "",
        pendingAt: 0,
      },
    }),
  );

  const readBack = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData", {
      headers: { "X-MediaBrowser-Token": token },
    }),
    env,
  );
  assert.equal(readBack.status, 200);
  assert.equal((await readBack.json()).PlaybackPositionTicks, 700_000_000);

  const migratedRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("playback", usernameKey)
    .first();
  assert.ok(migratedRow, "legacy data must be merged into the username bucket");
  const migrated = JSON.parse(migratedRow.value);
  assert.ok(migrated["42"], "watched item should be restored");
  assert.ok(!migrated["77"], "removed item must stay deleted after migration");

  const markerRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("session-user", `session-user:v1:migrate-v1:${usernameHash}`)
    .first();
  assert.ok(markerRow && markerRow.value.includes("sources"), "migration marker must be persisted");
});

test("does not adopt orphan playback buckets when the deployment has multiple users", async () => {
  const db = createPlaybackD1();
  const env = { PLAYBACK_DB: db };
  const token = "alice-token";
  const otherToken = "bob-token";
  db.rows.set(
    `session-user\u0000session-user:v1:${createHash("md5").update(token).digest("hex")}`,
    JSON.stringify({ at: 1, username: "alice", trusted: true }),
  );
  db.rows.set(
    `session-user\u0000session-user:v1:${createHash("md5").update(otherToken).digest("hex")}`,
    JSON.stringify({ at: 1, username: "bob", trusted: true }),
  );
  db.rows.set(
    "playback\u0000playback-state-v1:deadbeefdeadbeefdeadbeefdeadbeef",
    JSON.stringify({
      "42": { itemId: "42", positionTicks: 999_000_000, played: false },
    }),
  );

  const readBack = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData", {
      headers: { "X-MediaBrowser-Token": token },
    }),
    env,
  );
  assert.equal(readBack.status, 200);
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("keeps playback progress best-effort but still reports authoritative delete failures", async () => {
  const env = { PLAYBACK_DB: createPlaybackD1({ failWrites: true }) };
  const progress = await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-d1-broken",
    PositionTicks: 120_000_000,
  }), env);
  // 播放进度上报是旁路：持久化失败降级为日志，仍回 204，播放器退出时不再弹 503。
  assert.equal(progress.status, 204);

  // 删除记录是权威操作：写入失败必须回错误，不能悄悄告诉客户端“已删除”。
  const deleted = await callLocalEmby(
    embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"),
    env,
  );
  assert.equal(deleted.status, 503);
});

test("persists the exact DELETE PlayedItems route to D1 instead of only answering 200", async () => {
  const env = { PLAYBACK_DB: createPlaybackD1() };
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-exact-delete",
    PositionTicks: 120_000_000,
  }), env);

  // Emby 官方客户端的“移除播放记录”就是这个精确路由。它必须真的把
  // playback 清空并写入墓碑，否则客户端刷新后旧进度会把记录带回来。
  const deleted = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/PlayedItems/42",
    undefined,
    "DELETE",
  ), env);
  assert.equal(deleted.status, 200);

  const db = env.PLAYBACK_DB;
  const stateRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("playback", "playback-state-v1")
    .first();
  assert.equal(stateRow.value, "{}");

  const tombstoneRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("tombstone", "playback-state-v1:removed-v2")
    .first();
  assert.ok(tombstoneRow && tombstoneRow.value.includes("\"42\""), "tombstone for the removed item must be persisted");

  // 全新实例（内存缓存清空）补发同一会话的旧进度也不能复活记录。
  resetEmbyCachesForTests();
  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-exact-delete",
    PositionTicks: 120_000_000,
  }), env);
  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ), env);
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("does not resurrect a batch-deleted record from late playback progress", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-batch-old",
    PositionTicks: 120_000_000,
  }));

  const deleted = await callLocalEmby(
    new Request("https://clone.example/emby/Items?Ids=42", {
      method: "DELETE",
    }),
  );
  assert.equal(deleted.status, 204);

  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-batch-old",
    PositionTicks: 120_000_000,
  }));
  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("allows a strict zero-progress restart to clear the deleted tombstone", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-old",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-new",
    PositionTicks: 0,
  }));
  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-new",
    PositionTicks: 5_000_000,
  }));

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 5_000_000);
});

test("rebuilds a removed record when playback resumes from the middle", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-before-delete",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  // 用户重新点播：客户端直接从中途续播（会话号与删除时那次不同）。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-after-delete",
    PositionTicks: 600_000_000,
  }));

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 600_000_000);
});

test("rebuilds a removed record when the restart omits PlaySessionId", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-before-delete",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  // 老客户端根本不带会话号：只要明确“开始播放”，就必须能重新记上进度。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PositionTicks: 300_000_000,
  }));

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 300_000_000);
});

test("rebuilds a removed record when playback restarts from zero and keeps playing", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-before-delete",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-restart",
    PositionTicks: 0,
  }));
  // 十分钟后的进度上报必须记得上（旧实现只认 5 分钟内的低进度，这里会被永久挡掉）。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-restart",
    PositionTicks: 6_000_000_000,
  }));

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 6_000_000_000);
});

test("still ignores a late progress report that carries no session id", async () => {
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-before-delete",
    PositionTicks: 120_000_000,
  }));
  await callLocalEmby(embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"));

  // 没有“开始播放”这个明确信号时，缺会话号的进度上报仍按残留处理。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PositionTicks: 120_000_000,
  }));

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("maps JavDB movies into an Emby item list", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/Items?ParentId=bbjavdb-root&Limit=10"),
    {},
    {},
    async (url) => {
      assert.match(url, /jdforrepam\.com\/api\/v1\/movies\/latest/);
      assert.match(url, /filter_by=subtitle/);
      assert.match(url, /limit=50/);
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movies: [
              {
                id: 42,
                number: "TEST-001",
                title: "Test Movie",
                release_date: "2024-01-02",
                duration: 120,
                summary: "A test movie",
                cover_url: "https://jdforrepam.com/covers/test.jpg",
                tags: [{ name: "Drama" }],
                can_play: true,
                has_cnsub: true,
              },
              {
                id: 43,
                number: "TEST-002",
                title: "Not Playable",
                can_play: false,
                has_cnsub: true,
              },
            ],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.Items[0].Id, "42");
  assert.equal(payload.Items[0].Name, "TEST-001 Test Movie");
  assert.equal(payload.Items[0].Type, "Movie");
  assert.equal(payload.Items[0].ServerId, "bbjavdb-emby");
  assert.equal(payload.Items[0].ParentId, "bbjavdb-root");
  assert.equal(payload.Items.length, 1);
  assert.deepEqual(payload.Items[0].Genres, ["中文字幕", "Drama"]);
});

test("supports both SearchHints aliases used by Emby clients", async () => {
  const movies = [
    {
      id: "NQ7Mdg",
      number: "RCTD-740",
      title: "Exact result",
      can_play: true,
      has_cnsub: true,
    },
    {
      id: "rzKDJ",
      number: "RCTD-740",
      title: "Backup result",
      can_play: true,
      has_cnsub: true,
    },
    {
      id: "wrong-code",
      number: "RCTD-340",
      title: "Wrong fuzzy result",
      can_play: true,
      has_cnsub: true,
    },
  ];

  for (const path of ["/SearchHints", "/Search/Hints"]) {
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby${path}?SearchTerm=RCTD-740&Limit=20`,
      ),
      {},
      {},
      async (url) => {
        assert.match(url, /\/v2\/search\?/);
        assert.match(url, /q=RCTD-740/);
        assert.match(url, /movie_filter_by=can_play/);
        return new Response(
          JSON.stringify({ success: 1, data: { movies } }),
          { headers: { "content-type": "application/json" } },
        );
      },
    );

    const payload = await response.json();
    assert.equal(response.status, 200, path);
    assert.deepEqual(
      payload.SearchHints.map((item) => item.ItemId),
      ["NQ7Mdg", "rzKDJ"],
      path,
    );
    assert.equal(payload.SearchHints[0].Name, "RCTD-740 Exact result", path);
  }
});

test("reports the exact search count after filtering fuzzy results", async () => {
  const movies = [
    {
      id: "NQ7Mdg",
      number: "RCTD-740",
      title: "Exact result",
      can_play: true,
      has_cnsub: true,
    },
    {
      id: "wrong-code",
      number: "RCTD-340",
      title: "Wrong fuzzy result",
      can_play: true,
      has_cnsub: true,
    },
  ];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=RCTD-740&Recursive=true&IncludeItemTypes=Movie&Limit=20",
    ),
    {},
    {},
    async () => new Response(
      JSON.stringify({ success: 1, data: { movies } }),
      { headers: { "content-type": "application/json" } },
    ),
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.TotalRecordCount, 1);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["NQ7Mdg"]);
});

test("keeps exact-code search results when the client requests sorting", async () => {
  const movies = [
    {
      id: "NQ7Mdg",
      number: "RCTD-740",
      title: "Exact result",
      can_play: true,
      has_cnsub: true,
    },
  ];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=RCTD-740&Recursive=true&IncludeItemTypes=Movie&Limit=20&SortBy=SortName&SortOrder=Ascending",
    ),
    {},
    {},
    async () => new Response(
      JSON.stringify({ success: 1, data: { movies } }),
      { headers: { "content-type": "application/json" } },
    ),
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.TotalRecordCount, 1);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["NQ7Mdg"]);
});

test("expands single-character searches with a wildcard and a larger page size", async () => {
  const searchCalls = [];
  const movies = [
    {
      id: "mother-1",
      number: "ABC-001",
      title: "母の日",
      can_play: true,
      has_cnsub: true,
    },
  ];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=20",
    ),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v2/search?") || target.includes("/v2/search&")) {
        searchCalls.push(target);
      }
      return new Response(
        JSON.stringify({ success: 1, data: { movies } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["mother-1"]);
  assert.equal(searchCalls.length > 0, true);
  for (const target of searchCalls) {
    // 单字关键词必须补通配符，否则上游固定返回 0 条。
    assert.match(target, /q=%E6%AF%8D\*/);
    // 每页 50 条（上游上限决定单库最多 ~950 条，20 条/页时只有 ~380 条）。
    assert.match(target, /limit=50/);
  }
});

test("searches a bare alphanumeric movie prefix incrementally", async () => {
  const searchCalls = [];
  const movies = Array.from({ length: 50 }, (_, index) => ({
    id: `rctd-${index}`,
    number: `RCTD-${String(index).padStart(3, "0")}`,
    title: `RCTD-${String(index).padStart(3, "0")}`,
    can_play: true,
  }));
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=rctd&Recursive=true&IncludeItemTypes=Movie&Limit=10",
    ),
    {},
    {},
    async (url) => {
      const target = new URL(String(url));
      if (target.hostname === "javdb.com") {
        return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (target.pathname.endsWith("/v2/search")) {
        searchCalls.push(target);
      }
      return new Response(
        JSON.stringify({ success: 1, data: { movies } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.Items.length, 10);
  assert.equal(payload.Items[0].Name.startsWith("RCTD-"), true);
  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].searchParams.get("q"), "rctd");
});

test("keeps public JavDB prefix pagination on the search route", async () => {
  const requests = [];
  const pageHtml = (page) => {
    const cards = Array.from({ length: 20 }, (_, index) => {
      const number = `RCTD-${page}${String(index).padStart(2, "0")}`;
      return `<a href="/v/${number}" class="box"><div class="cover"><span class="tag-can-play">Playable</span></div><div class="video-title"><strong>${number}</strong> Public result</div></a>`;
    }).join("");
    const next = page === 1
      ? '<a href="/search?page=2&amp;q=rctd">Next</a>'
      : "";
    return `<html><div class="movie-list">${cards}</div>${next}</html>`;
  };

  const response = await handleProxy(
    new Request(
      "https://clone.example/Items?SearchTerm=rctd&Recursive=true&IncludeItemTypes=Movie&StartIndex=20&Limit=10",
    ),
    { JAVDB_PUBLIC_SEARCH_ONLY: "true" },
    {},
    async (url) => {
      const target = new URL(String(url));
      assert.equal(target.pathname, "/search");
      assert.equal(target.searchParams.get("q"), "rctd");
      const page = Number(target.searchParams.get("page") || 1);
      requests.push({ page, path: target.pathname });
      if (page <= 2) {
        return new Response(pageHtml(page), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response('<html><div class="empty-message">No results</div></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.Items.length, 10);
  assert.equal(payload.Items[0].Name.startsWith("RCTD-2"), true);
  assert.equal(requests.some((request) => request.page === 2), true);
  assert.deepEqual(requests.map((request) => request.page).sort(), [1, 2]);

  const requestsAfterPageTwo = requests.length;
  const secondPage = await handleProxy(
    new Request(
      "https://clone.example/Items?SearchTerm=rctd&Recursive=true&IncludeItemTypes=Movie&StartIndex=30&Limit=10",
    ),
    { JAVDB_PUBLIC_SEARCH_ONLY: "true" },
    {},
    async (url) => {
      const target = new URL(String(url));
      requests.push({ page: Number(target.searchParams.get("page") || 1), path: target.pathname });
      return new Response('<html><div class="empty-message">Unexpected cache miss</div></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  );
  const secondPayload = await secondPage.json();
  assert.equal(secondPage.status, 200);
  assert.equal(secondPayload.Items.length, 10);
  assert.equal(secondPayload.Items[0].Name.startsWith("RCTD-21"), true);
  assert.equal(requests.length, requestsAfterPageTwo);
});

test("returns every playable movie for a global search without a ParentId", async () => {
  const filters = [];
  const movies = [
    {
      id: "cn-1",
      number: "CN-001",
      title: "母 中文字幕",
      can_play: true,
      has_cnsub: true,
    },
    {
      id: "raw-1",
      number: "RAW-001",
      title: "母 无字幕",
      can_play: true,
      has_cnsub: false,
    },
    {
      id: "off-1",
      number: "OFF-001",
      title: "母 不能播",
      can_play: false,
      has_cnsub: true,
    },
  ];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=20",
    ),
    {},
    {},
    async (url) => {
      const target = new URL(String(url));
      if (target.hostname === "javdb.com") {
        return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (target.hostname === "jdforrepam.com") {
        filters.push(target.searchParams.get("movie_filter_by"));
      }
      return new Response(
        JSON.stringify({ success: 1, data: { movies } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 全局搜索不再限制“中文字幕”，只按上游 can_play 过滤，单次查询、不跨库汇总。
  assert.deepEqual([...new Set(filters)], ["can_play"]);
  // 可播放的都返回（含没有中文字幕的），不能播放的仍然被过滤掉。
  assert.deepEqual(payload.Items.map((item) => item.Id).sort(), ["cn-1", "raw-1"]);
  // TotalRecordCount 要是过滤后的真实数量，客户端才会继续往下翻页。
  assert.equal(payload.TotalRecordCount, 2);
});

test("reuses one upstream scan across search pages", async () => {
  // 全量扫描类的列表每翻一页都重扫上游会明显变慢，并把 Worker 推到
  // Cloudflare 1102（CPU / 内存超限）。这里锁住“整轮扫描只做一次”的行为。
  let searchCalls = 0;
  const movies = Array.from({ length: 40 }, (_, index) => ({
    id: `page-${index}`,
    number: `PAGE-${String(index).padStart(3, "0")}`,
    title: `母 ${index}`,
    can_play: true,
    has_cnsub: true,
  }));
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.hostname === "javdb.com") {
      return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (target.pathname.includes("/v2/search")) {
      searchCalls += 1;
    }
    return new Response(
      JSON.stringify({ success: 1, data: { movies } }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const firstResponse = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=30&StartIndex=0",
    ),
    {},
    {},
    fetchImpl,
  );
  const first = await firstResponse.json();
  const callsAfterFirstPage = searchCalls;
  assert.equal(firstResponse.status, 200);
  assert.equal(callsAfterFirstPage > 0, true);
  assert.equal(first.Items.length, 30);
  assert.equal(first.TotalRecordCount, 40);

  const secondResponse = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=30&StartIndex=30",
    ),
    {},
    {},
    fetchImpl,
  );
  const second = await secondResponse.json();
  assert.equal(secondResponse.status, 200);
  // 第二页没有把上游重扫一遍：翻页只是从同一份扫描结果里切。
  assert.equal(searchCalls, callsAfterFirstPage);
  // 切片位置要对得上第一页的续页：两页拼起来正好是 40 条、且互不重叠。
  const firstIds = first.Items.map((item) => item.Id);
  const secondIds = second.Items.map((item) => item.Id);
  assert.equal(secondIds.length, 10);
  assert.equal(secondIds.some((id) => firstIds.includes(id)), false);
  assert.equal(new Set([...firstIds, ...secondIds]).size, 40);
  assert.equal(second.TotalRecordCount, 40);
});

test("prewarms cached list pages but not broad cold upstream scans", async () => {
  // 后台预热会挂住 Worker 实例（wrangler tail 实测 wallTime 8-30 秒），
  // 冷启动的全量扫描再叠一层预热最容易撞 Cloudflare 1102。
  // 这里锁住策略：只有命中缓存、很便宜的那次响应才登记后台预热。
  const movies = Array.from({ length: 40 }, (_, index) => ({
    id: `warm-${index}`,
    number: `WARM-${String(index).padStart(3, "0")}`,
    title: `母 ${index}`,
    can_play: true,
    has_cnsub: true,
  }));
  const fetchImpl = async (url) => {
    const target = new URL(String(url));
    if (target.hostname === "javdb.com") {
      return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    const text = target.toString();
    if (text.includes("/api/subtitle")) {
      return new Response(JSON.stringify({ code: 0, data: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (text.includes("/api/v/resolve")) {
      return new Response(JSON.stringify({ success: 1, data: { movie: {} } }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ success: 1, data: { movies } }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const coldTasks = [];
  const coldResponse = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=30&StartIndex=0",
    ),
    {},
    { waitUntil: (task) => coldTasks.push(task) },
    fetchImpl,
  );
  assert.equal(coldResponse.status, 200);
  // 冷启动要扫满上游，这次响应不该再登记任何后台预热。
  assert.equal(coldTasks.length, 0);

  const warmTasks = [];
  const warmResponse = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&Recursive=true&IncludeItemTypes=Movie&Limit=30&StartIndex=30",
    ),
    {},
    { waitUntil: (task) => warmTasks.push(task) },
    fetchImpl,
  );
  assert.equal(warmResponse.status, 200);
  // 第二页命中扫描窗口：便宜，允许（且只允许）预热 1 部。
  assert.equal(warmTasks.length, 1);
  await Promise.all(warmTasks.map((task) => Promise.resolve(task).catch(() => {})));
});

test("prewarms only the exact target after a cold exact-code search", async () => {
  const movies = [
    {
      id: "wrong-code",
      number: "RCTD-739",
      title: "Wrong fuzzy result",
      can_play: true,
      has_cnsub: true,
    },
    {
      id: "NQ7Mdg",
      number: "RCTD-740",
      title: "Exact result",
      can_play: true,
      has_cnsub: true,
    },
  ];
  const resolverCodes = [];
  const subtitleNames = [];
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/api/v/resolve")) {
      resolverCodes.push(new URL(target).searchParams.get("code") || "");
      return new Response(JSON.stringify({ variants: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("/api/subtitle")) {
      subtitleNames.push(new URL(target).searchParams.get("name") || "");
      return new Response(JSON.stringify({ code: 0, data: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (
      target.includes("javtiful.com") ||
      target.includes("getav.net") ||
      target.includes("r.jina.ai")
    ) {
      return new Response("<html><title>No matching video</title></html>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(
      JSON.stringify({ success: 1, data: { movies } }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const tasks = [];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=RCTD-740&Recursive=true&IncludeItemTypes=Movie&Limit=30&StartIndex=0",
    ),
    {},
    { waitUntil: (task) => tasks.push(task) },
    fetchImpl,
  );
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["NQ7Mdg"]);
  // 冷全量扫描的唯一预热例外：只登记精确同号的那一部。
  assert.equal(tasks.length, 1);

  await Promise.all(tasks.map((task) => Promise.resolve(task).catch(() => {})));
  assert.ok(resolverCodes.includes("RCTD-740"));
  assert.equal(resolverCodes.includes("RCTD-739"), false);
  assert.ok(subtitleNames.includes("RCTD-740"));
  assert.equal(subtitleNames.includes("RCTD-739"), false);
});

test("keeps a ParentId search inside that single library", async () => {
  const filters = [];
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D&ParentId=bbjavdb-chinese-playable&Recursive=true&IncludeItemTypes=Movie&Limit=20",
    ),
    {},
    {},
    async (url) => {
      const target = new URL(String(url));
      if (target.hostname === "jdforrepam.com") {
        filters.push(target.searchParams.get("movie_filter_by"));
      }
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movies: [
              {
                id: "cn-1",
                number: "CN-001",
                title: "母 中文字幕",
                can_play: true,
                has_cnsub: true,
              },
            ],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual([...new Set(filters)], ["subtitle"]);
  assert.deepEqual(payload.Items.map((item) => item.Id), ["cn-1"]);
});

test("resolves a movie number through exact search and exposes all playback sources", async () => {
  const mediaUrls = [2160, 1080, 720, 480].map((quality) =>
    `https://fast-stream.jav.si/rctd-740/source-${quality}.mp4`
  );
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/RCTD-740"),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/RCTD-740")) {
        return new Response(
          JSON.stringify({ success: 0, message: "movie id not found" }),
          { status: 502, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/v2/search?")) {
        assert.match(target, /q=RCTD-740/);
        assert.match(target, /movie_filter_by=can_play/);
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movies: [
                {
                  id: "NQ7Mdg",
                  number: "RCTD-740",
                  title: "RCTD-740 Exact result",
                  can_play: true,
                  has_cnsub: true,
                },
                {
                  id: "wrong-code",
                  number: "RCTD-340",
                  title: "Wrong fuzzy result",
                  can_play: true,
                  has_cnsub: true,
                },
              ],
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/v4/movies/NQ7Mdg")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: {
                id: "NQ7Mdg",
                number: "RCTD-740",
                title: "RCTD-740 Exact result",
                can_play: true,
                has_cnsub: true,
                media_source_count: 4,
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (/\/api\/(?:v\/)?resolve\?code=RCTD-740/.test(target)) {
        return new Response(
          JSON.stringify({
            variants: mediaUrls.map((sourceUrl, index) => ({
              variant: `source-${index + 1}`,
              label: `线路 ${index + 1}`,
              sourceUrl,
              sourceType: "video/mp4",
              quality: [2160, 1080, 720, 480][index],
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (mediaUrls.includes(target)) {
        return new Response(Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }
      if (target.includes("/api/subtitle?name=RCTD-740")) {
        return new Response(
          JSON.stringify({ code: 0, data: [] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected request: ${target}`);
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.Id, "NQ7Mdg");
  assert.equal(payload.Name, "RCTD-740 Exact result");
  assert.equal(payload.MediaSourceCount, 4);
  assert.equal(payload.MediaSources.length, 4);
  assert.equal(
    calls.some((target) => target.includes("/v4/movies/RCTD-740")),
    true,
  );
  assert.equal(
    calls.some((target) => target.includes("/v4/movies/NQ7Mdg")),
    true,
  );
});

test("returns a retryable detail response while cold resolution continues", async () => {
  const db = createPlaybackD1();
  const fixture = createGatedMultiSourceResolve();
  const env = {
    PLAYBACK_DB: db,
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 40,
  };

  const first = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fixture.fetchImpl,
  );
  const firstPayload = await first.json();
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-type"), /^application\/json/);
  assert.equal(first.headers.get("retry-after"), null);
  assert.equal(first.headers.get("x-emby-retryable"), null);
  assert.equal(firstPayload.Id, "42");
  assert.equal(firstPayload.PlayAccess, "Full");
  // 解析未完成时下发一条“按需线路”占位：客户端只在 MediaSources 非空时
  // 才显示播放按钮（空列表会被整个藏掉），这条占位源播放时由取流接口
  // 现场解析真实地址，不会播到假地址。
  assert.equal(firstPayload.MediaSourceCount, 1);
  assert.equal(firstPayload.MediaSources.length, 1);
  assert.equal(firstPayload.MediaSources[0].Name, "暂无可用线路");
  // 占位线路的 Path 必须指向本服务的取流接口且不带 source 参数，
  // 否则客户端会去播一个伪造的上游地址。
  assert.match(firstPayload.MediaSources[0].Path, /\/Videos\/42\/stream\.mp4\?/);
  assert.equal(
    new URL(firstPayload.MediaSources[0].Path).searchParams.has("source"),
    false,
  );
  assert.equal(typeof firstPayload.UserData, "object");
  assert.equal(
    firstPayload.Etag,
    expectedItemEtag(firstPayload, { pendingSources: true }),
  );
  assert.equal(
    [...db.rows.keys()].some((key) => key.startsWith("video-persist-v1\u0000")),
    false,
  );

  await fixture.resolverStarted;
  fixture.releaseResolver();
  const second = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {
      ...env,
      ITEM_DETAIL_RESOLVE_BUDGET_MS: 2000,
    },
    {},
    fixture.fetchImpl,
  );
  const secondPayload = await second.json();
  assert.equal(second.status, 200);
  assert.equal(secondPayload.MediaSourceCount, 4);
  assert.equal(secondPayload.MediaSources.length, 4);
  assert.equal(
    new Set(secondPayload.MediaSources.map((source) => source.Name)).size,
    secondPayload.MediaSources.length,
  );
  assert.equal(
    secondPayload.Etag,
    expectedItemEtag(secondPayload, { refreshSources: true }),
  );
  assert.equal(
    [...db.rows.keys()].some((key) =>
      /sources-v\d+\|(?:shared|worker|pages)\|RCTD-740/.test(key)
    ),
    true,
  );
});

test("returns resource details first while cold media resolution stays in background", async () => {
  const db = createPlaybackD1();
  const fixture = createGatedMultiSourceResolve();
  const env = {
    PLAYBACK_DB: db,
    // 生产配置把详情首屏压到 2 秒：上映时间/简介/演员/标签必须先渲染，
    // 播放源解析不阻塞这一屏。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 120,
  };

  const startedAt = Date.now();
  const first = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fixture.fetchImpl,
  );
  const firstPayload = await first.json();
  const elapsed = Date.now() - startedAt;

  assert.equal(first.status, 200);
  await fixture.resolverStarted;
  assert.ok(elapsed < 2500, `detail took ${elapsed}ms`);
  assert.equal(firstPayload.ProductionYear, undefined);
  assert.equal(firstPayload.PremiereDate, undefined);
  assert.equal(firstPayload.Name, "RCTD-740 Gated result");
  assert.equal(firstPayload.PlayAccess, "Full");
  assert.ok(firstPayload.MediaSourceCount >= 1);

  // 详情请求返回后解析任务继续留在后台。下一次点播放（PlaybackInfo）时
  // 释放解析器，随后应拿到完整多线路，而不是只继承占位源。
  fixture.releaseResolver();
  const playback = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fixture.fetchImpl,
  );
  const playbackPayload = await playback.json();
  assert.equal(playback.status, 200);
  assert.equal(playbackPayload.MediaSources.length, fixture.mediaUrls.length);
  assert.deepEqual(
    playbackPayload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...fixture.mediaUrls].sort(),
  );
});

test("starts detail source resolution before a slow playback-state read completes", async () => {
  const db = createPlaybackD1({
    firstDelayMs: 220,
    firstDelayKey: "playback-state-v1",
  });
  db.rows.set(
    "playback\u0000playback-state-v1",
    JSON.stringify({
      "42": {
        itemId: "42",
        positionTicks: 321_000_000,
        played: false,
      },
    }),
  );
  const fixture = createGatedMultiSourceResolve();
  const responsePromise = handleProxy(
    new Request("https://clone.example/Items/42"),
    {
      PLAYBACK_DB: db,
      ITEM_DETAIL_RESOLVE_BUDGET_MS: 1000,
    },
    {},
    fixture.fetchImpl,
  );

  const startedBeforeSlowRead = await Promise.race([
    fixture.resolverStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 120)),
  ]);
  assert.equal(
    startedBeforeSlowRead,
    true,
    "source resolver must start without waiting for the playback-state D1 read",
  );

  fixture.releaseResolver();
  const response = await responsePromise;
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSourceCount, fixture.mediaUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...fixture.mediaUrls].sort(),
  );
  assert.equal(payload.UserData.PlaybackPositionTicks, 321_000_000);
});

test("keeps unverified multi-source HLS lines when validation budget expires", async () => {
  const hlsUrls = [2160, 1080, 720, 480].map((quality) =>
    `https://fast-stream.jav.si/12345/line-${quality}/index.m3u8`
  );
  let abortedProbes = 0;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "12345",
              title: "12345 Slow HLS",
              duration: 120,
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=12345")) {
      return new Response(
        JSON.stringify({
          variants: hlsUrls.map((sourceUrl, index) => ({
            variant: `line-${index + 1}`,
            label: `线路 ${index + 1}`,
            sourceUrl,
            sourceType: "application/vnd.apple.mpegurl",
            quality: [2160, 1080, 720, 480][index],
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (hlsUrls.includes(target)) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 300);
        init.signal?.addEventListener("abort", () => {
          abortedProbes += 1;
          clearTimeout(timer);
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
      return new Response("#EXTM3U\n", {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (target.includes("/api/subtitle?name=12345")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    // 纯数字番号现在也会查自建补源（Javtiful / GetAV）：这里按“查不到”处理，
    // 既不影响本用例的线路断言，也不让测试真的打到上游。
    if (
      target.includes("javtiful.com") ||
      target.includes("r.jina.ai") ||
      target.includes("getav.net")
    ) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    throw new Error(`Unexpected request: ${target}`);
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {
      PLAYBACK_INFO_RESOLVE_BUDGET_MS: 2000,
      REMOTE_HLS_VALIDATION_BUDGET_MS: 30,
    },
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 4);
  assert.equal(
    new Set(payload.MediaSources.map((source) => source.Name)).size,
    payload.MediaSources.length,
  );
  for (const source of payload.MediaSources) {
    assert.ok(source.Size > 0);
    assert.ok(source.Bitrate > 0);
  }
  assert.ok(abortedProbes <= 2);
});

test("keeps an oversized inline HLS line without scanning the whole manifest", async () => {
  const segmentUrl = "https://cdn.oversize.example/hls/seg";
  const lines = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:6",
    "#EXT-X-VERSION:3",
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  // 约 1.2MB / 两万行：远超 64KB 扫描上限。旧实现会把整份清单 split
  // 展开并逐条探测，命中 Cloudflare 1102；新实现只看前缀并 fail-open。
  for (let index = 0; index < 20_000; index += 1) {
    lines.push("#EXTINF:6.000,");
    lines.push(`${segmentUrl}-${index}.ts`);
  }
  lines.push("#EXT-X-ENDLIST");
  const inlineSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(lines.join("\n"))}`;
  let segmentProbes = 0;
  const fontBytes = Uint8Array.from([
    0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00,
  ]);

  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/77")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 77, number: "OVERSIZE", title: "OVERSIZE" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=OVERSIZE")) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "original",
            label: "原版",
            sourceUrl: inlineSource,
            sourceType: "application/vnd.apple.mpegurl",
            quality: 1080,
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.startsWith(segmentUrl)) {
      segmentProbes += 1;
      return new Response(fontBytes, {
        status: 206,
        headers: { "content-type": "font/woff2" },
      });
    }
    if (target.includes("/api/subtitle")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${target}`);
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/77/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    fetchImpl,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.ok(payload.MediaSources[0].Size > 0);
  // 前缀里的分片探测量必须受预算限制，绝不能与 2 万条分片成正比。
  assert.ok(segmentProbes <= 4);
});

test("returns a placeholder playback session while PlaybackInfo resolution continues", async () => {
  const db = createPlaybackD1();
  const fixture = createGatedMultiSourceResolve();
  const env = {
    PLAYBACK_DB: db,
    PLAYBACK_INFO_RESOLVE_BUDGET_MS: 40,
  };

  const first = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    env,
    {},
    fixture.fetchImpl,
  );
  const firstPayload = await first.json();
  // 详情页已经给了“按需线路”占位，PlaybackInfo 继续回 503 会让用户在
  // 有点击按钮的情况下看到 “Connection timeout, try again later”。
  // 所以这里返回同一条占位线路 + 一个真实 PlaySessionId。
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("retry-after"), null);
  assert.equal(first.headers.get("x-emby-retryable"), null);
  assert.ok(firstPayload.PlaySessionId);
  assert.equal(firstPayload.MediaSources.length, 1);
  assert.equal(firstPayload.MediaSources[0].Name, "暂无可用线路");

  const deleted = await callLocalEmby(
    embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"),
    env,
  );
  assert.equal(deleted.status, 200);
  const tombstoneRow = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind("tombstone", "playback-state-v1:removed-v2")
    .first();
  const tombstone = JSON.parse(tombstoneRow.value);
  // 移除记录时会记下当前正在使用的播放会话（这里是刚下发的占位会话），
  // 之后同一会话的残留进度上报会被墓碑挡掉。
  assert.equal(tombstone["42"].playSessionId, firstPayload.PlaySessionId);

  await fixture.resolverStarted;
  fixture.releaseResolver();
  const second = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    {
      ...env,
      PLAYBACK_INFO_RESOLVE_BUDGET_MS: 2000,
    },
    {},
    fixture.fetchImpl,
  );
  const secondPayload = await second.json();
  assert.equal(second.status, 200);
  assert.ok(secondPayload.PlaySessionId);
  assert.equal(secondPayload.MediaSources.length, 4);
});

test("reuses a complete PlaybackInfo source snapshot without another upstream probe", async () => {
  const db = createPlaybackD1();
  const fixture = createGatedMultiSourceResolve();
  let upstreamFetches = 0;
  const trackedFetch = (url, init) => {
    upstreamFetches += 1;
    return fixture.fetchImpl(url, init);
  };
  const env = {
    PLAYBACK_DB: db,
    PLAYBACK_INFO_RESOLVE_BUDGET_MS: 40,
  };

  const warming = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    env,
    {},
    trackedFetch,
  );
  assert.equal(warming.status, 200);
  assert.equal((await warming.json()).MediaSources.length, 1);

  await fixture.resolverStarted;
  fixture.releaseResolver();
  const resolved = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    { ...env, PLAYBACK_INFO_RESOLVE_BUDGET_MS: 2000 },
    {},
    trackedFetch,
  );
  const resolvedPayload = await resolved.json();
  assert.equal(resolved.status, 200);
  assert.equal(resolvedPayload.MediaSources.length, 4);
  assert.ok(upstreamFetches > 0);

  const sourceSnapshot = (payload) => payload.MediaSources.map((source) => ({
    MediaSourceId: source.MediaSourceId,
    Name: source.Name,
    Container: source.Container,
    DirectStreamUrl: source.DirectStreamUrl,
  }));
  const fetchCountAfterResolve = upstreamFetches;
  const cached = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    env,
    {},
    async (url) => {
      throw new Error(`trusted cache must not probe upstream again: ${url}`);
    },
  );
  const cachedPayload = await cached.json();

  assert.equal(cached.status, 200);
  assert.equal(upstreamFetches, fetchCountAfterResolve);
  assert.deepEqual(sourceSnapshot(cachedPayload), sourceSnapshot(resolvedPayload));
  assert.equal(
    cachedPayload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
});

test("keeps a playable on-demand placeholder instead of PlayAccess=None when resolution completes empty", async () => {
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "RCTD-740",
              title: "RCTD-740 Missing",
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=RCTD-740")) {
      return new Response(
        JSON.stringify({ variants: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (
      target.includes("javtiful.com") ||
      target.includes("r.jina.ai") ||
      target.includes("getav.net")
    ) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (/\/api\/subtitle\?name=RCTD-740/.test(target)) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected empty-source request: ${target}`);
  };
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 500,
    PLAYBACK_INFO_RESOLVE_BUDGET_MS: 500,
    RESOLVER_MERGE_BUDGET_MS: 10,
    SELF_HOSTED_MERGE_BUDGET_MS: 10,
  };

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fetchImpl,
  );
  const detailPayload = await detail.json();
  assert.equal(detail.status, 200);
  // 关键：上游“解析完成但没有可用线路”时，绝不能回 PlayAccess=None + 空源。
  // 那会被 Emby 客户端判为条目不可用，从而清掉本地播放记录/进度条/播放按钮。
  // 必须给一条按需占位线路（Path 指向本服务取流接口，播放时现场解析）。
  assert.equal(detailPayload.PlayAccess, "Full");
  assert.equal(detailPayload.MediaSources.length, 1);
  assert.equal(detailPayload.MediaSources[0].Name, "暂无可用线路");
  assert.doesNotMatch(JSON.stringify(detailPayload), /自动线路/);
  assert.equal(detailPayload.MediaSourceCount, 1);
  assert.equal(
    detailPayload.Etag,
    expectedItemEtag(detailPayload, { pendingSources: true }),
  );

  const playback = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", { method: "POST" }),
    env,
    {},
    fetchImpl,
  );
  const playbackPayload = await playback.json();
  assert.equal(playback.status, 200);
  // 必须创建播放会话并下发同一条占位线路，否则用户看到播放按钮却怎么也播不了。
  assert.ok(playbackPayload.PlaySessionId);
  assert.equal(playbackPayload.MediaSources.length, 1);
  assert.equal(playbackPayload.MediaSources[0].Name, "暂无可用线路");
});

test("strips parsing-state text from every media source response boundary", async () => {
  const sourceUrls = [
    "https://fast-stream.jav.si/12345/original.mp4",
    "https://fast-stream.jav.si/12345/backup.mp4",
  ];
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "12345",
              title: "Source label sanitization",
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (
      target.includes("/api/v/resolve?code=12345") ||
      target.includes("/api/resolve?code=12345")
    ) {
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              label: "暂无可用线路（解析中）",
              sourceUrl: sourceUrls[0],
              sourceType: "video/mp4",
              quality: 1080,
            },
            {
              variant: "backup",
              label: "线路 2（解析中）",
              sourceUrl: sourceUrls[1],
              sourceType: "video/mp4",
              quality: 720,
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (sourceUrls.includes(target)) {
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    // 纯数字番号现在也会查自建补源（Javtiful / GetAV）：这里按“查不到”处理。
    if (
      target.includes("javtiful.com") ||
      target.includes("r.jina.ai") ||
      target.includes("getav.net")
    ) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    assert.match(target, /\/api\/subtitle\?name=12345/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 1000,
    PLAYBACK_INFO_RESOLVE_BUDGET_MS: 1000,
    RESOLVER_MERGE_BUDGET_MS: 20,
  };

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fetchImpl,
  );
  const detailPayload = await detail.json();
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detailPayload.MediaSources.map((source) => source.Name),
    ["暂无可用线路", "线路 2"],
  );
  assert.doesNotMatch(JSON.stringify(detailPayload), /解析中/);

  resetEmbyCachesForTests();
  const playback = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fetchImpl,
  );
  const playbackPayload = await playback.json();
  assert.equal(playback.status, 200);
  assert.deepEqual(
    playbackPayload.MediaSources.map((source) => source.Name),
    ["暂无可用线路", "线路 2"],
  );
  assert.doesNotMatch(JSON.stringify(playbackPayload), /解析中/);
});

test("buckets the pending detail ETag so clients refresh within 20 seconds", async () => {
  const fixture = createGatedMultiSourceResolve();
  const env = { ITEM_DETAIL_RESOLVE_BUDGET_MS: 40 };
  const realNow = Date.now;
  const base = realNow.call(Date);
  try {
    Date.now = () => base;
    const first = await handleProxy(
      new Request("https://clone.example/Items/42"),
      env,
      {},
      fixture.fetchImpl,
    );
    const firstPayload = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstPayload.MediaSources.length, 1);
    assert.equal(firstPayload.MediaSources[0].Name, "暂无可用线路");

    // 同一个 20 秒桶内 ETag 稳定，但“解析中”绝不回 304：客户端把整份 DTO
    // 存在本地库里，304 会让它继续用没有播放按钮的旧副本。
    const sameBucket = await handleProxy(
      new Request("https://clone.example/Items/42", {
        headers: { "if-none-match": firstPayload.Etag },
      }),
      env,
      {},
      fixture.fetchImpl,
    );
    assert.equal(sameBucket.status, 200);
    assert.equal((await sameBucket.json()).Etag, firstPayload.Etag);

    // 跨过 20 秒桶后 ETag 必须变化，客户端重新进详情页才会刷新。
    Date.now = () => base + 20 * 1000;
    const later = await handleProxy(
      new Request("https://clone.example/Items/42", {
        headers: { "if-none-match": firstPayload.Etag },
      }),
      env,
      {},
      fixture.fetchImpl,
    );
    assert.equal(later.status, 200);
    assert.notEqual((await later.json()).Etag, firstPayload.Etag);
  } finally {
    Date.now = realNow;
    fixture.releaseResolver();
  }
});

test("keeps Worker and Pages playback records separate on one shared D1", async () => {
  const db = createPlaybackD1();
  const workerEnv = { PLAYBACK_DB: db, PLAYBACK_DEPLOY_TAG: "worker" };
  const pagesEnv = { PLAYBACK_DB: db, PLAYBACK_DEPLOY_TAG: "pages" };

  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-worker",
    PositionTicks: 60_000_000,
  }), workerEnv);

  const workerRead = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData"),
    workerEnv,
  );
  assert.equal((await workerRead.json()).PlaybackPositionTicks, 60_000_000);
  assert.equal(
    db.rows.has("playback\u0000playback-state-v1:worker"),
    true,
  );

  // Pages 绑定同一个 D1，但分桶带自己的部署标记，读不到 Worker 的记录。
  resetEmbyCachesForTests();
  const pagesRead = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData"),
    pagesEnv,
  );
  assert.equal((await pagesRead.json()).PlaybackPositionTicks, 0);
  // 只读取不会凭空建分桶，更不能把 Worker 的记录搬到 Pages 名下。
  assert.equal(
    db.rows.has("playback\u0000playback-state-v1:worker"),
    true,
  );

  // 反过来也一样：Pages 写入的记录不会出现在 Worker 上。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "77",
    PlaySessionId: "session-pages",
    PositionTicks: 30_000_000,
  }), pagesEnv);
  resetEmbyCachesForTests();
  const workerAfter = await callLocalEmby(
    new Request("https://clone.example/emby/Items/77/UserData"),
    workerEnv,
  );
  assert.equal((await workerAfter.json()).PlaybackPositionTicks, 0);
});

test("adopts the legacy shared bucket once so deletions stay deleted", async () => {
  const db = createPlaybackD1();
  // 旧版本没有部署标记，Worker 与 Pages 共用这个分桶。
  db.rows.set(
    "playback\u0000playback-state-v1",
    JSON.stringify({
      "42": {
        itemId: "42",
        positionTicks: 120_000_000,
        played: false,
        playCount: 0,
        lastPlayedDate: "",
      },
    }),
  );
  const env = { PLAYBACK_DB: db, PLAYBACK_DEPLOY_TAG: "worker" };

  // 升级后第一次读取：把旧分桶整份收养过来，用户不会看到记录凭空消失。
  const adopted = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData"),
    env,
  );
  assert.equal((await adopted.json()).PlaybackPositionTicks, 120_000_000);

  await callLocalEmby(
    embyJsonRequest("/Users/bbjavdb-user/PlayedItems/42/Delete"),
    env,
  );
  const afterDelete = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData"),
    env,
  );
  assert.equal((await afterDelete.json()).PlaybackPositionTicks, 0);

  // 换一个全新实例（内存全空）：收养标记已经落在 D1 里，旧分桶不能再被
  // 重新收养，否则用户刚删掉的记录又会被历史数据灌回来。
  resetEmbyCachesForTests();
  const fresh = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData"),
    env,
  );
  assert.equal((await fresh.json()).PlaybackPositionTicks, 0);
});

test("moves a legacy session stateKey into the tagged bucket without losing records", async () => {
  const db = createPlaybackD1();
  const env = { PLAYBACK_DB: db, PLAYBACK_DEPLOY_TAG: "worker" };
  const username = "legacy-session-user";
  const usernameHash = createHash("md5").update(username).digest("hex");
  const legacyKey = `playback-state-v1:u:${usernameHash}`;
  const token = "legacy-session-token";
  const tokenHash = createHash("md5").update(token).digest("hex");

  // 升级前的 SESSION 记录直接把无标记 key 存进了 stateKey。
  db.rows.set(
    `session-user\u0000session-user:v1:${tokenHash}`,
    JSON.stringify({ at: Date.now(), username, trusted: true, stateKey: legacyKey }),
  );
  db.rows.set(
    `playback\u0000${legacyKey}`,
    JSON.stringify({
      "42": {
        itemId: "42",
        positionTicks: 900_000_000,
        played: false,
        lastPlayedDate: "2026-10-05T10:00:00.000Z",
      },
    }),
  );

  const readBack = await callLocalEmby(
    new Request("https://clone.example/emby/Items/42/UserData", {
      headers: { "X-MediaBrowser-Token": token },
    }),
    env,
  );
  assert.equal(readBack.status, 200);
  // 记录不能因为换了分桶 key 就消失。
  assert.equal((await readBack.json()).PlaybackPositionTicks, 900_000_000);
  // 之后读写都落在带部署标记的分桶上。
  assert.equal(
    db.rows.has(`playback\u0000playback-state-v1:worker:u:${usernameHash}`),
    true,
  );
});

test("forwards Emby access tokens to JavDB catalog requests", async () => {
  resetEmbyCachesForTests();
  let authorization;
  const response = await handleProxy(
    new Request(
      "https://clone.example/Users/bbjavdb-user/Items?ParentId=bbjavdb-root&Limit=1",
      { headers: { "X-MediaBrowser-Token": "javdb-token" } },
    ),
    {},
    {},
    async (_url, init) => {
      authorization = init.headers.get("authorization");
      if (init.headers.has("jdsignature")) {
        return new Response(
          JSON.stringify({ success: 1, data: { movies: [] } }),
        );
      }
      return new Response(
        JSON.stringify({ success: 1, data: { movies: [] } }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  assert.equal(response.status, 200);
  assert.equal(authorization, "javdb-token");
});

test("uses a shared JavDB token for guest catalog requests when configured", async () => {
  resetEmbyCachesForTests();
  let authorization;
  let sessionCalls = 0;
  const response = await handleProxy(
    new Request("https://clone.example/Items?SearchTerm=TEST&Limit=1"),
    {
      JAVDB_SHARED_USERNAME: "shared-user",
      JAVDB_SHARED_PASSWORD: "shared-password",
    },
    {},
    async (url, init) => {
      if (new URL(String(url)).hostname === "javdb.com") {
        return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/v1/sessions")) {
        if (!init.headers.has("jdsignature")) {
          return new Response(JSON.stringify({ success: 0 }), { status: 401 });
        }
        sessionCalls += 1;
        return new Response(
          JSON.stringify({ success: 1, data: { token: "shared-jwt" } }),
        );
      }
      if (url.includes("jdforrepam.com/api/")) {
        authorization = init.headers.get("authorization");
      }
      return new Response(JSON.stringify({ success: 1, data: { movies: [] } }));
    },
  );

  assert.equal(response.status, 200);
  assert.equal(authorization, "shared-jwt");
  assert.equal(sessionCalls, 1);
});

test("keeps guest catalog requests anonymous when no shared account is configured", async () => {
  resetEmbyCachesForTests();
  let authorization;
  const response = await handleProxy(
    new Request("https://clone.example/Items?SearchTerm=TEST&Limit=1"),
    {},
    {},
    async (url, init) => {
      if (new URL(String(url)).hostname === "javdb.com") {
        return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      authorization = init.headers.get("authorization");
      return new Response(JSON.stringify({ success: 1, data: { movies: [] } }));
    },
  );

  assert.equal(response.status, 200);
  assert.equal(authorization, null);
});

test("does not use Javtiful to fill catalog or search results", async () => {
  let javtifulCalls = 0;
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.startsWith("https://javtiful.com/")) javtifulCalls += 1;
    if (target.startsWith("https://javdb.com/")) {
      return new Response('<html><body><div class="empty-message">No results</div></body></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(
      JSON.stringify({ action: "UpgradeRequired", message: "UpgradeRequired" }),
      { headers: { "content-type": "application/json" } },
    );
  };

  for (const requestUrl of [
    "https://clone.example/Items?ParentId=bbjavdb-censored&Limit=1",
    "https://clone.example/Items?SearchTerm=TEST-001&Limit=10",
  ]) {
    resetEmbyCachesForTests();
    const response = await handleProxy(
      new Request(requestUrl),
      {
        // Ignore any stale Cloudflare variable from deployments made before removal.
        JAVTIFUL_CATALOG_FALLBACK: "true",
        JAVDB_API_ORIGIN: "https://upgrade-test.example/api",
      },
      {},
      fetchImpl,
    );
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.Items, []);
  }
  assert.equal(javtifulCalls, 0);
});

test("does not request Javtiful for unsupported catalog categories", async () => {
  resetEmbyCachesForTests();
  let javtifulCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith("https://upgrade-categories.example/api/")) {
      return new Response(
        JSON.stringify({ action: "UpgradeRequired", message: "UpgradeRequired" }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (String(url).startsWith("https://javtiful.com/")) javtifulCalls += 1;
    return new Response("unexpected", { status: 404 });
  };
  for (const parentId of ["bbjavdb-chinese-playable", "bbjavdb-western"]) {
    const response = await handleProxy(
      new Request(`https://clone.example/Items?ParentId=${parentId}&Limit=1`),
      {
        JAVDB_API_ORIGIN: "https://upgrade-categories.example/api",
      },
      {},
      fetchImpl,
    );
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.Items.length, 0);
  }
  assert.equal(javtifulCalls, 0);
});

test("maps the playable media library to the playable JavDB filter", async () => {
  const response = await handleProxy(
    new Request(
      "https://clone.example/Items?ParentId=bbjavdb-playable&Limit=10",
    ),
    {},
    {},
    async (url) => {
      assert.match(url, /filter_by=can_play/);
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movies: [{
              id: 44,
              number: "TEST-003",
              title: "Playable without subtitles",
              can_play: true,
              has_cnsub: false,
              tags: [{ name: "Drama" }],
            }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(payload.Items.length, 1);
  assert.equal(payload.Items[0].ParentId, "bbjavdb-chinese-playable");
  assert.deepEqual(payload.Items[0].Genres, ["Drama"]);
});

test("supports an Emby-prefixed server probe", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json()).ProductName, "Emby Compatible Server");
});

test("maps the user-scoped latest route into an Emby item array", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/Users/bbjavdb-user/Items/Latest?Limit=1"),
    {},
    {},
    async (url) => {
      assert.match(url, /jdforrepam\.com\/api\/v1\/movies\/latest/);
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movies: [{
              id: 42,
              number: "TEST-001",
              title: "Latest Movie",
              can_play: true,
              has_cnsub: true,
            }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(Array.isArray(payload), true);
  assert.equal(payload[0].Name, "TEST-001 Latest Movie");
  assert.equal(payload[0].ParentId, "bbjavdb-chinese-playable");
  assert.equal("Path" in payload[0], false);
});

test("returns JSON placeholders for optional Emby home sections", async () => {
  const paths = [
    "/emby/Users/bbjavdb-user/Items/Resume",
    "/emby/Shows/NextUp",
    "/emby/Shows/Upcoming",
    "/emby/Genres",
    "/emby/Studios",
    "/emby/Persons",
  ];

  for (const path of paths) {
    const response = await handleProxy(
      new Request(`https://clone.example${path}`),
      {},
      {},
      () => {
        throw new Error("fetch must not be called");
      },
    );
    const payload = await response.json();
    assert.equal(response.status, 200, path);
    assert.deepEqual(payload.Items, [], path);
  }
});

test("serves Emby display preferences that enable latest media", async () => {
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/DisplayPreferences/usersettings?UserId=bbjavdb-user&Client=Forward",
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.UserId, "bbjavdb-user");
  assert.equal(payload.Client, "Forward");
  assert.equal(payload.Configuration.homesection0, "latestmedia");
});

test("supports common Emby client bootstrap and session endpoints", async () => {
  const me = await handleProxy(
    new Request("https://clone.example/emby/Users/Me"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  const endpoint = await handleProxy(
    new Request("https://clone.example/emby/System/Endpoint"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  const capabilities = await handleProxy(
    new Request("https://clone.example/emby/Sessions/Capabilities/Full", {
      method: "POST",
    }),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(me.status, 200);
  assert.equal((await me.json()).Id, "bbjavdb-user");
  assert.deepEqual(await endpoint.json(), { IsLocal: false, IsInNetwork: false });
  assert.equal(capabilities.status, 204);
});

test("advertises a non-empty virtual movie library", async () => {
  const views = await handleProxy(
    new Request("https://clone.example/emby/Users/bbjavdb-user/Views"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  const counts = await handleProxy(
    new Request("https://clone.example/emby/Items/Counts"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const viewsPayload = await views.json();
  const countsPayload = await counts.json();
  assert.equal(viewsPayload.Items[0].ChildCount, 1000);
  assert.equal(viewsPayload.TotalRecordCount, 4);
  assert.equal(viewsPayload.StartIndex, 0);
  assert.deepEqual(
    viewsPayload.Items.map((item) => [item.Id, item.Name]),
    [
      ["bbjavdb-chinese-playable", "中文字幕"],
      ["bbjavdb-censored", "有码"],
      ["bbjavdb-uncensored", "无码"],
      ["bbjavdb-western", "FC2"],
    ],
  );
  assert.equal(countsPayload.MovieCount, 1000);
  assert.equal(countsPayload.ItemCount, 1000);
});

test("uses the FC2 upstream type for the FC2 library", async () => {
  let upstreamUrl = "";
  const response = await handleProxy(
    new Request("https://clone.example/Items?ParentId=bbjavdb-western&Limit=1"),
    {},
    {},
    async (url) => {
      upstreamUrl = String(url);
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movies: [{
              id: "FC2-4989990",
              number: "FC2-4989990",
              title: "FC2 test movie",
              can_play: true,
            }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const target = new URL(upstreamUrl);
  assert.equal(response.status, 200);
  assert.equal(target.searchParams.get("type"), "3");
  assert.equal(target.searchParams.get("filter_by"), "can_play");
  assert.equal(payload.Items[0].ParentId, "bbjavdb-western");
  assert.match(payload.Items[0].Name, /FC2-4989990/);
});

test("returns Emby-compatible media folder and virtual folder queries", async () => {
  const mediaFolders = await handleProxy(
    new Request("https://clone.example/emby/Library/MediaFolders"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  const virtualFolders = await handleProxy(
    new Request("https://clone.example/emby/Library/VirtualFolders/Query"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const mediaPayload = await mediaFolders.json();
  const virtualPayload = await virtualFolders.json();
  assert.equal(mediaPayload.TotalRecordCount, 4);
  assert.equal(mediaPayload.Items[0].Id, "bbjavdb-chinese-playable");
  assert.equal(mediaPayload.Items[0].Type, "CollectionFolder");
  assert.equal(virtualPayload.TotalRecordCount, 4);
  assert.equal(virtualPayload.Items[0].ItemId, "bbjavdb-chinese-playable");
  assert.equal(virtualPayload.Items[0].CollectionType, "movies");
});

test("serves the user root item and user-scoped suggestions", async () => {
  const root = await handleProxy(
    new Request("https://clone.example/emby/Users/bbjavdb-user/Items/Root"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  const suggestions = await handleProxy(
    new Request("https://clone.example/emby/Users/bbjavdb-user/Suggestions"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  const rootPayload = await root.json();
  assert.equal(rootPayload.Id, "bbjavdb-root");
  assert.equal(rootPayload.Type, "Folder");
  assert.equal(rootPayload.ChildCount, 4);
  assert.deepEqual(await suggestions.json(), {
    Items: [],
    TotalRecordCount: 0,
    StartIndex: 0,
  });
});

test("returns JSON errors for unknown Emby routes instead of proxying HTML", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/emby/Unknown/Endpoint"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.match((await response.json()).Message, /^Emby endpoint not found/);
});

test("authenticates Emby users against JavDB and returns an access token", async () => {
  let receivedBody;
  const env = { EMBY_REAL_JAVDB_LOGIN: "true" };
  const response = await handleProxy(
    new Request("https://clone.example/Users/AuthenticateByName", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Username: "demo", Pw: "secret" }),
    }),
    env,
    {},
    async (url, init) => {
      assert.match(url, /jdforrepam\.com\/api\/v1\/sessions/);
      receivedBody = await new Response(init.body).formData();
      return new Response(
        JSON.stringify({
          success: 1,
          data: { token: "javdb-token", user: { username: "demo" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.notEqual(payload.AccessToken, "");
  assert.equal(payload.User.Name, "demo");
  assert.equal(receivedBody.get("username"), "demo");
  assert.equal(receivedBody.get("password"), "secret");
});

test("maps full-video resolution into Emby playback info", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "Test Movie" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{ variant: "original", sourceUrl: "https://jdforrepam.com/video/test.mp4", sourceType: "video/mp4" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.match(url, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({
          code: 0,
          data: [{
            cid: "subtitle-1",
            url: "https://subtitle.example/test.srt",
            ext: "srt",
            name: "TEST-001.srt",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources[0].Container, "mp4");
  assert.match(payload.MediaSources[0].Path, /\/Videos\/42\/stream\.mp4/);
  assert.match(payload.MediaSources[0].Path, /api_key=bbjavdb-guest/);
  assert.match(payload.MediaSources[0].Path, /static=true/);
  assert.match(payload.MediaSources[0].Path, /mediaSourceId=/);
  assert.match(payload.MediaSources[0].Path, /source=https%3A%2F%2Fjdforrepam\.com/);
  assert.match(payload.MediaSources[0].DirectStreamUrl, /^\/Videos\/42\/stream\.mp4/);
  assert.equal(payload.MediaSources[0].MediaStreams[1].Type, "Audio");
  assert.equal(payload.MediaSources[0].MediaStreams[1].Codec, "aac");
  assert.equal(payload.MediaSources[0].MediaStreams[2].Language, "chi");
  assert.equal(payload.MediaSources[0].MediaStreams[2].Title, "字幕 1");
  assert.match(payload.MediaSources[0].MediaStreams[2].DeliveryUrl, /\/Subtitles\/2\/Stream\.srt/);
});

test("uses the configured resolver path and the public fallback path", async () => {
  const calls = [];
  const resolverOrigin = "https://resolver.example";
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { JAVSTRM_ORIGIN: resolverOrigin },
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `${resolverOrigin}/api/resolve?code=TEST-001&lang=zh`) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "https://fast-stream.jav.si/video/test.mp4",
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `${UPSTREAM}/api/v/resolve?code=TEST-001&lang=zh`) {
        return new Response(JSON.stringify({ variants: [] }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (target === "https://fast-stream.jav.si/video/test.mp4") {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=TEST-001/);
      return new Response(JSON.stringify({ code: 0, data: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.ok(calls.includes(`${resolverOrigin}/api/resolve?code=TEST-001&lang=zh`));
  assert.ok(calls.includes(`${UPSTREAM}/api/v/resolve?code=TEST-001&lang=zh`));
  assert.equal(calls.some((target) => target.startsWith(`${resolverOrigin}/api/v/resolve`)), false);
});

test("keeps every playback source uniquely addressable across repeated reads", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number: "TEST-001", title: "Test Movie" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes(`${RESOLVER}/api/v/resolve`)) {
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              sourceUrl: "https://jdforrepam.com/video/original.mp4",
              sourceType: "video/mp4",
              quality: 1080,
            },
            {
              variant: "fcjav_reducing_mosaic",
              sourceUrl: "https://jdforrepam.com/video/reduced.mp4",
              sourceType: "video/mp4",
              quality: 720,
            },
            {
              variant: "javgg_original",
              sourceUrl: "https://fast-stream.jav.si/video/alternate.mp4",
              sourceType: "video/mp4",
              quality: 1080,
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    assert.match(url, /\/api\/subtitle\?name=TEST-001/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const readSources = async () => {
    const response = await handleProxy(
      new Request("https://clone.example/Items/42/PlaybackInfo", {
        method: "POST",
      }),
      {},
      {},
      fetchImpl,
    );
    assert.equal(response.status, 200);
    return (await response.json()).MediaSources;
  };

  const first = await readSources();
  const second = await readSources();
  assert.equal(first.length, 3);
  assert.equal(second.length, 3);

  for (const field of ["Id", "MediaSourceId", "Path", "DirectStreamUrl"]) {
    assert.equal(new Set(first.map((source) => source[field])).size, first.length);
    assert.deepEqual(
      first.map((source) => source[field]),
      second.map((source) => source[field]),
    );
  }
  for (const source of first) {
    assert.equal(source.Id, source.MediaSourceId);
    const streamUrl = new URL(source.Path);
    assert.equal(streamUrl.searchParams.get("mediaSourceId"), source.Id);
    assert.match(source.DirectStreamUrl, new RegExp(`mediaSourceId=${source.Id}`));
  }
});

test("keeps same-name sources from distinct URLs and removes exact duplicates", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "Test Movie" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "original",
                sourceUrl: "https://jdforrepam.com/video/source-a.mp4",
                sourceType: "video/mp4",
              },
              {
                variant: "original",
                sourceUrl: "https://fast-stream.jav.si/video/source-b.mp4",
                sourceType: "video/mp4",
              },
              {
                variant: "original",
                sourceUrl: "https://jdforrepam.com/video/source-a.mp4",
                sourceType: "video/mp4",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.match(url, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const sources = payload.MediaSources;
  assert.equal(sources.length, 2);
  assert.match(sources[0].Path, /source-a\.mp4/);
  assert.match(sources[1].Path, /source-b\.mp4/);
  assert.equal(new Set(sources.map((source) => source.Id)).size, 2);
  assert.equal(new Set(sources.map((source) => source.Name)).size, 2);
});

test("keeps late GetAV sources after early pseudo-HLS variants", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return delayedResolverResponse();
      }
      assert.match(url, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 2);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    ["getav_raw_4k", "getav_raw_1080p"],
  );
  for (const source of payload.MediaSources) {
    assert.match(source.Path, /fast-stream\.jav\.si/);
    assert.doesNotMatch(source.Path, /googleusercontent/);
  }
});

test("keeps extensionless Google Drive HLS and embedded TS .image HLS", async () => {
  const googlePlaylist = (segmentName) => [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:8",
    "#EXTINF:8,",
    `https://lh3.googleusercontent.com/d/${segmentName}=d`,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const imagePlaylist = (token) => [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    `https://p16-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=${token}`,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const googleOriginalSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(googlePlaylist("segment-original"))}`;
  const googleReducedSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(googlePlaylist("segment-reduced"))}`;
  const imageOriginalSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(imagePlaylist("orig"))}`;
  const imageReducedSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(imagePlaylist("red"))}`;
  const imageSegmentUrl = (token) =>
    `https://p16-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=${token}`;
  const pngPrefix = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const imageSegmentBytes = (seed) => {
    const bytes = new Uint8Array(512);
    bytes.set(pngPrefix, 0);
    bytes[70] = 0x47;
    bytes[258] = 0x47;
    bytes[446] = 0x47;
    bytes[500] = seed;
    return bytes;
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "NQ7Mdg", title: "NQ7Mdg" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "fcjav_original",
              sourceUrl: googleOriginalSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
              {
                variant: "fcjav_reducing_mosaic",
              sourceUrl: googleReducedSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
              {
                variant: "javgg_original",
                sourceUrl: imageOriginalSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
              {
                variant: "javgg_reducing_mosaic",
                sourceUrl: imageReducedSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://lh3.googleusercontent.com/d/segment-")) {
        return new Response(
          Uint8Array.from([
            0x47, 0x40, url.includes("original") ? 0 : 1, 0, 0,
          ]),
          {
            status: 206,
            headers: { "content-type": "video/mp2t" },
          },
        );
      }
      if (url === imageSegmentUrl("orig") || url === imageSegmentUrl("red")) {
        return new Response(imageSegmentBytes(url.endsWith("orig") ? 0 : 1), {
          status: 206,
          headers: {
            "content-range": "bytes 0-511/512",
            "content-type": "image/png",
          },
        });
      }
      assert.match(url, /\/api\/subtitle\?name=NQ7Mdg/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 4);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    [
      "fcjav 原版",
      "fcjav 去码版",
      "javgg_original",
      "去码版",
    ],
  );
  assert.equal(
    new Set(payload.MediaSources.map((source) => source.Name)).size,
    payload.MediaSources.length,
  );
  for (const source of payload.MediaSources) {
    assert.equal(source.Container, "m3u8");
    assert.match(source.Path, /\/Videos\/42\/stream\.m3u8/);
  }
});

test("prefixes fcjav bare original/reducing labels with the provider name", async () => {
  // 线上 RCTD-740 的真实 payload：fcjav 两条线路只给裸标签（"原版" / "去码版"），
  // 提供方只写在 variant 前缀里。不补前缀时客户端会看到两条没有来源的名字，
  // 和 javgg / GetAV 混在一起分不清；这里必须显示成 "fcjav 原版 / fcjav 去码版"。
  const fcjavOriginalSegment =
    "https://fast-stream.jav.si/rctd-740/fcjav-original-seg-1.ts";
  const fcjavReducedSegment =
    "https://fast-stream.jav.si/rctd-740/fcjav-reduced-seg-1.ts";
  const fcjavOriginalPlaylist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    fcjavOriginalSegment,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fcjavReducedPlaylist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    fcjavReducedSegment,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fcjavOriginalSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(fcjavOriginalPlaylist)}`;
  const fcjavReducedSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(fcjavReducedPlaylist)}`;
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "fcjav_original",
                label: "原版",
                sourceUrl: fcjavOriginalSource,
                sourceType: "application/vnd.apple.mpegurl",
                quality: 720,
              },
              {
                variant: "fcjav_reducing_mosaic",
                label: "去码版",
                sourceUrl: fcjavReducedSource,
                sourceType: "application/vnd.apple.mpegurl",
                quality: 1080,
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === fcjavOriginalSegment || target === fcjavReducedSegment) {
        // 原版 / 去码版是两条真实不同的流，分片字节必须不同；否则会被
        // 同流去重合并（线上真实源的分片内容也各不相同）。
        const bytes = target === fcjavOriginalSegment
          ? Uint8Array.from([0x47, 0, 0, 0])
          : Uint8Array.from([0x47, 1, 0, 0]);
        return new Response(bytes, {
          status: 206,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    ["fcjav 原版", "fcjav 去码版"],
  );
});

test("drops .image pseudo-HLS sources when the body is a real PNG", async () => {
  const imageSegmentUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=abc";
  const imagePlaylist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    imageSegmentUrl,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const imageSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(imagePlaylist)}`;
  const pngBytes = new Uint8Array(512);
  pngBytes.set([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ], 0);

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "javgg_original",
              sourceUrl: imageSource,
              sourceType: "application/vnd.apple.mpegurl",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url === imageSegmentUrl) {
        return new Response(pngBytes, {
          status: 206,
          headers: {
            "content-range": "bytes 0-511/512",
            "content-type": "image/png",
          },
        });
      }
      assert.match(url, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 伪线路必须被丢弃（不能下发 data: 假清单），但也不能回空列表：那会被 Emby
  // 客户端判为播放失败并清掉播放记录。改为下发一条按需占位线路。
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Path || "").startsWith("data:")
    ),
    false,
  );
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Name, "暂无可用线路");
});

test("drops remote HLS sources whose segment body is real font data", async () => {
  const sourceUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/4k/seg-0.woff2";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "getav_raw_4k",
              sourceUrl,
              sourceType: "application/vnd.apple.mpegurl",
              quality: 2160,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXTINF:6,",
          "seg-0.woff2",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === segmentUrl) {
        return new Response(Uint8Array.from([
          0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00,
        ]), {
          status: 206,
          headers: { "content-type": "font/woff2" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 字体伪装的分片必须被丢弃，但空列表会让客户端清掉播放记录，改为占位线路。
  assert.equal(
    payload.MediaSources.some((source) => source.Path === sourceUrl),
    false,
  );
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Name, "暂无可用线路");
  assert.equal(calls.filter((target) => target === sourceUrl).length, 1);
  assert.equal(calls.includes(segmentUrl), true);
});

test("keeps four RCTD-740 playback sources including GG font-path HLS variants", async () => {
  const getav4kSource =
    "https://static.worldstatic.com/rctd-740/4k/index.txt?t=4k";
  const getav1080Source =
    "https://static.worldstatic.com/rctd-740/1080/index.txt?t=1080";
  const ggOriginalSegment =
    "https://dd2stliwt0bc.cloudvexario.xyz/hls/01/08392/seg-1-f3-v1-a1.woff2";
  const ggReducedSegment =
    "https://wt4pjiive9agjpl.startupmarketingaid.cfd/hls/01/08392/seg-1-f3-v1-a1.woff2";
  const inlinePlaylist = (segmentUrl) => [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXT-X-VERSION:3",
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXTINF:10.010,",
    segmentUrl,
    "#EXT-X-ENDLIST",
  ].join("\n");
  const inlineSource = (playlist) =>
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(playlist)}`;
  const segmentByteAt = (index) => Uint8Array.from(
    [0x47, 0x40, 0x11, 0x10, index, 0x01],
  );
  const calls = [];

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "getav_raw_4k",
                label: "原版 4K (GetAV)",
                sourceUrl: getav4kSource,
                sourceType: "application/vnd.apple.mpegurl",
                quality: 2160,
              },
              {
                variant: "getav_raw_1080p",
                label: "原版 1080P (GetAV)",
                sourceUrl: getav1080Source,
                sourceType: "application/vnd.apple.mpegurl",
                quality: 1080,
              },
              {
                variant: "javgg_original",
                label: "原版 (服务器GG)",
                sourceUrl: inlineSource(inlinePlaylist(ggOriginalSegment)),
                sourceType: "application/vnd.apple.mpegurl",
              },
              {
                variant: "javgg_reducing_mosaic",
                label: "去码版 (服务器GG)",
                sourceUrl: inlineSource(inlinePlaylist(ggReducedSegment)),
                sourceType: "application/vnd.apple.mpegurl",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === getav4kSource || target === getav1080Source) {
        const directory = target.includes("/4k/") ? "4k" : "1080";
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:10",
          "#EXT-X-VERSION:3",
          "#EXT-X-MEDIA-SEQUENCE:1",
          "#EXTINF:10.010,",
          `https://static.worldstatic.com/rctd-740/${directory}/seg-1.ts`,
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (
        /static\.worldstatic\.com\/rctd-740\/(?:4k|1080)\/seg-1\.ts/.test(target) ||
        target === ggOriginalSegment ||
        target === ggReducedSegment
      ) {
        return new Response(
          segmentByteAt(
            target === ggOriginalSegment ? 0
              : target === ggReducedSegment ? 1
              : target.includes("/4k/") ? 2 : 3,
          ),
          {
            status: 206,
            headers: { "content-type": "application/octet-stream" },
          },
        );
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("expires"), "0");
  assert.equal(response.headers.get("pragma"), "no-cache");
  assert.equal(payload.MediaSources.length, 4);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    [
      "GetAV 原版 4K",
      "GetAV 原版 1080P",
      "服务器GG 原版",
      "服务器GG 去码版",
    ],
  );
  assert.equal(
    payload.MediaSources.every((source) => source.Container === "m3u8"),
    true,
  );
  assert.equal(calls.includes(ggOriginalSegment), true);
  assert.equal(calls.includes(ggReducedSegment), true);
});

test("keeps AES-128 HLS sources whose encrypted segments use font paths", async () => {
  const sourceUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const keyUrl = "https://static.worldstatic.com/rctd-740/4k/glyph.woff?e=1";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/4k/seg-0.woff2?e=1";
  const keyBytes = Uint8Array.from({ length: 16 }, (_, index) => index);
  const iv = new Uint8Array(16);
  const segment = new Uint8Array(188);
  for (let index = 0; index < segment.length; index += 1) {
    segment[index] = (index * 37 + 11) & 0xff;
  }
  segment[0] = 0x47;
  segment[15] = 0;
  const encrypted = await encryptAes128Cbc(segment, keyBytes, iv);
  assert.ok(encrypted.length > 16);
  const calls = [];
  let segmentHeaders;
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "getav_raw_4k",
              sourceUrl,
              sourceType: "application/vnd.apple.mpegurl",
              quality: 2160,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-MEDIA-SEQUENCE:0",
          `#EXT-X-KEY:METHOD=AES-128,URI="glyph.woff?e=1",IV=0x${Buffer.from(iv).toString("hex")}`,
          "#EXTINF:6,",
          "seg-0.woff2?e=1",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === keyUrl) {
        return new Response(keyBytes, {
          headers: { "content-type": "font/woff2" },
        });
      }
      if (target === segmentUrl) {
        segmentHeaders = init.headers;
        return new Response(encrypted, {
          status: 206,
          headers: { "content-type": "font/woff2" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Name, "RCTD-740");
  assert.equal(payload.MediaSources[0].Container, "m3u8");
  assert.equal(calls.includes(keyUrl), true);
  assert.equal(calls.includes(segmentUrl), true);
  assert.equal(new Headers(segmentHeaders).get("range"), "bytes=0-511");
});

test("drops AES-128 HLS sources when the decryption key is not 16 bytes", async () => {
  const sourceUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const keyUrl = "https://static.worldstatic.com/rctd-740/1080/glyph.woff?e=1";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/1080/seg-0.woff2?e=1";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "getav_raw_1080p",
              sourceUrl,
              sourceType: "application/vnd.apple.mpegurl",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-MEDIA-SEQUENCE:0",
          "#EXT-X-KEY:METHOD=AES-128,URI=\"glyph.woff?e=1\",IV=0x00000000000000000000000000000000",
          "#EXTINF:6,",
          "seg-0.woff2?e=1",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === keyUrl) {
        return new Response(new Uint8Array(15), {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(
    payload.MediaSources.some((source) => source.Path === sourceUrl),
    false,
  );
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Name, "暂无可用线路");
  assert.equal(calls.includes(segmentUrl), false);
});

test("keeps AES-128 HLS sources when the decryption key endpoint is temporarily failing", async () => {
  const sourceUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const keyUrl = "https://static.worldstatic.com/rctd-740/1080/glyph.woff?e=1";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/1080/seg-0.woff2?e=1";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "getav_raw_1080p",
              sourceUrl,
              sourceType: "application/vnd.apple.mpegurl",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-MEDIA-SEQUENCE:0",
          "#EXT-X-KEY:METHOD=AES-128,URI=\"glyph.woff?e=1\",IV=0x00000000000000000000000000000000",
          "#EXTINF:6,",
          "seg-0.woff2?e=1",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === keyUrl) {
        return new Response("temporarily unavailable", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }
      if (target === segmentUrl) {
        assert.fail("a temporary key failure must not trigger a dead-source segment probe");
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(
    payload.MediaSources[0].Name,
    "RCTD-740",
    JSON.stringify(payload.MediaSources),
  );
  assert.equal(calls.includes(keyUrl), true);
  assert.equal(calls.includes(segmentUrl), false);
});

test("keeps a remote HLS source only after a playable segment probe", async () => {
  const masterUrl = "https://fast-stream.jav.si/live/master.m3u8";
  const childUrl = "https://fast-stream.jav.si/live/video/index.m3u8";
  const segmentUrl = "https://fast-stream.jav.si/live/video/segments/one.ts";
  const calls = [];
  let segmentHeaders;
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "HLS Movie" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: masterUrl,
              sourceType: "application/vnd.apple.mpegurl",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === masterUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-STREAM-INF:BANDWIDTH=1280000",
          childUrl,
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === childUrl) {
        return new Response([
          "#EXTM3U",
          "#EXTINF:6,",
          segmentUrl,
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === segmentUrl) {
        segmentHeaders = init.headers;
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Container, "m3u8");
  assert.deepEqual(
    calls.filter((target) => [masterUrl, childUrl, segmentUrl].includes(target)),
    [masterUrl, childUrl, segmentUrl],
  );
  assert.equal(new Headers(segmentHeaders).get("range"), "bytes=0-511");
});

test("drops remote HLS sources whose segment signature already expired", async () => {
  const sourceUrl =
    "https://sn3k.summitdigitalhub.space/v4/cvo/mpbydi/index.m3u8";

  const run = async (segmentUrl) => {
    const calls = [];
    const response = await handleProxy(
      new Request("https://clone.example/Items/42/PlaybackInfo", {
        method: "POST",
      }),
      {},
      {},
      async (url) => {
        const target = String(url);
        calls.push(target);
        if (target.includes("/v4/movies/42")) {
          return new Response(
            JSON.stringify({
              success: 1,
              data: {
                movie: { id: 42, number: "RCTD-740", title: "RCTD-740" },
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (target.includes(`${RESOLVER}/api/v/resolve`)) {
          return new Response(
            JSON.stringify({
              variants: [{
                variant: "gg_reducing",
                sourceUrl,
                sourceType: "application/vnd.apple.mpegurl",
              }],
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (target === sourceUrl) {
          return new Response([
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:10",
            "#EXTINF:10,",
            segmentUrl,
            "#EXT-X-ENDLIST",
          ].join("\n"), {
            headers: { "content-type": "application/vnd.apple.mpegurl" },
          });
        }
        if (target === segmentUrl) {
          return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00]), {
            status: 206,
            headers: { "content-type": "video/mp2t" },
          });
        }
        assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
        return new Response(
          JSON.stringify({ code: 0, data: [] }),
          { headers: { "content-type": "application/json" } },
        );
      },
    );
    const payload = await response.json();
    return { calls, payload };
  };

  // 签名 kx 已过期（2026-10-06）：分片一定 403/410，签名过期是确定性证据，
  // 必须直接丢弃，不能因为清单行数被截断就按 fail-open 保留死源。
  const expiredSegmentUrl =
    "https://sn3k.summitdigitalhub.space/v4/cvo/mpbydi/seg-1.woff2" +
    "?k=abc&kx=1791245139";
  const expired = await run(expiredSegmentUrl);
  assert.equal(expired.calls.includes(expiredSegmentUrl), false);
  assert.equal(expired.payload.MediaSources.length, 1);
  assert.equal(expired.payload.MediaSources[0].Name, "暂无可用线路");

  // 签名仍有效（kx = 2100-01-01）：正常探测并保留线路。
  const liveSegmentUrl =
    "https://sn3k.summitdigitalhub.space/v4/cvo/mpbydi/seg-1.woff2" +
    "?k=abc&kx=4102444800";
  const live = await run(liveSegmentUrl);
  assert.equal(live.calls.includes(liveSegmentUrl), true);
  assert.equal(live.payload.MediaSources.length, 1);
  assert.notEqual(live.payload.MediaSources[0].Name, "暂无可用线路");
});

test("probes ordinary remote MP4 resolver sources before advertising them", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/test.mp4";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "MP4 Movie" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl,
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(calls.filter((target) => target === sourceUrl).length, 1);
});

test("drops resolver sources marked metadata_invalid_reference", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/invalid-reference.mp4";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "Invalid Reference" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl,
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-media-failure": "metadata_invalid_reference",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 无效线路必须被丢弃，但空列表会被客户端判为播放失败并清掉播放记录，
  // 改为下发一条按需占位线路（Path 指向本服务取流接口，播放时现场解析）。
  assert.equal(
    payload.MediaSources.some((source) => source.Path === sourceUrl),
    false,
  );
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(payload.MediaSources[0].Name, "暂无可用线路");
  assert.equal(calls.filter((target) => target === sourceUrl).length, 1);
});

test("names a single real resolver line instead of the pending placeholder", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/jux-990-fcjav.mp4";
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push(target);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "JUX-990",
              title: "JUX-990 Single Line",
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (
      target.includes("/api/v/resolve?code=JUX-990") ||
      target.includes("/api/resolve?code=JUX-990")
    ) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "fcjav_original",
            label: "原版",
            sourceUrl,
            sourceType: "video/mp4",
            quality: 720,
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === sourceUrl) {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    if (
      target.includes("javtiful.com") ||
      target.includes("r.jina.ai") ||
      target.includes("getav.net")
    ) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    assert.match(target, /\/api\/subtitle\?name=JUX-990/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 1500,
    PLAYBACK_INFO_RESOLVE_BUDGET_MS: 1500,
    RESOLVER_MERGE_BUDGET_MS: 20,
  };

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fetchImpl,
  );
  const detailPayload = await detail.json();
  assert.equal(detail.status, 200);
  // 上游本来只有一条 fcjav 线路时，详情页必须用它自己的名称，不能退回
  // “暂无可用线路”占位源，也不能拿影片标题当播放源名。
  assert.deepEqual(
    detailPayload.MediaSources.map((source) => source.Name),
    ["fcjav 原版"],
  );
  assert.equal(
    new URL(detailPayload.MediaSources[0].Path).searchParams.get("source"),
    sourceUrl,
  );

  resetEmbyCachesForTests();
  const playback = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fetchImpl,
  );
  const playbackPayload = await playback.json();
  assert.equal(playback.status, 200);
  assert.deepEqual(
    playbackPayload.MediaSources.map((source) => source.Name),
    ["fcjav 原版"],
  );
});

test("keeps a valid root-relative resolver source while starting self-hosted supplements", async () => {
  const sourceUrl = `${UPSTREAM}/video/relative.mp4`;
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "SAN-449", title: "SAN-449 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=SAN-449`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "/video/relative.mp4",
              sourceType: "video/mp4",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=SAN-449/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.equal(calls.includes(sourceUrl), true);
  assert.equal(calls.some((target) => /javtiful\.com/.test(target)), true);
  assert.equal(calls.some((target) => /getav\.net|r\.jina\.ai/.test(target)), true);
});

test("merges one public resolver source with two Javtiful qualities", async () => {
  const publicUrl = "https://fast-stream.jav.si/san-449/public.mp4";
  const fullHdUrl = "https://fast-stream.jav.si/san-449/1080.mp4";
  const hdUrl = "https://fast-stream.jav.si/san-449/720.mp4";
  const detailUrl = "https://javtiful.com/zh/video/12345/SAN-449";
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { SELF_HOSTED_MERGE_BUDGET_MS: 1000 },
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "SAN-449", title: "SAN-449 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=SAN-449`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: publicUrl,
              sourceType: "video/mp4",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=SAN-449") {
        return new Response(
          `<a href="${detailUrl}">SAN-449 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "SAN-449 Test",
            playerSources: [
              { src: fullHdUrl, type: "video/mp4", size: 1080 },
              { src: hdUrl, type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (
        target === "https://r.jina.ai/https://getav.net/zh/videos/san-449" ||
        target === "https://getav.net/zh/videos/san-449"
      ) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if ([publicUrl, fullHdUrl, hdUrl].includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=SAN-449/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    ["原版", "MemoJav 1080P Javtiful", "MemoJav 720P Javtiful"],
  );
  const javtifulSources = payload.MediaSources.filter((source) =>
    source.Name.includes("Javtiful")
  );
  assert.equal(javtifulSources.length, 2);
  for (const source of javtifulSources) {
    const path = new URL(source.Path);
    assert.equal(path.pathname, "/direct/42");
    assert.match(path.searchParams.get("source"), /^https:\/\/fast-stream\.jav\.si\//);
    assert.equal(path.searchParams.get("sourceType"), "video/mp4");
  }
});

test("merges public resolver sources with GetAV qualities when the CDN requires its Referer", async () => {
  const public4kUrl = "https://fast-stream.jav.si/rctd-740/public-4k.mp4";
  const public1080Url = "https://h1.gzankun.com/rctd-740/public-1080.mp4";
  const getav4kUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const getav1080Url = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const pseudoPlaylist =
    "#EXTM3U\n#EXTINF:1,\nhttps://lh3.googleusercontent.com/not-a-video.jpg\n#EXT-X-ENDLIST\n";
  const pseudoSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(pseudoPlaylist)}`;
  const readerUrl = "https://r.jina.ai/https://getav.net/zh/videos/rctd-740";
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { SELF_HOSTED_MERGE_BUDGET_MS: 1000 },
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "getav_raw_4k",
                label: "原版 4K (GetAV)",
                sourceUrl: public4kUrl,
                sourceType: "video/mp4",
                quality: 2160,
              },
              {
                variant: "getav_raw_1080p",
                label: "原版 1080P (GetAV)",
                sourceUrl: public1080Url,
                sourceType: "video/mp4",
                quality: 1080,
              },
              {
                variant: "javgg_original",
                sourceUrl: pseudoSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
              {
                variant: "javgg_reducing_mosaic",
                sourceUrl: pseudoSource,
                sourceType: "application/vnd.apple.mpegurl",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === readerUrl) {
        return new Response(
          `<html><title>RCTD-740 Test | GetAV</title>${JSON.stringify({
            videoSources: [
              { movieId: "RCTD-740", type: "raw_4k", url: getav4kUrl, quality: 2160 },
              { movieId: "RCTD-740", type: "raw_1080p", url: getav1080Url, quality: 1080 },
            ],
          })}</html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if ([public4kUrl, public1080Url].includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (target === getav4kUrl || target === getav1080Url) {
        if (init.headers.get("referer") !== "https://getav.net/") {
          return new Response(null, { status: 403 });
        }
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-740\/\d+\/segment\.ts$/.test(target)) {
        if (init.headers.get("referer") !== "https://getav.net/") {
          return new Response(null, { status: 403 });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const sourceUrls = payload.MediaSources.map((source) =>
    new URL(source.Path).searchParams.get("source")
  );
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 4);
  assert.equal(new Set(sourceUrls).size, 4);
  assert.equal(sourceUrls.filter((source) => source === getav4kUrl).length, 1);
  assert.equal(sourceUrls.filter((source) => source === getav1080Url).length, 1);
});

test("GetAV sources use 302 for compatible players and proxy fallback for okhttp", async () => {
  const getavUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const getav720Url = "https://static.worldstatic.com/rctd-740/720/index.txt";
  const readerUrl = "https://r.jina.ai/https://getav.net/zh/videos/rctd-740";
  const pageUrl = "https://getav.net/zh/videos/rctd-740";
  const manifest = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:6",
    "#EXTINF:6,",
    "segment.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "getav_raw_1080p",
            label: "原版 1080P (GetAV)",
            sourceUrl: getavUrl,
            sourceType: "application/vnd.apple.mpegurl",
            quality: 1080,
          }, {
            variant: "getav_raw_720p",
            label: "原版 720P (GetAV)",
            sourceUrl: getav720Url,
            sourceType: "application/vnd.apple.mpegurl",
            quality: 720,
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target === readerUrl || target === pageUrl) {
      return new Response(
        `<html><title>RCTD-740 Test | GetAV</title>${JSON.stringify({
          videoSources: [{
            movieId: "RCTD-740",
            type: "raw_1080p",
            url: getavUrl,
            quality: 1080,
          }, {
            movieId: "RCTD-740",
            type: "raw_720p",
            url: getav720Url,
            quality: 720,
          }],
        })}</html>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    if (target === getavUrl || target === getav720Url) {
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (target.endsWith("/segment.ts")) {
      return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
        status: 206,
        headers: { "content-type": "video/mp2t" },
      });
    }
    if (target.includes("memojav.org/hls/get_video_info.php")) {
      return new Response("not found", { status: 404 });
    }
    if (target.includes("/api/subtitle?name=RCTD-740")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const playbackInfo = (userAgent) => handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
      headers: { "user-agent": userAgent },
    }),
    {
      RESOLVER_MERGE_BUDGET_MS: 50,
      SELF_HOSTED_MERGE_BUDGET_MS: 50,
      REMOTE_HLS_VALIDATION_BUDGET_MS: 1000,
    },
    {},
    fetchImpl,
  );

  const embyResponse = await playbackInfo("Emby/4.8.0.0");
  assert.equal(embyResponse.status, 200);
  const embyPayload = await embyResponse.json();
  const embyGetavSources = embyPayload.MediaSources.filter((source) =>
    [getavUrl, getav720Url].includes(
      new URL(source.Path).searchParams.get("source"),
    )
  );
  assert.equal(embyGetavSources.length, 2);
  assert.deepEqual(
    embyGetavSources.map((source) => source.Name).sort(),
    ["MemoJav 1080P GetAV 原版", "MemoJav 720P GetAV 原版"],
  );
  assert.deepEqual(
    embyGetavSources
      .map((source) => source.MediaStreams[0].Height)
      .sort((left, right) => left - right),
    [720, 1080],
  );
  for (const source of embyGetavSources) {
    assert.equal(new URL(source.Path).pathname, "/getav/42");
    assert.equal(
      new URL(source.DirectStreamUrl, "https://clone.example").pathname,
      "/getav/42",
    );
  }

  resetEmbyCachesForTests();
  const okhttpResponse = await playbackInfo("okhttp/4.12.0");
  assert.equal(okhttpResponse.status, 200);
  const okhttpPayload = await okhttpResponse.json();
  const okhttpGetavSources = okhttpPayload.MediaSources.filter((source) =>
    [getavUrl, getav720Url].includes(
      new URL(source.Path).searchParams.get("source"),
    )
  );
  assert.equal(okhttpGetavSources.length, 2);
  for (const source of okhttpGetavSources) {
    assert.equal(
      new URL(source.Path).pathname,
      "/Videos/42/stream.m3u8",
    );
  }
});

test("GetAV short links redirect compatible players and proxy incompatible ones", async () => {
  const upstreamUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const shortUrl =
    `https://clone.example/getav/42?source=${encodeURIComponent(upstreamUrl)}` +
    "&sourceType=application%2Fvnd.apple.mpegurl&mediaSourceId=test";

  const directResponse = await handleProxy(
    new Request(shortUrl, {
      headers: { "user-agent": "Infuse-Direct/7.8" },
    }),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  assert.equal(directResponse.status, 302);
  assert.equal(directResponse.headers.get("location"), upstreamUrl);

  const fallbackResponse = await handleProxy(
    new Request(shortUrl, {
      headers: { "user-agent": "okhttp/4.12.0" },
    }),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  assert.equal(fallbackResponse.status, 302);
  const fallbackUrl = new URL(fallbackResponse.headers.get("location"));
  assert.equal(fallbackUrl.origin, "https://clone.example");
  assert.equal(fallbackUrl.pathname, "/emby-media/");
  assert.equal(fallbackUrl.searchParams.get("url"), upstreamUrl);
  assert.equal(fallbackUrl.searchParams.get("depth"), "0");
  assert.equal(fallbackUrl.searchParams.get("hls"), "1");
  assert.equal(
    fallbackUrl.searchParams.get("sourceType"),
    "application/vnd.apple.mpegurl",
  );
  assert.equal(fallbackUrl.searchParams.get("kind"), "manifest");
});

test("GetAV short links reject non-GetAV media URLs", async () => {
  const response = await handleProxy(
    new Request(
      "https://clone.example/getav/42?source=" +
        encodeURIComponent("https://fast-stream.jav.si/not-getav.mp4"),
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 400);
});

test("direct short links only redirect verified MP4 sources", async () => {
  const upstreamUrl = "https://fast-stream.jav.si/rctd-740/javtiful-1080.mp4";
  const shortUrl =
    `https://clone.example/direct/42?source=${encodeURIComponent(upstreamUrl)}` +
    "&sourceType=video%2Fmp4&mediaSourceId=test";

  const directResponse = await handleProxy(
    new Request(shortUrl, {
      headers: { range: "bytes=0-1023" },
    }),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  assert.equal(directResponse.status, 302);
  assert.equal(directResponse.headers.get("location"), upstreamUrl);

  const invalidHostResponse = await handleProxy(
    new Request(
      "https://clone.example/direct/42?source=" +
        encodeURIComponent("https://example.com/video.mp4") +
        "&sourceType=video%2Fmp4",
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  assert.equal(invalidHostResponse.status, 400);

  const invalidTypeResponse = await handleProxy(
    new Request(
      "https://clone.example/direct/42?source=" +
        encodeURIComponent("https://fast-stream.jav.si/live/master.m3u8") +
        "&sourceType=application%2Fvnd.apple.mpegurl",
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );
  assert.equal(invalidTypeResponse.status, 400);
});

test("keeps a public source when self-hosted supplement times out", async () => {
  const publicUrl = "https://fast-stream.jav.si/san-449/public.mp4";
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { SELF_HOSTED_MERGE_BUDGET_MS: 40 },
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "SAN-449", title: "SAN-449 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=SAN-449`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: publicUrl,
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=SAN-449") {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (
        target === "https://r.jina.ai/https://getav.net/zh/videos/san-449" ||
        target === "https://getav.net/zh/videos/san-449"
      ) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === publicUrl) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=SAN-449/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 1);
  assert.match(payload.MediaSources[0].Path, /public\.mp4/);
});

test("does not persist a thin GetAV result while supplement is pending", async () => {
  const db = createPlaybackD1();
  const env = {
    PLAYBACK_DB: db,
    SELF_HOSTED_MERGE_BUDGET_MS: 40,
  };
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/public-4k.mp4",
    "https://fast-stream.jav.si/rctd-740/public-1080.mp4",
  ];
  const getavUrls = [
    "https://static.worldstatic.com/rctd-740/4k/index.txt",
    "https://static.worldstatic.com/rctd-740/1080/index.txt",
    "https://static.worldstatic.com/rctd-740/720/index.txt",
    "https://static.worldstatic.com/rctd-740/480/index.txt",
  ];
  const pageUrl = "https://getav.net/zh/videos/rctd-740";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  let delayGetavPage = true;
  const getavHtml =
    `<html><title>RCTD-740 Test | GetAV</title>` +
    JSON.stringify({
      videoSources: [
        { movieId: "RCTD-740", type: "raw_4k", url: getavUrls[0], quality: 2160 },
        { movieId: "RCTD-740", type: "raw_1080p", url: getavUrls[1], quality: 1080 },
        { movieId: "RCTD-740", type: "raw_720p", url: getavUrls[2], quality: 720 },
        { movieId: "RCTD-740", type: "raw_480p", url: getavUrls[3], quality: 480 },
      ],
    }) +
    "</html>";

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
      return new Response(
        JSON.stringify({
          variants: publicUrls.map((sourceUrl, index) => ({
            variant: index === 0 ? "original" : "backup",
            sourceUrl,
            sourceType: "video/mp4",
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target === pageUrl || target === readerUrl) {
      if (delayGetavPage) {
        await new Promise((resolve) => setTimeout(resolve, 180));
      }
      return new Response(getavHtml, {
        headers: { "content-type": "text/html" },
      });
    }
    if (publicUrls.includes(target)) {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    if (getavUrls.includes(target)) {
      return new Response([
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:6",
        "#EXTINF:6,",
        "segment.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"), {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (/\/rctd-740\/\d+\/segment\.ts$/.test(target)) {
      return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
        status: 206,
        headers: { "content-type": "video/mp2t" },
      });
    }
    assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const firstResponse = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fetchImpl,
  );
  const firstPayload = await firstResponse.json();
  assert.equal(firstPayload.MediaSources.length, 2);
  assert.equal(
    [...db.rows.keys()].some((key) =>
      key.startsWith("video-persist-v1\u0000")
    ),
    false,
  );

  delayGetavPage = false;
  await new Promise((resolve) => setTimeout(resolve, 220));
  resetEmbyCachesForTests();

  const secondResponse = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fetchImpl,
  );
  const secondPayload = await secondResponse.json();
  assert.equal(secondPayload.MediaSources.length, 6);
  assert.deepEqual(
    secondPayload.MediaSources.slice(0, 6).map((source) =>
      new URL(source.Path).searchParams.get("source")
    ),
    [...publicUrls, ...getavUrls],
  );
});

test("publishes early public lines instead of a pending placeholder when a slow resolver still merges", async () => {
  const db = createPlaybackD1();
  const env = {
    PLAYBACK_DB: db,
    // 详情页预算故意压到很小：模拟线上“公共线路已经到手，但另一条解析链路
    // 还在合并（RESOLVER_SECONDARY_MERGE_MS / RESOLVER_THIN_MERGE_MS）”的时刻。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 600,
    RESOLVER_MERGE_BUDGET_MS: 5000,
    SELF_HOSTED_MERGE_BUDGET_MS: 40,
    // 让主解析器走一条慢路径，公开回退解析器仍然很快。
    JAVSTRM_RESOLVE_PATH: "/api/v/alt-resolve",
  };
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/public-4k.mp4",
    "https://fast-stream.jav.si/rctd-740/public-1080.mp4",
  ];
  const slowUrls = [
    "https://fast-stream.jav.si/rctd-740/slow-720.mp4",
    "https://fast-stream.jav.si/rctd-740/slow-480.mp4",
  ];
  let slowResolveStarted = false;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "RCTD-740",
              title: "RCTD-740 Early partial",
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/alt-resolve?code=RCTD-740")) {
      slowResolveStarted = true;
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return new Response(
        JSON.stringify({
          variants: slowUrls.map((sourceUrl, index) => ({
            variant: index === 0 ? "original" : "backup",
            sourceUrl,
            sourceType: "video/mp4",
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=RCTD-740")) {
      return new Response(
        JSON.stringify({
          variants: publicUrls.map((sourceUrl, index) => ({
            variant: index === 0 ? "original" : "backup",
            sourceUrl,
            sourceType: "video/mp4",
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.includes("getav.net") || target.includes("r.jina.ai")) {
      return new Response(
        "<html><title>RCTD-740 Test | GetAV</title></html>",
        { headers: { "content-type": "text/html" } },
      );
    }
    if (publicUrls.includes(target)) {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    fetchImpl,
  );
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    slowResolveStarted,
    true,
    "慢解析器应该已经被启动，否则这个用例没有覆盖到合并窗口",
  );
  // 关键点：预算耗尽时下发的是“已经解析出来的真实公共线路”，不再是
  // “暂无可用线路（解析中）”的占位源——这正是详情页一直只有一个解析中
  // 播放源、点播放一直转圈的直接原因。
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.equal(payload.MediaSourceCount, 2);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).filter((source) => source !== null),
    publicUrls,
  );
  assert.equal(
    payload.Etag,
    expectedItemEtag(payload, { refreshSources: true }),
  );
  // 半成品快照不能进长期持久层（否则完整线路会被线路更少的快照顶掉）。
  assert.equal(
    [...db.rows.keys()].some((key) =>
      key.startsWith("video-persist-v1\u0000")
    ),
    false,
  );
});

test("shows the first self-hosted line on the detail screen while both resolver links are still slow", async () => {
  const db = createPlaybackD1();
  const detailUrl = "https://javtiful.com/zh/video/99999/RCTD-740";
  const fullHdUrl = "https://fast-stream.jav.si/rctd-740/javtiful-1080.mp4";
  const hdUrl = "https://fast-stream.jav.si/rctd-740/javtiful-720.mp4";
  const env = {
    PLAYBACK_DB: db,
    // 详情页预算压到 1.2 秒：公共解析器（2.5 秒）和另一条自建链路 GetAV
    // （3 秒）都来不及，唯一能在预算内出现的真实线路只能来自自建补源的
    // 第一批结果（Javtiful 秒回）。旧实现要等两条自建链路合并完才发布，
    // 于是预算内什么都拿不到，客户端只能看到“暂无可用线路（解析中）”。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 1200,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "RCTD-740", title: "RCTD-740 First screen" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-740")) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "https://fast-stream.jav.si/rctd-740/slow-public.mp4",
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(`<a href="${detailUrl}">RCTD-740 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: fullHdUrl, type: "video/mp4", size: 1080 },
              { src: hdUrl, type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === "https://fast-stream.jav.si/rctd-740/slow-public.mp4") {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  // 关键点：首屏直接是真实线路，不再有“暂无可用线路（解析中）”的占位源。
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ),
    [fullHdUrl, hdUrl],
  );
});

test("keeps self-hosted and public snapshots together so the detail screen never loses lines", async () => {
  const detailUrl = "https://javtiful.com/zh/video/99998/RCTD-740";
  const javtifulUrls = [
    "https://fast-stream.jav.si/rctd-740/javtiful-1080.mp4",
    "https://fast-stream.jav.si/rctd-740/javtiful-720.mp4",
  ];
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/public-1080.mp4",
    "https://fast-stream.jav.si/rctd-740/public-720.mp4",
  ];
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 1500,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Merge" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-740")) {
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "backup",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(`<a href="${detailUrl}">RCTD-740 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: javtifulUrls[0], type: "video/mp4", size: 1080 },
              { src: javtifulUrls[1], type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if ([...javtifulUrls, ...publicUrls].includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 两条链路各 2 条互补线路：合并后的首屏快照必须保留全部 4 条，不能因为
  // “后到的那份线路更少”就退回 2 条。
  assert.equal(payload.MediaSourceCount, 4);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...javtifulUrls, ...publicUrls].sort(),
  );
});

test("does not answer the first screen with a single line while more lines are still arriving", async () => {
  // 线上真实时序：自建补源（Javtiful）0.3 秒先回 1~2 条，公共解析器 1.4~1.8 秒
  // 才回 5 条。旧实现“第一份快照起只宽限一次”，于是 1~2 条的半成品先被答复，
  // 用户看到“只有一个播放源”，20 秒后重进才发现其实有 7 条。
  // 这里断言：首屏必须等静默窗口，拿到合并后的全部 7 条线路。
  const detailUrl = "https://javtiful.com/zh/video/99997/RCTD-740";
  const javtifulUrls = [
    "https://fast-stream.jav.si/rctd-740/self-1080.mp4",
    "https://fast-stream.jav.si/rctd-740/self-720.mp4",
  ];
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/pub-original.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-reducing.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-original-2.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-mosaic.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-mosaic-gg.mp4",
  ];
  const allUrls = [...javtifulUrls, ...publicUrls];
  const env = {
    // 预算够长：首屏应该由静默窗口决定，而不是被预算截断。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Window" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-740")) {
        // 公共解析器：慢，但一次给 5 条。
        await new Promise((resolve) => setTimeout(resolve, 1800));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "backup",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(`<a href="${detailUrl}">RCTD-740 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        // 自建补源：秒回 2 条。
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: javtifulUrls[0], type: "video/mp4", size: 1080 },
              { src: javtifulUrls[1], type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  // 关键断言：首屏是 7 条，不是自建链路先到的那 2 条。
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
});

test("waits for the slow public batch instead of answering with the first self-hosted lines", async () => {
  // 线上真实时序（本轮实测）：自建补源（Javtiful）0.3~1.3 秒先回 1~2 条，
  // 公共解析器要 1.9~4.3 秒才回 5 条（单个响应 1.1~1.8MB）。
  // 旧实现只要拿到自建快照就武装 3000ms 的静默窗口，于是 3.0 秒用 2 条答复、
  // 3.5 秒才到的公共批次被丢掉：客户端详情页只显示一个/两个播放源，点播放又
  // 因为落在“暂无可用线路”占位源上而一直加载。这里断言首屏必须等到公共批次。
  const detailUrl = "https://javtiful.com/zh/video/99996/RCTD-740";
  const javtifulUrls = [
    "https://fast-stream.jav.si/rctd-740/self-1080.mp4",
    "https://fast-stream.jav.si/rctd-740/self-720.mp4",
  ];
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/pub-original.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-reducing.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-original-2.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-mosaic.mp4",
    "https://fast-stream.jav.si/rctd-740/pub-mosaic-gg.mp4",
  ];
  const allUrls = [...javtifulUrls, ...publicUrls];
  const env = {
    // 预算比公共批次（3.5 秒）更宽，但比“首屏上限 + 自建补齐”更窄：
    // 首屏应该由公共批次决定，而不是被预算截断。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Slow public" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-740")) {
        // 公共解析器：慢到超过自建快照的旧静默窗口，但一次给 5 条。
        await new Promise((resolve) => setTimeout(resolve, 3500));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "backup",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(`<a href="${detailUrl}">RCTD-740 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        // 自建补源：秒回 2 条。
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: javtifulUrls[0], type: "video/mp4", size: 1080 },
              { src: javtifulUrls[1], type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  // 关键断言：首屏是 7 条，不是自建链路先到的那 2 条。
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
});

test("waits for a late self-hosted line after the public phase settles", async () => {
  // 线上真实时序（item 0eYvb）：公共解析器先落地 2 条，约 400ms 后自建补源
  // 才合并出第 3 条“fcjav 去码版”。旧逻辑在“公共已收尾 + 已有 2 条”时直接
  // 进入短静默窗口，第一次详情页永久少第 3 条；再次点击资源才补齐。
  const number = "RCTD-743";
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-743/pub-original.mp4",
    "https://fast-stream.jav.si/rctd-743/pub-reducing.mp4",
  ];
  const javtifulUrl = "https://fast-stream.jav.si/rctd-743/javtiful-720.mp4";
  const detailUrl = "https://javtiful.com/zh/video/90007/RCTD-743";
  const pageUrl = "https://getav.net/zh/videos/rctd-743";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  const getavSource = {
    movieId: number,
    type: "raw_1080p",
    url: "https://static.worldstatic.com/rctd-743/1080/index.txt",
    quality: 1080,
  };
  const allUrls = [...publicUrls, javtifulUrl];
  const env = {
    JAVSTRM_ORIGIN: "https://resolver.example",
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/45"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/45")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 45, number, title: `${number} Late self-hosted` },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.startsWith("https://resolver.example/api/resolve") ||
        target.includes("/api/v/resolve")
      ) {
        // 公共批次很快落地 2 条。
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "reducing",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response(`<a href="${detailUrl}">${number}</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: number,
            playerSources: [{ src: javtifulUrl, type: "video/mp4", size: 720 }],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === pageUrl || target === readerUrl) {
        // 自建补源在公共链路收尾之后才补出第 3 条。
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return new Response(
          `<html><title>${number} Test | GetAV</title>` +
          `${JSON.stringify({ videoSources: [getavSource] })}</html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (/\/rctd-743\/\d+\/index\.txt$/.test(target)) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-743\/\d+\/segment\.ts$/.test(target)) {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  // 关键断言：没有在公共 2 条落地后 400ms 就返回。第 3 条来自晚到的自建补源。
  assert.ok(elapsed >= 1000, `first screen returned too early at ${elapsed}ms`);
  assert.equal(payload.MediaSourceCount, allUrls.length + 1);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls, getavSource.url].sort(),
  );
});

test("returns the full first-screen batch when one real source arrives before four more", async () => {
  // 用户现场最常见的首次进入时序：自建补源先给出 1 条真实线路，公共解析器
  // 约 2 秒再补齐 4 条。详情响应必须直接包含合并后的 5 条，不能先把单条
  // 快照交给客户端，再要求用户退出详情页重进。
  const code = "RCTD-745";
  const detailUrl = `https://javtiful.com/zh/video/90008/${code}`;
  const firstUrl =
    "https://fast-stream.jav.si/rctd-745/self-first-1080.mp4";
  const laterUrls = [
    "https://fast-stream.jav.si/rctd-745/public-original-1080.mp4",
    "https://fast-stream.jav.si/rctd-745/public-original-720.mp4",
    "https://fast-stream.jav.si/rctd-745/public-decoded-1080.mp4",
    "https://fast-stream.jav.si/rctd-745/public-decoded-720.mp4",
  ];
  const allUrls = [firstUrl, ...laterUrls];
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/47"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/47")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: {
                id: 47,
                number: code,
                title: `${code} First Screen Batch`,
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`/api/v/resolve?code=${code}`)) {
        await new Promise((resolve) => setTimeout(resolve, 1900));
        return new Response(
          JSON.stringify({
            variants: laterUrls.map((sourceUrl, index) => ({
              variant: index < 2
                ? `fcjav_original_${index}`
                : `fcjav_reducing_${index}`,
              label: index < 2 ? "原版" : "去码版",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${code}`) {
        return new Response(`<a href="${detailUrl}">${code}</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: code,
            playerSources: [{
              src: firstUrl,
              type: "video/mp4",
              size: 1080,
            }],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (
        target.includes("getav.net") ||
        target.includes("r.jina.ai") ||
        target.includes("api.microlink.io")
      ) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, new RegExp(`/api/subtitle\\?name=${code}`));
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
  assert.ok(
    elapsed >= 1800,
    `first screen answered before the remaining sources arrived at ${elapsed}ms`,
  );
  assert.ok(elapsed < 4500, `first screen took ${elapsed}ms`);
});

test("keeps a cold detail request alive for a real source just past the old deadline", async () => {
  // 线上 JUX-844 实测：元数据约 1.2 秒，首条真实源约 8.43 秒才到。
  // 旧总截止 8.4 秒会先返回“暂无可用线路（解析中）”；这里把时间线固定为
  // 元数据 1.5 秒 + 公共源 7.2 秒，验证 9.2 秒总截止能保住真实多源。
  const number = "RCTD-744";
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-744/public-1080.mp4",
    "https://fast-stream.jav.si/rctd-744/public-720.mp4",
  ];
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 8000,
    JAVSTRM_ORIGIN: "https://resolver.example",
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/46"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/46")) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 46, number, title: `${number} Cold deadline` },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.startsWith("https://resolver.example/api/resolve") ||
        target.includes("/api/v/resolve")
      ) {
        await new Promise((resolve) => setTimeout(resolve, 7200));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "reducing",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response(`<html><title>${number} not found</title></html>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (publicUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, new RegExp(`/api/subtitle\\?name=${number}`));
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.equal(payload.MediaSourceCount, publicUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...publicUrls].sort(),
  );
  assert.ok(elapsed >= 8500, `cold detail returned too early at ${elapsed}ms`);
  assert.ok(elapsed < 9700, `cold detail took ${elapsed}ms`);
});

test("waits within the bounded first-screen grace for a public batch that still lands in time", async () => {
  // 线上真实时序：自建补源（Javtiful / GetAV）0.3~1.3 秒先回 3~4 条，公共解析器
  // 1.5~4 秒才把整批线路挤完。旧实现只要自建链路“单独收尾 + ≥3 条”就用 400ms
  // 静默窗口提前答复，首屏停在自建那 3~4 条，退出详情页再进才变多（用户反馈的
  // “第一次点开只有一个/几个播放源”）。现在给公共批次留一段有界的补时：只要求
  // 公共批次在补时（RESOLVE_VIDEO_FIRST_SCREEN_GRACE_MS）内落地，就用两批合并后
  // 的完整线路答复；补时用尽仍然没有公共线路的极端情况由下面那条用例覆盖。
  const detailUrl = "https://javtiful.com/zh/video/99998/RCTD-741";
  const selfHostedUrls = [
    "https://fast-stream.jav.si/rctd-741/self-1080.mp4",
    "https://fast-stream.jav.si/rctd-741/self-720.mp4",
    "https://fast-stream.jav.si/rctd-741/self-480.mp4",
  ];
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-741/pub-original.mp4",
    "https://fast-stream.jav.si/rctd-741/pub-reducing.mp4",
  ];
  const allUrls = [...selfHostedUrls, ...publicUrls];
  const env = {
    // 预算比公共批次（3 秒）更宽：首屏返回不是被预算截断。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/43"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/43")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 43, number: "RCTD-741", title: "RCTD-741 Settled" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-741")) {
        // 公共解析链路：慢到超出自建快照的旧静默窗口，但仍在补时窗口内。
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "backup",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-741") {
        return new Response(`<a href="${detailUrl}">RCTD-741 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-741 Test",
            playerSources: selfHostedUrls.map((src, index) => ({
              src,
              type: "video/mp4",
              size: 1080 - index * 360,
            })),
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-741/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  // 关键断言 1：首屏是两批合并后的完整线路，不是先到的自建那 3 条。
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
  // 关键断言 2：等到了公共批次（3 秒），但被补时窗口约束住，没有拖到 9 秒上限。
  assert.ok(elapsed < 4500, `first screen took ${elapsed}ms`);
});

test("answers with the self-hosted lines once the first-screen grace expires", async () => {
  // 公共解析器这条链路偶尔会整条挂住（本地实测 HZGD-032：8.8 秒都没吐出第一条
  // 线路）。此时手上已经有自建补源的 3 条真实线路，首屏不该陪它空等到 9 秒上限，
  // 否则客户端要么一直转圈、要么撞上自己的 HTTP 超时。
  const detailUrl = "https://javtiful.com/zh/video/99997/RCTD-742";
  const selfHostedUrls = [
    "https://fast-stream.jav.si/rctd-742/self-1080.mp4",
    "https://fast-stream.jav.si/rctd-742/self-720.mp4",
    "https://fast-stream.jav.si/rctd-742/self-480.mp4",
  ];
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 9000,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/44"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/44")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 44, number: "RCTD-742", title: "RCTD-742 Stalled" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-742")) {
        // 公共解析器挂住：超过 PUBLIC_STALL_MS(7s) 仍不吐出任何线路。
        // mock 放到 7.5 秒，避开 7.0 秒静默逃生口的边界抖动。
        await new Promise((resolve) => setTimeout(resolve, 7500));
        return new Response(JSON.stringify({ variants: [] }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-742") {
        return new Response(`<a href="${detailUrl}">RCTD-742 Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-742 Test",
            playerSources: selfHostedUrls.map((src, index) => ({
              src,
              type: "video/mp4",
              size: 1080 - index * 360,
            })),
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (selfHostedUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-742/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  // 首屏是自建那 3 条真实线路，而不是“暂无可用线路”占位源。
  assert.equal(payload.MediaSourceCount, selfHostedUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...selfHostedUrls].sort(),
  );
  // 关键断言：补时窗口一过就答复，没有死等到 9 秒上限。
  assert.ok(elapsed >= 7000, `first screen returned too early at ${elapsed}ms`);
  assert.ok(elapsed < 9000, `first screen took ${elapsed}ms`);
});

test("waits past the thin-source window when a settled self-hosted batch has one line", async () => {
  // JUX-844 线上冷启动时序：自建链路 3.4 秒收尾时只有 1 条，公共 fcjav
  // 批次约 6.3 秒才到。旧实现会在 5.2 秒用单条自建线路答复，第一次进入
  // 详情页因此只显示一个播放源；退出重进命中后台缓存后才变成多源。
  const code = "RCTD-743";
  const detailUrl = `https://javtiful.com/zh/video/99999/${code}`;
  const selfHostedUrl =
    "https://fast-stream.jav.si/rctd-743/self-original.mp4";
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-743/fcjav-original.mp4",
    "https://fast-stream.jav.si/rctd-743/fcjav-decode.mp4",
  ];
  const allUrls = [selfHostedUrl, ...publicUrls];
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 9000,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/45"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/45")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 45, number: code, title: `${code} JUX-844` },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`/api/v/resolve?code=${code}`)) {
        await new Promise((resolve) => setTimeout(resolve, 6300));
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "fcjav_original",
                sourceUrl: publicUrls[0],
                sourceType: "video/mp4",
              },
              {
                variant: "fcjav_decode",
                sourceUrl: publicUrls[1],
                sourceType: "video/mp4",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${code}`) {
        return new Response(`<a href="${detailUrl}">${code} Test</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        await new Promise((resolve) => setTimeout(resolve, 3400));
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: `${code} Test`,
            playerSources: [{
              src: selfHostedUrl,
              type: "video/mp4",
              size: 1080,
            }],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, new RegExp(`/api/subtitle\\?name=${code}`));
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
  assert.ok(elapsed < 8000, `first screen took ${elapsed}ms`);
});

test("waits through the extended cold-start window when the public batch completes with six lines", async () => {
  // 同一资源的两种解析端点：
  // - 主解析端 0.2 秒只回 1 条；
  // - 上游公开端 6.8 秒才回其余 5 条。
  // 线上实测有资源约 7 秒才补齐；旧实现会在第一份快照后 3~6.2 秒返回单条。
  // 新实现必须跨过这两个窗口，等两条链路合并后再返回完整的 6 条。
  const firstUrl = "https://fast-stream.jav.si/123456/primary-1080.mp4";
  const publicUrls = [
    "https://fast-stream.jav.si/123456/public-original.mp4",
    "https://fast-stream.jav.si/123456/public-reducing.mp4",
    "https://fast-stream.jav.si/123456/public-original-2.mp4",
    "https://fast-stream.jav.si/123456/public-mosaic.mp4",
    "https://fast-stream.jav.si/123456/public-mosaic-gg.mp4",
  ];
  const allUrls = [firstUrl, ...publicUrls];
  const env = {
    JAVSTRM_ORIGIN: "https://resolver.example",
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 7400,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "123456", title: "Numeric Cold Start" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith("https://resolver.example/api/resolve")) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: firstUrl,
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.startsWith(
          "https://catembylegacy.fastcdn.dpdns.org/api/v/resolve",
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 6800));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "javgg_original" : `javgg_backup_${index}`,
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (allUrls.includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      // 纯数字番号现在也会查自建补源（Javtiful / GetAV）：这里按“查不到”处理。
      if (
        target.includes("javtiful.com") ||
        target.includes("r.jina.ai") ||
        target.includes("getav.net")
      ) {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=123456/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(payload.MediaSourceCount, allUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).sort(),
    [...allUrls].sort(),
  );
});

test("keeps inline HLS lines on the first screen when every upstream line is a data URL", async () => {
  const inlineSources = [0, 1, 2].map((index) =>
    `data:application/vnd.apple.mpegurl,${encodeURIComponent([
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:10,",
      `https://media.example/rctd-740/segment-${index}.ts`,
      "#EXT-X-ENDLIST",
      "",
    ].join("\n"))}`
  );
  const env = {
    // 首屏预算压到 1.2 秒：完整解析链（含分片校验）来不及收尾，唯一能在
    // 预算内出现的线路只能来自“公共解析器第一批快照”。上游三份线路全是
    // data: 内联 HLS（RCTD-740 在真实上游的形态）；旧实现把内联清单一律
    // 判成不可用，resolverPayloadUsableSourceCount 归零，详情页只能回落到
    // “暂无可用线路”占位源，客户端首屏就没有任何播放线路。
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 1200,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Inline" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve?code=RCTD-740")) {
        return new Response(
          JSON.stringify({
            variants: inlineSources.map((sourceUrl, index) => ({
              variant: index === 0 ? "javgg_original" : `javgg_backup_${index}`,
              sourceUrl,
              sourceType: "application/vnd.apple.mpegurl",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith("https://javtiful.com")) {
        return new Response("<html><body></body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  // 内联 HLS 也算可用线路：首屏必须是全部三条真实线路，而不是占位源。
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.equal(payload.MediaSourceCount, 3);
  for (const source of payload.MediaSources) {
    assert.equal(source.Container, "m3u8");
    assert.match(source.DirectStreamUrl, /\/Videos\/42\/stream\.m3u8/);
    assert.doesNotMatch(source.DirectStreamUrl, /source=/);
  }
});

test("does not persist a thin result after the supplement finishes below target", async () => {
  const db = createPlaybackD1();
  const env = {
    PLAYBACK_DB: db,
    SELF_HOSTED_MERGE_BUDGET_MS: 60,
  };
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-740/public-4k.mp4",
    "https://fast-stream.jav.si/rctd-740/public-1080.mp4",
  ];
  const pageUrl = "https://getav.net/zh/videos/rctd-740";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: {
                id: 42,
                number: "RCTD-740",
                title: "RCTD-740 Test",
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index === 0 ? "original" : "backup",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === pageUrl || target === readerUrl) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (publicUrls.includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(payload.MediaSources.length, 2);
  assert.equal(
    [...db.rows.keys()].some((key) =>
      key.startsWith("video-persist-v1\u0000")
    ),
    false,
  );
});

test("drops pseudo-HLS supplements and keeps validated self-hosted lines", async () => {
  const publicUrl = "https://fast-stream.jav.si/rctd-740/public.mp4";
  const javtifulUrl = "https://fast-stream.jav.si/rctd-740/720.mp4";
  const javtifulDetail = "https://javtiful.com/zh/video/12345/RCTD-740";
  const getav4kUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const getavPseudoUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const pseudoImageUrl = "https://static.worldstatic.com/rctd-740/1080/cover.jpg";
  const readerUrl = "https://r.jina.ai/https://getav.net/zh/videos/rctd-740";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { SELF_HOSTED_MERGE_BUDGET_MS: 1000 },
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: publicUrl,
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(
          `<a href="${javtifulDetail}">RCTD-740 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === javtifulDetail) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: javtifulUrl, type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === readerUrl) {
        return new Response(
          `<html><title>RCTD-740 Test | GetAV</title>${JSON.stringify({
            videoSources: [
              { movieId: "RCTD-740", type: "raw_4k", url: getav4kUrl, quality: 2160 },
              {
                movieId: "RCTD-740",
                type: "raw_1080p",
                url: getavPseudoUrl,
                quality: 1080,
              },
            ],
          })}</html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if ([publicUrl, javtifulUrl].includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (target === getav4kUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === getavPseudoUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          pseudoImageUrl,
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === "https://static.worldstatic.com/rctd-740/4k/segment.ts") {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name).sort(),
    ["原版", "MemoJav 720P Javtiful", "GetAV 原版 4K"].sort(),
  );
  assert.equal(calls.includes(pseudoImageUrl), false);
});

test("deduplicates exact cross-source URLs but keeps distinct URLs", async () => {
  const publicUrl = "https://h1.gzankun.com/rctd-740/public.mp4";
  const sharedUrl = "https://fast-stream.jav.si/rctd-740/1080.mp4";
  const javtifulDetail = "https://javtiful.com/zh/video/12345/RCTD-740";
  const getavUrl = "https://static.worldstatic.com/rctd-740/1080/index.txt";
  const readerUrl = "https://r.jina.ai/https://getav.net/zh/videos/rctd-740";
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    { SELF_HOSTED_MERGE_BUDGET_MS: 1000 },
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
        return new Response(
          JSON.stringify({
            variants: [
              {
                variant: "original",
                sourceUrl: publicUrl,
                sourceType: "video/mp4",
              },
              {
                variant: "javtiful_1080",
                label: "Javtiful 1080P",
                sourceUrl: sharedUrl,
                sourceType: "video/mp4",
                quality: 1080,
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response(
          `<a href="${javtifulDetail}">RCTD-740 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === javtifulDetail) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: "RCTD-740 Test",
            playerSources: [
              { src: sharedUrl, type: "video/mp4", size: 1080 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === readerUrl) {
        return new Response(
          `<html><title>RCTD-740 Test | GetAV</title>${JSON.stringify({
            videoSources: [
              { movieId: "RCTD-740", type: "raw_1080p", url: getavUrl, quality: 1080 },
            ],
          })}</html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if ([publicUrl, sharedUrl].includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (target === getavUrl) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === "https://static.worldstatic.com/rctd-740/1080/segment.ts") {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const sourceUrls = payload.MediaSources.map((source) =>
    new URL(source.Path).searchParams.get("source")
  );
  assert.equal(response.status, 200);
  assert.equal(payload.MediaSources.length, 3);
  assert.equal(sourceUrls.filter((source) => source === sharedUrl).length, 1);
  assert.equal(sourceUrls.includes(publicUrl), true);
  assert.equal(sourceUrls.includes(getavUrl), true);
});

test("loads Javtiful ticket sources through the playback handshake", async () => {
  resetEmbyCachesForTests();
  const detailUrl = "https://javtiful.com/zh/video/12345/SAN-449";
  const sourceUrl = "https://fast-stream.jav.si/san-449/1080.mp4";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "SAN-449", title: "SAN-449 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=SAN-449`)) {
        return new Response(
          JSON.stringify({ variants: [] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=SAN-449") {
        return new Response(
          `<a href="${detailUrl}">SAN-449 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            playback: {
              endpoint: "/zh/video/12345/SAN-449/playback",
              ticket: "ticket-token",
            },
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === "https://javtiful.com/csrf-token") {
        return new Response(JSON.stringify({ token: "csrf-token" }), {
          headers: {
            "content-type": "application/json",
            "set-cookie": "javtiful_session=session-cookie; Path=/",
          },
        });
      }
      if (target === `${detailUrl}/playback`) {
        return new Response(
          JSON.stringify({
            success: true,
            videoTitle: "SAN-449 Test",
            sources: [{ src: sourceUrl, type: "video/mp4", size: 1080 }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === sourceUrl) {
        return new Response(new Uint8Array(512), {
          status: 206,
          headers: {
            "content-range": "bytes 0-511/512",
            "content-type": "video/mp4",
          },
        });
      }
      if (target.startsWith("https://memojav.org/hls/get_video_info.php")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    ["MemoJav 1080P Javtiful"],
  );
  assert.equal(calls.filter((target) => target === sourceUrl).length, 1);
});

test("maps a list item id through JavDB public details and keeps Javtiful as a playback source", async () => {
  resetEmbyCachesForTests();
  const javdbDetailUrl = "https://javdb.com/v/ABF005X";
  const detailUrl = "https://javtiful.com/zh/video/12345/ABF-005";
  const sourceUrl = "https://fast-stream.jav.si/abf-005/720.mp4";
  const javdbSearchHtml = `
    <a href="/v/ABF005X" class="box" title="ABF-005 Public title">
      <div class="video-title"><strong>ABF-005</strong> Public title</div>
    </a>`;
  const javdbDetailHtml = `
    <link rel="canonical" href="${javdbDetailUrl}" />
    <h2 class="title is-4"><strong class="current-title">ABF-005 Public title</strong></h2>
    <img class="video-cover" src="https://c0.jdbstatic.com/covers/ab/ABF005X.jpg" />
    <nav class="panel movie-panel-info">
      <div class="panel-block first-block"><strong>番號:</strong>
        <span class="value"><a>ABF-005</a></span><a data-clipboard-text="ABF-005"></a>
      </div>
    </nav>`;
  const calls = [];
  await handleProxy(
    new Request("https://clone.example/Items?Limit=1&Recursive=true"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v1/movies")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movies: [{
                id: 35,
                number: "ABF-005",
                title: "ABF-005 Test",
                can_play: true,
                has_cnsub: true,
              }],
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ code: 0, data: [] }));
    },
  );

  const response = await handleProxy(
    new Request("https://clone.example/Items/35/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/35")) {
        return new Response(
          JSON.stringify({
            success: 0,
            action: "UpgradeRequired",
            message: "請更新 App 到最新版本後再試",
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javdb.com/search?q=ABF-005") {
        return new Response(javdbSearchHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (target === javdbDetailUrl) {
        return new Response(javdbDetailHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (target === "https://javtiful.com/zh/search?q=ABF-005") {
        return new Response(
          `<a href="${detailUrl}">ABF-005 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === detailUrl) {
        return new Response(
          `<script type="application/ld+json">${JSON.stringify({
            "@type": "VideoObject",
            name: "ABF-005 Test",
            uploadDate: "2026-01-02T00:00:00Z",
          })}</script>` +
            `<script id="frontWatchConfig">${JSON.stringify({
              playback: { ticket: "ticket-token" },
            })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === "https://javtiful.com/csrf-token") {
        return new Response(JSON.stringify({ token: "csrf-token" }), {
          headers: {
            "set-cookie": "javtiful_session=session-cookie; Path=/",
          },
        });
      }
      if (target === "https://javtiful.com/video/12345/playback") {
        return new Response(
          JSON.stringify({
            success: true,
            videoTitle: "ABF-005 Test",
            sources: [{ src: sourceUrl, type: "video/mp4", size: 720 }],
          }),
        );
      }
      if (target === sourceUrl) {
        return new Response(new Uint8Array(512), {
          status: 206,
          headers: {
            "content-range": "bytes 0-511/512",
            "content-type": "video/mp4",
          },
        });
      }
      if (target.startsWith("https://memojav.org/hls/get_video_info.php")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify({ code: 0, data: [] }));
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(calls.some((target) => target.includes("/v4/movies/35")), true);
  assert.equal(calls.includes("https://javdb.com/search?q=ABF-005"), true);
  assert.equal(calls.includes(javdbDetailUrl), true);
  assert.equal(
    calls.some((target) => target === "https://javtiful.com/zh/search?q=ABF-005"),
    true,
  );
  assert.deepEqual(payload.MediaSources.map((source) => source.Name), [
    "MemoJav 720P Javtiful",
  ]);
});

test("loads Javtiful MP4 qualities in order and probes each stream", async () => {
  const detailUrl = "https://javtiful.com/zh/video/12345/SAN-449";
  const fullHdUrl = "https://fast-stream.jav.si/san-449/1080.mp4";
  const hdUrl = "https://fast-stream.jav.si/san-449/720.mp4";
  const calls = [];
  const rangeHeaders = new Map();
  const javtifulWatch = JSON.stringify({
    videoTitle: "SAN-449 Test",
    playerSources: [
      { src: fullHdUrl, type: "video/mp4", size: 1080 },
      { src: hdUrl, type: "video/mp4", size: 720 },
    ],
  });

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "SAN-449", title: "SAN-449 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=SAN-449`)) {
        return new Response(
          JSON.stringify({ variants: [] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=SAN-449") {
        return new Response(
          `<a href="${detailUrl}">SAN-449 Test</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${javtifulWatch}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (
        target ===
          "https://r.jina.ai/https://getav.net/zh/videos/san-449" ||
        target === "https://getav.net/zh/videos/san-449"
      ) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === fullHdUrl || target === hdUrl) {
        rangeHeaders.set(target, init.headers.get("range"));
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=SAN-449/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    ["MemoJav 1080P Javtiful", "MemoJav 720P Javtiful"],
  );
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      source.MediaStreams.find((stream) => stream.Type === "Video").Height
    ),
    [1080, 720],
  );
  assert.equal(calls.filter((target) => target === fullHdUrl).length, 1);
  assert.equal(calls.filter((target) => target === hdUrl).length, 1);
  assert.equal(rangeHeaders.get(fullHdUrl), "bytes=0-511");
  assert.equal(rangeHeaders.get(hdUrl), "bytes=0-511");
});

test("loads all GetAV qualities through parallel page requests", async () => {
  const calls = [];
  let readerAttempts = 0;
  const sourceQualities = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
    ["raw_720p", 720],
    ["raw_480p", 480],
  ];
  const videoSources = sourceQualities.map(([type, quality]) => ({
    movieId: "RCTD-740",
    type,
    url: `https://static.worldstatic.com/rctd-740/${quality}/index.txt`,
    quality,
  }));
  const pageUrl = "https://getav.net/zh/videos/rctd-740";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  const escapedJinaPage =
    `<html><title>RCTD-740 Test | GetAV</title>` +
    JSON.stringify({ videoSources }).replace(/"/g, '\\"') +
    `</html>`;
  const partialJinaPage =
    `<html><title>RCTD-740 Test | GetAV</title>` +
    JSON.stringify({ videoSources: videoSources.slice(0, 2) }).replace(/"/g, '\\"') +
    `</html>`;

  const response = await handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "RCTD-740", title: "RCTD-740 Test" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
        return new Response(
          JSON.stringify({ variants: [] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === "https://javtiful.com/zh/search?q=RCTD-740") {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === readerUrl) {
        assert.equal(init.headers.get("x-respond-with"), "html");
        readerAttempts += 1;
        if (readerAttempts === 1) {
          return new Response(
            JSON.stringify({
              code: 429,
              name: "RateLimitTriggeredError",
              message: "Per IP rate limit exceeded",
            }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "0",
              },
            },
          );
        }
        return new Response(
          readerAttempts === 2 ? partialJinaPage : escapedJinaPage,
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
      if (target === pageUrl) {
        return new Response("<html><title>Access denied</title></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      if (/\/rctd-740\/\d+\/index\.txt$/.test(target)) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-740\/\d+\/segment\.ts$/.test(target)) {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-740/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(calls.filter((target) => target === readerUrl).length, 3);
  assert.equal(calls.includes(pageUrl), true);
  assert.deepEqual(
    payload.MediaSources.map((source) => source.Name),
    [
      "GetAV 原版 4K",
      "GetAV 原版 1080P",
      "GetAV 原版 720P",
      "GetAV 原版 480P",
    ],
  );
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      source.MediaStreams.find((stream) => stream.Type === "Video").Height
    ),
    [2160, 1080, 720, 480],
  );
});

test("stops calling the reader while the Jina rate limit is in effect", async () => {
  const readerCalls = [];
  const movies = { 42: "RCTD-750", 43: "RCTD-751" };
  const fetchImpl = async (url) => {
    const target = String(url);
    if (/\/v4\/movies\/(42|43)$/.test(target)) {
      const id = Number(target.split("/").pop());
      const number = movies[id];
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id, number, title: `${number} Test` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=")) {
      const code = new URL(target).searchParams.get("code").toLowerCase();
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              label: "原版",
              sourceUrl: `https://fast-stream.jav.si/${code}/fcjav-original.mp4`,
              sourceType: "video/mp4",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("javtiful.com/zh/search")) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.startsWith("https://r.jina.ai/")) {
      readerCalls.push(target);
      return new Response(
        JSON.stringify({ code: 429, message: "Per IP rate limit exceeded" }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "0",
          },
        },
      );
    }
    if (/getav\.net\/zh\/videos\//.test(target)) {
      return new Response("<html><title>Access denied</title></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    if (target.includes("fast-stream.jav.si")) {
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    return new Response(JSON.stringify({ code: 0, data: [] }), {
      headers: { "content-type": "application/json" },
    });
  };

  for (const id of [42, 43]) {
    const response = await handleProxy(
      new Request(`https://clone.example/Items/${id}/PlaybackInfo`, {
        method: "POST",
      }),
      {},
      {},
      fetchImpl,
    );
    assert.equal(response.status, 200);
  }

  // 第一次解析：Jina 429 后只再给一次机会（2 次请求）。第二次解析落在冷却期，
  // 一次都不该再打 Jina——否则 Cloudflare 共享出口 IP 的额度会被瞬间打空，
  // 后面所有用户都拿不到 720P/480P。
  assert.equal(readerCalls.length, 2);
});

test("reuses cached GetAV qualities from D1 without another reader request", async () => {
  const db = createPlaybackD1();
  const number = "RCTD-752";
  const slug = number.toLowerCase();
  const readerUrl = `https://r.jina.ai/https://getav.net/zh/videos/${slug}`;
  const getavSources = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
    ["raw_720p", 720],
    ["raw_480p", 480],
  ].map(([type, quality]) => ({
    movieId: number,
    type,
    quality,
    url: `https://static.worldstatic.com/${slug}/${quality}/index.txt`,
  }));
  const getavUrls = getavSources.map((source) => source.url);
  const page = `<html><title>${number} Test | GetAV</title>` +
    `${JSON.stringify({ videoSources: getavSources })}</html>`;
  let readerCalls = 0;
  let readerAvailable = true;
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/48")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 48, number, title: `${number} Test` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=")) {
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              label: "原版",
              sourceUrl: `https://fast-stream.jav.si/${slug}/fcjav-original.mp4`,
              sourceType: "video/mp4",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("javtiful.com/zh/search")) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target === readerUrl) {
      readerCalls += 1;
      if (!readerAvailable) {
        return new Response("{}", {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (/getav\.net\/zh\/videos\//.test(target)) {
      return new Response("<html><title>Access denied</title></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    if (target.includes("fast-stream.jav.si")) {
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    if (getavUrls.includes(target)) {
      return new Response([
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:6",
        "#EXTINF:6,",
        "segment.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"), {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
      status: 206,
      headers: { "content-type": "video/mp2t" },
    });
  };
  const env = { PLAYBACK_DB: db };

  const first = await handleProxy(
    new Request("https://clone.example/Items/48/PlaybackInfo", { method: "POST" }),
    env,
    {},
    fetchImpl,
  );
  const firstPayload = await first.json();
  assert.equal(
    firstPayload.MediaSources.filter((source) =>
      String(source.Name || "").includes("GetAV")
    ).length,
    4,
  );
  const readerCallsAfterFirst = readerCalls;
  assert.equal(readerCallsAfterFirst >= 1, true);

  // 第二次请求：内存缓存清空、Jina 已经不可用；如果 D1 里的 GetAV 线路
  // 没有复用，720P/480P 会直接消失。
  resetEmbyCachesForTests();
  readerAvailable = false;
  const second = await handleProxy(
    new Request("https://clone.example/Items/48/PlaybackInfo", { method: "POST" }),
    env,
    {},
    fetchImpl,
  );
  const secondPayload = await second.json();
  assert.deepEqual(
    secondPayload.MediaSources
      .filter((source) => String(source.Name || "").includes("GetAV"))
      .map((source) =>
        source.MediaStreams.find((stream) => stream.Type === "Video").Height
      )
      .sort((left, right) => right - left),
    [2160, 1080, 720, 480],
  );
  assert.equal(readerCalls, readerCallsAfterFirst);
});

test("fills GetAV qualities through the Microlink renderer when Jina is rate limited", async () => {
  const number = "RCTD-753";
  const slug = number.toLowerCase();
  const getavSources = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
    ["raw_720p", 720],
    ["raw_480p", 480],
  ].map(([type, quality]) => ({
    movieId: number,
    type,
    quality,
    url: `https://static.worldstatic.com/${slug}/${quality}/index.txt`,
  }));
  const getavUrls = getavSources.map((source) => source.url);
  const page = `<html><title>${number} Test | GetAV</title>` +
    `${JSON.stringify({ videoSources: getavSources })}</html>`;
  let microlinkCalls = 0;
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/49")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 49, number, title: `${number} Test` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=")) {
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              label: "原版",
              sourceUrl: `https://fast-stream.jav.si/${slug}/fcjav-original.mp4`,
              sourceType: "video/mp4",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("javtiful.com/zh/search")) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.startsWith("https://r.jina.ai/")) {
      return new Response("{}", {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });
    }
    if (target.startsWith("https://api.microlink.io/")) {
      microlinkCalls += 1;
      return new Response(
        JSON.stringify({ status: "success", data: { html: page } }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (/getav\.net\/zh\/videos\//.test(target)) {
      return new Response("<html><title>Access denied</title></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    if (getavUrls.includes(target)) {
      return new Response(
        [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
        { headers: { "content-type": "application/vnd.apple.mpegurl" } },
      );
    }
    return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
      status: 206,
      headers: { "content-type": "video/mp2t" },
    });
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/49/PlaybackInfo", { method: "POST" }),
    { ITEM_DETAIL_RESOLVE_BUDGET_MS: 12000 },
    {},
    fetchImpl,
  );
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(microlinkCalls >= 1, true);
  assert.deepEqual(
    payload.MediaSources
      .filter((source) => String(source.Name || "").includes("GetAV"))
      .map((source) => source.MediaStreams.find((stream) => stream.Type === "Video").Height)
      .sort((left, right) => right - left),
    [2160, 1080, 720, 480],
  );
});

test("refetches GetAV when the stored variants are missing qualities", async () => {
  const db = createPlaybackD1();
  const number = "RCTD-754";
  const slug = number.toLowerCase();
  const allSources = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
    ["raw_720p", 720],
    ["raw_480p", 480],
  ].map(([type, quality]) => ({
    movieId: number,
    type,
    quality,
    url: `https://static.worldstatic.com/${slug}/${quality}/index.txt`,
  }));
  // 上一次只抓到 4K/1080P 就落了库：这份缺档缓存不能挡住后续重抓。
  db.rows.set(
    `getav-variants-v1\u0000${slug}`,
    JSON.stringify({
      variants: allSources.slice(0, 2).map((source) => ({
        sourceUrl: source.url,
        sourceType: "application/vnd.apple.mpegurl",
        label: "原版 (GetAV)",
        variant: `getav_${source.type}`,
        title: `${number} Test`,
        quality: source.quality,
        family: "raw",
      })),
      savedAt: Date.now(),
    }),
  );
  const page = `<html><title>${number} Test | GetAV</title>` +
    `${JSON.stringify({ videoSources: allSources })}</html>`;
  const getavUrls = allSources.map((source) => source.url);
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/50")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 50, number, title: `${number} Test` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve?code=")) {
      return new Response(
        JSON.stringify({
          variants: [
            {
              variant: "original",
              label: "原版",
              sourceUrl: `https://fast-stream.jav.si/${slug}/fcjav-original.mp4`,
              sourceType: "video/mp4",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("javtiful.com/zh/search")) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.startsWith("https://api.microlink.io/")) {
      return new Response(
        JSON.stringify({ status: "success", data: { html: page } }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.startsWith("https://r.jina.ai/")) {
      return new Response("{}", {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });
    }
    if (/getav\.net\/zh\/videos\//.test(target)) {
      return new Response("<html><title>Access denied</title></html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    if (getavUrls.includes(target)) {
      return new Response(
        [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
        { headers: { "content-type": "application/vnd.apple.mpegurl" } },
      );
    }
    return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
      status: 206,
      headers: { "content-type": "video/mp2t" },
    });
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/50/PlaybackInfo", { method: "POST" }),
    { PLAYBACK_DB: db, ITEM_DETAIL_RESOLVE_BUDGET_MS: 12000 },
    {},
    fetchImpl,
  );
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.MediaSources
      .filter((source) => String(source.Name || "").includes("GetAV"))
      .map((source) => source.MediaStreams.find((stream) => stream.Type === "Video").Height)
      .sort((left, right) => right - left),
    [2160, 1080, 720, 480],
  );
});

test("includes late GetAV retry qualities in the first detail response", async () => {
  const number = "RCTD-744";
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-744/fcjav-original.mp4",
    "https://fast-stream.jav.si/rctd-744/fcjav-decode.mp4",
    "https://fast-stream.jav.si/rctd-744/javgg-original.mp4",
    "https://fast-stream.jav.si/rctd-744/javgg-decode.mp4",
  ];
  const sourceQualities = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
    ["raw_720p", 720],
    ["raw_480p", 480],
  ];
  const getavSources = sourceQualities.map(([type, quality]) => ({
    movieId: number,
    type,
    url: `https://static.worldstatic.com/rctd-744/${quality}/index.txt`,
    quality,
  }));
  const getavUrls = getavSources.map((source) => source.url);
  const pageUrl = "https://getav.net/zh/videos/rctd-744";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  const getavPage = (sources) =>
    `<html><title>${number} Test | GetAV</title>` +
    `${JSON.stringify({ videoSources: sources })}</html>`;
  let readerAttempts = 0;
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 9000,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/47"),
    env,
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/47")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 47, number, title: `${number} Test` } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.includes(`/api/v/resolve?code=${number}`) ||
        target.includes(`/api/resolve?code=${number}`)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index % 2 === 0 ? "original" : "decode",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === readerUrl) {
        assert.equal(init.headers.get("x-respond-with"), "html");
        readerAttempts += 1;
        if (readerAttempts === 1) {
          return new Response(getavPage(getavSources.slice(0, 2)), {
            headers: { "content-type": "text/html" },
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 900));
        return new Response(getavPage(getavSources), {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === pageUrl) {
        return new Response(getavPage(getavSources.slice(0, 2)), {
          headers: { "content-type": "text/html" },
        });
      }
      if (publicUrls.includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (getavUrls.includes(target)) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-744\/\d+\/segment\.ts$/.test(target)) {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-744/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.equal(payload.MediaSourceCount, publicUrls.length + getavUrls.length);
  const returnedSources = payload.MediaSources.map((source) =>
    new URL(source.Path).searchParams.get("source")
  );
  assert.deepEqual(
    returnedSources.filter(Boolean).sort(),
    [...publicUrls, ...getavUrls].sort(),
  );
  assert.deepEqual(
    payload.MediaSources
      .filter((source) => String(source.Name || "").includes("GetAV"))
      .map((source) =>
        source.MediaStreams.find((stream) => stream.Type === "Video").Height
      ),
    [2160, 1080, 720, 480],
  );
  assert.ok(elapsed < 3500, `first detail response took ${elapsed}ms`);
});

test("returns available sources when a GetAV retry misses the first-screen window", async () => {
  const number = "RCTD-745";
  const publicUrls = [
    "https://fast-stream.jav.si/rctd-745/fcjav-original.mp4",
    "https://fast-stream.jav.si/rctd-745/fcjav-decode.mp4",
    "https://fast-stream.jav.si/rctd-745/javgg-original.mp4",
    "https://fast-stream.jav.si/rctd-745/javgg-decode.mp4",
  ];
  const getavSources = [
    {
      movieId: number,
      type: "raw_4k",
      url: "https://static.worldstatic.com/rctd-745/2160/index.txt",
      quality: 2160,
    },
    {
      movieId: number,
      type: "raw_1080p",
      url: "https://static.worldstatic.com/rctd-745/1080/index.txt",
      quality: 1080,
    },
  ];
  const getavUrls = getavSources.map((source) => source.url);
  const pageUrl = "https://getav.net/zh/videos/rctd-745";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  const getavPage =
    `<html><title>${number} Test | GetAV</title>` +
    `${JSON.stringify({ videoSources: getavSources })}</html>`;
  let readerAttempts = 0;
  const env = {
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 9000,
    SELF_HOSTED_MERGE_BUDGET_MS: 40,
  };
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/48"),
    env,
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/48")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 48, number, title: `${number} Test` } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.includes(`/api/v/resolve?code=${number}`) ||
        target.includes(`/api/resolve?code=${number}`)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(
          JSON.stringify({
            variants: publicUrls.map((sourceUrl, index) => ({
              variant: index % 2 === 0 ? "original" : "decode",
              sourceUrl,
              sourceType: "video/mp4",
            })),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response("<html>No matching video</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === readerUrl) {
        assert.equal(init.headers.get("x-respond-with"), "html");
        readerAttempts += 1;
        if (readerAttempts === 1) {
          return new Response(getavPage, {
            headers: { "content-type": "text/html" },
          });
        }
        // 超过 7 秒的 GetAV 重试等待窗口，但会在请求超时前结束，避免测试
        // 进程留下悬空定时器。首屏只能使用重试前已经发布的 4K/1080P。
        await new Promise((resolve) => setTimeout(resolve, 7200));
        return new Response(getavPage, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === pageUrl) {
        return new Response(getavPage, {
          headers: { "content-type": "text/html" },
        });
      }
      if (publicUrls.includes(target)) {
        assert.equal(init.headers.get("range"), "bytes=0-511");
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (getavUrls.includes(target)) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-745\/\d+\/segment\.ts$/.test(target)) {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=RCTD-745/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  const elapsed = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  assert.equal(payload.MediaSourceCount, publicUrls.length + getavUrls.length);
  assert.deepEqual(
    payload.MediaSources.map((source) =>
      new URL(source.Path).searchParams.get("source")
    ).filter(Boolean).sort(),
    [...publicUrls, ...getavUrls].sort(),
  );
  assert.ok(elapsed >= 6800, `first detail response returned too early at ${elapsed}ms`);
  assert.ok(elapsed < 8200, `first detail response took ${elapsed}ms`);
});

test("returns ready GetAV sources without waiting for a cold MemoJav probe", async () => {
  const number = "RCTD-740";
  const sourceUrls = [
    "https://fast-stream.jav.si/rctd-740/getav-1080.mp4",
    "https://fast-stream.jav.si/rctd-740/getav-720.mp4",
  ];
  const memoUrl = "https://video10.memojav.net/stream/RCTD-740/master.m3u8";
  let memoCalls = 0;
  const env = {
    RESOLVER_MERGE_BUDGET_MS: 30,
    SELF_HOSTED_MERGE_BUDGET_MS: 30,
    REMOTE_HLS_VALIDATION_BUDGET_MS: 500,
  };
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number, title: `${number} Cold MemoJav` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (
      target.includes("/api/v/resolve") ||
      target.includes("/api/resolve")
    ) {
      return new Response(
        JSON.stringify({
          variants: sourceUrls.map((sourceUrl, index) => ({
            variant: index === 0 ? "getav_raw_1080p" : "getav_raw_720p",
            label: index === 0 ? "原版 1080P (GetAV)" : "原版 720P (GetAV)",
            sourceUrl,
            sourceType: "video/mp4",
            quality: index === 0 ? 1080 : 720,
          })),
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === `https://javtiful.com/zh/search?q=${number}`) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.includes("getav.net") || target.includes("r.jina.ai")) {
      return new Response("<html><title>Not found</title></html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }
    if (target.startsWith("https://memojav.org/hls/get_video_info.php")) {
      memoCalls += 1;
      // 旧实现会在这里同步等满 2500ms；新实现只给 200ms 首屏预算。
      await new Promise((resolve) => setTimeout(resolve, 1700));
      return memoInfoResponse("hls", memoUrl);
    }
    if (sourceUrls.includes(target)) {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    if (target.includes(`/api/subtitle?name=${number}`)) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const playbackInfo = () => handleProxy(
    new Request("https://clone.example/Items/42/PlaybackInfo", {
      method: "POST",
    }),
    env,
    {},
    fetchImpl,
  );

  const startedAt = Date.now();
  const firstResponse = await playbackInfo();
  const firstElapsedMs = Date.now() - startedAt;
  const firstPayload = await firstResponse.json();

  assert.equal(firstResponse.status, 200);
  assert.ok(
    firstElapsedMs < 1300,
    `PlaybackInfo waited ${firstElapsedMs}ms for a cold MemoJav probe`,
  );
  assert.equal(firstPayload.MediaSources.length, 2);
  assert.equal(
    firstPayload.MediaSources.some((source) =>
      String(source.Name || "").includes("MemoJav")
    ),
    false,
  );

  await new Promise((resolve) => setTimeout(resolve, 1800));
  const secondResponse = await playbackInfo();
  const secondPayload = await secondResponse.json();

  assert.equal(secondResponse.status, 200);
  assert.equal(memoCalls, 1);
  assert.equal(secondPayload.MediaSources.length, 4);
  assert.equal(
    secondPayload.MediaSources.filter((source) =>
      String(source.Name || "").includes("MemoJav")
    ).length,
    2,
  );
});

test("public resolver proxy waits for variants after a 1.8 second gap", async () => {
  let resolverCalls = 0;
  const response = await handleProxy(
    new Request("https://clone.example/api/v/resolve?code=RCTD-740&lang=zh"),
    { JAVSTRM_ORIGIN: UPSTREAM },
    {},
    async (url) => {
      assert.match(url, /\/api\/(?:v\/)?resolve\?code=RCTD-740/);
      resolverCalls += 1;
      return delayedResolverResponse();
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(resolverCalls, 2);
  assert.equal(payload.variants.length, 6);
  assert.deepEqual(
    payload.variants
      .map((variant) => variant.variant)
      .filter((variant) => variant.startsWith("getav_")),
    ["getav_raw_4k", "getav_raw_1080p"],
  );
});

test("public resolver keeps waiting when the first result only has pseudo-HLS sources", async () => {
  const fakePlaylist = [
    "#EXTM3U",
    "#EXTINF:1,",
    "https://lh3.googleusercontent.com/not-a-video.jpg",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const pseudoSource = `data:application/vnd.apple.mpegurl,${encodeURIComponent(fakePlaylist)}`;
  const earlyVariants = [
    { variant: "fcjav_original", sourceUrl: pseudoSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "fcjav_reducing_mosaic", sourceUrl: pseudoSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "javgg_original", sourceUrl: pseudoSource, sourceType: "application/vnd.apple.mpegurl" },
    { variant: "javgg_reducing_mosaic", sourceUrl: pseudoSource, sourceType: "application/vnd.apple.mpegurl" },
  ];
  const lateVariants = [
    { variant: "getav_raw_4k", sourceUrl: "https://static.worldstatic.com/rctd-740/4k/index.txt", sourceType: "application/vnd.apple.mpegurl", quality: 2160 },
    { variant: "getav_raw_1080p", sourceUrl: "https://static.worldstatic.com/rctd-740/1080/index.txt", sourceType: "application/vnd.apple.mpegurl", quality: 1080 },
  ];
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const response = await handleProxy(
    new Request("https://clone.example/api/v/resolve?code=RCTD-740&lang=zh"),
    { JAVSTRM_ORIGIN: UPSTREAM },
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/api/v/resolve")) {
        fallbackCalls += 1;
        // 回退端点比旧的 4.5 秒合并窗口慢，但在放宽后的窗口内完成。
        await new Promise((resolve) => setTimeout(resolve, 6000));
        return new Response(
          JSON.stringify({ variants: [...earlyVariants, ...lateVariants] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.match(target, /\/api\/resolve\?code=RCTD-740/);
      primaryCalls += 1;
      return new Response(
        JSON.stringify({ variants: earlyVariants }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(primaryCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.equal(payload.variants.length, 6);
  assert.deepEqual(
    payload.variants
      .map((variant) => variant.variant)
      .filter((variant) => variant.startsWith("getav_")),
    ["getav_raw_4k", "getav_raw_1080p"],
  );
});

test("public resolver keeps same-name variants that come from distinct source URLs", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/api/v/resolve?code=RCTD-740&lang=zh"),
    { JAVSTRM_ORIGIN: UPSTREAM },
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/api/v/resolve")) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "https://cdn-b.example/stream/index.m3u8",
              sourceType: "application/vnd.apple.mpegurl",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "original",
            sourceUrl: "https://cdn-a.example/stream/index.m3u8",
            sourceType: "application/vnd.apple.mpegurl",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.variants.length, 2);
  assert.deepEqual(
    payload.variants.map((variant) => variant.sourceUrl).sort(),
    [
      "https://cdn-a.example/stream/index.m3u8",
      "https://cdn-b.example/stream/index.m3u8",
    ],
  );
});

test("embeds a directly streamable media source in movie details", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest"),
    {},
    {},
    async (url) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: {
                id: 42,
                number: "TEST-001",
                title: "Test Movie",
                can_play: true,
                has_cnsub: true,
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "https://fast-stream.jav.si/video/test.mp4",
              sourceType: "video/mp4",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.match(url, /\/api\/subtitle\?name=TEST-001/);
      return new Response(
        JSON.stringify({
          code: 0,
          data: [{
            cid: "subtitle-1",
            url: "https://subtitle.example/test.srt",
            ext: "srt",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(payload.MediaSourceCount, 1);
  assert.match(payload.Path, /\/Videos\/42\/stream\.mp4/);
  assert.equal(payload.MediaSources[0].MediaStreams[1].Type, "Audio");
  assert.equal(payload.MediaSources[0].DefaultSubtitleStreamIndex, 2);
});

test("returns a stable detail ETag and honors conditional detail requests", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "TEST-001",
              title: "Test Movie",
              can_play: true,
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes(`${RESOLVER}/api/v/resolve`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "original",
            sourceUrl: "https://fast-stream.jav.si/video/test.mp4",
            sourceType: "video/mp4",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    assert.match(url, /\/api\/subtitle\?name=TEST-001/);
    return new Response(
      JSON.stringify({ code: 0, data: [] }),
      { headers: { "content-type": "application/json" } },
    );
  };

  const first = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest"),
    {},
    {},
    fetchImpl,
  );
  const firstPayload = await first.json();
  const etag = first.headers.get("etag");
  assert.ok(etag);
  assert.equal(firstPayload.Id, "42");
  assert.equal(firstPayload.MediaSources[0].Id, firstPayload.MediaSources[0].MediaSourceId);
  assert.equal(firstPayload.UserData.PlaybackPositionTicks, 0);

  const unchanged = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest", {
      headers: { "if-none-match": etag },
    }),
    {},
    {},
    fetchImpl,
  );
  // 详情 DTO 带 20 秒刷新桶，永远不再回 304：Emby 客户端把整份 DTO 存在本地
  // 数据库里，304 会让它继续显示“上一次部署时缓存的旧详情页”（用户反馈）。
  // 同一个 20 秒桶内 ETag 依然稳定，客户端不会因为无意义字段反复刷新。
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.headers.get("etag"), etag);

  resetEmbyCachesForTests();
  const changed = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest", {
      headers: { "if-none-match": etag },
    }),
    {},
    {},
    async (url, init) => {
      if (url.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: {
              movie: {
                id: 42,
                number: "TEST-001",
                title: "Test Movie Changed",
                can_play: true,
              },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return fetchImpl(url, init);
    },
  );
  assert.equal(changed.status, 200);
  const changedPayload = await changed.json();
  assert.equal(changedPayload.Name, "TEST-001 Test Movie Changed");
  assert.notEqual(changed.headers.get("etag"), etag);
});

test("serves inline HLS variants through a short Emby stream URL", async () => {
  const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttps://media.example/segment.ts\n#EXT-X-ENDLIST\n";
  const inlineSource = `data:application/vnd.apple.mpegurl,${encodeURIComponent(playlist)}`;
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number: "TEST-001", title: "HLS Movie" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "javgg_original",
            sourceUrl: inlineSource,
            sourceType: "application/vnd.apple.mpegurl",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/subtitle")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const playback = await handleProxy(
    new Request("https://clone.example/emby/Items/42/PlaybackInfo?api_key=bbjavdb-guest", {
      method: "POST",
    }),
    {},
    {},
    fetchImpl,
  );
  const mediaSource = (await playback.json()).MediaSources[0];
  assert.equal(mediaSource.Container, "m3u8");
  assert.match(mediaSource.DirectStreamUrl, /\/emby\/Videos\/42\/stream\.m3u8/);
  assert.doesNotMatch(mediaSource.DirectStreamUrl, /source=/);
  assert.ok(mediaSource.DirectStreamUrl.length < 200);

  const stream = await handleProxy(
    new Request(new URL(mediaSource.DirectStreamUrl, "https://clone.example")),
    {},
    {},
    fetchImpl,
  );
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /application\/vnd\.apple\.mpegurl/);
  const rewritten = await stream.text();
  assert.match(rewritten, /^https:\/\/media\.example\/segment\.ts$/m);
});

test("proxies GG pseudo-HLS segments for every player instead of direct byterange", async () => {
  // 服务器GG / fcjav / javgg 的分片是「70 字节 PNG 外壳 + 纯 TS」。Ext-X-BYTERANGE
  // 直连方案（零流量）在真实播放器上会一直加载/黑屏，所以现在一律回 Worker 代理
  // 剥壳并改回 video/mp2t；只有一眼就是普通媒体文件（.ts/.m4s/.mp4…）的分片直连。
  const segmentA =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/aaa~tplv-d5opwmad15-ttam-origin.image?x-expires=1814258524";
  const segmentB =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/bbb~tplv-d5opwmad15-ttam-origin.image?x-expires=1814258524";
  // fcjav 的另一种伪 HLS：CDN 域名随机、路径是 "/"，只能靠扩展名判断。
  const segmentC = "https://qooglecdn.com/?t=202507035d0d4dbf51af1ed64eb9902a";
  // 真正的普通分片仍然直连 CDN，保持零 Worker 媒体流量。
  const segmentD = "https://media.example.com/plain/seg-1.ts";
  const playlist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXT-X-VERSION:3",
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXTINF:10.010,",
    segmentA,
    "#EXTINF:10.010,",
    segmentB,
    "#EXTINF:10.010,",
    segmentC,
    "#EXTINF:10.010,",
    segmentD,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  const inlineSource =
    `data:application/vnd.apple.mpegurl,${encodeURIComponent(playlist)}`;
  // 70 字节 PNG 外壳 + 3 个 TS 包，满足 embeddedMpegTsOffset 的包序列校验。
  const embeddedTs = (() => {
    const bytes = new Uint8Array(70 + 188 * 3);
    bytes.fill(0x11);
    for (let index = 0; index < 70; index += 1) bytes[index] = index & 0xff;
    for (const offset of [70, 70 + 188, 70 + 376]) bytes[offset] = 0x47;
    return bytes;
  })();
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 42, number: "RCTD-740", title: "GG Inline" } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "javgg_original",
            label: "原版 (服务器GG)",
            sourceUrl: inlineSource,
            sourceType: "application/vnd.apple.mpegurl",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === segmentA || target === segmentB || target === segmentC) {
      return new Response(embeddedTs, {
        status: 206,
        headers: { "content-type": "image/png" },
      });
    }
    if (target === segmentD) {
      return new Response(embeddedTs, {
        status: 200,
        headers: { "content-type": "video/mp2t" },
      });
    }
    if (target.includes("/api/subtitle")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const playback = await handleProxy(
    new Request(
      "https://clone.example/emby/Items/42/PlaybackInfo?api_key=bbjavdb-guest",
      { method: "POST" },
    ),
    {},
    {},
    fetchImpl,
  );
  const mediaSource = (await playback.json()).MediaSources[0];
  assert.equal(mediaSource.Container, "m3u8");
  const streamUrl = new URL(
    mediaSource.DirectStreamUrl,
    "https://clone.example",
  ).toString();

  for (
    const userAgent of [
      "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0",
      "AppleCoreMedia/1.0.0.20L498 (iPhone; U; CPU OS)",
      "",
    ]
  ) {
    const stream = await handleProxy(
      new Request(streamUrl, { headers: { "user-agent": userAgent } }),
      {},
      {},
      fetchImpl,
    );
    assert.equal(stream.status, 200);
    const playlistBody = await stream.text();
    // 不再改写 EXT-X-BYTERANGE：CDN 对 4MB+ Range 长时间不吐字节，播放器黑屏。
    assert.doesNotMatch(playlistBody, /#EXT-X-BYTERANGE/);
    assert.match(playlistBody, /^#EXT-X-VERSION:3$/m);
    // 伪 HLS 分片全部走本地代理剥壳，未知 CDN 的无扩展名短链也在内。
    for (const segment of [segmentA, segmentB, segmentC]) {
      // 代理 URL 会把 "~" 也转义成 %7E，这里跟着转义后再比对。
      const proxied = `/emby-media/?url=${
        encodeURIComponent(segment).replace(/~/g, "%7E")
      }`;
      assert.ok(
        playlistBody.includes(proxied),
        `${segment} 应该走代理\n${playlistBody}`,
      );
      assert.ok(
        !playlistBody.split("\n").includes(segment),
        `${segment} 不应该再直连 CDN`,
      );
    }
    // 真正的媒体文件分片保持直连。
    assert.ok(playlistBody.includes(segmentD), segmentD);
  }
});

test("rewrites master and child HLS manifests through the local media proxy", async () => {
  const masterUrl = "https://fast-stream.jav.si/live/master.m3u8";
  const videoChildUrl = "https://fast-stream.jav.si/live/video/index.m3u8";
  const audioChildUrl = "https://fast-stream.jav.si/live/audio/index.m3u8";
  const keyUrl = "https://fast-stream.jav.si/live/video/keys/key.key";
  const initUrl = "https://fast-stream.jav.si/live/video/init.mp4";
  const segmentUrl = "https://fast-stream.jav.si/live/video/segments/one.m4s";
  const master = [
    "#EXTM3U",
    "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"English\",URI=\"audio/index.m3u8\"",
    "#EXT-X-STREAM-INF:BANDWIDTH=1280000,AUDIO=\"audio\"",
    "video/index.m3u8",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const child = [
    "#EXTM3U",
    "#EXT-X-KEY:METHOD=AES-128,URI=\"keys/key.key\"",
    "#EXT-X-MAP:URI=\"init.mp4\"",
    "#EXTINF:6,",
    "segments/one.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const calls = [];
  let childRequestHeaders;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push(target);
    if (target === masterUrl) {
      return new Response(master, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (target === videoChildUrl) {
      childRequestHeaders = init.headers;
      return new Response(child, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const masterResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(masterUrl)}`,
    ),
    {},
    {},
    fetchImpl,
  );
  assert.equal(masterResponse.status, 200);
  const rewrittenMaster = await masterResponse.text();
  assert.equal(
    masterResponse.headers.get("content-length"),
    String(new TextEncoder().encode(rewrittenMaster).byteLength),
  );
  for (const target of [videoChildUrl, audioChildUrl]) {
    assert.ok(rewrittenMaster.includes(encodeURIComponent(target)), target);
  }

  const childLine = rewrittenMaster
    .split("\n")
    .find((line) => line.includes(encodeURIComponent(videoChildUrl)));
  assert.ok(childLine);
  assert.match(childLine, /[?&]kind=manifest(?:&|$)/);
  const childResponse = await handleProxy(
    new Request(childLine, { headers: { range: "bytes=0-1023" } }),
    {},
    {},
    fetchImpl,
  );
  assert.equal(childResponse.status, 200);
  assert.equal(new Headers(childRequestHeaders).get("range"), null);
  const rewrittenChild = await childResponse.text();
  assert.equal(
    childResponse.headers.get("content-length"),
    String(new TextEncoder().encode(rewrittenChild).byteLength),
  );
  assert.ok(rewrittenChild.includes(encodeURIComponent(keyUrl)), keyUrl);
  assert.ok(rewrittenChild.includes(encodeURIComponent(initUrl)), initUrl);
  assert.ok(rewrittenChild.includes(segmentUrl), segmentUrl);
  assert.deepEqual(calls, [masterUrl, videoChildUrl]);
});

test("rewrites normal HLS segments as direct upstream URLs", async () => {
  const manifestUrl = "https://fast-stream.jav.si/live/index.m3u8";
  const segmentUrl = "https://fast-stream.jav.si/live/segments/one.ts?token=abc";
  const pseudoUrl = "https://fast-stream.jav.si/live/segments/two.image";
  const playlist = [
    "#EXTM3U",
    "#EXTINF:6,",
    "segments/one.ts?token=abc",
    "#EXTINF:6,",
    "segments/two.image",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
    ),
    {},
    {},
    async () => new Response(playlist, {
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    }),
  );
  assert.equal(response.status, 200);
  const rewritten = await response.text();
  assert.ok(rewritten.includes(segmentUrl), segmentUrl);
  assert.ok(rewritten.includes(encodeURIComponent(pseudoUrl)), pseudoUrl);
  assert.match(
    rewritten,
    /\/emby-media\/\?url=https%3A%2F%2Ffast-stream\.jav\.si%2Flive%2Fsegments%2Ftwo\.image/,
  );
});

test("rewrites a 206 HLS manifest for an explicit manifest request", async () => {
  const manifestUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const keyUrl = "https://static.worldstatic.com/rctd-740/4k/glyph.woff?e=1";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/4k/seg-0.woff2?e=1";
  const manifest = [
    "#EXTM3U",
    "#EXT-X-KEY:METHOD=AES-128,URI=\"glyph.woff?e=1\"",
    "#EXTINF:6,",
    "seg-0.woff2?e=1",
    "#EXT-X-ENDLIST",
  ].join("\n");
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
      { headers: { range: "bytes=0-1023" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(manifest, {
        status: 206,
        headers: {
          "content-range": `bytes 0-${manifest.length - 1}/${manifest.length}`,
          "content-type": "application/vnd.apple.mpegurl",
        },
      });
    },
  );

  assert.equal(requestHeaders.get("range"), null);
  assert.equal(requestHeaders.get("if-range"), null);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), null);
  const rewritten = await response.text();
  assert.ok(rewritten.includes(encodeURIComponent(keyUrl)));
  assert.ok(rewritten.includes(encodeURIComponent(segmentUrl)));
});

test("prewarms the first GetAV HLS segments in the background", async () => {
  const manifestUrl = "https://static.worldstatic.com/getav/prefetch/index.txt";
  const segmentUrls = Array.from(
    { length: 5 },
    (_, index) =>
      `https://static.worldstatic.com/getav/prefetch/seg-${index}.woff2?e=1`,
  );
  const manifest = [
    "#EXTM3U",
    ...segmentUrls.flatMap((segmentUrl) => {
      const parsed = new URL(segmentUrl);
      return [
        "#EXTINF:6,",
        parsed.pathname.split("/").pop() + parsed.search,
      ];
    }),
    "#EXT-X-ENDLIST",
  ].join("\n");
  const calls = [];
  const backgroundTasks = [];
  let activeFetches = 0;
  let maxActiveFetches = 0;
  const context = {
    waitUntil(task) {
      backgroundTasks.push(task);
      return task;
    },
  };
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push(target);
    if (target === manifestUrl) {
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.headers.get("origin"), "https://getav.net");
    assert.equal(init.headers.get("referer"), "https://getav.net/");
    assert.equal(init.headers.get("user-agent"), "Mozilla/5.0");
    assert.equal(init.headers.get("range"), null);
    activeFetches += 1;
    maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
    await new Promise((resolve) => setTimeout(resolve, 10));
    activeFetches -= 1;
    return new Response(new Uint8Array([0x47, 0, 0, 0]), {
      headers: { "content-type": "video/mp2t" },
    });
  };

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
    ),
    { GETAV_HLS_PREFETCH_SEGMENTS: "1" },
    context,
    fetchImpl,
  );

  assert.equal(response.status, 200);
  const rewritten = await response.text();
  // Whole TS segments are kept intact by default, so five playlist entries stay
  // five client requests; background prefetch still warms only the first one.
  assert.equal((rewritten.match(/\/emby-media\//g) || []).length, 5);
  assert.equal(backgroundTasks.length, 1);
  await Promise.all(backgroundTasks);

  assert.equal(calls[0], manifestUrl);
  assert.deepEqual(calls.slice(1).sort(), segmentUrls.slice(0, 1).sort());
  assert.equal(maxActiveFetches, 1);
});

test("does not prewarm GetAV HLS segments by default", async () => {
  const manifestUrl = "https://static.worldstatic.com/getav/default/index.m3u8";
  const segmentUrl = "https://static.worldstatic.com/getav/default/seg-0.woff2?e=1";
  const manifest = [
    "#EXTM3U",
    "#EXTINF:6,",
    "seg-0.woff2?e=1",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const calls = [];
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
    ),
    {},
    {
      waitUntil() {
        throw new Error("default prefetch must not schedule background work");
      },
    },
    async (url) => {
      calls.push(String(url));
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls, [manifestUrl]);
  assert.ok(!calls.includes(segmentUrl));
});

test("does not prewarm later GetAV HLS segments as playback advances", async () => {
  const manifestUrl = "https://static.worldstatic.com/getav/rolling/index.m3u8";
  const segmentUrls = Array.from(
    { length: 8 },
    (_, index) =>
      `https://static.worldstatic.com/getav/rolling/seg-${index}.woff2?e=1`,
  );
  const manifest = [
    "#EXTM3U",
    ...segmentUrls.flatMap((segmentUrl) => {
      const parsed = new URL(segmentUrl);
      return [
        "#EXTINF:6,",
        parsed.pathname.split("/").pop() + parsed.search,
      ];
    }),
    "#EXT-X-ENDLIST",
  ].join("\n");
  const calls = [];
  const backgroundTasks = [];
  const context = {
    waitUntil(task) {
      backgroundTasks.push(task);
      return task;
    },
  };
  const fetchImpl = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target === manifestUrl) {
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response(new Uint8Array([0x47, 0, 0, 0]), {
      headers: { "content-type": "video/mp2t" },
    });
  };

  const manifestResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
    ),
    {},
    context,
    fetchImpl,
  );
  assert.equal(manifestResponse.status, 200);
  await manifestResponse.text();
  await Promise.all(backgroundTasks);

  const callsAfterManifest = new Set(calls);
  const segmentUrl = segmentUrls[1];
  const segmentResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(segmentUrl)}&hls=1&kind=segment&depth=1`,
    ),
    {},
    context,
    fetchImpl,
  );
  assert.equal(segmentResponse.status, 200);
  await segmentResponse.arrayBuffer();
  await Promise.all(backgroundTasks);

  const rollingCalls = calls.filter((target) => !callsAfterManifest.has(target));
  assert.deepEqual(rollingCalls, [segmentUrl]);
});

test("does not prewarm HLS segments from non-GetAV hosts", async () => {
  const manifestUrl = "https://fast-stream.jav.si/live/index.m3u8";
  const segmentUrl = "https://fast-stream.jav.si/live/segment-0.ts";
  const manifest = [
    "#EXTM3U",
    "#EXTINF:6,",
    segmentUrl,
    "#EXT-X-ENDLIST",
  ].join("\n");
  let fetches = 0;
  const backgroundTasks = [];
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}&hls=1&kind=manifest`,
    ),
    {},
    {
      waitUntil(task) {
        backgroundTasks.push(task);
        return task;
      },
    },
    async (url) => {
      fetches += 1;
      assert.equal(String(url), manifestUrl);
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(response.status, 200);
  await response.text();
  assert.equal(fetches, 1);
  assert.equal(backgroundTasks.length, 0);
});

test("does not forward Range when a direct HLS stream is a manifest", async () => {
  const sourceUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/4k/seg-0.woff2?e=1";
  const manifest = [
    "#EXTM3U",
    "#EXTINF:6,",
    "seg-0.woff2?e=1",
    "#EXT-X-ENDLIST",
  ].join("\n");
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby/Videos/42/stream.m3u8?api_key=bbjavdb-guest&source=${encodeURIComponent(sourceUrl)}&sourceType=application%2Fvnd.apple.mpegurl`,
      { headers: { range: "bytes=0-1023" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(manifest, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(requestHeaders.get("range"), null);
  assert.equal(response.status, 200);
  const rewritten = await response.text();
  assert.ok(rewritten.includes(encodeURIComponent(segmentUrl)));
});

test("marks key and encrypted segment proxy URLs and forces safe content types", async () => {
  const manifestUrl = "https://static.worldstatic.com/rctd-740/4k/index.txt";
  const keyUrl = "https://static.worldstatic.com/rctd-740/4k/glyph.woff?e=1";
  const segmentUrl = "https://static.worldstatic.com/rctd-740/4k/seg-0.woff2?e=1";
  const keyBytes = Uint8Array.from({ length: 16 }, (_, index) => 0x10 + index);
  let segmentRequestHeaders;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target === manifestUrl) {
      return new Response([
        "#EXTM3U",
        "#EXT-X-KEY:METHOD=AES-128,URI=\"glyph.woff?e=1\",IV=0x00000000000000000000000000000000",
        "#EXTINF:6,",
        "seg-0.woff2?e=1",
        "#EXT-X-ENDLIST",
      ].join("\n"), {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (target === keyUrl) {
      return new Response(keyBytes, {
        headers: { "content-type": "font/woff2" },
      });
    }
    if (target === segmentUrl) {
      segmentRequestHeaders = init.headers;
      return new Response(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "font/woff2",
          etag: "segment-etag",
        },
      });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const manifestResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(manifestUrl)}`,
    ),
    {},
    {},
    fetchImpl,
  );
  const rewritten = await manifestResponse.text();
  const keyLine = rewritten
    .split("\n")
    .find((line) => line.startsWith("#EXT-X-KEY:"));
  const keyProxyUrl = /URI="([^"]+)"/.exec(keyLine)?.[1] || "";
  const segmentProxyUrl = rewritten
    .split("\n")
    .find((line) => line.includes(encodeURIComponent(segmentUrl))) || "";
  assert.match(keyProxyUrl, /[?&]hls=1(?:&|$)/);
  assert.match(keyProxyUrl, /[?&]kind=key(?:&|$)/);
  assert.match(segmentProxyUrl, /[?&]hls=1(?:&|$)/);
  assert.match(segmentProxyUrl, /[?&]kind=segment(?:&|$)/);
  assert.match(segmentProxyUrl, /[?&]encrypted=1(?:&|$)/);

  const keyResponse = await handleProxy(
    new Request(keyProxyUrl),
    {},
    {},
    fetchImpl,
  );
  assert.equal(keyResponse.status, 200);
  assert.equal(keyResponse.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual(new Uint8Array(await keyResponse.arrayBuffer()), keyBytes);

  const segmentResponse = await handleProxy(
    new Request(segmentProxyUrl, {
      headers: { range: "bytes=0-3" },
    }),
    {},
    {},
    fetchImpl,
  );
  assert.equal(segmentResponse.status, 206);
  // fcjav 的 font/woff2 外壳必须进入伪 TS 归一化路径；四个字节探测不出
  // 外壳时按媒体分片语义回传，不把字体类型暴露给播放器。
  assert.equal(
    segmentResponse.headers.get("content-type"),
    "application/octet-stream",
  );
  assert.equal(segmentResponse.headers.get("content-range"), "bytes 0-3/4");
  assert.equal(segmentResponse.headers.get("etag"), "segment-etag");
  assert.equal(new Headers(segmentRequestHeaders).get("range"), "bytes=0-3");
});

test("forwards Range and conditional headers through the media proxy", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/test.mp4";
  const bytes = new Uint8Array([0, 1, 2, 3]);
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      {
        headers: {
          "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT",
          "if-none-match": "etag-test",
          "if-range": "etag-test",
          range: "bytes=0-3",
        },
      },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(bytes, {
        status: 206,
        headers: {
          "accept-ranges": "bytes",
          "content-length": "4",
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
          etag: "etag-test",
          "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT",
        },
      });
    },
  );

  assert.equal(requestHeaders.get("range"), "bytes=0-3");
  assert.equal(requestHeaders.get("if-range"), "etag-test");
  assert.equal(requestHeaders.get("if-none-match"), "etag-test");
  assert.equal(
    requestHeaders.get("if-modified-since"),
    "Wed, 21 Oct 2015 07:28:00 GMT",
  );
  assert.equal(requestHeaders.get("origin"), UPSTREAM);
  assert.equal(requestHeaders.get("referer"), `${UPSTREAM}/`);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-3/4");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("etag"), "etag-test");
  assert.equal(
    response.headers.get("last-modified"),
    "Wed, 21 Oct 2015 07:28:00 GMT",
  );
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("retries a transient 5xx media response once", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/transient.mp4";
  const bytes = new Uint8Array([4, 3, 2, 1]);
  let attempts = 0;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("temporary", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-length": String(bytes.length),
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(attempts, 2);
  assert.equal(response.status, 206);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("retries a transient upstream 502 exactly once", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/transient-502.mp4";
  const bytes = new Uint8Array([5, 0, 2, 1]);
  let attempts = 0;
  let firstBodyCancelled = false;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      { headers: { range: "bytes=0-3" } },
    ),
    { MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS: "2" },
    {},
    async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(new ReadableStream({
          cancel() {
            firstBodyCancelled = true;
          },
        }), {
          status: 502,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-length": String(bytes.length),
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(attempts, 2);
  assert.equal(firstBodyCancelled, true);
  assert.equal(response.status, 206);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("does not retry non-transient upstream 5xx media responses", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/upstream-500.mp4";
  let attempts = 0;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async () => {
      attempts += 1;
      return new Response("upstream failure", {
        status: 500,
        headers: { "content-type": "text/plain" },
      });
    },
  );

  assert.equal(attempts, 1, "a plain upstream 500 must not create a retry storm");
  assert.equal(response.status, 500);
});

test("passes a media Range request through to the upstream and returns the partial response", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/range-first.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const requestedRange = "bytes=4-7";
  const partialBytes = Uint8Array.from([4, 5, 6, 7]);
  let upstreamFetches = 0;
  let waitUntilCalls = 0;
  const context = {
    waitUntil(task) {
      waitUntilCalls += 1;
      return task;
    },
  };
  const seenRanges = [];

  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: requestedRange } }),
    {},
    context,
    async (_url, init = {}) => {
      upstreamFetches += 1;
      seenRanges.push(init.headers.get("range"));
      return new Response(partialBytes, {
        status: 206,
        headers: {
          "content-length": String(partialBytes.length),
          "content-range": "bytes 4-7/20",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(upstreamFetches, 1);
  assert.deepEqual(seenRanges, [requestedRange]);
  assert.equal(waitUntilCalls, 0);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 4-7/20");
  assert.equal(response.headers.get("content-length"), String(partialBytes.length));
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    partialBytes,
  );
});

test("rejects a mismatched media Range response without retrying", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/range-mismatch.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const requestedRange = "bytes=4-7";
  let upstreamFetches = 0;

  const upstream = async () => {
    upstreamFetches += 1;
    return new Response(Uint8Array.from([0, 0, 0, 0]), {
      status: 206,
      headers: {
        "content-length": "4",
        "content-range": "bytes 0-3/20",
        "content-type": "video/mp2t",
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrl, { headers: { range: requestedRange } }),
    {},
    {},
    upstream,
  );
  // 上游根本没有包含请求区间，不能伪装成可用分片。
  assert.equal(first.status, 502);
  assert.equal(upstreamFetches, 1);

  const second = await handleProxy(
    new Request(proxyUrl, { headers: { range: requestedRange } }),
    {},
    {},
    upstream,
  );
  assert.equal(second.status, 502);
  assert.equal(upstreamFetches, 2, "mismatched Range bytes must never be cached");
});

test("rejects a persistently mismatched media Range without poisoning the cache", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/range-mismatch-persistent.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  let upstreamFetches = 0;

  const upstream = async () => {
    upstreamFetches += 1;
    return new Response(Uint8Array.from([0, 0, 0, 0]), {
      status: 206,
      headers: {
        "content-length": "4",
        "content-range": "bytes 0-3/20",
        "content-type": "video/mp2t",
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=4-7" } }),
    {},
    {},
    upstream,
  );
  assert.equal(first.status, 502);
  assert.equal(upstreamFetches, 1);

  const second = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=4-7" } }),
    {},
    {},
    upstream,
  );
  assert.equal(second.status, 502);
  assert.equal(upstreamFetches, 2, "invalid bytes must never be cached");
});

test("does not cache an HTML media error page", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/html-error.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const errorBytes = new TextEncoder().encode(
    "<!doctype html><title>Error 1022</title><h1>Cloudflare error</h1>",
  );
  const mediaBytes = Uint8Array.from([0x47, 0, 0, 0]);
  let upstreamFetches = 0;

  const upstream = async () => {
    upstreamFetches += 1;
    if (upstreamFetches === 1) {
      return new Response(errorBytes, {
        status: 200,
        headers: {
          "content-length": String(errorBytes.length),
          "content-type": "text/html; charset=utf-8",
        },
      });
    }
    return new Response(mediaBytes, {
      status: 200,
      headers: {
        "content-length": String(mediaBytes.length),
        "content-type": "video/mp2t",
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    upstream,
  );
  assert.equal(first.status, 502);

  const second = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    upstream,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
  assert.equal(upstreamFetches, 2);
});

test("does not cache a disguised media error document", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/disguised-error.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const errorBytes = new TextEncoder().encode(
    "Error 1022: Cloudflare rate limit",
  );
  const mediaBytes = Uint8Array.from([0x47, 0, 0, 0]);
  let upstreamFetches = 0;

  const upstream = async () => {
    upstreamFetches += 1;
    if (upstreamFetches === 1) {
      return new Response(errorBytes, {
        status: 200,
        headers: {
          "content-length": String(errorBytes.length),
          "content-type": "application/octet-stream",
        },
      });
    }
    return new Response(mediaBytes, {
      status: 200,
      headers: {
        "content-length": String(mediaBytes.length),
        "content-type": "video/mp2t",
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    upstream,
  );
  assert.equal(first.status, 200);
  await assert.rejects(first.arrayBuffer(), /media error document/);

  const second = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    upstream,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
  assert.equal(upstreamFetches, 2);
});

test("normalizes rotating media signatures without merging distinct segments", () => {
  const first = mediaSegmentCacheKeyForTests(
    "https://p16.example/video/seg-001.ts?token=one&segment=1&x-expires=100",
  );
  const second = mediaSegmentCacheKeyForTests(
    "https://p16.example/video/seg-001.ts?segment=1&token=two&x-expires=200",
  );
  const reordered = mediaSegmentCacheKeyForTests(
    "https://p16.example/video/seg-001.ts?x-expires=300&segment=1&token=three",
  );
  const otherSegment = mediaSegmentCacheKeyForTests(
    "https://p16.example/video/seg-002.ts?segment=2&token=one&x-expires=100",
  );
  const otherIdentity = mediaSegmentCacheKeyForTests(
    "https://p16.example/video/seg-001.ts?segment=2&token=one&x-expires=100",
  );

  assert.equal(first, second);
  assert.equal(first, reordered);
  assert.notEqual(first, otherSegment);
  assert.notEqual(first, otherIdentity);
});

test("serves a repeated identical media Range request from the range cache without a second upstream fetch", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/range-repeat.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const partialBytes = Uint8Array.from([9, 8, 7, 6]);
  let upstreamFetches = 0;

  const upstream = async () => {
    upstreamFetches += 1;
    return new Response(partialBytes, {
      status: 206,
      headers: {
        "content-length": String(partialBytes.length),
        "content-range": "bytes 4-7/20",
        "content-type": "video/mp2t",
        etag: '"range-repeat-v1"',
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=4-7" } }),
    {},
    {},
    upstream,
  );
  assert.equal(first.status, 206);
  // Drain the first response so the tee finishes and writes the range cache.
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), partialBytes);
  assert.equal(upstreamFetches, 1);

  const second = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=4-7" } }),
    {},
    {},
    upstream,
  );
  assert.equal(upstreamFetches, 1);
  assert.equal(second.status, 206);
  assert.equal(second.headers.get("content-range"), "bytes 4-7/20");
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), partialBytes);
});

test("reuses a media Range after only the temporary token rotates", async () => {
  const requestedRange = "bytes=4-7";
  const partialBytes = Uint8Array.from([4, 3, 2, 1]);
  let upstreamFetches = 0;
  const proxyUrlFor = (token) => {
    const sourceUrl =
      `https://fast-stream.jav.si/video/token-rotation.ts?segment=1&token=${token}`;
    return `https://clone.example/emby-media/?url=${
      encodeURIComponent(sourceUrl)
    }&kind=segment&hls=1`;
  };
  const upstream = async () => {
    upstreamFetches += 1;
    return new Response(partialBytes, {
      status: 206,
      headers: {
        "content-length": String(partialBytes.length),
        "content-range": "bytes 4-7/20",
        "content-type": "video/mp2t",
        etag: '"token-rotation-v1"',
      },
    });
  };

  const first = await handleProxy(
    new Request(proxyUrlFor("first"), { headers: { range: requestedRange } }),
    {},
    {},
    upstream,
  );
  assert.equal(first.status, 206);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), partialBytes);
  assert.equal(upstreamFetches, 1);

  const second = await handleProxy(
    new Request(proxyUrlFor("second"), { headers: { range: requestedRange } }),
    {},
    {},
    upstream,
  );
  assert.equal(second.status, 206);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), partialBytes);
  assert.equal(
    upstreamFetches,
    1,
    "a rotated temporary token must not force a second download",
  );
});

test("bypasses a cached media Range when If-Range identifies another representation", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/range-if-range.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const requestedRange = "bytes=0-3";
  const firstBytes = Uint8Array.from([1, 2, 3, 4]);
  const secondBytes = Uint8Array.from([5, 6, 7, 8]);
  let upstreamFetches = 0;

  const first = await handleProxy(
    new Request(proxyUrl, { headers: { range: requestedRange } }),
    {},
    {},
    async () => {
      upstreamFetches += 1;
      return new Response(firstBytes, {
        status: 206,
        headers: {
          "content-length": String(firstBytes.length),
          "content-range": "bytes 0-3/8",
          "content-type": "video/mp2t",
          etag: '"range-v1"',
        },
      });
    },
  );
  assert.equal(first.status, 206);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), firstBytes);
  assert.equal(upstreamFetches, 1);

  const second = await handleProxy(
    new Request(proxyUrl, {
      headers: {
        range: requestedRange,
        "if-range": '"range-v2"',
      },
    }),
    {},
    {},
    async () => {
      upstreamFetches += 1;
      return new Response(secondBytes, {
        status: 206,
        headers: {
          "content-length": String(secondBytes.length),
          "content-range": "bytes 0-3/8",
          "content-type": "video/mp2t",
          etag: '"range-v2"',
        },
      });
    },
  );

  assert.equal(
    upstreamFetches,
    2,
    "If-Range must not reuse bytes from a different representation",
  );
  assert.equal(second.status, 206);
  assert.equal(second.headers.get("etag"), '"range-v2"');
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), secondBytes);
});

test("passes different concurrent media Range requests through on separate connections", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/concurrent-range.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const seenRanges = [];

  const responses = await Promise.all(
    Array.from({ length: 3 }, (_, index) => {
      const start = index * 4;
      const rangeHeader = `bytes=${start}-${start + 3}`;
      const partialBytes = Uint8Array.from([start, start + 1, start + 2, start + 3]);
      return handleProxy(
        new Request(proxyUrl, { headers: { range: rangeHeader } }),
        {},
        {},
        async (_url, init = {}) => {
          seenRanges.push(init.headers.get("range"));
          return new Response(partialBytes, {
            status: 206,
            headers: {
              "content-length": String(partialBytes.length),
              "content-range": `bytes ${start}-${start + 3}/12`,
              "content-type": "video/mp2t",
            },
          });
        },
      );
    }),
  );

  assert.deepEqual(
    [...seenRanges].sort(),
    ["bytes=0-3", "bytes=4-7", "bytes=8-11"],
  );
  for (let index = 0; index < responses.length; index += 1) {
    const response = responses[index];
    const start = index * 4;
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${start}-${start + 3}/12`);
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      Uint8Array.from([start, start + 1, start + 2, start + 3]),
    );
  }
});

test("proxies resolver CDN Range requests for every current media suffix", async () => {
  const hosts = [
    "s6pb.vendorconnection.shop",
    "smhx.summitdigitalhub.space",
  ];

  for (const host of hosts) {
    const sourceUrl = `https://${host}/hls/movie/segment-1.woff2`;
    const proxyUrl =
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
    const bytes = new Uint8Array([0x47, 0x40, 0x11, 0x10]);
    let upstreamFetches = 0;
    const seenRanges = [];

    const response = await handleProxy(
      new Request(proxyUrl, { headers: { range: "bytes=0-3" } }),
      {},
      {},
      async (_url, init = {}) => {
        upstreamFetches += 1;
        seenRanges.push(init.headers.get("range"));
        return new Response(bytes, {
          status: 206,
          headers: {
            "content-length": String(bytes.length),
            "content-range": "bytes 0-3/4",
            "content-type": "application/octet-stream",
          },
        });
      },
    );

    assert.equal(upstreamFetches, 1);
    // .woff2 先用 0-511 探测伪 TS 外壳；这个小响应本身完整，探测结果
    // 可直接作为分片响应，不需要再发一次原始 Range。
    assert.deepEqual(seenRanges, ["bytes=0-511"]);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 0-3/4");
    assert.equal(response.headers.get("content-type"), "video/mp2t");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  }
});

test("trims oversized media range responses to the requested interval", async () => {
  const sourceUrl = "https://static.worldstatic.com/jux-844/uncensored.mp4";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=8-11" } }),
    {},
    {},
    async () => new Response(new Uint8Array(16).fill(0xab), {
      status: 206,
      headers: {
        "content-range": "bytes 4-15/16",
        "content-type": "video/mp4",
      },
    }),
  );

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 8-11/16");
  assert.equal(response.headers.get("content-length"), "4");
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    Uint8Array.from([0xab, 0xab, 0xab, 0xab]),
  );
});

test("trims a small MP4 tail range from a multi-gigabyte response", async () => {
  const sourceUrl = "https://static.worldstatic.com/jux-844/uncensored.mp4";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const response = await handleProxy(
    new Request(proxyUrl, {
      headers: { range: "bytes=700000000-700001023" },
    }),
    {},
    {},
    async () => new Response(new Uint8Array(4096).fill(0xcd), {
      status: 206,
      headers: {
        "content-range": "bytes 700000000-1519137166/1519137167",
        "content-type": "video/mp4",
      },
    }),
  );

  assert.equal(response.status, 206);
  assert.equal(
    response.headers.get("content-range"),
    "bytes 700000000-700001023/1519137167",
  );
  assert.equal(response.headers.get("content-length"), "1024");
  assert.equal((await response.arrayBuffer()).byteLength, 1024);
});

test("trims MP4 range responses served from HLS manifest stream URLs", async () => {
  const sourceUrl = "https://static.worldstatic.com/jux-844/uncensored.mp4";
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby/Videos/0eYvb/stream.m3u8?api_key=bbjavdb-guest&source=${encodeURIComponent(sourceUrl)}&sourceType=video/mp4`,
      { headers: { range: "bytes=8-11" } },
    ),
    {},
    {},
    async () => new Response(new Uint8Array(16).fill(0xab), {
      status: 206,
      headers: {
        "content-range": "bytes 4-15/16",
        "content-type": "video/mp4",
      },
    }),
  );

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 8-11/16");
  assert.equal(response.headers.get("content-length"), "4");
});

test("allows GG HLS media hosts and caches only complete segment GETs", async () => {
  const bytes = new Uint8Array([0x47, 0x40, 0x11, 0x10]);
  const hosts = [
    "https://dd2stliwt0bc.cloudvexario.xyz/hls/01/08392/seg-1-f3-v1-a1.woff2",
    "https://wt4pjiive9agjpl.startupmarketingaid.cfd/hls/01/08392/seg-1-f3-v1-a1.woff2",
  ];

  for (const sourceUrl of hosts) {
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      ),
      {},
      {},
      async () => new Response(bytes, {
        status: 200,
        headers: {
          "content-length": String(bytes.length),
          "content-type": "application/octet-stream",
        },
      }),
    );

    assert.equal(response.status, 200);
    assert.match(
      response.headers.get("cache-control"),
      /^public, max-age=90, stale-while-revalidate=30$/,
    );
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  }

  const rangeSourceUrl = hosts[0];
  const rangeResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(rangeSourceUrl)}&kind=segment&hls=1`,
      { headers: { range: `bytes=0-${bytes.length - 1}` } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      assert.equal(init.headers.get("range"), `bytes=0-${bytes.length - 1}`);
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-length": String(bytes.length),
          "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
          "content-type": "application/octet-stream",
        },
      });
    },
  );

  assert.equal(rangeResponse.status, 206);
  assert.equal(rangeResponse.headers.get("cache-control"), "no-store");
  assert.equal(
    rangeResponse.headers.get("content-range"),
    `bytes 0-${bytes.length - 1}/${bytes.length}`,
  );
  assert.deepEqual(new Uint8Array(await rangeResponse.arrayBuffer()), bytes);

  const pseudoPngSourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=gg";
  const pseudoPngBytes = new Uint8Array(512);
  pseudoPngBytes.set([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ], 0);
  pseudoPngBytes[70] = 0x47;
  pseudoPngBytes[258] = 0x47;
  pseudoPngBytes[446] = 0x47;
  const expectedTsBytes = pseudoPngBytes.slice(70);
  let pseudoPngFetches = 0;
  const pseudoPngResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(pseudoPngSourceUrl)}&kind=segment&hls=1`,
    ),
    {},
    {},
    async (_url, init = {}) => {
      pseudoPngFetches += 1;
      if (init.headers.get("range") === "bytes=0-511") {
        return new Response(pseudoPngBytes, {
          status: 206,
          headers: {
            "content-length": String(pseudoPngBytes.length),
            "content-range": `bytes 0-${
              pseudoPngBytes.length - 1
            }/${pseudoPngBytes.length}`,
            "content-type": "image/png",
          },
        });
      }
      assert.equal(init.headers.get("range"), null);
      return new Response(pseudoPngBytes, {
        status: 200,
        headers: {
          "content-length": String(pseudoPngBytes.length),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(pseudoPngResponse.status, 200);
  assert.equal(pseudoPngResponse.headers.get("content-type"), "video/mp2t");
  assert.equal(
    pseudoPngResponse.headers.get("content-length"),
    String(expectedTsBytes.length),
  );
  assert.deepEqual(
    new Uint8Array(await pseudoPngResponse.arrayBuffer()),
    expectedTsBytes,
  );

  const pseudoPngRangeResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(pseudoPngSourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=188-375" } },
    ),
    {},
    {},
    async () => {
      throw new Error("cached pseudo PNG segment should not be fetched again");
    },
  );

  assert.equal(pseudoPngFetches, 1);
  assert.equal(pseudoPngRangeResponse.status, 206);
  assert.equal(
    pseudoPngRangeResponse.headers.get("content-range"),
    `bytes 188-375/${expectedTsBytes.length}`,
  );
  assert.equal(pseudoPngRangeResponse.headers.get("content-length"), "188");
  assert.deepEqual(
    new Uint8Array(await pseudoPngRangeResponse.arrayBuffer()),
    expectedTsBytes.slice(188, 376),
  );

  const rangeFirstSourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=gg";
  const rangeFirstResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(rangeFirstSourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=0-187" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(pseudoPngBytes, {
        status: 200,
        headers: {
          "content-length": String(pseudoPngBytes.length),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(rangeFirstResponse.status, 206);
  assert.equal(
    rangeFirstResponse.headers.get("content-range"),
    `bytes 0-187/${expectedTsBytes.length}`,
  );
  assert.deepEqual(
    new Uint8Array(await rangeFirstResponse.arrayBuffer()),
    expectedTsBytes.slice(0, 188),
  );

  const upstreamPartialSourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/origin.image?token=upstream-partial";
  const upstreamPartialResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(upstreamPartialSourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=0-187" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(pseudoPngBytes, {
        status: 206,
        headers: {
          "content-length": String(pseudoPngBytes.length),
          "content-range": `bytes 0-${pseudoPngBytes.length - 1}/${pseudoPngBytes.length}`,
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(upstreamPartialResponse.status, 206);
  assert.equal(
    upstreamPartialResponse.headers.get("content-range"),
    `bytes 0-187/${expectedTsBytes.length}`,
  );
  assert.deepEqual(
    new Uint8Array(await upstreamPartialResponse.arrayBuffer()),
    expectedTsBytes.slice(0, 188),
  );

  const malformedRangeResponse = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(pseudoPngSourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=not-a-range" } },
    ),
    {},
    {},
    async () => {
      throw new Error("malformed range should fall back to the cached complete segment");
    },
  );

  assert.equal(malformedRangeResponse.status, 200);
  assert.deepEqual(
    new Uint8Array(await malformedRangeResponse.arrayBuffer()),
    expectedTsBytes,
  );
});

test("maps pseudo PNG ranges beyond the prefix probe without a full download", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 8 * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/probe-range.image?token=mapped";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const upstreamRanges = [];

  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=300-487" } }),
    {},
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      upstreamRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range || ""));
      assert.ok(match, `expected a single upstream Range, got ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const bytes = rawBytes.slice(start, end + 1);
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-length": String(bytes.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
        },
      });
    },
  );

  assert.deepEqual(upstreamRanges, ["bytes=0-511", "bytes=370-557"]);
  assert.equal(response.status, 206);
  assert.equal(
    response.headers.get("content-range"),
    `bytes 300-487/${rawBytes.byteLength - prefixLength}`,
  );
  assert.equal(response.headers.get("content-length"), "188");
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(370, 558),
  );
});

test("errors a mapped pseudo PNG range when the upstream body is short", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 8 * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/short-mapped-range.image?token=truncated";
  let fetches = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=300-487" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      fetches += 1;
      const range = String(init.headers.get("range") || "");
      if (fetches === 1) {
        assert.equal(range, "bytes=0-511");
        return new Response(rawBytes.slice(0, 512), {
          status: 206,
          headers: {
            "content-length": "512",
            "content-range": `bytes 0-511/${rawBytes.byteLength}`,
            "content-type": "image/png",
          },
        });
      }
      assert.equal(range, "bytes=370-557");
      return new Response(rawBytes.slice(370, 370 + 141), {
        status: 206,
        headers: {
          "content-length": "188",
          "content-range": `bytes 370-557/${rawBytes.byteLength}`,
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(fetches, 2);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-length"), "188");
  await assert.rejects(
    response.arrayBuffer(),
    /media range truncated: 141\/188/,
  );
});

test("clips a mapped pseudo PNG range when the upstream body is too long", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 8 * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/long-mapped-range.image?token=overrun";
  let fetches = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=300-487" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      fetches += 1;
      const range = String(init.headers.get("range") || "");
      if (fetches === 1) {
        assert.equal(range, "bytes=0-511");
        return new Response(rawBytes.slice(0, 512), {
          status: 206,
          headers: {
            "content-length": "512",
            "content-range": `bytes 0-511/${rawBytes.byteLength}`,
            "content-type": "image/png",
          },
        });
      }
      assert.equal(range, "bytes=370-557");
      return new Response(rawBytes.slice(370, 746), {
        status: 206,
        headers: {
          "content-length": "188",
          "content-range": `bytes 370-557/${rawBytes.byteLength}`,
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(fetches, 2);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-length"), "188");
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(370, 558),
  );
});

// 线上默认使用自适应的两到四路上游 Range：先验证初始响应头，再按序下发当前段，
// 满足启动预算后扩展窗口。以下测试锁住并发上限、首块先下发和短读续传。
function pseudoPngTsBytes(prefixLength, packetCount) {
  const bytes = new Uint8Array(prefixLength + packetCount * 188);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let index = 0; index < packetCount; index += 1) {
    const offset = prefixLength + index * 188;
    bytes[offset] = 0x47;
    bytes[offset + 1] = index & 0xff;
    bytes[offset + 2] = (index >> 8) & 0xff;
  }
  return bytes;
}

const MEDIA_TEST_RANGE_ETAG = '"media-v1"';

function rangeServerFor(bytes, onRange) {
  return async (_url, init = {}) => {
    const range = init.headers.get("range");
    if (!range) {
      return new Response(bytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(bytes.byteLength),
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
    assert.ok(match, `expected a single upstream Range, got ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = bytes.slice(start, end + 1);
    onRange?.(start, end, slice);
    return new Response(slice, {
      status: 206,
      headers: {
        "content-length": String(slice.byteLength),
        "content-range": `bytes ${start}-${end}/${bytes.byteLength}`,
        "content-type": "image/png",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };
}

function assertContiguousRanges(ranges, from, to) {
  const sorted = ranges
    .map((range) => /^bytes=(\d+)-(\d+)$/.exec(range))
    .map((match) => ({ start: Number(match[1]), end: Number(match[2]) }))
    .sort((a, b) => a.start - b.start);
  let cursor = from;
  for (const item of sorted) {
    assert.equal(item.start, cursor);
    cursor = item.end + 1;
  }
  assert.equal(cursor, to);
}

test("expands pseudo TS segments into exact virtual HLS ranges", async () => {
  const manifestUrl = "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/index.m3u8";
  const segmentUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/part-0.image?token=virtual";
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXTINF:6.000001,",
    "part-0.image?token=virtual",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(manifestUrl)
      }&hls=1&kind=manifest`,
    ),
    { HLS_VIRTUAL_SPLIT_PARTS: "4" },
    {},
    async (url) => {
      assert.equal(String(url), manifestUrl);
      return new Response(playlist, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(response.status, 200);
  const rewritten = await response.text();
  const lines = rewritten.split(/\r?\n/);
  const durations = lines
    .filter((line) => /^#EXTINF:/i.test(line))
    .map((line) => Number(/^#EXTINF:\s*([^,]+)/i.exec(line)[1]));
  assert.equal(durations.length, 4);
  assert.equal(
    durations.reduce((sum, value) => sum + value, 0),
    6.000001,
  );

  const segmentLines = lines.filter((line) =>
    line && !line.startsWith("#")
  );
  assert.equal(segmentLines.length, 4);
  for (let part = 0; part < segmentLines.length; part += 1) {
    const proxyUrl = new URL(segmentLines[part]);
    assert.equal(proxyUrl.pathname, "/emby-media/");
    assert.equal(proxyUrl.searchParams.get("hls"), "1");
    assert.equal(proxyUrl.searchParams.get("kind"), "segment");
    assert.equal(proxyUrl.searchParams.get("vsplit"), "4");
    assert.equal(proxyUrl.searchParams.get("vpart"), String(part));
    assert.equal(
      proxyUrl.searchParams.get("url"),
      segmentUrl,
    );
  }
});

test("keeps pseudo TS segments intact by default", async () => {
  const manifestUrl = "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/default.m3u8";
  const segmentUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/default.image?token=whole";
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXTINF:6.000001,",
    "default.image?token=whole",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(manifestUrl)
      }&hls=1&kind=manifest`,
    ),
    {},
    {},
    async () =>
      new Response(playlist, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }),
  );

  assert.equal(response.status, 200);
  const rewritten = await response.text();
  const lines = rewritten.split(/\r?\n/);
  assert.equal(
    lines.filter((line) => /^#EXTINF:/i.test(line)).length,
    1,
  );
  const segmentLine = lines.find((line) => line && !line.startsWith("#"));
  assert.ok(segmentLine);
  const proxyUrl = new URL(segmentLine);
  assert.equal(proxyUrl.pathname, "/emby-media/");
  assert.equal(proxyUrl.searchParams.get("url"), segmentUrl);
  assert.equal(proxyUrl.searchParams.has("vsplit"), false);
  assert.equal(proxyUrl.searchParams.has("vpart"), false);
});

test("does not virtual-split protected or non-pseudo HLS segments", async () => {
  const cases = [
    {
      name: "AES-128",
      segmentUrl:
        "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/aes.image?token=aes",
      tags: [
        "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x1",
      ],
    },
    {
      name: "byte range",
      segmentUrl:
        "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/byte.image?token=byte",
      tags: ["#EXT-X-BYTERANGE:188@0"],
    },
    {
      name: "initialization map",
      segmentUrl:
        "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/map.image?token=map",
      tags: ["#EXT-X-MAP:URI=\"init.mp4\""],
    },
    {
      name: "discontinuity",
      segmentUrl:
        "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/disc.image?token=disc",
      tags: ["#EXT-X-DISCONTINUITY"],
    },
    {
      name: "ordinary TS",
      segmentUrl:
        "https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/plain.ts?token=plain",
      tags: [],
      direct: true,
    },
  ];

  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    const manifestUrl =
      `https://p16-ad-site-sign-sg.tiktokcdn.com/virtual/case-${index}.m3u8`;
    const playlist = [
      "#EXTM3U",
      ...item.tags,
      "#EXTINF:4,",
      new URL(item.segmentUrl).pathname.split("/").pop() +
      new URL(item.segmentUrl).search,
      "#EXT-X-ENDLIST",
    ].join("\n");
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby-media/?url=${
          encodeURIComponent(manifestUrl)
        }&hls=1&kind=manifest`,
      ),
      { HLS_VIRTUAL_SPLIT_PARTS: "4" },
      {},
      async () =>
        new Response(playlist, {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }),
    );
    assert.equal(response.status, 200, item.name);
    const rewritten = await response.text();
    const segmentLine = rewritten
      .split(/\r?\n/)
      .find((line) => line && !line.startsWith("#"));
    assert.ok(segmentLine, item.name);

    if (item.direct) {
      assert.equal(segmentLine, item.segmentUrl, item.name);
      continue;
    }
    const proxyUrl = new URL(segmentLine);
    assert.equal(proxyUrl.pathname, "/emby-media/", item.name);
    assert.equal(proxyUrl.searchParams.has("vsplit"), false, item.name);
    assert.equal(proxyUrl.searchParams.has("vpart"), false, item.name);
  }
});

test("serves virtual HLS parts from prefix-free TS bytes", async () => {
  const prefixLength = 70;
  // 11 个包不能被 4 整除，用来锁住“最后一段吸收余量”的同时，
  // 所有切点仍必须落在 188 字节 TS 包边界。
  const rawBytes = pseudoPngTsBytes(prefixLength, 11);
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/virtual-parts.image?token=parts";
  const virtualTotal = rawBytes.byteLength - prefixLength;
  const virtualPartLength =
    Math.floor(Math.floor(virtualTotal / 188) / 4) * 188;
  const mappedRanges = [];
  const fetchImpl = rangeServerFor(rawBytes, (start, end) => {
    if (start >= prefixLength) {
      mappedRanges.push(`bytes=${start}-${end}`);
    }
  });

  const bodies = [];
  for (let part = 0; part < 4; part += 1) {
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby-media/?url=${
          encodeURIComponent(sourceUrl)
        }&hls=1&kind=segment&vsplit=4&vpart=${part}`,
      ),
      { HLS_VIRTUAL_SPLIT_PARTS: "4" },
      {},
      fetchImpl,
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("x-catemby-virtual-split"),
      `hit;${part + 1}/4`,
    );
    assert.equal(response.headers.get("content-type"), "video/mp2t");
    assert.equal(response.headers.get("content-range"), null);
    const body = new Uint8Array(await response.arrayBuffer());
    assert.equal(response.headers.get("content-length"), String(body.byteLength));
    assert.equal(body[0], 0x47);
    assert.equal(body.byteLength % 188, 0);
    bodies.push(body);
  }

  const concatenated = new Uint8Array(
    bodies.reduce((sum, body) => sum + body.byteLength, 0),
  );
  let offset = 0;
  for (const body of bodies) {
    concatenated.set(body, offset);
    offset += body.byteLength;
  }
  assert.deepEqual(concatenated, rawBytes.slice(prefixLength));
  assert.equal(concatenated.byteLength, virtualTotal);
  assertContiguousRanges(mappedRanges, prefixLength, rawBytes.byteLength);

  const ranged = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(sourceUrl)
      }&hls=1&kind=segment&vsplit=4&vpart=1`,
      { headers: { range: "bytes=10-99" } },
    ),
    { HLS_VIRTUAL_SPLIT_PARTS: "4" },
    {},
    fetchImpl,
  );
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("x-catemby-virtual-split"), "hit;2/4");
  assert.equal(
    ranged.headers.get("content-range"),
    `bytes 10-99/${virtualPartLength}`,
  );
  assert.deepEqual(
    new Uint8Array(await ranged.arrayBuffer()),
    rawBytes.slice(
      prefixLength + virtualPartLength + 10,
      prefixLength + virtualPartLength + 100,
    ),
  );
});

test("buffers a verified whole pseudo TS segment from ordered 512KiB ranges", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/default-whole.image?token=default";
  const upstreamRanges = [];
  let probeRequests = 0;
  let fullRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        fullRequests += 1;
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      if (range === "bytes=0-511") probeRequests += 1;
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start >= prefixLength) {
        upstreamRanges.push(`bytes=${start}-${end}`);
      }
      const slice = rawBytes.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(fullRequests, 0);
  assert.equal(probeRequests, 1);
  assert.match(
    response.headers.get("x-catemby-parallel-range") || "",
    /^hit;streamed;/,
  );
  const delivered = new Uint8Array(await response.arrayBuffer());
  const expected = rawBytes.slice(prefixLength);
  assert.deepEqual(delivered, expected);
  assert.equal(
    createHash("sha256").update(delivered).digest("hex"),
    createHash("sha256").update(expected).digest("hex"),
  );
  assert.equal(upstreamRanges.length, 6);
  const lengths = upstreamRanges.map((range) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    return Number(match[2]) - Number(match[1]) + 1;
  });
  assert.deepEqual(lengths.slice(0, -1), new Array(5).fill(512 * 1024));
  assert.ok(lengths.at(-1) > 0 && lengths.at(-1) <= 512 * 1024);
  assertContiguousRanges(upstreamRanges, prefixLength, rawBytes.byteLength);
});

test("passes parallel range transport through extensionless image media", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  // Production fcjav shape: the target has no media extension and is identified
  // only by image/png in the upstream response.
  const sourceUrl =
    "https://qooglecdn.com/?t=202507035d0d9e416f5a24a24cde9190";
  const upstreamRanges = [];
  let probeRequests = 0;
  let fullRequests = 0;
  let firstBodyWasCancelled = false;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(sourceUrl)
      }&hls=1`,
    ),
    {
      EXTRA_MEDIA_HOSTS: "qooglecdn.com",
      MEDIA_PARALLEL_RANGE_ENABLED: "true",
    },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        fullRequests += 1;
        let sent = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (sent >= rawBytes.byteLength) {
              controller.close();
              return;
            }
            const end = Math.min(sent + 64 * 1024, rawBytes.byteLength);
            controller.enqueue(rawBytes.slice(sent, end));
            sent = end;
          },
          cancel() {
            firstBodyWasCancelled = sent < rawBytes.byteLength;
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
            "last-modified": "Sun, 19 Oct 2025 00:00:00 GMT",
          },
        });
      }
      if (range === "bytes=0-511") probeRequests += 1;
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      assert.ok(match, `expected a single upstream Range, got ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start >= prefixLength) {
        upstreamRanges.push(`bytes=${start}-${end}`);
      }
      const slice = rawBytes.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
          "last-modified": "Sun, 19 Oct 2025 00:00:00 GMT",
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("x-catemby-parallel-range") || "",
    /^hit;/,
  );
  const delivered = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(delivered, rawBytes.slice(prefixLength));
  // This direct-play path starts with the real 200 stream, reads only its
  // 512-byte prefix, then switches to ranges. The separate 0-511 probe belongs
  // to the kind=segment path covered by the preceding test.
  assert.equal(probeRequests, 0);
  assert.equal(fullRequests, 1);
  assert.equal(firstBodyWasCancelled, true);
  assert.equal(upstreamRanges.length, 6);
  assertContiguousRanges(upstreamRanges, prefixLength, rawBytes.byteLength);
});

test("skips the probe and full upstream request for a warm whole-segment prefix", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/warm-whole.image?token=warm";
  const requestUrl =
    `https://clone.example/emby-media/?url=${
      encodeURIComponent(sourceUrl)
    }&kind=segment&hls=1`;
  let probeRequests = 0;
  let fullRequests = 0;
  const ranges = [];
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers.get("range");
    if (!range) {
      fullRequests += 1;
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }
    if (range === "bytes=0-511") probeRequests += 1;
    else ranges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = rawBytes.slice(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "content-length": String(slice.byteLength),
        "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
        "content-type": "image/png",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const warmResponse = await handleProxy(
    new Request(requestUrl),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    fetchImpl,
  );
  assert.deepEqual(
    new Uint8Array(await warmResponse.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
  assert.equal(fullRequests, 0);
  assert.equal(probeRequests, 1);

  probeRequests = 0;
  fullRequests = 0;
  ranges.length = 0;
  const response = await handleProxy(
    new Request(requestUrl),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    fetchImpl,
  );
  const delivered = new Uint8Array(await response.arrayBuffer());
  assert.equal(fullRequests, 0);
  assert.equal(probeRequests, 0);
  assert.equal(ranges.length, 6);
  assert.deepEqual(delivered, rawBytes.slice(prefixLength));
  assert.equal(
    createHash("sha256").update(delivered).digest("hex"),
    createHash("sha256").update(rawBytes.slice(prefixLength)).digest("hex"),
  );
});

test("can disable whole-segment parallel ranges explicitly", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-disabled.image?token=disabled";
  let upstreamRequests = 0;
  let rangeRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "false" },
    {},
    async (_url, init = {}) => {
      upstreamRequests += 1;
      if (init.headers.get("range")) rangeRequests += 1;
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(upstreamRequests, 1);
  assert.equal(rangeRequests, 0);
  assert.equal(response.headers.get("x-catemby-parallel-range"), null);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("probes a whole pseudo TS segment and reuses the probe as one serial stream", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p20-ad-site-sign-sg.tiktokcdn.com/video/serial-default.image?token=serial";
  let upstreamRequests = 0;
  let rangeRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    // 服务端并行 Range 默认已关闭（实测并发反而更慢）。这条用例验证的是
    // “并行模式下的探测请求被复用成一条串行流”，因此必须显式打开并行。
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      upstreamRequests += 1;
      if (init.headers.get("range")) rangeRequests += 1;
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(upstreamRequests, 1);
  assert.equal(rangeRequests, 1);
  assert.equal(response.headers.get("x-catemby-parallel-range"), null);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("can disable whole-segment parallel ranges per request for live A/B", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-request-disabled.image?token=request-disabled";
  let upstreamRequests = 0;
  let rangeRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(sourceUrl)
      }&kind=segment&hls=1&_parallel=0`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      upstreamRequests += 1;
      if (init.headers.get("range")) rangeRequests += 1;
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(upstreamRequests, 1);
  assert.equal(rangeRequests, 0);
  assert.equal(response.headers.get("x-catemby-parallel-range"), null);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("starts with two ranges and expands to four after the second chunk is ready", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-streaming.image?token=streaming";
  let probeRequests = 0;
  let rangeRequests = 0;
  let releaseThirdRange;
  const thirdRangeGate = new Promise((resolve) => {
    releaseThirdRange = resolve;
  });
  let resolveFourWay;
  const fourWayOpened = new Promise((resolve) => {
    resolveFourWay = resolve;
  });
  const openedStarts = new Set();
  const thirdStart = prefixLength + 512 * 1024 * 2;

  const proxyResponse = handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      if (range === "bytes=0-511") {
        probeRequests += 1;
        return new Response(rawBytes.slice(0, 512), {
          status: 206,
          headers: {
            "content-length": "512",
            "content-range": `bytes 0-511/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      const bytes = rawBytes.slice(start, end + 1);
      rangeRequests += 1;
      openedStarts.add(start);
      if (openedStarts.size >= 4) resolveFourWay();
      let offset = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (offset === 0) {
            const firstChunk = Math.min(64 * 1024, bytes.byteLength);
            controller.enqueue(bytes.slice(0, firstChunk));
            offset = firstChunk;
            return;
          }
          if (start >= thirdStart) await thirdRangeGate;
          if (offset < bytes.byteLength) {
            controller.enqueue(bytes.slice(offset));
            offset = bytes.byteLength;
            return;
          }
          controller.close();
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(bytes.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  let timeout;
  try {
    await Promise.race([
      fourWayOpened,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("parallel range window did not expand to four")),
          2000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    releaseThirdRange();
  }
  const response = await proxyResponse;
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("x-catemby-parallel-range") || "",
    /^hit;/,
  );
  const delivered = new Uint8Array(await response.arrayBuffer());
  assert.ok(openedStarts.size >= 4, `opened starts: ${[...openedStarts]}`);
  assert.deepEqual(delivered, rawBytes.slice(prefixLength));
  assert.equal(
    createHash("sha256").update(delivered).digest("hex"),
    createHash("sha256").update(rawBytes.slice(prefixLength)).digest("hex"),
  );
  assert.equal(probeRequests, 1);
  assert.equal(rangeRequests, 6);
});

test("keeps the range window at two when the second chunk misses the expansion budget", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p20-ad-site-sign-sg.tiktokcdn.com/video/parallel-stay-two.image?token=stay-two";
  const openedStarts = new Set();
  let activeMediaRanges = 0;
  let maxActiveMediaRanges = 0;
  const secondStart = prefixLength + 512 * 1024;
  let releaseSecondRange;
  const secondRangeGate = new Promise((resolve) => {
    releaseSecondRange = resolve;
  });

  // 第二块被 80ms 的闸门挡在预算之外：窗口必须停在两路并发。
  setTimeout(releaseSecondRange, 80).unref?.();
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    {
      MEDIA_PARALLEL_RANGE_ENABLED: "true",
      MEDIA_PARALLEL_RANGE_EXPAND_WINDOW_MS: "40",
      MEDIA_PARALLEL_RANGE_OPEN_STAGGER_MS: "1",
    },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      const bytes = rawBytes.slice(start, end + 1);
      let mediaRangeActive = false;
      const releaseMediaRange = () => {
        if (!mediaRangeActive) return;
        mediaRangeActive = false;
        activeMediaRanges -= 1;
      };
      if (start >= prefixLength) {
        openedStarts.add(start);
        mediaRangeActive = true;
        activeMediaRanges += 1;
        maxActiveMediaRanges = Math.max(
          maxActiveMediaRanges,
          activeMediaRanges,
        );
      }
      let offset = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (start === secondStart && offset === 0) {
            await secondRangeGate;
          }
          if (offset < bytes.byteLength) {
            // Keep the first range open while the second range is delayed.
            // A single full-size enqueue can be auto-drained by the Response
            // wrapper before the staggered second request even starts.
            const end = Math.min(offset + 64 * 1024, bytes.byteLength);
            controller.enqueue(bytes.slice(offset, end));
            offset = end;
            return;
          }
          releaseMediaRange();
          controller.close();
        },
        cancel: releaseMediaRange,
      });
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(bytes.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );
  assert.equal(response.status, 200);
  // 并行管道现在是“边收边发”：响应一返回就只打开了窗口内的前两路，后续
  // 块要等播放器真正读走数据才会依次打开，所以断言必须放在消费响应体之后。
  const delivered = new Uint8Array(await response.arrayBuffer());
  assert.equal(maxActiveMediaRanges, 2);
  assert.ok(openedStarts.size > 2);
  assert.deepEqual(delivered, rawBytes.slice(prefixLength));
});

test("cancels the initial two upstream range readers after an early client exit", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-cancel.image?token=cancel";
  const cancelledStarts = new Set();
  const openedStarts = new Set();
  let resolveTwoOpened;
  const twoOpened = new Promise((resolve) => {
    resolveTwoOpened = resolve;
  });
  const controller = new AbortController();

  const proxyResponse = handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { signal: controller.signal },
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = rawBytes.slice(start, end + 1);
      if (start < prefixLength) {
        return new Response(slice, {
          status: 206,
          headers: {
            "content-length": String(slice.byteLength),
            "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      openedStarts.add(start);
      if (openedStarts.size === 2) resolveTwoOpened();
      let started = false;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(slice.slice(0, Math.min(64 * 1024, slice.length)));
          started = true;
        },
        async pull() {
          // Keep all four upstream streams in flight until the client cancels.
          if (started) await new Promise(() => {});
        },
        cancel() {
          cancelledStarts.add(start);
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  await Promise.race([
    twoOpened,
    new Promise((_, reject) => {
      setTimeout(
        () => reject(new Error("the initial two upstream ranges did not start")),
        2000,
      );
    }),
  ]);
  assert.equal(openedStarts.size, 2);
  controller.abort();
  const response = await proxyResponse;
  assert.equal(response.status, 499);
  assert.deepEqual(cancelledStarts, openedStarts);
  assert.equal(mediaParallelRangeCoordinatorStatsForTests().active, 0);
});

test("resumes a middle rolling-window chunk from its exact missing byte", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-middle-short.image?token=middle-short";
  const chunkBytes = 512 * 1024;
  const middleStart = prefixLength + chunkBytes * 2;
  const middleEnd = middleStart + chunkBytes - 1;
  const shortBytes = 200_000;
  let shortenedMiddle = false;
  const retryRanges = [];

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      assert.ok(match, `expected a single upstream Range, got ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = rawBytes.slice(start, end + 1);
      const isInitialMiddle =
        start === middleStart && end === middleEnd && !shortenedMiddle;
      if (isInitialMiddle) {
        shortenedMiddle = true;
      } else if (start > middleStart && start <= middleEnd) {
        retryRanges.push(`bytes=${start}-${end}`);
      }
      const body = isInitialMiddle ? slice.slice(0, shortBytes) : slice;
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
  assert.equal(shortenedMiddle, true);
  assert.ok(retryRanges.length >= 1);
  assert.equal(retryRanges[0], `bytes=${middleStart + shortBytes}-${middleEnd}`);
});

test("cancels later rolling-window chunks after the fifth and sixth start", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-late-cancel.image?token=late-cancel";
  const openedStarts = new Set();
  const cancelledStarts = new Set();
  let resolveSixStarted;
  const sixStarted = new Promise((resolve) => {
    resolveSixStarted = resolve;
  });
  const controller = new AbortController();

  const proxyResponse = handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { signal: controller.signal },
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      assert.ok(match, `expected a single upstream Range, got ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = rawBytes.slice(start, end + 1);
      if (start < prefixLength) {
        return new Response(slice, {
          status: 206,
          headers: {
            "content-length": String(slice.byteLength),
            "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const chunkIndex = Math.floor(
        (start - prefixLength) / (512 * 1024),
      );
      if (chunkIndex < 4) {
        return new Response(slice, {
          status: 206,
          headers: {
            "content-length": String(slice.byteLength),
            "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      openedStarts.add(start);
      if (openedStarts.size === 2) resolveSixStarted();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(slice.slice(0, Math.min(64 * 1024, slice.length)));
        },
        async pull() {
          await new Promise(() => {});
        },
        cancel() {
          cancelledStarts.add(start);
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  const response = await proxyResponse;
  // 响应头一旦下发，后续块就由读取进度驱动打开：这里持续消费响应体，等
  // 第五、第六块真正开始（然后挂住）后再取消读取，验证取消能传到上游。
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const pump = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
      }
    } catch {}
  })();
  let timeout;
  try {
    await Promise.race([
      sixStarted,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("the fifth and sixth upstream chunks did not start")),
          2000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  assert.ok(openedStarts.size >= 2);
  await reader.cancel("client exited early");
  controller.abort();
  await pump;
  const laterStarts = [...openedStarts];
  assert.deepEqual(
    [...cancelledStarts].sort((left, right) => left - right),
    laterStarts.sort((left, right) => left - right),
  );
});

test("streams an all-segment Range request with an ordered rolling window", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-range.image?token=parallel-range";
  const upstreamRanges = [];

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { headers: { range: "bytes=0-" } },
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    rangeServerFor(rawBytes, (start, end) => {
      // 前缀探测（bytes=0-511）不算并行分块。
      if (start >= prefixLength) upstreamRanges.push(`bytes=${start}-${end}`);
    }),
  );

  assert.equal(response.status, 206);
  assert.equal(
    response.headers.get("content-range"),
    `bytes 0-${rawBytes.byteLength - prefixLength - 1}/${
      rawBytes.byteLength - prefixLength
    }`,
  );
  assert.equal(
    response.headers.get("content-length"),
    String(rawBytes.byteLength - prefixLength),
  );
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
  // 探测（bytes=0-511）不算并行分块；2.6MB TS 负载按 512KB 切成 6 块。
  assert.equal(upstreamRanges.length, 6);
  assertContiguousRanges(upstreamRanges, prefixLength, rawBytes.byteLength);
});

test("passes a partial pseudo TS Range through without nested parallel fetches", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/partial-range.image?token=partial";
  const upstreamRanges = [];
  const requestedEnd = 1024 * 1024 - 1;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { headers: { range: `bytes=0-${requestedEnd}` } },
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    rangeServerFor(rawBytes, (start, end) => {
      if (start >= prefixLength) upstreamRanges.push(`bytes=${start}-${end}`);
    }),
  );

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("x-catemby-parallel-range"), null);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength, prefixLength + requestedEnd + 1),
  );
  assert.deepEqual(upstreamRanges, [
    `bytes=${prefixLength}-${prefixLength + requestedEnd}`,
  ]);
});

test("falls back to the single upstream stream when a parallel range is invalid", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p19-ad-site-sign-sg.tiktokcdn.com/video/parallel-invalid.image?token=invalid";
  let rangeAttempts = 0;
  let fullRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        fullRequests += 1;
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      rangeAttempts += 1;
      // 上游根本不认 Range：回整段 + 200。并行必须整体放弃。
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
        },
      });
    },
  );

  // 严格探测发现 Range 被忽略后，直接复用这次 200 响应作为完整单连接，
  // 不能再丢弃它并重复请求一次。
  assert.equal(rangeAttempts, 1);
  assert.equal(fullRequests, 0);
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-length"),
    String(rawBytes.byteLength - prefixLength),
  );
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("rejects incomplete or non-TS whole-segment probes before starting ranges", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const cases = [
    {
      name: "missing-content-range",
      response: () => new Response(rawBytes.slice(0, 512), {
        status: 206,
        headers: {
          "content-length": "512",
          "content-type": "image/png",
        },
      }),
    },
    {
      name: "invalid-total",
      response: () => new Response(rawBytes.slice(0, 512), {
        status: 206,
        headers: {
          "content-length": "512",
          "content-range": "bytes 0-511/0",
          "content-type": "image/png",
        },
      }),
    },
    {
      name: "no-ts-packet",
      response: () => new Response(new Uint8Array(512), {
        status: 206,
        headers: {
          "content-length": "512",
          "content-range": `bytes 0-511/${rawBytes.byteLength}`,
          "content-type": "image/png",
        },
      }),
    },
  ];

  for (const item of cases) {
    const sourceUrl =
      `https://p19-ad-site-sign-sg.tiktokcdn.com/video/probe-${item.name}.image?token=${item.name}`;
    let probeRequests = 0;
    let fullRequests = 0;
    let parallelRangeRequests = 0;
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby-media/?url=${
          encodeURIComponent(sourceUrl)
        }&kind=segment&hls=1`,
      ),
      { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
      {},
      async (_url, init = {}) => {
        const range = init.headers.get("range");
        if (!range) {
          fullRequests += 1;
          return new Response(rawBytes.slice(), {
            status: 200,
            headers: {
              "content-length": String(rawBytes.byteLength),
              "content-type": "image/png",
            },
          });
        }
        if (range === "bytes=0-511") probeRequests += 1;
        else parallelRangeRequests += 1;
        return item.response();
      },
    );

    assert.equal(response.status, 200, item.name);
    assert.equal(probeRequests, 1, item.name);
    assert.equal(fullRequests, 1, item.name);
    assert.equal(parallelRangeRequests, 0, item.name);
    assert.equal(
      response.headers.get("x-catemby-parallel-range"),
      null,
      item.name,
    );
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      rawBytes.slice(prefixLength),
      item.name,
    );
  }
});

test("resumes a short-read pseudo PNG range from the missing byte offset", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/parallel-short.image?token=short";
  let probeRequests = 0;
  let parallelAttempts = 0;
  let shortenedFirstPart = false;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
          },
        });
      }
      if (range === "bytes=0-511") {
        probeRequests += 1;
        return new Response(rawBytes.slice(0, 512), {
          status: 206,
          headers: {
            "content-length": "512",
            "content-range": `bytes 0-511/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      parallelAttempts += 1;
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = rawBytes.slice(start, end + 1);
      const shouldShortRead = start === prefixLength && !shortenedFirstPart;
      if (shouldShortRead) shortenedFirstPart = true;
      const body = shouldShortRead
        ? slice.slice(0, Math.floor(slice.byteLength / 2))
        : slice;
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
  assert.equal(probeRequests, 1);
  assert.equal(parallelAttempts, 7);
});

test("errors the parallel stream instead of delivering a truncated segment", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/parallel-unrecoverable.image?token=unrecoverable";
  let fullRequests = 0;

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
    {},
    async (_url, init = {}) => {
      const range = init.headers.get("range");
      if (!range) {
        fullRequests += 1;
        return new Response(rawBytes.slice(), {
          status: 200,
          headers: {
            "content-length": String(rawBytes.byteLength),
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      if (range === "bytes=0-511") {
        return new Response(rawBytes.slice(0, 512), {
          status: 206,
          headers: {
            "content-length": "512",
            "content-range": `bytes 0-511/${rawBytes.byteLength}`,
            "content-type": "image/png",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = rawBytes.slice(start, end + 1);
      // 第一段及其续传都只返回一半，模拟连接在同一位置反复短读。
      const body = start < prefixLength + 1024 * 1024
        ? slice.slice(0, Math.floor(slice.byteLength / 2))
        : slice;
      return new Response(body, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    },
  );

  assert.equal(response.status, 200);
  // 流式并行管道一旦在响应头下发后遇到无法续传的短读，必须让响应体报错，
  // 不能把截断数据当成完整分片下发（静默截断正是“花屏 + 跳段”的来源）。
  // 播放器收到错误后会重试整段，语义与单连接串行失败一致。
  const delivered = await response.arrayBuffer().then(
    (buffer) => ({ ok: true, buffer }),
    (error) => ({ ok: false, error }),
  );
  assert.equal(delivered.ok, false);
  // 冷缓存探测已经定位到外壳偏移，这条失败路径不该再额外开一条完整单连接。
  assert.equal(fullRequests, 0);
});

test("stops attempting parallel ranges after repeated failures on a host", async () => {
  const prefixLength = 70;
  const rawBytes = pseudoPngTsBytes(prefixLength, 14000);
  const host = "https://p16-ad-site-sign-sg.tiktokcdn.com";
  let probeRequests = 0;
  let parallelAttempts = 0;
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers.get("range");
    if (!range) {
      return new Response(rawBytes.slice(), {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }
    if (range === "bytes=0-511") {
      probeRequests += 1;
      return new Response(rawBytes.slice(0, 512), {
        status: 206,
        headers: {
          "content-length": "512",
          "content-range": `bytes 0-511/${rawBytes.byteLength}`,
          "content-type": "image/png",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }
    parallelAttempts += 1;
    return new Response(new ReadableStream({
      start(controller) {
        controller.close();
      },
    }), {
      status: 206,
      headers: {
        "content-length": "0",
        "content-range": "bytes 0-0/1",
        "content-type": "image/png",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby-media/?url=${
          encodeURIComponent(`${host}/video/parallel-disable-${attempt}.image`)
        }&kind=segment&hls=1`,
      ),
      { MEDIA_PARALLEL_RANGE_ENABLED: "true" },
      {},
      fetchImpl,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      rawBytes.slice(prefixLength),
    );
  }

  // 首次并行请求的两条初始区间都不符合 Range 契约；这种确定性的不兼容
  // 会立即熔断该主机，后续播放源探测仍进行，但不得再启动并行扇出。
  assert.equal(probeRequests, 3);
  assert.equal(parallelAttempts, 2);
});

test("answers HEAD on a pseudo PNG segment with video/mp2t and prefix-free length", async () => {
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/head-probe.image?token=head";
  const pseudoPngBytes = new Uint8Array(512);
  pseudoPngBytes.set([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ], 0);
  pseudoPngBytes[70] = 0x47;
  pseudoPngBytes[258] = 0x47;
  pseudoPngBytes[446] = 0x47;
  const methods = [];

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
      { method: "HEAD" },
    ),
    {},
    {},
    async (_url, init = {}) => {
      const method = init.method || "GET";
      methods.push(method);
      if (method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(pseudoPngBytes.length),
            "content-type": "image/png",
          },
        });
      }
      assert.equal(init.headers.get("range"), "bytes=0-511");
      return new Response(pseudoPngBytes, {
        status: 200,
        headers: {
          "content-length": String(pseudoPngBytes.length),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.deepEqual(methods, ["HEAD", "GET"]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(
    response.headers.get("content-length"),
    String(pseudoPngBytes.length - 70),
  );
  assert.equal(await response.text(), "");
});

test("reassembles every pseudo PNG virtual range without dropping TS bytes", async () => {
  const prefixLength = 70;
  const virtualLength = 3 * 188;
  const rawBytes = new Uint8Array(prefixLength + virtualLength);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/multi-range.image?token=mapped";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const ranges = [
    [0, 187],
    [188, 375],
    [376, 563],
  ];
  const chunks = [];

  for (const [start, end] of ranges) {
    const response = await handleProxy(
      new Request(proxyUrl, {
        headers: { range: `bytes=${start}-${end}` },
      }),
      {},
      {},
      async (_url, init = {}) => {
        const range = String(init.headers.get("range") || "");
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match, `expected a single upstream Range, got ${range}`);
        const upstreamStart = Number(match[1]);
        const upstreamEnd = Number(match[2]);
        const bytes = rawBytes.slice(upstreamStart, upstreamEnd + 1);
        return new Response(bytes, {
          status: 206,
          headers: {
            "content-length": String(bytes.byteLength),
            "content-range":
              `bytes ${upstreamStart}-${upstreamEnd}/${rawBytes.byteLength}`,
            "content-type": "image/png",
          },
        });
      },
    );
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-length"), "188");
    assert.equal(
      response.headers.get("content-range"),
      `bytes ${start}-${end}/${virtualLength}`,
    );
    chunks.push(new Uint8Array(await response.arrayBuffer()));
  }

  const reassembled = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    reassembled.set(chunk, offset);
    offset += chunk.byteLength;
  }
  assert.equal(reassembled.byteLength, virtualLength);
  assert.deepEqual(reassembled, rawBytes.slice(prefixLength));
});

test("serves a complete vendorconnection.shop pseudo media object intact", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 3 * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://s6pb.vendorconnection.shop/hls/movie/full.image?token=gg";

  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    {},
    {},
    async (_url, init = {}) => {
      assert.equal(init.headers.get("range"), null);
      return new Response(rawBytes, {
        status: 200,
        headers: {
          "content-length": String(rawBytes.byteLength),
          "content-type": "image/png",
        },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
  assert.equal(
    response.headers.get("content-length"),
    String(rawBytes.byteLength - prefixLength),
  );
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("keeps a chunked pseudo TS segment whose packet-aligned body is complete", async () => {
  const prefixLength = 70;
  const packetCount = 8;
  const rawBytes = new Uint8Array(prefixLength + packetCount * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.length; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/aligned-chunked.image?token=ok";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;

  const response = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(rawBytes.slice(0, 700));
          controller.enqueue(rawBytes.slice(700));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: { "content-type": "image/png" },
      },
    ),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    rawBytes.slice(prefixLength),
  );
});

test("errors a chunked pseudo TS segment when its body is not packet-aligned", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 8 * 188 + 5);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset + 2 < rawBytes.length; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://p16-ad-site-sign-sg.tiktokcdn.com/video/truncated-chunked.image?token=bad";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;

  const response = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(rawBytes.slice(0, 900));
          controller.enqueue(rawBytes.slice(900));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: { "content-type": "image/png" },
      },
    ),
  );

  assert.equal(response.status, 200);
  await assert.rejects(
    response.arrayBuffer(),
    /not MPEG-TS aligned/,
  );
});

test("streams pseudo TS media before the upstream response finishes", async () => {
  const prefixLength = 70;
  const rawBytes = new Uint8Array(prefixLength + 10 * 188);
  rawBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let offset = prefixLength; offset < rawBytes.byteLength; offset += 188) {
    rawBytes[offset] = 0x47;
  }
  const sourceUrl =
    "https://s6pb.vendorconnection.shop/hls/movie/streaming.image?token=gg";
  let releaseRemainder;
  const remainderGate = new Promise((resolve) => {
    releaseRemainder = resolve;
  });
  let sentInitialChunk = false;

  const responsePromise = handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`,
    ),
    {},
    {},
    async () => new Response(
      new ReadableStream({
        async pull(controller) {
          if (!sentInitialChunk) {
            sentInitialChunk = true;
            controller.enqueue(rawBytes.slice(0, 700));
            return;
          }
          await remainderGate;
          controller.enqueue(rawBytes.slice(700));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: {
          "content-length": String(rawBytes.length),
          "content-type": "image/png",
        },
      },
    ),
  );
  const outcome = await Promise.race([
    responsePromise.then((response) => ({ response })),
    new Promise((resolve) => {
      setTimeout(() => resolve({ timedOut: true }), 500);
    }),
  ]);
  if (outcome.timedOut) {
    releaseRemainder();
    await responsePromise;
    assert.fail("pseudo TS response was buffered until the upstream body closed");
  }

  const response = outcome.response;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(first.value.byteLength > 0);
  releaseRemainder();

  const chunks = [first.value];
  let total = first.value.byteLength;
  while (true) {
    const result = await reader.read();
    if (result.done) break;
    chunks.push(result.value);
    total += result.value.byteLength;
  }
  const delivered = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    delivered.set(chunk, offset);
    offset += chunk.byteLength;
  }
  assert.deepEqual(delivered, rawBytes.slice(prefixLength));
});

test("streams complete GetAV HLS segments larger than 8 MiB without caching them", async () => {
  const sourceUrl =
    "https://static.worldstatic.com/cdn/assets/deliveries/v2/4k/seg-0.woff2?e=2104450940";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1&encrypted=1`;
  const segmentLength = 13_357_600;
  const segmentBytes = new Uint8Array(segmentLength);
  segmentBytes.fill(0xa5);
  // .woff2 现在进入伪 TS 归一化路径：前 512 字节探测无法证明有 TS 外壳，
  // 所以首个完整 GET 原样流式转发；Range 也按缓存透传分支处理。
  let upstreamFetches = 0;

  const firstFull = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async (_url, init = {}) => {
      upstreamFetches += 1;
      assert.equal(init.headers.get("range"), null);
      return new Response(segmentBytes, {
        status: 200,
        headers: {
          "content-length": String(segmentLength),
          "content-type": "application/octet-stream",
        },
      });
    },
  );

  assert.equal(firstFull.status, 200);
  assert.equal(firstFull.headers.get("content-length"), String(segmentLength));
  assert.deepEqual(
    new Uint8Array(await firstFull.arrayBuffer()),
    segmentBytes,
  );

  const secondRange = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=1024-1535" } }),
    {},
    {},
    async (_url, init = {}) => {
      upstreamFetches += 1;
      assert.equal(init.headers.get("range"), "bytes=1024-1535");
      return new Response(segmentBytes.slice(1024, 1536), {
        status: 206,
        headers: {
          "content-range": `bytes 1024-1535/${segmentLength}`,
          "content-length": "512",
          "content-type": "application/octet-stream",
        },
      });
    },
  );

  assert.equal(upstreamFetches, 2);
  assert.equal(secondRange.status, 206);
  assert.equal(
    secondRange.headers.get("content-range"),
    "bytes 1024-1535/13357600",
  );
  assert.equal(secondRange.headers.get("content-length"), "512");
  assert.deepEqual(
    new Uint8Array(await secondRange.arrayBuffer()),
    segmentBytes.slice(1024, 1536),
  );
});

test("does not cache a streamed media segment after an early client cancel", async () => {
  const sourceUrl =
    "https://static.worldstatic.com/cdn/assets/deliveries/v2/1080/seg-cancel.woff2?e=2104450940";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1&encrypted=1`;
  const firstChunk = new Uint8Array([1, 2, 3, 4]);
  const completeSegment = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  let upstreamFetches = 0;
  let firstBodyCancelled = false;

  const firstResponse = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => {
      upstreamFetches += 1;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(firstChunk);
        },
        cancel() {
          firstBodyCancelled = true;
        },
      }), {
        status: 200,
        headers: {
          "content-length": String(completeSegment.byteLength),
          "content-type": "application/octet-stream",
        },
      });
    },
  );

  const reader = firstResponse.body.getReader();
  const firstRead = await reader.read();
  assert.deepEqual(firstRead.value, firstChunk);
  await reader.cancel();
  assert.equal(firstBodyCancelled, true);

  const secondResponse = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => {
      upstreamFetches += 1;
      return new Response(completeSegment, {
        status: 200,
        headers: {
          "content-length": String(completeSegment.byteLength),
          "content-type": "application/octet-stream",
        },
      });
    },
  );

  assert.equal(upstreamFetches, 2);
  assert.deepEqual(
    new Uint8Array(await secondResponse.arrayBuffer()),
    completeSegment,
  );
});

test("retries a stalled media upstream on a fresh connection within the same line", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/stall-retry.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  let attempts = 0;
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=0-3" } }),
    {
      MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS: "6000",
      MEDIA_UPSTREAM_HEADERS_ATTEMPT_TIMEOUT_MS: "80",
    },
    {},
    async (_url, init = {}) => {
      attempts += 1;
      if (attempts === 1) {
        // 第一跳“TCP 连上了但不回响应头”。真实 fetch 会在超时后 abort，
        // stub 必须照做，否则测试会一直挂住。
        return new Promise((_, reject) => {
          const signal = init.signal;
          const abort = () => reject(signal.reason ?? new Error("aborted"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      return new Response(bytes, {
        status: 206,
        headers: {
          "content-length": String(bytes.length),
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(attempts, 2);
  assert.equal(response.status, 206);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  // 旧实现会把 6 秒整块交给一次 fetch：抖动期间要干等满 6 秒才 504。
  // 现在第一次尝试 80ms 就放弃并换连接，第二次直接拿到数据。
  assert.ok(
    Date.now() - startedAt < 2000,
    "a stalled connection must be retried long before the line budget runs out",
  );
});

test("accepts media response headers that arrive slower than the old attempt budget", async () => {
  // 实测 GetAV 分片的响应头 TTFB 常态 1.9~4.3 秒（本地探针 + wrangler tail）。
  // 旧实现单次尝试只有 2.5 秒：这种“慢但正常”的响应会被 cancel 掉换新连接，
  // 新连接重新握手再等一遍，6 秒总预算耗尽后客户端拿到合成 504
  // （日志里 GET /emby-media/ 504 Gateway Timeout (6019ms)），播放器只能重试，
  // 表现就是播放一直卡。这里用默认 env（不覆盖超时常量）固定住新行为。
  const sourceUrl = "https://fast-stream.jav.si/video/slow-headers.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  let attempts = 0;
  const response = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async (_url, init = {}) => {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 2800));
      if (init.signal?.aborted) throw new Error("aborted");
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-length": String(bytes.length),
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(attempts, 1, "a slow but healthy upstream must not be retried away");
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("keeps waiting past the old 6s attempt cap for a slow GetAV segment", async () => {
  // 线上实测（Worker 直连 + 逐段探针）：GetAV 1080P 分片的响应头 TTFB 最大 5.9 秒，
  // 已经贴到旧的“单次尝试 6 秒”边界。边界上的分片会被 cancel 掉换新连接重等，
  // 12 秒总预算耗尽后客户端拿到合成 504（线上复现 1/22 分片，耗时 12189ms ≈ 6+6）。
  // 这里用默认 env 固定住“第一次尝试 9 秒”这个行为：6.5 秒才回响应头必须直接成功。
  const sourceUrl = "https://fast-stream.jav.si/video/very-slow-headers.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  let attempts = 0;
  const response = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async (_url, init = {}) => {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 6500));
      if (init.signal?.aborted) throw new Error("aborted");
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-length": String(bytes.length),
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(attempts, 1, "a 6.5s TTFB must not be cancelled by the attempt budget");
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("fails a media Range body whose upstream stops sending bytes", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/stalled-range.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  let cancelled = false;
  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=0-3" } }),
    { MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS: "60" },
    {},
    async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.from([1]));
        },
        cancel() {
          cancelled = true;
        },
      }),
      {
        status: 206,
        headers: {
          "content-length": "4",
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp2t",
        },
      },
    ),
  );

  assert.equal(response.status, 206);
  // 旧实现只有一个 reader.read() 的 await：上游不再吐字节就永远等下去
  // （日志里出现过单个分片挂 46 秒），客户端最终自己弹 Connection timeout。
  // 现在必须主动让流失败，播放器才会重试这一段。
  await assert.rejects(response.arrayBuffer(), /stalled/);
  assert.equal(cancelled, true, "the stalled upstream body must be released");
});

test("fails a full media segment body whose upstream stops sending bytes", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/stalled-full.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const response = await handleProxy(
    new Request(proxyUrl),
    { MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS: "60" },
    {},
    async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4));
        },
      }),
      {
        status: 200,
        headers: {
          "content-length": "8",
          "content-type": "video/mp2t",
        },
      },
    ),
  );

  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer(), /stalled/);
});

test("errors the proxied body when the upstream truncates a media Range response", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/truncated-range.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  const total = 2744240;
  const response = await handleProxy(
    new Request(proxyUrl, { headers: { range: "bytes=0-" } }),
    {},
    {},
    async () => new Response(
      new ReadableStream({
        start(controller) {
          // 上游声明了 content-range，却只送出 866890 字节就结束
          // （实测 GetAV 分片就是这种“响应头之后中途断流”）。
          controller.enqueue(new Uint8Array(866890));
          controller.close();
        },
      }),
      {
        status: 206,
        headers: {
          "content-range": `bytes 0-${total - 1}/${total}`,
          "content-type": "video/MP2T",
        },
      },
    ),
  );

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-length"), null);
  // 静默短读会让播放器把半段分片当成完整分片，卡在解码/缓冲上；
  // 现在必须显式失败，客户端才会重试这一段。
  await assert.rejects(response.arrayBuffer(), /truncated/);
});

test("rejects an aligned full segment whose body is shorter than Content-Range", async () => {
  const sourceUrl =
    "https://fast-stream.jav.si/video/aligned-truncated-full.ts";
  const proxyUrl =
    `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}&kind=segment&hls=1`;
  let fetches = 0;

  const response = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => {
      fetches += 1;
      // 188 字节正好是一个 MPEG-TS 包，仅靠包对齐无法发现截断；必须以
      // Content-Range 声明的 376 字节为准。
      return new Response(new Uint8Array(188), {
        status: 206,
        headers: {
          "content-range": "bytes 0-375/376",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(fetches, 2);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /invalid media response/i);

  let retryFetches = 0;
  const retryResponse = await handleProxy(
    new Request(proxyUrl),
    {},
    {},
    async () => {
      retryFetches += 1;
      return new Response(new Uint8Array(188), {
        status: 206,
        headers: {
          "content-range": "bytes 0-375/376",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(retryFetches, 2);
  assert.equal(retryResponse.status, 502);
});

test("keeps the media Range cache under its total byte budget", async () => {
  const entryLength = 2 * 1024 * 1024;
  const bytes = new Uint8Array(entryLength);
  const cacheableResponse = () => new Response(bytes, {
    status: 206,
    headers: {
      "content-length": String(entryLength),
      "content-range": `bytes 0-${entryLength - 1}/${entryLength}`,
      "content-type": "video/mp2t",
      etag: '"range-budget-v1"',
    },
  });
  const requestFor = (index) => new Request(
    `https://clone.example/emby-media/?url=${
      encodeURIComponent(`https://fast-stream.jav.si/video/budget-${index}.ts`)
    }&kind=segment&hls=1`,
    { headers: { range: `bytes=0-${entryLength - 1}` } },
  );

  // 每条 2 MB，13 条共 26 MB，超过 12 MB 的总字节上限。
  for (let index = 0; index < 13; index += 1) {
    const response = await handleProxy(
      requestFor(index),
      {},
      {},
      async () => cacheableResponse(),
    );
    assert.equal(response.status, 206);
    // 读干响应体，tee 才会把这一段写进 Range 缓存。
    await response.arrayBuffer();
  }

  // 最老的那条已经被淘汰：必须回源。
  let evictedFetches = 0;
  await handleProxy(requestFor(0), {}, {}, async () => {
    evictedFetches += 1;
    return cacheableResponse();
  });
  assert.equal(evictedFetches, 1);

  // 最新的一条仍在缓存里：不应回源（说明上限是按字节淘汰，而不是清空整张表）。
  let newestFetches = 0;
  await handleProxy(requestFor(12), {}, {}, async () => {
    newestFetches += 1;
    return cacheableResponse();
  });
  assert.equal(newestFetches, 0);
});

test("uses the GetAV Referer for static.worldstatic.com media and keeps hotlink headers", async () => {
  const sourceUrl = "https://static.worldstatic.com/signed/rctd-740/index.txt?token=abc";
  const playlistBytes = new TextEncoder().encode(
    "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttps://static.worldstatic.com/signed/rctd-740/seg0.ts\n#EXT-X-ENDLIST\n",
  );
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      {
        headers: {
          range: "bytes=0-3",
          "if-none-match": "etag-test",
          "user-agent": "curl/8.10.1",
        },
      },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(playlistBytes, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(requestHeaders.get("referer"), "https://getav.net/");
  assert.equal(requestHeaders.get("origin"), "https://getav.net");
  assert.equal(requestHeaders.get("user-agent"), "Mozilla/5.0");
  assert.equal(requestHeaders.get("range"), "bytes=0-3");
  assert.equal(requestHeaders.get("if-none-match"), "etag-test");
  assert.equal(response.status, 200);
});

test("keeps Referer for non-worldstatic media hosts", async () => {
  const sourceUrl = "https://fast-stream.jav.si/video/test.mp4";
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      { headers: { "user-agent": "Emby/4.8.0.0" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    },
  );

  assert.equal(requestHeaders.get("referer"), `${UPSTREAM}/`);
  assert.equal(requestHeaders.get("user-agent"), "Emby/4.8.0.0");
  assert.equal(response.status, 200);
});

test("allows extensionless Google Drive HLS segments through the media proxy", async () => {
  const sourceUrl =
    "https://lh3.googleusercontent.com/d/segment-one=d";
  let requestHeaders;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(sourceUrl)}`,
      { headers: { range: "bytes=0-127" } },
    ),
    {},
    {},
    async (_url, init = {}) => {
      requestHeaders = init.headers;
      return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(requestHeaders.get("range"), "bytes=0-127");
  assert.equal(requestHeaders.get("referer"), `${UPSTREAM}/`);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
});

test("serves a movie primary image through the Emby endpoint", async () => {
  const imageBytes = new Uint8Array([255, 216, 255, 217]);
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  let imageUrl;
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Primary"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, cover_url: "https://jdforrepam.com/covers/test.jpg" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      imageUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "binary/octet-stream" },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(imageUrl, "https://jdforrepam.com/covers/test.jpg");
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), imageBytes);
});

test("serves JavDB public covers through the Emby image endpoint", async () => {
  const imageBytes = new Uint8Array([255, 216, 255, 217]);
  const movie = {
    id: "42",
    number: "TEST-042",
    cover_url: "https://c0.jdbstatic.com/covers/te/TEST042.jpg",
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Primary?tag=42"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({ success: 1, data: { movie } }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(target, movie.cover_url);
      return new Response(imageBytes, { headers: { "content-type": "image/jpeg" } });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), imageBytes);
});

test("exposes upstream preview images as Emby backdrop art", async () => {
  const imageBytes = new Uint8Array([255, 216, 255, 217]);
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  const movie = {
    id: "42",
    number: "TEST-042",
    cover_url: "https://jdforrepam.com/rhe951l4q/small_covers/test.jpg",
    preview_images: [
      {
        // 上游常把预览第一项直接指向封面；大小图目录不同，但归一化后应去重。
        thumb_url: "https://jdforrepam.com/rhe951l4q/small_covers/test.jpg",
        large_url: "https://jdforrepam.com/rhe951l4q/covers/test.jpg",
      },
      {
        // 只有列表缩略图、没有 large_url 时直接跳过，避免模糊图进入艺术图。
        thumb_url: "https://jdforrepam.com/samples/test_s_1.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/test_s_2.jpg",
        large_url: "https://jdforrepam.com/samples/test_l_2.jpg",
      },
    ],
  };
  const movieResponse = () => new Response(
    JSON.stringify({ success: 1, data: { movie } }),
    { headers: { "content-type": "application/json" } },
  );

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => String(url).includes("/v4/movies/42")
      ? movieResponse()
      : new Response(encryptedImageBytes, { headers: { "content-type": "image/jpeg" } }),
  );
  const payload = await detail.json();
  assert.equal(detail.status, 200);
  // 客户端凭这些 tag 才知道“艺术图”区块有几张图。
  // 第一张固定是资源封面，后面才是预览剧照。
  // 详情 DTO 的 tag 末尾带 20 秒时间桶后缀（<下标>-<桶>），客户端重进详情页时
  // 会发现 tag 变了并重新取图；列表 DTO 不带，避免首页滚动时反复下载封面。
  assert.deepEqual(
    payload.BackdropImageTags.map((tag) => String(tag).split("-")[0]),
    ["0", "1"],
  );
  assert.equal(
    payload.BackdropImageTags.every((tag) => /^\d+-[0-9a-z]+-art-v3-\d+$/.test(tag)),
    true,
  );

  let coverBackdropUrl;
  const coverImage = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Backdrop/0"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return movieResponse();
      }
      coverBackdropUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "binary/octet-stream" },
      });
    },
  );
  assert.equal(coverImage.status, 200);
  // 艺术图第一张改成资源封面。
  assert.equal(
    coverBackdropUrl,
    "https://jdforrepam.com/rhe951l4q/small_covers/test.jpg",
  );

  let backdropUrl;
  const image = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Backdrop/1"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return movieResponse();
      }
      backdropUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "binary/octet-stream" },
      });
    },
  );
  assert.equal(image.status, 200);
  // 重复封面和只有模糊 thumb_url 的项被过滤，下标 1 直接是正常预览大图。
  assert.equal(backdropUrl, "https://jdforrepam.com/samples/test_l_2.jpg");
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), imageBytes);
});

test("drops the upstream first preview when it is a low-res copy of the cover", async () => {
  const imageBytes = new Uint8Array([255, 216, 255, 217]);
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  const movie = {
    id: "42",
    number: "TEST-042",
    cover_url: "https://jdforrepam.com/covers/test.jpg",
    preview_images: [
      // 上游把封面塞进预览图列表第一张（低清版）：同一张封面出现两次，
      // 而且这次是 samples 目录，URL 前缀过滤拦不住，只能按文件名同源判定。
      {
        thumb_url: "https://jdforrepam.com/samples/test_l_0.jpg",
        large_url: "https://jdforrepam.com/samples/test_l_0.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/test_s_1.jpg",
        large_url: "https://jdforrepam.com/samples/test_l_1.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/test_s_2.jpg",
        large_url: "https://jdforrepam.com/samples/test_l_2.jpg",
      },
    ],
  };
  const movieResponse = () => new Response(
    JSON.stringify({ success: 1, data: { movie } }),
    { headers: { "content-type": "application/json" } },
  );

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => String(url).includes("/v4/movies/42")
      ? movieResponse()
      : new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      }),
  );
  const payload = await detail.json();
  assert.equal(detail.status, 200);
  // 艺术图只剩资源封面 + 两张真正的剧照预览：封面不再出现第二遍。
  assert.deepEqual(
    payload.BackdropImageTags.map((tag) => String(tag).split("-")[0]),
    ["0", "1", "2"],
  );

  let firstPreviewUrl;
  const firstPreview = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Backdrop/1"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return movieResponse();
      }
      firstPreviewUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      });
    },
  );
  assert.equal(firstPreview.status, 200);
  assert.equal(firstPreviewUrl, "https://jdforrepam.com/samples/test_l_1.jpg");
});

test("drops the cover-derived preview when the cover filename ends with a number", async () => {
  // 旧实现把“封面名以数字结尾”误当成预览序号（ssis-123 → 基础名 ssis、序号 123），
  // 于是 samples/ssis-123_l_0.jpg 的基础名对不上封面，模糊的封面派生图混进艺术图。
  const imageBytes = new Uint8Array([255, 216, 255, 217]);
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  const movie = {
    id: "42",
    number: "SSIS-123",
    cover_url: "https://jdforrepam.com/covers/ssis-123.jpg",
    preview_images: [
      {
        thumb_url: "https://jdforrepam.com/samples/ssis-123_s_0.jpg",
        large_url: "https://jdforrepam.com/samples/ssis-123_l_0.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/ssis-123_s_1.jpg",
        large_url: "https://jdforrepam.com/samples/ssis-123_l_1.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/ssis-123_s_2.jpg",
        large_url: "https://jdforrepam.com/samples/ssis-123_l_2.jpg",
      },
    ],
  };
  const movieResponse = () => new Response(
    JSON.stringify({ success: 1, data: { movie } }),
    { headers: { "content-type": "application/json" } },
  );

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => String(url).includes("/v4/movies/42")
      ? movieResponse()
      : new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      }),
  );
  const payload = await detail.json();
  assert.equal(detail.status, 200);
  // 艺术图只保留资源封面 + 两张真正的剧照（序号 1、2）。
  assert.deepEqual(
    payload.BackdropImageTags.map((tag) => String(tag).split("-")[0]),
    ["0", "1", "2"],
  );

  let firstPreviewUrl;
  const firstPreview = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Backdrop/1"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return movieResponse();
      }
      firstPreviewUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      });
    },
  );
  assert.equal(firstPreview.status, 200);
  assert.equal(
    firstPreviewUrl,
    "https://jdforrepam.com/samples/ssis-123_l_1.jpg",
  );
  assert.deepEqual(new Uint8Array(await firstPreview.arrayBuffer()), imageBytes);
});

test("drops a cover-resized preview that carries no preview index", async () => {
  // 上游另一种形态：预览图直接是封面缩放版，文件名没有序号
  // （covers/test.jpg 对应 samples/test_l.jpg）。它既不是真剧照，也不该混进艺术图。
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  const movie = {
    id: "42",
    number: "TEST-042",
    cover_url: "https://jdforrepam.com/covers/test.jpg",
    preview_images: [
      {
        thumb_url: "https://jdforrepam.com/samples/test_s.jpg",
        large_url: "https://jdforrepam.com/samples/test_l.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/samples/test_s_1.jpg",
        large_url: "https://jdforrepam.com/samples/test_l_1.jpg",
      },
    ],
  };
  const movieResponse = () => new Response(
    JSON.stringify({ success: 1, data: { movie } }),
    { headers: { "content-type": "application/json" } },
  );

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => String(url).includes("/v4/movies/42")
      ? movieResponse()
      : new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      }),
  );
  const payload = await detail.json();
  assert.equal(detail.status, 200);
  assert.deepEqual(
    payload.BackdropImageTags.map((tag) => String(tag).split("-")[0]),
    ["0", "1"],
  );
});

test("drops a cover-derived preview when the cover filename carries a size suffix", async () => {
  // 上游有些资源的封面文件名自带尺寸标记（covers/test_l.jpg），而预览图是
  // samples/test_l_0.jpg。归一化时必须把结尾的尺寸标记和序号都剥掉，否则
  // 两边基础名对不上，这张模糊的封面派生图会作为第二张“资源封面”混进艺术图。
  const encryptedImageBytes = new Uint8Array([234, 21, 50, 21, 51]);
  const movie = {
    id: "42",
    number: "TEST-042",
    cover_url: "https://jdforrepam.com/rhe951l4q/covers/test_l.jpg",
    preview_images: [
      {
        thumb_url: "https://jdforrepam.com/rhe951l4q/samples/test_s_0.jpg",
        large_url: "https://jdforrepam.com/rhe951l4q/samples/test_l_0.jpg",
      },
      {
        thumb_url: "https://jdforrepam.com/rhe951l4q/samples/test_s_1.jpg",
        large_url: "https://jdforrepam.com/rhe951l4q/samples/test_l_1.jpg",
      },
    ],
  };
  const movieResponse = () => new Response(
    JSON.stringify({ success: 1, data: { movie } }),
    { headers: { "content-type": "application/json" } },
  );

  const detail = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => String(url).includes("/v4/movies/42")
      ? movieResponse()
      : new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      }),
  );
  const payload = await detail.json();
  assert.equal(detail.status, 200);
  // 艺术图 = 资源封面 + 一张真正的剧照，没有第二张封面。
  assert.deepEqual(
    payload.BackdropImageTags.map((tag) => String(tag).split("-")[0]),
    ["0", "1"],
  );

  let firstBackdropUrl;
  const firstBackdrop = await handleProxy(
    new Request("https://clone.example/Items/42/Images/Backdrop/1"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return movieResponse();
      }
      firstBackdropUrl = target;
      return new Response(encryptedImageBytes, {
        headers: { "content-type": "image/jpeg" },
      });
    },
  );
  assert.equal(firstBackdrop.status, 200);
  assert.equal(
    firstBackdropUrl,
    "https://jdforrepam.com/rhe951l4q/samples/test_l_1.jpg",
  );
});

test("queries self-hosted sources for an all-numeric movie number on the first screen", async () => {
  // 纯数字番号（052425-001）归一化后只剩数字：早期实现把它排除在自建补源之外，
  // 第一次进详情页只有公共线路，退出再点（后台已补全并写缓存）才看到多条源。
  const number = "052425-001";
  const publicUrl = "https://fast-stream.jav.si/052425-001/public.mp4";
  const fullHdUrl = "https://fast-stream.jav.si/052425-001/javtiful-1080.mp4";
  const hdUrl = "https://fast-stream.jav.si/052425-001/javtiful-720.mp4";
  const detailUrl = "https://javtiful.com/zh/video/90001/052425-001";
  const calls = [];
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    {},
    {},
    async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number, title: `${number} Test` } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/resolve") && target.includes(`code=${number}`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: publicUrl,
              sourceType: "video/mp4",
              quality: 1080,
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response(`<a href="${detailUrl}">${number}</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: number,
            playerSources: [
              { src: fullHdUrl, type: "video/mp4", size: 1080 },
              { src: hdUrl, type: "video/mp4", size: 720 },
            ],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if ([publicUrl, fullHdUrl, hdUrl].includes(target)) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      if (target.includes("/api/subtitle?name=")) {
        return new Response(
          JSON.stringify({ code: 0, data: [] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected request: ${target}`);
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  // 关键断言：数字番号第一次解析就查了自建补源，首屏直接是多条源。
  assert.equal(
    calls.includes(`https://javtiful.com/zh/search?q=${number}`),
    true,
  );
  const sources = payload.MediaSources.map((source) => String(source.Path));
  assert.equal(sources.length >= 3, true);
  assert.equal(sources.some((path) => path.includes("javtiful-1080.mp4")), true);
  assert.equal(sources.some((path) => path.includes("javtiful-720.mp4")), true);
});

test("keeps the inline GG HLS line next to the self-hosted MP4 on the first screen", async () => {
  // 线上 AqKVJO（052425-001）的真实形态：
  //   - 主解析器 javstrm 账号被停用，秒回 401；
  //   - 公开回落端只给 1 条“服务器GG”线路，且是 data: 内联 HLS（不是 http 地址）；
  //   - Javtiful 自建补源给 1 条 720P MP4。
  // 旧实现把“内联 HLS”当成不可用线路，首屏只剩 Javtiful 那一条，用户看到
  // “只有一个播放源”；这里断言首屏必须有两条：内联 HLS 走本服务 stream.m3u8，
  // Javtiful 走原站地址。
  const number = "052425-001";
  const javtifulUrl = "https://fast-stream.jav.si/052425-001/javtiful-720.mp4";
  const detailUrl = "https://javtiful.com/zh/video/90005/052425-001";
  const inlinePlaylist = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    "https://media.example/052425-001/segment-0.ts",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  const env = { JAVSTRM_ORIGIN: "https://resolver.example" };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number, title: `${number} Inline GG` } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith("https://resolver.example/api/resolve")) {
        // 主解析器账号已被禁用。
        return new Response(
          JSON.stringify({ error: "帳號已被禁用" }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/v/resolve") && target.includes(`code=${number}`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "fcjav_original",
              sourceSite: "服务器GG",
              sourceUrl: `data:application/vnd.apple.mpegurl,${encodeURIComponent(inlinePlaylist)}`,
              sourceType: "application/vnd.apple.mpegurl",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response(`<a href="${detailUrl}">${number}</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: number,
            playerSources: [{ src: javtifulUrl, type: "video/mp4", size: 720 }],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target.includes("getav.net") || target.includes("r.jina.ai")) {
        return new Response("<html><title>Not found</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === javtifulUrl) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  // 关键断言：内联 HLS 没有被当成不可用线路丢掉，首屏是 2 条。
  assert.equal(payload.MediaSourceCount, 2);
  const hls = payload.MediaSources.find((source) => source.Container === "m3u8");
  const mp4 = payload.MediaSources.find((source) => source.Container === "mp4");
  assert.ok(hls, "expected the inline GG HLS line on the first screen");
  assert.ok(mp4, "expected the Javtiful MP4 line on the first screen");
  assert.match(hls.DirectStreamUrl, /\/Videos\/42\/stream\.m3u8/);
  assert.doesNotMatch(hls.DirectStreamUrl, /source=/);
  assert.match(
    new URL(mp4.Path).searchParams.get("source") || "",
    /javtiful-720\.mp4/,
  );
});

test("keeps waiting when the public resolver fails fast and GetAV lines are still loading", async () => {
  // 线上真实时序：主解析器和公开回落端都秒挂（401），自建补源先回 1 条
  // Javtiful，GetAV 的 2 条要 ~2.5 秒才到。旧实现在“公共批次收尾”时就把
  // 静默窗口切成 400 毫秒，于是 ~0.7 秒用 1 条答复，客户端详情页只显示
  // 一个播放源。新实现要求两条链路都收尾才用短窗口，必须等到 3 条。
  const number = "RCTD-740";
  const javtifulUrl = "https://fast-stream.jav.si/rctd-740/javtiful-720.mp4";
  const detailUrl = "https://javtiful.com/zh/video/90006/RCTD-740";
  const getavSourceQualities = [
    ["raw_4k", 2160],
    ["raw_1080p", 1080],
  ];
  const getavSources = getavSourceQualities.map(([type, quality]) => ({
    movieId: number,
    type,
    url: `https://static.worldstatic.com/rctd-740/${quality}/index.txt`,
    quality,
  }));
  const pageUrl = "https://getav.net/zh/videos/rctd-740";
  const readerUrl = `https://r.jina.ai/${pageUrl}`;
  const env = {
    JAVSTRM_ORIGIN: "https://resolver.example",
    ITEM_DETAIL_RESOLVE_BUDGET_MS: 6500,
  };
  const response = await handleProxy(
    new Request("https://clone.example/Items/42"),
    env,
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number, title: `${number} Late GetAV` } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.startsWith("https://resolver.example/api/resolve") ||
        target.includes("/api/v/resolve")
      ) {
        return new Response(
          JSON.stringify({ error: "帳號已被禁用" }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (target === `https://javtiful.com/zh/search?q=${number}`) {
        return new Response(`<a href="${detailUrl}">${number}</a>`, {
          headers: { "content-type": "text/html" },
        });
      }
      if (target === detailUrl) {
        // 自建链路的第一条 0.3 秒就到。
        await new Promise((resolve) => setTimeout(resolve, 300));
        return new Response(
          `<script id="frontWatchConfig">${JSON.stringify({
            videoTitle: number,
            playerSources: [{ src: javtifulUrl, type: "video/mp4", size: 720 }],
          })}</script>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (target === pageUrl || target === readerUrl) {
        // GetAV 的线路要 2.5 秒才出现。
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return new Response(
          `<html><title>${number} Test | GetAV</title>` +
          `${JSON.stringify({ videoSources: getavSources })}</html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (/\/rctd-740\/\d+\/index\.txt$/.test(target)) {
        return new Response([
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"), {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (/\/rctd-740\/\d+\/segment\.ts$/.test(target)) {
        return new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0]), {
          status: 206,
          headers: { "content-type": "video/mp2t" },
        });
      }
      if (target === javtifulUrl) {
        return new Response(new Uint8Array([0, 0, 0, 32]), {
          status: 206,
          headers: {
            "content-range": "bytes 0-3/4",
            "content-type": "video/mp4",
          },
        });
      }
      assert.match(target, /\/api\/subtitle\?name=/);
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.PlayAccess, "Full");
  assert.equal(
    payload.MediaSources.some((source) =>
      String(source.Name || "").includes("解析中")
    ),
    false,
  );
  // 关键断言：没有停在“自建链路第一条”的半成品上，3 条都在首屏。
  assert.equal(payload.MediaSourceCount, 3);
  const names = payload.MediaSources.map((source) => String(source.Name));
  assert.equal(names.includes("MemoJav 720P Javtiful"), true, names.join(" | "));
  assert.equal(
    names.filter((name) => name.includes("GetAV")).length,
    2,
  );
});

test("aggregates only exact-code subtitles and skips SubtitleCat when Xunlei has matches", async () => {
  const requests = [];
  const exactUpstreamUrl = "https://subtitle.example/RCTD-740-upstream-zh-CN.srt";
  const exactXunleiUrl = "https://subtitle.example/RCTD-740-xunlei-zh-CN.srt";
  const wrongUrls = [
    "https://subtitle.example/RCTD-340-wrong.srt",
    "https://subtitle.example/RCTD-740aaa-micro-fix.srt",
  ];
  const env = { SUBTITLE_AGGREGATOR: "true" };
  const fetchImpl = async (url) => {
    const target = String(url);
    requests.push(target);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "RCTD-740",
              title: "RCTD-740 Subtitle aggregation",
              can_play: true,
              has_cnsub: true,
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "original",
            sourceUrl: "https://fast-stream.jav.si/video/rctd-740.mp4",
            sourceType: "video/mp4",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/subtitle?name=RCTD-740")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: [
            {
              cid: "upstream-exact",
              url: exactUpstreamUrl,
              ext: "srt",
              name: "RCTD-740 upstream zh-CN",
            },
            {
              cid: "upstream-wrong",
              url: wrongUrls[0],
              ext: "srt",
              name: "RCTD-340 wrong movie",
            },
            {
              cid: "upstream-suffix",
              url: wrongUrls[1],
              ext: "srt",
              name: "RCTD-740aaa微修",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.startsWith("https://api-shoulei-ssl.xunlei.com/oracle/subtitle")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: [
            {
              cid: "xunlei-exact",
              url: exactXunleiUrl,
              ext: "srt",
              name: "RCTD-740 xunlei zh-CN",
            },
            {
              cid: "xunlei-wrong",
              url: "https://subtitle.example/RCTD-7400-wrong.srt",
              ext: "srt",
              name: "RCTD-7400 wrong movie",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("subtitlecat.com")) {
      throw new Error(`SubtitleCat should not be requested: ${target}`);
    }
    if ([exactUpstreamUrl, exactXunleiUrl].includes(target)) {
      return new Response(
        "1\r\n00:00:01,000 --> 00:00:02,000\r\n精确字幕\r\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    throw new Error(`Unexpected subtitle aggregation request: ${target}`);
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest"),
    env,
    {},
    fetchImpl,
  );
  const payload = await response.json();
  const subtitleStreams = payload.MediaSources[0].MediaStreams
    .filter((stream) => stream.Type === "Subtitle");

  assert.equal(response.status, 200);
  assert.equal(subtitleStreams.length, 2);
  assert.equal(payload.MediaSources[0].DefaultSubtitleStreamIndex, 2);
  assert.equal(requests.some((target) => target.includes("subtitlecat.com")), false);
  assert.deepEqual(
    subtitleStreams.map((stream) => stream.Title),
    ["迅雷 · RCTD-740 xunlei zh-CN", "字幕 1"],
  );

  const downloadedUrls = [];
  for (const stream of subtitleStreams) {
    const downloaded = await handleProxy(
      new Request(new URL(stream.DeliveryUrl, "https://clone.example")),
      env,
      {},
      async (url) => {
        downloadedUrls.push(String(url));
        return new Response(
          "1\r\n00:00:01,000 --> 00:00:02,000\r\n精确字幕\r\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      },
    );
    assert.equal(downloaded.status, 200);
  }
  assert.deepEqual(
    new Set(downloadedUrls),
    new Set([exactXunleiUrl, exactUpstreamUrl]),
  );
  assert.equal(downloadedUrls.some((target) => wrongUrls.includes(target)), false);
});

test("falls back to exact SubtitleCat results when Xunlei and upstream are empty", async () => {
  const requests = [];
  const exactSubtitleCatUrl =
    "https://subtitlecat.com/subs/100/RCTD-740-zh-CN.srt";
  const env = { SUBTITLE_AGGREGATOR: "true" };
  const fetchImpl = async (url) => {
    const target = String(url);
    requests.push(target);
    if (target.includes("/v4/movies/42")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: {
            movie: {
              id: 42,
              number: "RCTD-740",
              title: "RCTD-740 SubtitleCat fallback",
              can_play: true,
              has_cnsub: true,
            },
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes(`${RESOLVER}/api/v/resolve?code=RCTD-740`)) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "original",
            sourceUrl: "https://fast-stream.jav.si/video/rctd-740.mp4",
            sourceType: "video/mp4",
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/subtitle?name=RCTD-740")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.startsWith("https://api-shoulei-ssl.xunlei.com/oracle/subtitle")) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === "https://subtitlecat.com/index.php?search=RCTD-740") {
      return new Response(
        [
          "<html><body>",
          '<a href="subs/99/RCTD-340-wrong.html">RCTD-340 wrong movie</a>',
          '<a href="subs/100/RCTD-740-zh-CN.html">RCTD-740 zh-CN</a>',
          "</body></html>",
        ].join(""),
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (target === "https://subtitlecat.com/subs/100/RCTD-740-zh-CN.html") {
      return new Response(
        [
          "<html><body>",
          '<a href="/subs/100/RCTD-740-en.srt">Download English</a>',
          '<a href="/subs/100/RCTD-740-zh-CN.srt">Download 简体中文</a>',
          "</body></html>",
        ].join(""),
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (target === exactSubtitleCatUrl) {
      return new Response(
        "1\r\n00:00:01,000 --> 00:00:02,000\r\nSubtitleCat 精确字幕\r\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    throw new Error(`Unexpected SubtitleCat fallback request: ${target}`);
  };

  const response = await handleProxy(
    new Request("https://clone.example/Items/42?api_key=bbjavdb-guest"),
    env,
    {},
    fetchImpl,
  );
  const payload = await response.json();
  const subtitleStreams = payload.MediaSources[0].MediaStreams
    .filter((stream) => stream.Type === "Subtitle");

  assert.equal(response.status, 200);
  assert.equal(subtitleStreams.length, 1);
  assert.match(subtitleStreams[0].Title, /^SubtitleCat · /);
  assert.equal(
    requests.includes("https://subtitlecat.com/subs/100/RCTD-740-zh-CN.html"),
    true,
  );
  assert.equal(
    requests.includes("https://subtitlecat.com/subs/99/RCTD-340-wrong.html"),
    false,
  );

  let downloadedUrl = "";
  const downloaded = await handleProxy(
    new Request(new URL(subtitleStreams[0].DeliveryUrl, "https://clone.example")),
    env,
    {},
    async (url) => {
      downloadedUrl = String(url);
      return new Response(
        "1\r\n00:00:01,000 --> 00:00:02,000\r\nSubtitleCat 精确字幕\r\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    },
  );
  assert.equal(downloaded.status, 200);
  assert.equal(downloadedUrl, exactSubtitleCatUrl);
});

test("serves the advertised Chinese subtitle stream", async () => {
  const subtitleText = "1\r\n00:00:01,000 --> 00:00:02,000\r\n你好\r\n";
  let subtitleFileUrl;
  const response = await handleProxy(
    new Request("https://clone.example/Videos/42/42/Subtitles/2/Stream.srt?api_key=bbjavdb-guest"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/api/subtitle?name=TEST-001")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: [{
              cid: "subtitle-1",
              url: "https://subtitle.example/test.srt",
              ext: "srt",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      subtitleFileUrl = target;
      return new Response(subtitleText, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(subtitleFileUrl, "https://subtitle.example/test.srt");
  assert.equal(response.headers.get("content-type"), "application/x-subrip; charset=utf-8");
  assert.equal(await response.text(), subtitleText);
});

test("streams a resolved video and forwards Range headers", async () => {
  const videoBytes = new Uint8Array([0, 1, 2, 3]);
  let sourceRange;
  const response = await handleProxy(
    new Request("https://clone.example/Videos/42/stream.mp4?api_key=javdb-token", {
      headers: { "if-range": "test-etag", range: "bytes=0-3" },
    }),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001", title: "Test Movie" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{ variant: "original", sourceUrl: "https://fast-stream.jav.si/video/test.mp4", sourceType: "video/mp4" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      sourceRange = init.headers?.get("range");
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "accept-ranges": "bytes",
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  assert.equal(sourceRange, "bytes=0-3");
  assert.match(response.headers.get("access-control-expose-headers"), /Content-Range/);
  assert.equal(response.headers.get("content-range"), "bytes 0-3/4");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
});

test("reuses the source advertised by PlaybackInfo without resolving it again", async () => {
  const videoBytes = new Uint8Array([0, 0, 0, 32]);
  const calls = [];
  const source = encodeURIComponent("https://fast-stream.jav.si/video/test.mp4");
  const response = await handleProxy(
    new Request(
      `https://clone.example/Videos/42/stream.mp4?api_key=bbjavdb-guest&source=${source}&sourceType=video%2Fmp4`,
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async (url, init = {}) => {
      calls.push(String(url));
      assert.equal(String(url), "https://fast-stream.jav.si/video/test.mp4");
      assert.equal(init.headers.get("range"), "bytes=0-3");
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  assert.equal(calls.length, 1);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
});

test("serves Emby master/main HLS aliases instead of 404", async () => {
  // 部分客户端拿到 HLS 源后会先请求 master.m3u8 / main.m3u8；
  // 旧代码只认 stream.m3u8，这两个路径直接 404，客户端报
  // "Playback failed: Could not fetch …"。这里断言它们与 stream.m3u8 等价。
  const playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nhttps://fast-stream.jav.si/seg/1.ts\n";
  const source = encodeURIComponent("https://fast-stream.jav.si/live/index.m3u8");
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(playlist, {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
  };
  for (const alias of ["master.m3u8", "main.m3u8"]) {
    const response = await handleProxy(
      new Request(
        `https://clone.example/emby/Videos/42/${alias}?api_key=bbjavdb-guest&source=${source}&sourceType=application%2Fvnd.apple.mpegurl`,
      ),
      {},
      {},
      fetchImpl,
    );
    assert.equal(response.status, 200, `${alias} should not 404`);
    const body = await response.text();
    assert.match(body, /#EXTM3U/);
    assert.match(body, /https:\/\/fast-stream\.jav\.si\/seg\/1\.ts/);
  }
  assert.ok(calls.length >= 2);
});

test("refreshes a stale media URL and accepts SenPlayer stream path variants", async () => {
  const videoBytes = new Uint8Array([0, 0, 0, 32]);
  const calls = [];
  const freshRanges = [];
  const staleSource = encodeURIComponent("https://fast-stream.jav.si/video/stale.mp4");
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby/Videos/42/42/stream.mp4?api_key=bbjavdb-guest&source=${staleSource}&sourceType=video%2Fmp4`,
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith("/video/stale.mp4")) {
        return new Response("expired", { status: 404 });
      }
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [{
              variant: "original",
              sourceUrl: "https://fast-stream.jav.si/video/fresh.mp4",
              sourceType: "video/mp4",
            }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("api.microlink.io")) {
        // GetAV 的后台渲染备援可能在本测试断言之后才发出；这里给个
        // 明确的空响应，避免落进下面的兜底断言造成未捕获异常。
        return new Response("", { status: 404 });
      }
      assert.equal(target, "https://fast-stream.jav.si/video/fresh.mp4");
      freshRanges.push(init.headers.get("range"));
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  // 解析器 JSON 现在会先读一次边缘缓存再回源（见 resolverJsonUrl），回源这条
  // fetch 会晚一个微任务落到 fetchImpl 上。解析器与自建补源（javtiful/getav）
  // 是并行链路，它们之间的相对顺序不是契约——这里只固定真正有语义的顺序：
  // 先试旧地址、再查影片、然后并发解析（解析器必须在其中）、最后拉新地址。
  assert.equal(calls[0], "https://fast-stream.jav.si/video/stale.mp4");
  assert.equal(calls[1], "https://jdforrepam.com/api/v4/movies/42");
  // 媒体请求可能晚于响应头返回（流式读取在 arrayBuffer() 时才发生），
  // 这里只固定解析链路的集合，媒体请求单独在最后校验。
  assert.deepEqual(
    calls
      .filter(
        (target) =>
          !target.startsWith("https://fast-stream.jav.si/video/") &&
          !target.includes("/v4/movies/42") &&
          !target.includes("api.microlink.io"),
      )
      .sort(),
    [
      `${RESOLVER}/api/v/resolve?code=TEST-001&lang=zh`,
      "https://javtiful.com/zh/search?q=TEST-001",
      "https://r.jina.ai/https://getav.net/zh/videos/test-001",
      "https://getav.net/zh/videos/test-001",
    ].sort(),
  );
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
  assert.equal(
    calls.filter((target) => target === "https://fast-stream.jav.si/video/fresh.mp4")
      .length,
    2,
  );
  assert.deepEqual(freshRanges, ["bytes=0-511", "bytes=0-3"]);
});

test("fails over to the next line when an upstream never returns response headers", async () => {
  const videoBytes = new Uint8Array([0, 0, 0, 32]);
  const okSource = "https://fast-stream.jav.si/video/ok.mp4";
  const hangSource = "https://fast-stream.jav.si/video/hang.mp4";
  const calls = [];
  const startedAt = Date.now();
  const response = await handleProxy(
    new Request(
      "https://clone.example/emby/Videos/42/42/stream.mp4?api_key=bbjavdb-guest&mediaSourceId=42-2",
      { headers: { range: "bytes=0-3" } },
    ),
    // 把“等上游响应头”的超时压到 120ms，测试才能快速跑完；
    // 生产默认值是 MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS。
    { MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS: "120" },
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            variants: [
              { variant: "original", sourceUrl: okSource, sourceType: "video/mp4" },
              { variant: "second", sourceUrl: hangSource, sourceType: "video/mp4" },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.startsWith("https://javtiful.com") || target.includes("getav.net")) {
        return new Response("not found", { status: 404 });
      }
      if (target === hangSource) {
        // 线路校验用的探测请求正常返回，真正的播放请求则一直不回响应头
        // （用户遇到的“点播放一直加载中”）。
        if (init.headers?.get?.("range") === "bytes=0-511") {
          return new Response(videoBytes, {
            status: 206,
            headers: {
              "content-range": "bytes 0-3/4",
              "content-type": "video/mp4",
            },
          });
        }
        // 真实 fetch 会在超时后中止（reject）；stub 必须照做，
        // 否则测试会一直挂住，也就测不出“会不会换线”。
        return new Promise((_, reject) => {
          const signal = init.signal;
          if (!signal) return;
          const abort = () => reject(signal.reason ?? new Error("aborted"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      assert.equal(target, okSource);
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
  assert.ok(calls.includes(hangSource), "hang line should be tried first");
  assert.ok(
    Date.now() - startedAt < 5000,
    "playback must fail over instead of hanging on the stalled upstream",
  );
});

test("accepts SenPlayer source aliases and sends media hotlink headers", async () => {
  const videoBytes = new Uint8Array([0, 0, 0, 32]);
  const source = encodeURIComponent("https://fast-stream.jav.si/video/test.mp4");
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby/videos/42/42/streaming-video.mp4?api_key=bbjavdb-guest&sourceUrl=${source}`,
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async (url, init = {}) => {
      assert.equal(String(url), "https://fast-stream.jav.si/video/test.mp4");
      assert.equal(init.headers.get("range"), "bytes=0-3");
      assert.equal(init.headers.get("origin"), UPSTREAM);
      assert.equal(init.headers.get("referer"), `${UPSTREAM}/`);
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
});

test("streams relative URLs from alternate resolver response fields", async () => {
  const videoBytes = new Uint8Array([0, 0, 0, 32]);
  const calls = [];
  const freshRanges = [];
  const response = await handleProxy(
    new Request(
      "https://clone.example/Videos/42/playback.mp4?api_key=bbjavdb-guest",
      { headers: { range: "bytes=0-3" } },
    ),
    {},
    {},
    async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("/v4/movies/42")) {
        return new Response(
          JSON.stringify({
            success: 1,
            data: { movie: { id: 42, number: "TEST-001" } },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes(`${RESOLVER}/api/v/resolve`)) {
        return new Response(
          JSON.stringify({
            data: {
              sources: [{
                name: "original",
                source_url: "/video/fresh.mp4",
                mime_type: "video/mp4",
              }],
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(target, `${UPSTREAM}/video/fresh.mp4`);
      freshRanges.push(init.headers.get("range"));
      return new Response(videoBytes, {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  // 解析器 JSON 回源前会先读一次边缘缓存，fetchImpl 上的落点因此比自建补源晚
  // 一个微任务。两条链路是并发的，彼此的相对顺序不是契约：这里只固定“先查
  // 影片、再并发解析（解析器必须在其中）、最后拉媒体”的有语义顺序。
  assert.equal(calls[0], "https://jdforrepam.com/api/v4/movies/42");
  // GetAV 的备用渲染通道（Microlink）也在并发链路里，它是否被触发取决于
  // Jina 的返回时机，不属于本用例要固定的语义顺序，这里单独排除。
  assert.deepEqual(
    calls
      .slice(1)
      .filter(
        (target) =>
          !target.startsWith(`${UPSTREAM}/video/fresh.mp4`) &&
          !target.includes("api.microlink.io"),
      )
      .sort(),
    [
      `${RESOLVER}/api/v/resolve?code=TEST-001&lang=zh`,
      "https://javtiful.com/zh/search?q=TEST-001",
      "https://r.jina.ai/https://getav.net/zh/videos/test-001",
      "https://getav.net/zh/videos/test-001",
    ].sort(),
  );
  assert.equal(
    calls.filter((target) => target === `${UPSTREAM}/video/fresh.mp4`).length,
    2,
  );
  assert.deepEqual(freshRanges, ["bytes=0-511", "bytes=0-3"]);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), videoBytes);
});

test("remembers the first login password per username and rejects later mismatches", async () => {
  // 新默认要求真实 JavDB 登录；这里专门回归旧的本地信任密码逻辑，
  // 因此显式关闭真实登录，只验证每个用户名的首次密码记忆。
  const env = {
    PLAYBACK_DB: createPlaybackD1(),
    EMBY_REAL_JAVDB_LOGIN: "false",
  };
  const login = (username, password) =>
    callLocalEmby(
      new Request("https://clone.example/emby/Users/AuthenticateByName", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ Username: username, Pw: password }),
      }),
      env,
    );

  // 首次登录：任意密码都会被记住
  const first = await login("alice", "first-pass");
  assert.equal(first.status, 200);

  // 模拟请求落到另一个实例：清掉进程内存缓存，持久化存储里的密码必须仍然生效
  resetEmbyCachesForTests();

  const second = await login("alice", "first-pass");
  assert.equal(second.status, 200);

  const wrong = await login("alice", "other-pass");
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).Message, "密码不正确");

  // 被拒绝的错误密码不能覆盖已记住的密码
  resetEmbyCachesForTests();
  const stillCorrect = await login("alice", "first-pass");
  assert.equal(stillCorrect.status, 200);

  // 每个用户名各自记住自己的首次密码
  const bob = await login("bob", "bob-pass");
  assert.equal(bob.status, 200);
  const bobWrong = await login("bob", "alice-first-pass");
  assert.equal(bobWrong.status, 401);
});

test("stores and returns actor favorites through the Emby person endpoints", async () => {
  const env = { PLAYBACK_DB: createPlaybackD1() };
  const personId = "person:Yua Mikami";
  const encodedPersonId = encodeURIComponent(personId);
  const userId = "bbjavdb-user";

  const favorite = await callLocalEmby(
    embyJsonRequest(`/Users/${userId}/FavoriteItems/${encodedPersonId}`),
    env,
  );
  assert.equal(favorite.status, 200);
  assert.equal((await favorite.json()).IsFavorite, true);

  // 演员详情 /Items/person:<名>：旧实现完全没有 UserData，客户端于是显示未收藏
  const detail = await callLocalEmby(
    new Request(`https://clone.example/emby/Items/${encodedPersonId}`),
    env,
  );
  const detailPayload = await detail.json();
  assert.equal(detailPayload.Type, "Person");
  assert.equal(detailPayload.UserData.IsFavorite, true);

  // 批量取条目 /Items?Ids=person:<名>
  const batch = await callLocalEmby(
    new Request(`https://clone.example/emby/Items?Ids=${encodedPersonId}`),
    env,
  );
  const [batchPerson] = (await batch.json()).Items;
  assert.equal(batchPerson.Type, "Person");
  assert.equal(batchPerson.UserData.IsFavorite, true);

  // /Persons/<演员名>
  const person = await callLocalEmby(
    new Request(`https://clone.example/emby/Persons/${encodeURIComponent("Yua Mikami")}`),
    env,
  );
  assert.equal((await person.json()).UserData.IsFavorite, true);

  // 收藏页包含这位演员
  const favorites = await callLocalEmby(
    new Request("https://clone.example/emby/Items?Filters=IsFavorite&IncludeItemTypes=Person"),
    env,
  );
  const favoritePayload = await favorites.json();
  assert.equal(favoritePayload.TotalRecordCount, 1);
  assert.equal(favoritePayload.Items[0].Id, personId);
  assert.equal(favoritePayload.Items[0].UserData.IsFavorite, true);

  // 取消收藏：三个读取入口都应回到未收藏
  const unfavorite = await callLocalEmby(
    embyJsonRequest(`/Users/${userId}/FavoriteItems/${encodedPersonId}`, undefined, "DELETE"),
    env,
  );
  assert.equal((await unfavorite.json()).IsFavorite, false);

  const after = await callLocalEmby(
    new Request(`https://clone.example/emby/Items/${encodedPersonId}`),
    env,
  );
  assert.equal((await after.json()).UserData.IsFavorite, false);

  const afterFavorites = await callLocalEmby(
    new Request("https://clone.example/emby/Items?Filters=IsFavorite&IncludeItemTypes=Person"),
    env,
  );
  assert.equal((await afterFavorites.json()).TotalRecordCount, 0);
});

test("HideFromResume accepts the client's JSON body form", async () => {
  // Emby 客户端“从继续观看中移除”发的是
  //   POST /Items/{id}/HideFromResume  body {"Hide": true}
  // 早期实现只读查询串，于是把 body 里的 Hide 当成 false（走“清墓碑”分支），
  // 播放记录原地不动——这就是用户反馈的“删除记录没有生效”。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-body",
    PositionTicks: 120_000_000,
  }));

  const hidden = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/Items/42/HideFromResume",
    { Hide: true },
  ));
  assert.equal(hidden.status, 200);
  assert.equal((await hidden.json()).PlaybackPositionTicks, 0);

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);

  // 同一会话的迟到进度不能把刚删掉的记录带回来（墓碑要立住）。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing/Progress", {
    ItemId: "42",
    PlaySessionId: "session-body",
    PositionTicks: 120_000_000,
  }));
  const again = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await again.json()).PlaybackPositionTicks, 0);
});

test("removes a record stored under the numeric id when the client deletes by number", async () => {
  // 同一部影片在客户端眼里有两种 Id 写法（上游数字 Id / 番号），记录可能落在
  // 任一种下面，而“移除记录”传的又可能是另一种。删除必须两种都清掉。
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/")) {
      return new Response(JSON.stringify({
        success: 1,
        data: {
          movie: {
            id: "12345",
            number: "ABP-123",
            title: "ABP-123",
            can_play: true,
            has_cnsub: true,
          },
        },
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ success: 1, data: { movies: [] } }), {
      headers: { "content-type": "application/json" },
    });
  };

  await handleProxy(embyJsonRequest("/Sessions/Playing", {
    ItemId: "12345",
    PlaySessionId: "session-alias",
    PositionTicks: 120_000_000,
  }), {}, {}, fetchImpl);

  const before = await handleProxy(new Request(
    "https://clone.example/emby/Items/12345/UserData",
  ), {}, {}, fetchImpl);
  assert.equal((await before.json()).PlaybackPositionTicks, 120_000_000);

  const deleted = await handleProxy(embyJsonRequest(
    "/Users/bbjavdb-user/PlayedItems/ABP-123",
    undefined,
    "DELETE",
  ), {}, {}, fetchImpl);
  assert.equal(deleted.status, 200);

  const after = await handleProxy(new Request(
    "https://clone.example/emby/Items/12345/UserData",
  ), {}, {}, fetchImpl);
  assert.equal((await after.json()).PlaybackPositionTicks, 0);
});

test("keeps a scan that never reached the end out of the shared list cache", async () => {
  // “搜索资源变少 / 两端数量对不上”的根因：一轮没翻到底的扫描（上游抖动或撞上
  // 翻页预算）也被写进 5 分钟的边缘缓存，缺量结果被钉死。这里锁住：没翻到底的
  // 结果只允许在实例内存里短存（吸收同一瞬间的并发请求），绝不进共享缓存。
  const puts = [];
  const previousCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() {
        return undefined;
      },
      async put(request) {
        puts.push(new URL(request.url).pathname);
      },
      async delete() {},
    },
  };
  try {
    const movies = Array.from({ length: 50 }, (_, index) => ({
      id: `trunc-${index}`,
      number: `TRUNC-${String(index).padStart(3, "0")}`,
      title: `母亲 ${index}`,
      can_play: true,
      has_cnsub: true,
    }));
    let firstPageServed = 0;
    const fetchImpl = async (url) => {
      const target = String(url);
      if (!target.includes("/v2/search")) {
        return new Response(JSON.stringify({ success: 1, data: { movies: [] } }), {
          headers: { "content-type": "application/json" },
        });
      }
      const page = Number(new URL(target).searchParams.get("page") || 1);
      if (page === 1) {
        firstPageServed += 1;
        // 正好一整页（50 条 = 上游单页上限），扫描必须继续往后翻才知道有没有翻到底。
        return new Response(JSON.stringify({ success: 1, data: { movies } }), {
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("upstream page failure");
    };

    const response = await handleProxy(
      new Request(
        "https://clone.example/emby/Items?SearchTerm=%E6%AF%8D%E4%BA%B2&Recursive=true&IncludeItemTypes=Movie&Limit=20",
      ),
      {},
      {},
      fetchImpl,
    );
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(firstPageServed > 0, true);
    // 第一页的 50 条仍然要返回给客户端（部分结果好过报错）。
    assert.equal(payload.Items.length, 20);
    // 但这份“没翻到底”的结果不能进共享边缘缓存。
    assert.deepEqual(puts.filter((path) => path.includes("/v1/list/")), []);
  } finally {
    if (previousCaches === undefined) {
      delete globalThis.caches;
    } else {
      globalThis.caches = previousCaches;
    }
  }
});

test("HideFromResume also accepts a bare DELETE", async () => {
  // 有的客户端直接用 DELETE 表示“从继续观看里移除”，不带任何参数。
  await callLocalEmby(embyJsonRequest("/Sessions/Playing", {
    ItemId: "42",
    PlaySessionId: "session-del",
    PositionTicks: 120_000_000,
  }));

  const deleted = await callLocalEmby(embyJsonRequest(
    "/Users/bbjavdb-user/Items/42/HideFromResume",
    undefined,
    "DELETE",
  ));
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).PlaybackPositionTicks, 0);

  const readBack = await callLocalEmby(new Request(
    "https://clone.example/emby/Items/42/UserData",
  ));
  assert.equal((await readBack.json()).PlaybackPositionTicks, 0);
});

test("proxies an HLS child segment on a rotating CDN host once depth >= 1", async () => {
  // 上游线路把分片放在随时换域名的 CDN 上（实测同一部片几天内从
  // halcyonfinancialgroup.online 换到 valorpath.online / vid-snap-player.com）。
  // 静态白名单永远追不上，漏一个域名整条线路的分片就全部 403，客户端表现为
  // “一直加载中 / 卡顿”。本服务改写清单后产生的子资源请求必须放行任意公网域名。
  const segmentUrl = "https://sjt9.valorpath.online/v/seg-1-f2-v1-a1.woff2?k=abc";
  let fetched = null;
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent(segmentUrl)}&hls=1&kind=segment&depth=1`,
    ),
    {},
    {},
    async (url) => {
      fetched = String(url);
      return new Response("segment-bytes", {
        headers: { "content-type": "video/mp4" },
      });
    },
  );

  assert.equal(fetched, segmentUrl);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "segment-bytes");
});

test("still rejects an unknown media host for a depth 0 client-supplied URL", async () => {
  // 放宽只针对“本服务改写清单后产生的子资源”：客户端自己塞进来的 url 参数
  // 没有 hls/kind/depth 标记，仍然只认静态白名单，避免变成任意代理。
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent("https://totally-unknown-cdn.zzz/seg.ts")}`,
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 403);
});

test("still rejects a private host even for a depth >= 1 HLS child", async () => {
  // isPublicUnicastHostname 拒绝 IP 字面量、localhost 与内网保留后缀。
  const response = await handleProxy(
    new Request(
      `https://clone.example/emby-media/?url=${encodeURIComponent("http://127.0.0.1:8123/seg.ts")}&hls=1&kind=segment&depth=1`,
    ),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 403);
});

function memoPlaylistResponse(body = "#EXTM3U\n#EXT-X-VERSION:7\ninit.mp4\n") {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/vnd.apple.mpegurl" },
  });
}

function memoInfoResponse(type, url) {
  return new Response(
    `for (;;);${JSON.stringify({
      type,
      url: encodeURIComponent(url),
      success: true,
    })}`,
    {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  );
}

// 造一个只含 moov/trak/tkhd 的最小 init 段，用于验证分辨率探测。
function memoInitMp4(width, height) {
  const tkhd = new Uint8Array(92);
  const tkhdView = new DataView(tkhd.buffer);
  tkhdView.setUint32(0, 92);
  tkhd.set([0x74, 0x6b, 0x68, 0x64], 4); // 'tkhd'
  tkhdView.setUint32(84, width * 65536);
  tkhdView.setUint32(88, height * 65536);
  const moov = new Uint8Array(8 + tkhd.length);
  const moovView = new DataView(moov.buffer);
  moovView.setUint32(0, moov.length);
  moov.set([0x6d, 0x6f, 0x6f, 0x76], 4); // 'moov'
  moov.set(tkhd, 8);
  return moov;
}

test("memo short link returns a 302 to the upstream m3u8 without proxying", async () => {
  const calls = [];
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/roe-552.strm"),
    {},
    {},
    async (url, init) => {
      calls.push({ url, init });
      return memoInfoResponse("hls", upstreamUrl);
    },
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), upstreamUrl);
  // 第 1 次请求 get_video_info.php；第 2 次（可选）探测 master 清单里是否
  // 存在多清晰度变体，用于展开多条真实 302 源。单清单时不会额外产出源。
  assert.ok(calls.length >= 1 && calls.length <= 2);
  assert.match(calls[0].url, /^https:\/\/memojav\.org\/hls\/get_video_info\.php\?/);
});

test("memo json debug endpoint reports the resolved upstream", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?json=1"),
    {},
    {},
    async () => memoInfoResponse("hls", upstreamUrl),
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.code, "ROE-552");
  assert.equal(payload.host, "video10.memojav.net");
  assert.equal(payload.url, upstreamUrl);
  assert.deepEqual(
    payload.sources.map((source) => source.id),
    ["hls", "hls-proxy"],
  );
});

test("memo sources endpoint exposes real MP4 qualities and selects one", async () => {
  const baseUrl = "https://video10.memojav.net/download/ROE-552.mp4";
  const infoUrl = "https://memojav.org/hls/get_video_info.php";
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith(infoUrl)) {
      return memoInfoResponse("mp4", baseUrl);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const listResponse = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?sources=1"),
    {},
    {},
    fetchImpl,
  );
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.deepEqual(
    list.sources.map((source) => [source.id, source.height, source.url]),
    [
      ["mp4-1080", 1080, `${baseUrl}=m37`],
      ["mp4-720", 720, `${baseUrl}=m22`],
      ["mp4-360", 360, `${baseUrl}=m18`],
    ],
  );

  const selectedResponse = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?source=mp4-720&refresh=1"),
    {},
    {},
    fetchImpl,
  );
  assert.equal(selectedResponse.status, 302);
  assert.equal(selectedResponse.headers.get("location"), `${baseUrl}=m22`);
  assert.equal(calls.length, 2);
});

test("memo hls master with real quality variants expands into multiple sources", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160",
    "2160/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
    "1080/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720",
    "720/index.m3u8",
  ].join("\n");
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("get_video_info.php")) {
      return memoInfoResponse("hls", upstreamUrl);
    }
    return new Response(master, {
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
  };

  const listResponse = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?sources=1"),
    {},
    {},
    fetchImpl,
  );
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.deepEqual(
    list.sources.map((source) => [source.id, source.height, source.name]),
    [
      ["hls-2160", 2160, "MemoJav 4K"],
      ["hls-1080", 1080, "MemoJav 1080P"],
      ["hls-720", 720, "MemoJav 720P"],
      ["hls-proxy", 2160, "MemoJav 代理"],
    ],
  );
  assert.equal(
    list.sources[1].url,
    "https://video10.memojav.net/stream/ROE-552/1080/index.m3u8",
  );

  const selectedResponse = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?source=hls-720&refresh=1"),
    {},
    {},
    fetchImpl,
  );
  assert.equal(selectedResponse.status, 302);
  assert.equal(
    selectedResponse.headers.get("location"),
    "https://video10.memojav.net/stream/ROE-552/720/index.m3u8",
  );
});

test("memo hls single media playlist keeps exactly one real source", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/START-642/master.m3u8";
  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:8.341667,",
    "master0.m4s",
  ].join("\n");
  const response = await handleProxy(
    new Request("https://clone.example/memo/START-642?sources=1"),
    {},
    {},
    async (url) =>
      String(url).includes("get_video_info.php")
        ? memoInfoResponse("hls", upstreamUrl)
        : new Response(media, {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }),
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(
    payload.sources.map((source) => source.id),
    ["hls", "hls-proxy"],
  );
});

test("memo quality labels use 4K/2K/P instead of 原画", async () => {
  assert.equal(memoQualityLabel(2160), "4K");
  assert.equal(memoQualityLabel(1080), "1080P");
  assert.equal(memoQualityLabel(720), "720P");
  assert.equal(memoQualityLabel(0), "");
  assert.equal(memoSourceName(0), "MemoJav HLS");
  assert.equal(memoSourceName(1080), "MemoJav 1080P");
  assert.equal(memoSourceName(1440), "MemoJav 2K");
});

test("memo display names always put a quality token right after MemoJav", async () => {
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav GetAV 原版 1080P", "", { memoDirect: true }),
    "MemoJav 1080P GetAV 原版",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav Javtiful 720P", "", { memoDirect: true }),
    "MemoJav 720P Javtiful",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav 代理", "", { memoDirect: false }),
    "MemoJav 代理",
  );
  // 上游元数据没有高度时也不能退化成“原画”或 “MemoJav GetAV 原版”。
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav GetAV 原版", "", { memoDirect: true }),
    "MemoJav HLS GetAV 原版",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav 原画", "", { memoDirect: true }),
    "MemoJav HLS",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav 代理 原画", "", { memoDirect: false }),
    "MemoJav 代理 原画",
  );
  // 已经是合规格式时不得重复插入清晰度。
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav 1080P", "", { memoDirect: true }),
    "MemoJav 1080P",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("MemoJav HLS", "", { memoDirect: true }),
    "MemoJav HLS",
  );
  // 非 302 直连的线路一律原样返回，不能因为显示层被改成 MemoJav 命名。
  for (const name of [
    "原版",
    "fcjav 原版",
    "服务器GG 去码版",
    "GetAV 原版 1080P",
    "MemoJav 代理",
  ]) {
    assert.equal(mediaSourceDisplayNameForTests(name, "回退名"), name);
  }
  // 重名线路带 “ · 1” 序号时也要把提供方挪到前面，和详情页保持同一格式。
  assert.equal(
    mediaSourceDisplayNameForTests("原版 (服务器GG) · 1", ""),
    "服务器GG 原版 · 1",
  );
  assert.equal(
    mediaSourceDisplayNameForTests("去码版 (服务器GG) · 2", ""),
    "服务器GG 去码版 · 2",
  );
  // 占位源和任何回退名都不应再出现旧文案“自动线路”。
  assert.doesNotMatch(
    mediaSourceDisplayNameForTests("", ""),
    /自动线路/,
  );
});

test("memo reads real resolution from the fMP4 init segment", async () => {
  const init = memoInitMp4(1920, 1080);
  assert.deepEqual(parseMp4TrackDimensions(init), { width: 1920, height: 1080 });

  const upstreamUrl = "https://video10.memojav.net/stream/START-642/master.m3u8";
  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:8.341667,",
    "master0.m4s",
  ].join("\n");
  const probed = [];
  const response = await handleProxy(
    new Request("https://clone.example/memo/START-642?sources=1"),
    {},
    {},
    async (url) => {
      const target = String(url);
      if (target.includes("get_video_info.php")) return memoInfoResponse("hls", upstreamUrl);
      if (target.endsWith("/stream/START-642/init.mp4")) {
        probed.push(target);
        return new Response(memoInitMp4(1920, 1080), {
          status: 206,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response(media, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    },
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(probed.length, 1);
  assert.deepEqual(
    payload.sources.map((source) => [source.id, source.height, source.name]),
    [
      ["hls", 1080, "MemoJav 1080P"],
      ["hls-proxy", 1080, "MemoJav 代理"],
    ],
  );
});

test("playback info waits for MemoJav when the resolver returns a single line", async () => {
  const number = "MIDA-797";
  const publicUrl = "https://fast-stream.jav.si/mida-797/single.mp4";
  const memoUrl = "https://video10.memojav.net/stream/MIDA-797/master.m3u8";
  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:8.341667,",
    "master0.m4s",
  ].join("\n");
  let memoCalls = 0;
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("/v4/movies/77")) {
      return new Response(
        JSON.stringify({
          success: 1,
          data: { movie: { id: 77, number, title: `${number} Single Line` } },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/api/v/resolve") || target.includes("/api/resolve")) {
      return new Response(
        JSON.stringify({
          variants: [{
            variant: "getav_raw_1080p",
            label: "原版 1080P (GetAV)",
            sourceUrl: publicUrl,
            sourceType: "video/mp4",
            quality: 1080,
          }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (target === `https://javtiful.com/zh/search?q=${number}`) {
      return new Response("<html>No matching video</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (target.includes("getav.net") || target.includes("r.jina.ai")) {
      return new Response("<html><title>Not found</title></html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }
    if (target.startsWith("https://memojav.org/hls/get_video_info.php")) {
      memoCalls += 1;
      // 冷缓存解析约 600ms；旧的 200ms 预算会直接丢掉这条链路。
      await new Promise((resolve) => setTimeout(resolve, 600));
      return memoInfoResponse("hls", memoUrl);
    }
    if (target.endsWith("/stream/MIDA-797/init.mp4")) {
      return new Response(memoInitMp4(1920, 1080), {
        status: 206,
        headers: { "content-type": "video/mp4" },
      });
    }
    if (target === memoUrl) {
      return new Response(media, {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (target === publicUrl) {
      return new Response(new Uint8Array([0, 0, 0, 32]), {
        status: 206,
        headers: {
          "content-range": "bytes 0-3/4",
          "content-type": "video/mp4",
        },
      });
    }
    if (target.includes(`/api/subtitle?name=${number}`)) {
      return new Response(
        JSON.stringify({ code: 0, data: [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };

  const startedAt = Date.now();
  const response = await handleProxy(
    new Request("https://clone.example/Items/77/PlaybackInfo", { method: "POST" }),
    { RESOLVER_MERGE_BUDGET_MS: 30, SELF_HOSTED_MERGE_BUDGET_MS: 30 },
    {},
    fetchImpl,
  );
  const elapsedMs = Date.now() - startedAt;
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(memoCalls, 1);
  assert.ok(elapsedMs >= 550, `PlaybackInfo returned too early at ${elapsedMs}ms`);
  assert.ok(payload.MediaSources.length >= 3, `expected >=3 sources, got ${payload.MediaSources.length}`);
  const names = payload.MediaSources.map((source) => String(source.Name || ""));
  assert.ok(names.some((name) => name.includes("MemoJav 1080P")), names.join(" | "));
  assert.ok(names.includes("MemoJav 代理"), names.join(" | "));
});

test("memo sources endpoint can omit the optional proxy fallback", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?sources=1"),
    { MEMOJAV_INCLUDE_PROXY_SOURCE: "false" },
    {},
    async () => memoInfoResponse("hls", upstreamUrl),
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(
    payload.sources.map((source) => source.id),
    ["hls"],
  );
});

test("memo proxy fallback redirects to the same-origin proxy endpoint", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?source=hls-proxy"),
    {},
    {},
    async () => memoInfoResponse("hls", upstreamUrl),
  );

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    "https://clone.example/memo/ROE-552?proxy=1&source=hls-proxy",
  );
});

test("memo short link rejects an invalid code without contacting upstream", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/memo/..%2Fetc"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 400);
});

test("memo short link reports 404 when every upstream host misses", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/memo/ZZZZ-999"),
    {},
    {},
    async () => new Response("not found", { status: 404 }),
  );

  assert.equal(response.status, 404);
});

test("memo proxy mode rewrites playlist URIs through the short link", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/ROE-552?proxy=1"),
    {},
    {},
    async (url) => {
      if (String(url).startsWith("https://memojav.org/hls/get_video_info.php")) {
        return memoInfoResponse("hls", upstreamUrl);
      }
      return memoPlaylistResponse(
        "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:8.3,\nmaster0.m4s\n",
      );
    },
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /mpegurl/);
  const body = await response.text();
  assert.match(
    body,
    /URI="https:\/\/clone\.example\/memo\/ROE-552\/init\.mp4\?proxy=1&p=1&source=hls"/,
  );
  assert.match(
    body,
    /https:\/\/clone\.example\/memo\/ROE-552\/master0\.m4s\?proxy=1&p=1&source=hls/,
  );
});

test("memo proxy mode forwards segment Range requests to upstream", async () => {
  const calls = [];
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request(
      "https://clone.example/memo/ROE-552/master0.m4s?proxy=1&p=1",
      { headers: { range: "bytes=0-99" } },
    ),
    {},
    {},
    async (url, init) => {
      calls.push({ url, init });
      if (String(url).startsWith("https://memojav.org/hls/get_video_info.php")) {
        return memoInfoResponse("hls", upstreamUrl);
      }
      return new Response(new Uint8Array(100), {
        status: 206,
        headers: {
          "content-range": "bytes 0-99/1000",
          "content-type": "video/mp2t",
        },
      });
    },
  );

  assert.equal(response.status, 206);
  const segmentCall = calls.find((call) => call.url.includes("master0.m4s"));
  assert.ok(segmentCall);
  assert.equal(
    segmentCall.url,
    "https://video10.memojav.net/stream/ROE-552/master0.m4s",
  );
  assert.equal(segmentCall.init.headers.get("range"), "bytes=0-99");
});

test("memo proxy mode rejects a path traversal segment", async () => {
  const upstreamUrl = "https://video10.memojav.net/stream/ROE-552/master.m3u8";
  const response = await handleProxy(
    new Request("https://clone.example/memo/ROE-552/..%2F..%2Fetc%2Fpasswd?proxy=1"),
    {},
    {},
    async (url) => {
      if (String(url).startsWith("https://memojav.org/hls/get_video_info.php")) {
        return memoInfoResponse("hls", upstreamUrl);
      }
      throw new Error("segment fetch must not be called");
    },
  );

  assert.equal(response.status, 400);
});

test("memo route only claims the /memo/ prefix", async () => {
  let forwarded = "";
  const response = await handleProxy(
    new Request("https://clone.example/memo"),
    {},
    {},
    async (url) => {
      forwarded = url;
      return new Response("ok", {
        headers: { "content-type": "text/plain" },
      });
    },
  );

  assert.equal(response.status, 200);
  assert.equal(forwarded, `${UPSTREAM}/memo`);
});

test("memo usage page lists the short-link endpoints", async () => {
  const response = await handleProxy(
    new Request("https://clone.example/memo/"),
    {},
    {},
    () => {
      throw new Error("fetch must not be called");
    },
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "memojav-shortlink");
  assert.equal(
    payload.example,
    "https://clone.example/memo/ROE-552",
  );
});

// ---------- 每实例解析并发闸门（503 / 1102 / exceededCpu 修复）----------

test("concurrency gate caps in-flight tasks at max", async () => {
  const gate = createEmbyConcurrencyGateForTests({
    max: 2,
    queueLimit: 32,
    waitMs: 5000,
  });
  let active = 0;
  let peak = 0;
  const run = () => gate.run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
  });
  await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(peak, 2);
  assert.equal(gate.active, 0);
  assert.equal(gate.waiting, 0);
});

test("concurrency gate fails fast once the wait queue is full", async () => {
  const gate = createEmbyConcurrencyGateForTests({
    max: 1,
    queueLimit: 1,
    waitMs: 5000,
  });
  let releaseHolder;
  const holder = gate.run(
    () => new Promise((resolve) => {
      releaseHolder = resolve;
    }),
  );
  // 占满唯一的等待名额。
  const queued = gate.run(async () => "queued");
  await assert.rejects(gate.run(async () => "overflow"), /overloaded/);
  releaseHolder();
  await holder;
  assert.equal(await queued, "queued");
});

test("concurrency gate gives up waiting after waitMs", async () => {
  const gate = createEmbyConcurrencyGateForTests({
    max: 1,
    queueLimit: 32,
    waitMs: 30,
  });
  let releaseHolder;
  const holder = gate.run(
    () => new Promise((resolve) => {
      releaseHolder = resolve;
    }),
  );
  await assert.rejects(gate.run(async () => "late"), /timed out/);
  releaseHolder();
  await holder;
  assert.equal(gate.active, 0);
});

test("concurrency gate releases the slot when the task throws", async () => {
  const gate = createEmbyConcurrencyGateForTests({
    max: 1,
    queueLimit: 4,
    waitMs: 1000,
  });
  await assert.rejects(
    gate.run(async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(gate.active, 0);
  assert.equal(await gate.run(async () => "ok"), "ok");
});

test("media scheduler enforces one global connection budget across hosts", async () => {
  const scheduler = createMediaUpstreamSchedulerForTests({ queueLimit: 8 });
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_CONNECTIONS_GLOBAL: "2",
  };
  const releaseFirst = await scheduler.acquire("host-a.example", env);
  const releaseSecond = await scheduler.acquire("host-b.example", env);
  let thirdGranted = false;
  const third = scheduler
    .acquire("host-c.example", env, { waitMs: 500 })
    .then((release) => {
      thirdGranted = true;
      return release;
    });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(thirdGranted, false);
  assert.equal(scheduler.active, 2);
  assert.equal(scheduler.waiting, 1);

  releaseFirst();
  const releaseThird = await third;
  assert.equal(thirdGranted, true);
  assert.equal(scheduler.active, 2);

  releaseSecond();
  releaseThird();
  assert.equal(scheduler.active, 0);
  assert.equal(scheduler.waiting, 0);
});

test("media scheduler skips a host-blocked waiter instead of blocking the queue", async () => {
  const scheduler = createMediaUpstreamSchedulerForTests({ queueLimit: 8 });
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_CONNECTIONS_GLOBAL: "2",
  };
  const releaseA = await scheduler.acquire("host-a.example", env);
  const releaseB = await scheduler.acquire("host-b.example", env);
  const blockedB = scheduler.acquire("host-b.example", env, { waitMs: 500 });
  const pendingC = scheduler.acquire("host-c.example", env, {
    waitMs: 500,
  });

  assert.equal(scheduler.active, 2);
  releaseA();
  const releaseC = await pendingC;
  releaseB();
  const releaseBlockedB = await blockedB;
  assert.equal(scheduler.active, 2);

  releaseC();
  releaseBlockedB();
  assert.equal(scheduler.active, 0);
});

test("media scheduler removes cancelled and timed-out waiters", async () => {
  const scheduler = createMediaUpstreamSchedulerForTests({ queueLimit: 8 });
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_CONNECTIONS_GLOBAL: "1",
  };
  const release = await scheduler.acquire("host-a.example", env);

  const controller = new AbortController();
  const cancelled = scheduler.acquire("host-b.example", env, {
    waitMs: 500,
    signal: controller.signal,
  });
  controller.abort("client closed");
  await assert.rejects(cancelled, /wait aborted/);
  assert.equal(scheduler.waiting, 0);

  await assert.rejects(
    scheduler.acquire("host-c.example", env, { waitMs: 10 }),
    /wait timed out/,
  );
  assert.equal(scheduler.waiting, 0);
  assert.equal(scheduler.active, 1);

  release();
  assert.equal(scheduler.active, 0);
});

// ---------- 媒体上游“每主机一条连接”租约 ----------

function mediaLeaseBytes(marker = 0) {
  const bytes = new Uint8Array(188);
  bytes[0] = 0x47;
  bytes[1] = marker & 0xff;
  return bytes;
}

function mediaLeaseRequest(hostname, name) {
  const sourceUrl = `https://${hostname}/video/${name}.ts`;
  return {
    sourceUrl,
    request: new Request(
      `https://clone.example/emby-media/?url=${
        encodeURIComponent(sourceUrl)
      }&kind=segment&hls=1`,
    ),
  };
}

function completeMediaLeaseResponse(bytes) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-length": String(bytes.byteLength),
      "content-type": "video/mp2t",
      "etag": MEDIA_TEST_RANGE_ETAG,
    },
  });
}

function controlledMediaLeaseResponse(
  bytes,
  initialLength = bytes.byteLength,
) {
  let controllerRef;
  let cancelReason = null;
  let finished = false;
  const firstLength = Math.max(
    0,
    Math.min(bytes.byteLength, Math.floor(Number(initialLength) || 0)),
  );
  const response = new Response(new ReadableStream({
    start(controller) {
      controllerRef = controller;
      if (firstLength > 0) {
        controller.enqueue(bytes.slice(0, firstLength));
      }
    },
    cancel(reason) {
      cancelReason = reason;
      finished = true;
    },
  }), {
    status: 200,
    headers: {
      "content-length": String(bytes.byteLength),
      "content-type": "video/mp2t",
      "etag": MEDIA_TEST_RANGE_ETAG,
    },
  });
  return {
    response,
    finish() {
      if (finished) return;
      finished = true;
      if (firstLength < bytes.byteLength) {
        controllerRef.enqueue(bytes.slice(firstLength));
      }
      controllerRef.close();
    },
    close() {
      this.finish();
    },
    get cancelReason() {
      return cancelReason;
    },
  };
}

async function waitForMediaLeaseCondition(check, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out waiting for the media lease condition");
}

test("media leases serialize requests to one upstream host", async () => {
  const hostname = "p21-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-serial-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-serial-second");
  const responses = [mediaLeaseBytes(1), mediaLeaseBytes(2)];
  const firstUpstream = controlledMediaLeaseResponse(
    responses[0],
    Math.floor(responses[0].byteLength / 2),
  );
  let fetches = 0;
  const fetchImpl = async () => (
    fetches++ === 0
      ? firstUpstream.response
      : completeMediaLeaseResponse(responses[1])
  );

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  const secondPending = handleProxy(
    secondRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fetches, 1);
  firstUpstream.finish();
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), responses[0]);

  await waitForMediaLeaseCondition(() => fetches === 2);
  const second = await secondPending;
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), responses[1]);
});

test("media leases keep different upstream hosts independent", async () => {
  const firstRequest = mediaLeaseRequest(
    "p22-ad-site-sign-sg.tiktokcdn.com",
    "lease-host-independent-first",
  );
  const secondRequest = mediaLeaseRequest(
    "p23-ad-site-sign-sg.tiktokcdn.com",
    "lease-host-independent-second",
  );
  const responses = [mediaLeaseBytes(3), mediaLeaseBytes(4)];
  const fetchedHosts = [];
  const fetchImpl = async (url) => {
    fetchedHosts.push(new URL(url).host);
    return completeMediaLeaseResponse(responses[fetchedHosts.length - 1]);
  };

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  const second = await handleProxy(
    secondRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  assert.deepEqual(fetchedHosts, [
    new URL(firstRequest.sourceUrl).host,
    new URL(secondRequest.sourceUrl).host,
  ]);
  const [firstBody, secondBody] = await Promise.all([
    first.arrayBuffer(),
    second.arrayBuffer(),
  ]);
  assert.deepEqual(new Uint8Array(firstBody), responses[0]);
  assert.deepEqual(new Uint8Array(secondBody), responses[1]);
});

test("client cancellation releases a media lease", async () => {
  const hostname = "p24-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-cancel-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-cancel-second");
  const responses = [mediaLeaseBytes(5), mediaLeaseBytes(6)];
  const firstUpstream = controlledMediaLeaseResponse(
    responses[0],
    Math.floor(responses[0].byteLength / 2),
  );
  let fetches = 0;
  const fetchImpl = async () => (
    fetches++ === 0
      ? firstUpstream.response
      : completeMediaLeaseResponse(responses[1])
  );

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  const secondPending = handleProxy(
    secondRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fetches, 1);
  await first.body.cancel("client closed playback");
  assert.equal(firstUpstream.cancelReason, "client closed playback");

  await waitForMediaLeaseCondition(() => fetches === 2);
  const second = await secondPending;
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), responses[1]);
});

test("client cancellation while queued ends a media request without a synthetic 504", async () => {
  const firstRequest = mediaLeaseRequest(
    "p24b-ad-site-sign-sg.tiktokcdn.com",
    "lease-queued-cancel-first",
  );
  const secondRequest = mediaLeaseRequest(
    "p24c-ad-site-sign-sg.tiktokcdn.com",
    "lease-queued-cancel-second",
  );
  const heldBytes = mediaLeaseBytes(6);
  const firstUpstream = controlledMediaLeaseResponse(
    heldBytes,
    Math.floor(heldBytes.byteLength / 2),
  );
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return firstUpstream.response;
  };
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_CONNECTIONS_GLOBAL: "1",
  };

  const first = await handleProxy(
    firstRequest.request,
    env,
    {},
    fetchImpl,
  );
  const controller = new AbortController();
  const abortableSecond = new Request(secondRequest.request.url, {
    signal: controller.signal,
  });
  const secondPending = handleProxy(
    abortableSecond,
    env,
    {},
    fetchImpl,
  );

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fetches, 1);
  controller.abort("client closed while queued");

  const second = await secondPending;
  assert.equal(second.status, 499);
  assert.equal(fetches, 1);

  await first.body.cancel("test cleanup");
});

test("media lease read errors release the upstream connection", async () => {
  const hostname = "p25-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-read-error-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-read-error-second");
  const mediaBytes = mediaLeaseBytes(7);
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    if (fetches === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.error(new Error("lease stream read failed"));
        },
      }), {
        status: 200,
        headers: {
          "content-length": String(mediaBytes.byteLength),
          "content-type": "video/mp2t",
        },
      });
    }
    return completeMediaLeaseResponse(mediaBytes);
  };

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  await assert.rejects(first.arrayBuffer(), /lease stream read failed/);

  const second = await handleProxy(
    secondRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
});

test("media lease short reads resume from the exact missing byte", async () => {
  const hostname = "p26-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-short-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-short-second");
  const mediaBytes = mediaLeaseBytes(8);
  let fetches = 0;
  const continuationRanges = [];
  const fetchImpl = async (_url, init = {}) => {
    fetches += 1;
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(mediaBytes.slice(0, 100));
          controller.close();
        },
      }), {
        status: 200,
        headers: {
          "content-length": String(mediaBytes.byteLength),
          "content-type": "video/mp2t",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }
    continuationRanges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `expected a continuation Range, got ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const bytes = mediaBytes.slice(start, end + 1);
    return new Response(bytes, {
      status: 206,
      headers: {
        "content-length": String(bytes.byteLength),
        "content-range": `bytes ${start}-${end}/${mediaBytes.byteLength}`,
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  assert.deepEqual(
    new Uint8Array(await first.arrayBuffer()),
    mediaBytes,
  );
  assert.deepEqual(
    continuationRanges,
    [`bytes=100-${mediaBytes.byteLength - 1}`],
  );

  const second = await handleProxy(
    secondRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
  assert.equal(fetches, 4);
});

test("resumes across consecutive short media reads without duplicating bytes", async () => {
  const hostname = "p26b-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(
    hostname,
    "lease-consecutive-short-first",
  );
  const mediaBytes = mediaLeaseBytes(11);
  for (let index = 2; index < mediaBytes.byteLength; index += 1) {
    mediaBytes[index] = index & 0xff;
  }
  const continuationRanges = [];
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(0, 50));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-length": String(mediaBytes.byteLength),
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    continuationRanges.push(range);
    if (continuationRanges.length === 1) {
      assert.equal(range, "bytes=50-187");
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(50, 100));
            controller.close();
          },
        }),
        {
          status: 206,
          headers: {
            "content-length": "138",
            "content-range": "bytes 50-187/188",
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    assert.equal(range, "bytes=100-187");
    return new Response(mediaBytes.slice(100), {
      status: 206,
      headers: {
        "content-length": "88",
        "content-range": "bytes 100-187/188",
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const first = await handleProxy(
    firstRequest.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), mediaBytes);
  assert.deepEqual(continuationRanges, [
    "bytes=50-187",
    "bytes=100-187",
  ]);
});

test("zero-byte continuation responses consume the failure budget", async () => {
  const hostname = "p26b0-ad-site-sign-sg.tiktokcdn.com";
  const request = mediaLeaseRequest(
    hostname,
    "lease-zero-byte-continuation",
  );
  const mediaBytes = mediaLeaseBytes(17);
  let continuationFetches = 0;
  const continuationRanges = [];
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(0, 20));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-length": String(mediaBytes.byteLength),
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    continuationFetches += 1;
    continuationRanges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `expected a continuation Range, got ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(new ReadableStream({
      pull(controller) {
        controller.close();
      },
    }), {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${mediaBytes.byteLength}`,
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const response = await handleProxy(
    request.request,
    {
      MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
      MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS: "100",
    },
    {},
    fetchImpl,
  );

  await assert.rejects(
    response.arrayBuffer(),
    /media continuation ended without new bytes/,
  );
  assert.equal(continuationFetches, 3, continuationRanges.join(", "));
});

test("keeps exact media resumable after transient failures and more than three successful continuations", async () => {
  const hostname = "p26b1-ad-site-sign-sg.tiktokcdn.com";
  const request = mediaLeaseRequest(
    hostname,
    "lease-repeat-resume-progress",
  );
  const mediaBytes = mediaLeaseBytes(14);
  const goodContinuationRanges = [];
  let failNextContinuation = true;
  let continuationFetches = 0;
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(0, 20));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-length": String(mediaBytes.byteLength),
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    continuationFetches += 1;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `expected a continuation Range, got ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (failNextContinuation) {
      failNextContinuation = false;
      return new Response(mediaBytes.slice(start, start + 1), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${mediaBytes.byteLength + 1}`,
          "content-type": "video/mp2t",
          "etag": MEDIA_TEST_RANGE_ETAG,
        },
      });
    }

    failNextContinuation = true;
    goodContinuationRanges.push(range);
    const bytes = mediaBytes.slice(start, Math.min(end + 1, start + 28));
    return new Response(bytes, {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${mediaBytes.byteLength}`,
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const response = await handleProxy(
    request.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), mediaBytes);
  assert.equal(goodContinuationRanges.length, 6);
  assert.equal(continuationFetches, 12);
  assert.deepEqual(goodContinuationRanges, [
    "bytes=20-187",
    "bytes=48-187",
    "bytes=76-187",
    "bytes=104-187",
    "bytes=132-187",
    "bytes=160-187",
  ]);
});

test("rejects invalid continuation totals, ranges, and HTML error documents", async () => {
  const mediaBytes = mediaLeaseBytes(15);
  const cases = [
    {
      name: "bad-total",
      headers: {
        "content-range": "bytes 20-187/999",
        "content-type": "video/mp2t",
      },
      error: /continuation rejected: total-mismatch-999-188/,
    },
    {
      name: "bad-range",
      headers: {
        "content-range": "bytes 21-187/188",
        "content-type": "video/mp2t",
      },
      error: /continuation rejected: range-mismatch-21-187/,
    },
    {
      name: "html-error",
      headers: {
        "content-range": "bytes 20-187/188",
        "content-type": "text/html; charset=utf-8",
      },
      error: /continuation rejected: error-document/,
    },
  ];

  for (const item of cases) {
    const request = mediaLeaseRequest(
      "p26b2-ad-site-sign-sg.tiktokcdn.com",
      `lease-invalid-continuation-${item.name}`,
    );
    let continuationFetches = 0;
    const fetchImpl = async (_url, init = {}) => {
      const range = init.headers?.get?.("range") || null;
      if (!range) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(mediaBytes.slice(0, 20));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: {
              "content-length": String(mediaBytes.byteLength),
              "content-type": "video/mp2t",
              "etag": MEDIA_TEST_RANGE_ETAG,
            },
          },
        );
      }

      continuationFetches += 1;
      return new Response(mediaBytes.slice(20, 40), {
        status: 206,
        headers: { ...item.headers, "etag": MEDIA_TEST_RANGE_ETAG },
      });
    };

    const response = await handleProxy(
      request.request,
      { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
      {},
      fetchImpl,
    );
    await assert.rejects(response.arrayBuffer(), item.error);
    assert.equal(continuationFetches, 3);
  }
});

test("never caches an incomplete segment after continuation validation fails", async () => {
  const hostname = "p26b3-ad-site-sign-sg.tiktokcdn.com";
  const request = mediaLeaseRequest(
    hostname,
    "lease-incomplete-not-cached",
  );
  const mediaBytes = mediaLeaseBytes(16);
  let completeFetches = 0;
  let continuationFetches = 0;
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      completeFetches += 1;
      if (completeFetches === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(mediaBytes.slice(0, 20));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: {
              "content-length": String(mediaBytes.byteLength),
              "content-type": "video/mp2t",
              "etag": MEDIA_TEST_RANGE_ETAG,
            },
          },
        );
      }
      return completeMediaLeaseResponse(mediaBytes);
    }

    continuationFetches += 1;
    return new Response(mediaBytes.slice(20, 40), {
      status: 206,
      headers: {
        "content-range": "bytes 20-187/999",
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const first = await handleProxy(
    request.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  await assert.rejects(first.arrayBuffer(), /total-mismatch/);
  assert.equal(continuationFetches, 3);

  const retry = await handleProxy(
    request.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );
  assert.deepEqual(new Uint8Array(await retry.arrayBuffer()), mediaBytes);
  assert.equal(
    completeFetches,
    2,
    "the failed partial segment must not be replayed from cache",
  );
});

test("accepts an exact identity continuation without Content-Length", async () => {
  const hostname = "p26c-ad-site-sign-sg.tiktokcdn.com";
  const request = mediaLeaseRequest(
    hostname,
    "lease-identity-continuation",
  );
  const mediaBytes = mediaLeaseBytes(12);
  const continuationRanges = [];
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(0, 40));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-length": String(mediaBytes.byteLength),
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    continuationRanges.push(range);
    assert.equal(range, "bytes=40-187");
    return new Response(mediaBytes.slice(40), {
      status: 206,
      headers: {
        "content-encoding": "identity",
        "content-range": "bytes 40-187/188",
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const response = await handleProxy(
    request.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), mediaBytes);
  assert.deepEqual(continuationRanges, ["bytes=40-187"]);
});

test("rejects a compressed continuation instead of mixing encoded bytes", async () => {
  const hostname = "p26d-ad-site-sign-sg.tiktokcdn.com";
  const request = mediaLeaseRequest(
    hostname,
    "lease-compressed-continuation",
  );
  const mediaBytes = mediaLeaseBytes(13);
  let continuationFetches = 0;
  const fetchImpl = async (_url, init = {}) => {
    const range = init.headers?.get?.("range") || null;
    if (!range) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(mediaBytes.slice(0, 40));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-length": String(mediaBytes.byteLength),
            "content-type": "video/mp2t",
            "etag": MEDIA_TEST_RANGE_ETAG,
          },
        },
      );
    }

    continuationFetches += 1;
    return new Response(mediaBytes.slice(40), {
      status: 206,
      headers: {
        "content-encoding": "gzip",
        "content-length": "148",
        "content-range": "bytes 40-187/188",
        "content-type": "video/mp2t",
        "etag": MEDIA_TEST_RANGE_ETAG,
      },
    });
  };

  const response = await handleProxy(
    request.request,
    { MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1" },
    {},
    fetchImpl,
  );

  await assert.rejects(
    response.arrayBuffer(),
    /continuation rejected: content-encoding-gzip/,
  );
  assert.equal(continuationFetches, 3);
});

test("upstream fetch failures release the media lease immediately", async () => {
  const hostname = "p27-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-fetch-error-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-fetch-error-second");
  const mediaBytes = mediaLeaseBytes(9);
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    if (fetches === 1) throw new Error("upstream connection failed");
    return completeMediaLeaseResponse(mediaBytes);
  };
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS: "1",
  };

  const first = await handleProxy(firstRequest.request, env, {}, fetchImpl);
  assert.equal(first.status, 504);

  const second = await handleProxy(secondRequest.request, env, {}, fetchImpl);
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
  assert.equal(fetches, 2);
});

test("a retryable 503 releases its media lease before reconnecting", async () => {
  const hostname = "p28-ad-site-sign-sg.tiktokcdn.com";
  const firstRequest = mediaLeaseRequest(hostname, "lease-503-first");
  const secondRequest = mediaLeaseRequest(hostname, "lease-503-second");
  const mediaBytes = mediaLeaseBytes(10);
  let fetches = 0;
  let firstBodyCancelled = false;
  const fetchImpl = async () => {
    fetches += 1;
    if (fetches === 1) {
      return new Response(new ReadableStream({
        cancel() {
          firstBodyCancelled = true;
        },
      }), {
        status: 503,
        headers: { "content-type": "text/plain" },
      });
    }
    return completeMediaLeaseResponse(mediaBytes);
  };
  const env = {
    MEDIA_UPSTREAM_CONNECTIONS_PER_HOST: "1",
    MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS: "2",
  };

  const first = await handleProxy(firstRequest.request, env, {}, fetchImpl);
  assert.equal(first.status, 200);
  assert.equal(firstBodyCancelled, true);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), mediaBytes);
  assert.equal(fetches, 2);

  const second = await handleProxy(secondRequest.request, env, {}, fetchImpl);
  assert.equal(second.status, 200);
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), mediaBytes);
});

// 服务器GG / fcjav 的“原版 / 去码版”会给出一份上千行的 HLS 清单，每行分片
// URI 都要解析 + 重新编码成 /emby-media/ 代理地址。客户端“退出详情页再进来 /
// 拖动进度条重试 / 多线程播放器并发拉清单”会把同一份清单反复送进来，重复
// 改写是 Cloudflare 1102（Worker resource limit，客户端看到 503）的主要来源。
// 这里锁两件事：同一份清单只改写一次；清单内容变化时必须重新改写，不能拿旧结果。
test("rewrites an unchanged inline HLS manifest once and refires when it changes", () => {
  const manifestUrl = "https://upstream.example/video/42.m3u8";
  const requestUrl = "https://clone.example/emby/Videos/42/stream.m3u8?api_key=guest";
  const playlistWith = (segmentHost) => [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:10",
    "#EXT-X-MEDIA-SEQUENCE:1",
    "#EXTINF:10.010,",
    `https://p1-ad-site-sign-sg.${segmentHost}/a/image?x-expires=1813535584&kind=segment`,
    "#EXTINF:10.010,",
    `https://p2-ad-site-sign-sg.${segmentHost}/b/image?x-expires=1813535584&kind=segment`,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");

  const playlistA = playlistWith("tiktokcdn.com");
  const first = rewriteHlsManifestCachedForTests(playlistA, manifestUrl, requestUrl, 0);
  const second = rewriteHlsManifestCachedForTests(playlistA, manifestUrl, requestUrl, 0);

  assert.equal(second, first);
  assert.match(first, /\/emby-media\/\?url=/);
  assert.deepEqual(rewrittenHlsCacheStatsForTests(), { hits: 1, misses: 1 });

  // 同一份清单的高并发改写只应触发一次真正的改写。
  const hitsBefore = rewrittenHlsCacheStatsForTests().hits;
  for (let i = 0; i < 20; i += 1) {
    assert.equal(
      rewriteHlsManifestCachedForTests(playlistA, manifestUrl, requestUrl, 0),
      first,
    );
  }
  assert.equal(rewrittenHlsCacheStatsForTests().misses, 1);
  assert.equal(rewrittenHlsCacheStatsForTests().hits, hitsBefore + 20);

  // 重新解析出的清单换了分片域名：必须重新改写，不能复用旧结果。
  const playlistB = playlistWith("creativegrowthworld.site");
  const changed = rewriteHlsManifestCachedForTests(playlistB, manifestUrl, requestUrl, 0);
  assert.notEqual(changed, first);
  assert.match(changed, /creativegrowthworld\.site/);
  assert.doesNotMatch(changed, /tiktokcdn\.com/);
  assert.equal(rewrittenHlsCacheStatsForTests().misses, 2);
});

test("rewrites GetAV delivery playlists with compact encrypted segment URLs", () => {
  const manifestUrl =
    "https://static.worldstatic.com/cdn/assets/deliveries/v2/video/index.txt?e=2104450940";
  const requestUrl =
    "https://clone.example/Videos/42/stream.m3u8?api_key=guest";
  const key =
    "/cdn/assets/deliveries/v2/key/glyph.woff?e=2104450940";
  const segment = (index) =>
    `/cdn/assets/deliveries/v2/segment-${index}/seg-${index}.woff2?e=2104450940`;
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-KEY:METHOD=AES-128,URI=\"${key}\",IV=0x1234`,
    ...Array.from({ length: 1584 }, (_, index) =>
      `#EXTINF:6.000000,\n${segment(index)}`
    ),
    "#EXT-X-ENDLIST",
  ].join("\n");

  const rewritten = rewriteHlsManifestCachedForTests(
    playlist,
    manifestUrl,
    requestUrl,
    0,
  );
  const segmentUrls = rewritten.match(/kind=segment&encrypted=1/g) || [];
  assert.equal(segmentUrls.length, 1584);
  assert.doesNotMatch(rewritten, /https%3A%2F%2Fstatic\.worldstatic\.com/);

  const keyLine = rewritten.split("\n").find((line) => line.startsWith("#EXT-X-KEY:"));
  const keyUrl = new URL(keyLine.match(/URI=\"([^\"]+)/)[1]);
  assert.equal(keyUrl.searchParams.get("kind"), "key");
  assert.equal(keyUrl.searchParams.get("url"), `https://static.worldstatic.com${key}`);

  const firstSegmentUrl = new URL(
    rewritten.split("\n").find((line) => line.includes("kind=segment&encrypted=1")),
  );
  assert.equal(firstSegmentUrl.searchParams.get("kind"), "segment");
  assert.equal(firstSegmentUrl.searchParams.get("encrypted"), "1");
  assert.equal(firstSegmentUrl.searchParams.get("url"),
    `https://static.worldstatic.com${segment(0)}`);
});

test("accounts for both stored HLS manifest strings in cache byte limits", () => {
  assert.equal(
    rewrittenHlsEntryBytesForTests({ playlist: "abc", output: "12345" }),
    8,
  );
  assert.equal(rewrittenHlsEntryBytesForTests({ playlist: "", output: "" }), 0);
  assert.equal(rewrittenHlsEntryBytesForTests(undefined), 0);
});


