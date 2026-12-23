import { resolveMemoSourceCached } from "./memojav.js";
import { createResolverVariantParser } from "./resolver-stream.js";

const DEFAULT_API_ORIGIN = "https://jdforrepam.com/api";
const DEFAULT_UPSTREAM_ORIGIN = "https://catembylegacy.fastcdn.dpdns.org";
const DEFAULT_RESOLVER_ORIGIN = "https://catembylegacy.fastcdn.dpdns.org";
// 配置了 JAVSTRM_ORIGIN 时使用独立解析器的 /api/resolve；未配置时继续走
// 原站公开接口 /api/v/resolve。两条链路不同，不能共用一个默认路径。
const DEFAULT_RESOLVER_RESOLVE_PATH = "/api/resolve";
const PUBLIC_RESOLVER_RESOLVE_PATH = "/api/v/resolve";
const SIGNATURE_KEY = "lpw6vgqzsp";
const SIGNATURE_SECRET =
  "71cf27bb3c0bcdf207b64abecddc970098c7421ee7203b9cdae54478478a199e7d5a6e1a57691123c1a931c057842fb73ba3b3c83bcd69c17ccf174081e3d8aa";
const ROOT_ID = "bbjavdb-root";
// “中文可播放”分类在客户端显示为“中文字幕”：只收“有中文字幕且可播放”的影片。
// 原“可播放”分类已按要求移除，避免与“有码/无码/FC2”重复。
const CHINESE_PLAYABLE_LIBRARY_ID = "bbjavdb-chinese-playable";
const CENSORED_LIBRARY_ID = "bbjavdb-censored";
const UNCENSORED_LIBRARY_ID = "bbjavdb-uncensored";
const WESTERN_LIBRARY_ID = "bbjavdb-western";
const USER_ID = "bbjavdb-user";
const PRODUCT_NAME = "月影emby";
const DEFAULT_GUEST_TOKEN = "bbjavdb-guest";
// 旧版客户端仍可能请求早期版本暴露的“可播放”片库。入口已从可见片库移除，
// 这里只保留隐藏的兼容映射，避免旧请求落空或误落到“中文字幕”筛选。
const LEGACY_PLAYABLE_LIBRARY_ID = "bbjavdb-playable";
// 全局搜索（客户端不带 ParentId 的搜索）默认用的视图：只要求“可播放”，
// 不要求中文字幕。它不是片库，不出现在 /Views 列表里，只是搜索的默认过滤条件；
// 仍然按 libraryForRequestedId 解析，所以客户端带着这个 ParentId 回访也不会落空。
const PLAYABLE_SEARCH_LIBRARY_ID = "bbjavdb-playable-search";
const PLAYABLE_SEARCH_LIBRARY = {
  id: PLAYABLE_SEARCH_LIBRARY_ID,
  name: "可播放",
  sourceType: "all",
  sourceFilter: "can_play",
  matches: (movie) => Boolean(movie?.can_play),
};
const LIBRARIES = [
  {
    id: CHINESE_PLAYABLE_LIBRARY_ID,
    name: "中文字幕",
    sourceType: "all",
    sourceFilter: "subtitle",
    matches: (movie) => isPlayableChinese(movie),
  },
  {
    id: CENSORED_LIBRARY_ID,
    name: "有码",
    sourceType: "0",
    sourceFilter: "can_play",
    matches: (movie) => Boolean(movie?.can_play),
  },
  {
    id: UNCENSORED_LIBRARY_ID,
    name: "无码",
    sourceType: "1",
    sourceFilter: "can_play",
    matches: (movie) => Boolean(movie?.can_play),
  },
  {
    id: WESTERN_LIBRARY_ID,
    name: "FC2",
    sourceType: "3",
    sourceFilter: "can_play",
    matches: (movie) => Boolean(movie?.can_play),
  },
];

function libraryForRequestedId(parentId) {
  if (parentId === LEGACY_PLAYABLE_LIBRARY_ID) {
    return {
      id: CHINESE_PLAYABLE_LIBRARY_ID,
      name: "中文字幕",
      sourceType: "all",
      sourceFilter: "can_play",
      matches: (movie) => Boolean(movie?.can_play),
    };
  }
  if (parentId === PLAYABLE_SEARCH_LIBRARY_ID) {
    return PLAYABLE_SEARCH_LIBRARY;
  }
  return LIBRARIES.find((item) => item.id === parentId) ||
    LIBRARIES.find((item) => item.id === CHINESE_PLAYABLE_LIBRARY_ID);
}

const MEDIA_HOSTS = new Set([
  "fast-stream.jav.si",
  "javtiful.com",
  "jdforrepam.com",
  "c0.jdbstatic.com",
  "lh3.googleusercontent.com",
  "tp.spfcas.com",
  "h1.gzankun.com",
  "static.worldstatic.com",
  "www.fcjav.com",
]);
const MEDIA_SUFFIXES = [
  ".spfcas.com",
  ".gzankun.com",
  ".cloudvexario.xyz",
  ".startupmarketingaid.cfd",
  ".vendorconnection.shop",
  ".summitdigitalhub.space",
  ".tiktokcdn.com",
  // 上游线路的内联 HLS 清单把分片放在一批“随时换域名”的 CDN 上。实测同一部
  // 片子几天内就从 halcyonfinancialgroup.online 换到 valorpath.online /
  // altairdigitalworks.store / smartwatchwearables.cyou / vid-snap-player.com。
  // 静态白名单永远追不上，漏掉的域名会让分片全部 403（客户端表现为“一直加载
  // 中 / 卡顿”）。这里把已经观测到的域名补上，作为直链源的兜底；
  // “清单里动态发现的域名”由 hlsChildHostAllowed 兜住（见下）。
  ".halcyonfinancialgroup.online",
  ".valorpath.online",
  ".altairdigitalworks.store",
  ".smartwatchwearables.cyou",
  ".vid-snap-player.com",
  ".innovationinfrastructure.space",
  ".silverlark.sbs",
];
const GETAV_MEDIA_ORIGIN = "https://getav.net";
const GETAV_MEDIA_REFERER = `${GETAV_MEDIA_ORIGIN}/`;
// GetAV 的媒体 CDN 会拦截 okhttp/curl 等客户端 UA，但接受浏览器 UA 以及
// VLC/Emby/Infuse/ExoPlayer/Lavf 等播放器 UA。代理兜底时必须统一使用稳定的
// 浏览器 UA，否则分片会变成 Cloudflare 403/1022 错误页。
const GETAV_MEDIA_USER_AGENT = "Mozilla/5.0";
// 只有上游 CDN 明确接受的 UA 才允许走 302 直链，实现零 Worker 媒体流量。
// 其余 UA（okhttp/curl/未知客户端）继续走同源代理，避免上游 403。
const GETAV_DIRECT_USER_AGENTS = new Set([
  "mozilla",
  "vlc",
  "lavf",
  "emby",
  "infuse",
  "exoplayer",
  "exoplayerlib",
  "libmpv",
  "mpv",
  "stagefright",
]);
const GETAV_REDIRECT_ROUTE = "/getav";
// 已验证支持跨域、Range 请求且不依赖 Referer/UA 的直连媒体走这个短链。
// 目前只开放 Javtiful 的 fast-stream MP4，避免把需要改写 HLS 清单或
// 剥掉图片外壳的分片误判成可直连源。
const DIRECT_MEDIA_REDIRECT_ROUTE = "/direct";
const INLINE_HLS_CONTENT_TYPES = new Set([
  "application/mpegurl",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
]);
// 解析器有时会把整段 HLS 清单塞进 data URL。不同资源的清单大小差异很大，
// 旧上限会把稍大的备用线路直接过滤掉，客户端就只剩一条播放源。
const MAX_INLINE_HLS_LENGTH = 12_000_000;
const MAX_HLS_REWRITE_DEPTH = 8;
// GetAV 的分片首次从上游 CDN 取回时可能很慢，但后台读取会和播放器请求争抢
// 上游连接、CPU 与 isolate 内存，反而更容易在播放中触发 1102。默认关闭，
// 仅在显式配置 GETAV_HLS_PREFETCH_SEGMENTS 时启用，供线路稳定时做定向优化。
const GETAV_HLS_PREFETCH_SEGMENTS = 0;
const GETAV_HLS_PREFETCH_CONCURRENCY = 2;
const GETAV_HLS_PREFETCH_BUDGET_MS = 15 * 1000;
const GETAV_HLS_PREFETCH_RECENT_MS = 60 * 1000;
const GETAV_HLS_ROLLING_PREFETCH_SEGMENTS = 0;
const GETAV_HLS_SEGMENT_MAP_MAX_ENTRIES = 1024;
const GETAV_HLS_SEGMENT_MAP_TTL_MS = 10 * 60 * 1000;
const GETAV_HLS_PREFETCH_IN_FLIGHT = new Set();
const GETAV_HLS_PREFETCH_RECENT = new Map();
const GETAV_HLS_NEXT_SEGMENTS = new Map();
// 校验播放源时只需要看清单的“开头几条”就能判断第一条分片/子清单是否可播。
// 解析器会把整份清单（实测 RCTD-740 约 2MB）塞进 data: URL，如果按行全量
// 展开再逐条探测，单次 PlaybackInfo 就会吃掉大量 CPU/内存并触发 Cloudflare
// 1102。这里给扫描加上字符数与行数上限，超出部分按“未验证”处理（fail-open），
// 保证多线路都能保留，同时把冷启动开销压到常量级。
const HLS_PLAYLIST_SCAN_MAX_CHARS = 64 * 1024;
const HLS_PLAYLIST_SCAN_MAX_LINES = 128;
// DTO 结构变化时提升版本，客户端会把它当成新的实体版本并刷新旧详情页缓存。
// v16：所有媒体源名称在响应出口统一去掉“解析中”，并把无源兜底保留为
// 可播放的按需线路。旧 DTO 版本必须失效，否则客户端本地数据库里的
// “自动线路（解析中）”详情页会继续显示。
// v15：无源时不再返回 PlayAccess=None + 空 MediaSources（那会让客户端把
// 条目判为不可用并清掉本地播放记录/进度条/播放按钮），改成按需占位源。
// 结构变化必须提升版本，客户端才会把本地库里那份旧 DTO 当成新实体重新拉取。
// v20：首屏“只有一条播放源、退出再进来才变多”的窗口逻辑重写（两条链路都收尾
// 才用短窗口答复）+ 艺术图不再出现封面派生的模糊预览图。旧 DTO 必须失效。
// v22：首屏“只给一条链路先到的那 1~2 条线路”的判定放宽为“任一条链路彻底收尾
// 且线路数达到 3 条就答复”，并让自建补源收尾时立刻通知首屏；同时提升播放源缓存
// 版本，避免上一版缓存的“单源/占位源”结果继续命中。旧 DTO 与旧缓存都必须失效。
// v21：艺术图 tag 从“只有下标”改成“下标 + 内容指纹”。旧 tag 在同一时间桶内
// 不变，客户端会一直用本地缓存里那张错位的旧图（表现为去重没生效、还是两张
// 资源封面）；带上指纹后换图必然换 tag，客户端一定会重新拉。
// v23/v41：首屏“只有一条播放源”的最后一处来源是“旧的单源解析结果被当成可用
// 缓存早退”（以及校验把多源结果降级成单源后又写回缓存）。旧 DTO 与旧解析缓存
// （含 D1 持久层，键里含 sources-v4x）都必须失效。
// v24/v42：HLS 子资源（分片/子清单/密钥）改用“任意公网域名”白名单，并补齐
// 上游会轮换的 CDN 域名——旧解析结果里那些被 403 的分片地址必须整体失效。
// v38：服务器GG / fcjav / javgg 的伪 HLS 分片回退成 Worker 代理剥壳（video/mp2t）。
// v37 的「EXT-X-BYTERANGE 直连 CDN 零流量」方案在真实播放器上会一直加载/黑屏
// （CDN 对 4MB+ 的 Range 请求长时间不吐字节），清单形态再次变化，
// 旧 DTO / 旧解析缓存必须失效。
// v39：收紧实例内多份缓存的内存预算，避免长寿命热点 isolate 在反复解析 /
// 播放分片后累计超过 Cloudflare Worker 内存上限并返回 503 / 1102。
const ITEM_DTO_ETAG_VERSION = "item-dto-v41";
// 部署标记：客户端忽略这个未知字段，运维侧可据此确认“新代码是否真的上线”，
// 用来区分“修了没生效”和“根本没部署”。
const SERVER_BUILD_ID = "2026-12-23-search-rate-limit-cache-3";
// 播放源还没解析完的详情 DTO 会带上“时间桶”参与 ETag 计算：同一个桶内
// ETag 稳定（客户端可以正常命中 304），跨桶后 ETag 必然变化。
// Emby 客户端会把整份 DTO 缓存在本地库里，只有 ETag 变化才会真正替换缓存；
// 有了这个桶，用户退出详情页 ~20 秒后再进来，客户端一定会重新拉一份
// （此时后台解析通常已经完成，播放按钮和全部线路都会出现）。
const PENDING_SOURCES_ETAG_BUCKET_MS = 20 * 1000;
const REMOTE_HLS_PROBE_TIMEOUT_MS = 3500;
// 整个“播放源可用性校验”的总预算。校验是逐条线路探测上游分片，慢 CDN 上
// 单条就可能超过 3 秒；如果让所有线路都校验完再返回，冷启动详情/PlaybackInfo
// 很容易突破客户端的 HTTP 超时，甚至把 Worker 打到 Cloudflare 1102。
// 超预算的线路按“未验证”保留（fail-open），只有拿到明确失败证据的线路才剔除，
// 这样既不会只剩一条源，也不会把已经坏掉的源当作权威结果。
const REMOTE_HLS_VALIDATION_BUDGET_MS = 2600;
// A resolver response can contain several HLS variants. Validate them in
// parallel, but keep each variant's probe chain short so PlaybackInfo cannot
// be held open by a slow CDN.
// 并发越高越容易在同时校验 8 条线路时把 Worker 推到 CPU/内存上限
// （Cloudflare 1102 / 503），这里降到 2，够快又不至于整请求被杀。
const REMOTE_HLS_VARIANT_CONCURRENCY = 2;
// 每条线路一份独立预算（不是所有线路共用），且必须够走完
// “主清单 → 子清单 → 首个分片”这条最深的验证链（可选再带一次 AES 取密钥），
// 否则预算一旦耗尽，代码会 fail-open 把小预算当成“可用”，坏的线路就混进
// 播放源下拉框（选中后其实回退播放 GG 线路，表现为“源数量不对/放出来是别的源”）。
// 主清单 + 子清单 + 分片探测 + AES 密钥 = 4 次请求，正好覆盖最深链。
const REMOTE_HLS_PROBE_BUDGET = 4;
const REMOTE_HLS_PROBE_DEPTH = 2;
const REMOTE_MEDIA_PROBE_BYTES = 512;
// 同流线路去重的额外探测预算：只取主清单 + 一个分片。串行做是为了避免
// 校验刚并发跑完又立刻打出第二波并发请求，把 Worker 推向 1102 / 503。
const HLS_STREAM_IDENTITY_BUDGET_MS = 4500;
// 上游媒体 CDN（尤其直链 / HLS 分片）会偶发“TCP 已经连上，但迟迟不回响应头”。
// 旧实现直接 await fetchImpl(...)，没有任何超时：Worker 会一直挂在那里，客户端
// 看到的就是“点了播放一直加载中”，最后自己弹 Connection timeout。
// 这里给“拿到响应头”这一步单独设一个超时：超时就当成该线路不可用（合成 504），
// 交给上层立刻换下一条线路。响应头一到达就清掉定时器，真正的响应体流式传输
// 不受影响，不会把一个大文件的正常播放中途掐断。
// 实测（wrangler tail + 本地探针）：GetAV 分片上游的响应头 TTFB 常态 1.9~4.3 秒，
// 抖动时更长。6 秒总预算扛不住这个分布，客户端每隔几个分片就会拿到一次合成 504
// （日志里 GET /emby-media/ 504 Gateway Timeout (6019ms)），播放器只能重试，
// 表现就是“播放一直卡 / 时好时坏”。
// 12 秒仍然远小于播放器自己的连接超时，换来的是“慢但可用”的分片不再被判失败。
const MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS = 12000;
// 单次尝试的预算必须覆盖上游“正常的慢”，否则重试纯属浪费：
// 每次重试都会 cancel 掉上一条已经建好 TLS、正在等响应头的连接，换一条新连接
// 重新握手再等一遍 —— 上游本来就慢的时候，越切越慢，最后整段预算耗尽判 504。
// 实测本地探针 8 个分片里 2 个 504（25%），504 的全部耗时都精确等于 6 秒预算。
// 改成“两次尝试、第一次 9 秒”：第一次就足以容纳 4~5 秒的 TTFB，只有真正连上
// 但不回头的连接才会走到第二次；总预算（headersTimeoutMs）不变。
// 9 秒这个值来自线上实测的 TTFB 尾部：24 个 GetAV 1080P 分片里最大 TTFB 5.9 秒，
// 已经贴到旧的 6 秒边界——再慢一点点，第一次尝试就会被 cancel 掉、换新连接重等，
// 12 秒预算耗尽后客户端拿到合成 504（线上复现 1/22 分片，耗时 12189ms ≈ 6+6）。
// 9 秒把这条尾巴整个包进来，剩下的 ~3 秒留给“连接被掐断、换条连接重试”的场景。
const MEDIA_UPSTREAM_HEADERS_ATTEMPT_TIMEOUT_MS = 9000;
const MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS = 2;
const MEDIA_UPSTREAM_RETRY_DELAY_MS = 120;
// 上游“连上了、响应头也回了，但响应体中途不再吐字节”的挂死连接。
// 旧实现只有一个 reader.read() 的 await：上游不吐字节就永远等下去，Cloudflare
// 侧一直占着这个 request（日志里出现过一个分片挂 46 秒），客户端则卡在
// “一直加载中”，最后自己弹 Connection timeout（用户反馈的 503 / 连接超时）。
// 连续这么多毫秒没有新字节就主动让流失败：播放器会把这一段当作失败重试
// （多线程 / 断点续传逻辑生效），实例也不再被吊住。
const MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS = 15000;
// 伪 TS 分片（PNG 外壳里塞 MPEG-TS）在上游 CDN 上受连接限速。对 4.1MB / 10 秒
// 的线上分片实测，4 个约 1MB 的大 Range 会长时间不吐字节；改成 512KB 小块后，
// 固定 4 块滚动窗口可在约 8 秒内完整取完。256KB 因单请求开销反而明显更慢。
// 显式小 Range（seek / 断点续传）不会在服务端再次拆分，避免请求成倍放大。
const MEDIA_PARALLEL_RANGE_CHUNK_BYTES = 512 * 1024;
const MEDIA_PARALLEL_RANGE_WINDOW = 4;
const MEDIA_PARALLEL_RANGE_MIN_WINDOW = 2;
const MEDIA_PARALLEL_RANGE_MAX_CHUNKS = 16;
const MEDIA_PARALLEL_RANGE_MIN_BYTES = 1024 * 1024;
// 并行分片按顺序拼接，任何时刻最多 4 块在途。总区间上限固定为 8MB，避免
// 一个响应占用过多 isolate 内存。
const MEDIA_PARALLEL_RANGE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
// 单块中途断流时只从尚未收到的偏移续传；总尝试次数包含第一次读取。
const MEDIA_PARALLEL_RANGE_MAX_ATTEMPTS = 2;
// 同一个上游主机连续失败两次就临时关掉并行。
const MEDIA_PARALLEL_RANGE_FAILURE_LIMIT = 2;
const MEDIA_PARALLEL_RANGE_DISABLE_MS = 5 * 60 * 1000;
// Strict Range incompatibility (ignored Range, malformed Content-Range, HTML
// error document) is not transient. Do not retry that host for a longer period.
const MEDIA_PARALLEL_RANGE_INCOMPATIBLE_DISABLE_MS = 30 * 60 * 1000;
const MEDIA_PARALLEL_RANGE_FAILURES = new Map();
// 默认关闭服务端并行 Range（可用 MEDIA_PARALLEL_RANGE_ENABLED=true 打开）。
// 2026-10-22 在真实上游做的 A/B（同一资源 10 个 4MB 分片，一次只跑一个请求）：
//   单连接串行：平均 0.828 MiB/s，最慢 5.1 秒
//   两路并行窗口：平均 0.487 MiB/s，其中两段 13.1 / 15.2 秒
// 该 CDN 对同主机并发连接是总量限速而不是单连接限速，拆成多路只会把同一份
// 带宽切碎，还额外占连接预算（503/1102 与短读的来源）。10 秒的分片跑 13~15
// 秒，播放器必然等不到数据 → 卡顿、花屏、跳段。因此并行管道保留为可选实现，
// 默认走单连接串行流（本来就是最快、最省连接的那条路）。
const MEDIA_PARALLEL_RANGE_DEFAULT_ENABLED = false;
const MEDIA_PARALLEL_FANOUT_GLOBAL_MAX = 2;
// 线上实测：单主机 fanout=1 时，播放器自己的第二个分片请求即使已在响应
// 队列里，也只能等前一个 4MB 并行管道收尾，前端吞吐会跌到 0.34MiB/s，
// 低于 10 秒分片所需的播放速率。放宽到 2 后，同一 isolate 内两个分片各占
// 一条 fanout；上游并发仍由 per-host scheduler / 全局 scheduler 限制。
const MEDIA_PARALLEL_FANOUT_HOST_MAX = 2;
const MEDIA_PARALLEL_RANGE_OPEN_STAGGER_MS = 60;
const MEDIA_PARALLEL_RANGE_EXPAND_WINDOW_MS = 6000;
// 显式 Range 达到整段长度的 90% 才按“整段”并行；其余 Range 直接透传，
// 否则播放器的一次 1MB seek 会在服务端又变成 2~4 路上游请求。
const MEDIA_PARALLEL_RANGE_FULL_REQUEST_RATIO = 0.9;
// 诊断头：线上排查“服务端并行 Range 到底走了哪条路”用。客户端会忽略未知头，
// 但必须能被客户端读到，否则并行回退了也看不出来。
const MEDIA_PARALLEL_RANGE_HEADER = "x-catemby-parallel-range";
// 实测 TikTok CDN 对媒体并发连接非常敏感：同一分片开 4 路 Range，再叠加播放器
// 自己的并发分片请求，会出现 TLS 被上游主动关闭、503/1102、短读和花屏。
// 生产默认每主机 1 条，同时整个 isolate 总数也不超过 2 条。只限制单主机并不够：
// p16 / p19 等不同 CDN 主机可以各自开一条长连接，合起来仍会超过实例预算。
const MEDIA_UPSTREAM_CONNECTION_MAX = 1;
// 2026-10-22 实测：出口带宽只有 ~0.7~1.0 MiB/s（speed.cloudflare.com 30MB
// 下载 39.6 秒），而一路 10 秒分片是 4MB。两路并发并不会提高总吞吐，只会把
// 这条窄管道切成两条 0.4 MiB/s：两段各要 10 秒以上，而每段只有 10 秒时长，
// 播放器来不及 → 卡顿、花屏、跳段，退出播放时上游还会 503/1102
// （同一 isolate 里 A/B：单连接 0.83~1.01 MiB/s；两路并发合计 0.487~0.582 MiB/s）。
// 因此串行路径改成“全局 1 条”：p16 / p19 这类不同 CDN 主机也不能同时下，
// 播放器提前预取的下一个分片会排队等当前分片读完，带宽始终给正在播的这段。
const MEDIA_UPSTREAM_CONNECTION_GLOBAL_MAX = 1;
// 服务端并行 Range 的初始窗口本身就要 4 条连接；给内部拆分的原始响应留
// 1 条余量，避免探针连接和初始窗口互相等待。
const MEDIA_UPSTREAM_CONNECTION_PARALLEL_MAX = MEDIA_PARALLEL_RANGE_WINDOW;
const MEDIA_UPSTREAM_CONNECTION_PARALLEL_GLOBAL_MAX = 8;
const MEDIA_UPSTREAM_CONNECTION_QUEUE_LIMIT = 32;
const MEDIA_UPSTREAM_CONNECTION_WAIT_MS = 12000;
const MEDIA_UPSTREAM_CONNECTION_OVERLOAD =
  "media upstream connection queue overloaded";
const MEDIA_UPSTREAM_CONNECTION_WAIT_TIMEOUT =
  "media upstream connection wait timed out";
const MEDIA_UPSTREAM_CONNECTION_WAIT_ABORTED =
  "media upstream connection wait aborted";
// 虚拟 HLS 分段：伪 TS 分片除了上游→Worker 慢，Worker→客户端这条单响应
// 默认不把一条 TS 分片拆成多个 HLS 条目。即使切点落在 188 字节包边界，
// 后续条目仍可能缺少 PAT/PMT 或从非关键帧开始，HLS.js 会报
// "Found no media" 并造成花屏/跳段。整段代理改为单连接边收边发，并保留缓存。
// 需要实验时可通过 HLS_VIRTUAL_SPLIT_PARTS 显式启用。
const HLS_VIRTUAL_SPLIT_PARTS = 0;
const HLS_VIRTUAL_SPLIT_MAX_PARTS = 16;
const HLS_VIRTUAL_SPLIT_COUNT_PARAM = "vsplit";
const HLS_VIRTUAL_SPLIT_PART_PARAM = "vpart";
// MPEG-TS 固定包长。播放器会把每个虚拟子分片当作独立 TS 段解析，切点如果
// 落在包中间，后续字节全部错位，表现为花屏、跳段和连续性计数失败。
const HLS_TS_PACKET_BYTES = 188;
// 诊断头：线上确认“这条分片请求到底是不是虚拟子区间、第几段”。
const HLS_VIRTUAL_SPLIT_HEADER = "x-catemby-virtual-split";
// 合成超时响应用的标记头：带上它表示“是我们主动放弃的”，
// 上层据此跳过 5xx 立即重试，避免又多等一个超时周期。
const MEDIA_UPSTREAM_TIMEOUT_HEADER = "x-catemby-upstream-timeout";
// 一次播放请求在“拿到上游响应头”之前允许消耗的总时间。多线路时逐条换线，
// 但总时间必须有界，否则线路全部挂起时客户端早就自己超时了。
const STREAM_HEADERS_BUDGET_MS = 20000;
// 只有 404/410 能证明线路已经不存在。401/403 可能是临时风控或签名校验
// 节点异常，429 是限流，5xx 是上游暂时故障；这些都必须按“未知”保留，
// 让播放器自己重试，不能在校验阶段把真实线路永久删掉。
const REMOTE_MEDIA_DEFINITIVE_FAILURE_STATUSES = new Set([404, 410]);
const REMOTE_MEDIA_VERDICT_PLAYABLE = "playable";
const REMOTE_MEDIA_VERDICT_DEAD = "definitely-dead";
const REMOTE_MEDIA_VERDICT_UNKNOWN = "unknown";
// 修改播放源结构或解析回退逻辑后提升缓存版本，避免已经缓存成“只有一条”的旧结果继续命中。
const RESOLVE_VIDEO_CACHE_VERSION = "sources-v62";
// 播放源缓存除了“解析已收尾”还必须记录生成它的解析能力。否则旧版本把
// GetAV 的 720P/480P 漏掉后，只要结果带 resolveComplete 就会被新版本继续
// 当成可信快照，部署新代码也无法自动恢复缺失线路。
const RESOLVED_VIDEO_CACHE_CAPABILITY = "getav-all-qualities-v7";
const MEDIA_SEGMENT_CACHE_MAX_AGE_SECONDS = 90;
const MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER = "x-emby-ts-prefix-adjusted";
const DEFAULT_PAGE_SIZE = 1000;
const HOME_SOURCE_PAGE_SIZE = 50;
const HOME_MAX_SOURCE_PAGES = 40;
// 上游 /v2/search 会遵守 limit（实测 limit=20 → 每页 20 条；limit=50 → 每页 50 条），
// 但最多只翻到第 20 页左右，所以“每页条数”直接决定能搜到的总量。
// 原先用 20：单库最多 ~19 页 ×20 ≈ 380 条（“母亲”“母”只有 300 多条的根因）。
// 改成 50 后单库最多 ~19 页 ×50 = 950 条，恢复客户端以前看到的数量级。
const SEARCH_SOURCE_PAGE_SIZE = 50;
// 上游在第 20 页（limit=50 时）会返回空页，循环会自然结束；给一个宽松上界即可。
const SEARCH_MAX_SOURCE_PAGES = 40;
// 详情页“艺术图（Backdrop）”最多暴露多少张图（含固定排在第一位的资源封面）。
const BACKDROP_IMAGE_LIMIT = 20;
const IMAGE_CONTENT_TYPES = new Map([
  [".avif", "image/avif"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);
const IMAGE_SIGNATURES = [
  { contentType: "image/jpeg", bytes: [0xff, 0xd8, 0xff] },
  { contentType: "image/png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { contentType: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { contentType: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { contentType: "image/bmp", bytes: [0x42, 0x4d] },
];

function add32(...values) {
  return values.reduce((sum, value) => (sum + value) | 0, 0);
}

function rotateLeft(value, amount) {
  return (value << amount) | (value >>> (32 - amount));
}

function littleEndianHex(value) {
  const unsigned = value >>> 0;
  let result = "";
  for (let index = 0; index < 4; index += 1) {
    result += (`0${((unsigned >>> (index * 8)) & 255).toString(16)}`).slice(-2);
  }
  return result;
}

// The upstream API uses MD5 for its public, time-based request signature.
function md5(value) {
  const bytes = new TextEncoder().encode(value);
  const blockLength = (((bytes.length + 8) >>> 6) + 1) * 16;
  const words = new Int32Array(blockLength);

  for (let index = 0; index < bytes.length; index += 1) {
    words[index >>> 2] |= bytes[index] << ((index & 3) * 8);
  }

  words[bytes.length >>> 2] |= 0x80 << ((bytes.length & 3) * 8);
  const bitLength = bytes.length * 8;
  words[blockLength - 2] = bitLength;
  words[blockLength - 1] = Math.floor(bitLength / 4294967296);

  const shifts = [
    [7, 12, 17, 22],
    [5, 9, 14, 20],
    [4, 11, 16, 23],
    [6, 10, 15, 21],
  ];
  const constants = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];

  let a = 0x67452301 | 0;
  let b = 0xefcdab89 | 0;
  let c = 0x98badcfe | 0;
  let d = 0x10325476 | 0;

  for (let offset = 0; offset < blockLength; offset += 16) {
    const originalA = a;
    const originalB = b;
    const originalC = c;
    const originalD = d;

    for (let index = 0; index < 64; index += 1) {
      let functionValue;
      let wordIndex;
      let round;

      if (index < 16) {
        functionValue = (b & c) | (~b & d);
        wordIndex = index;
        round = 0;
      } else if (index < 32) {
        functionValue = (d & b) | (~d & c);
        wordIndex = (5 * index + 1) % 16;
        round = 1;
      } else if (index < 48) {
        functionValue = b ^ c ^ d;
        wordIndex = (3 * index + 5) % 16;
        round = 2;
      } else {
        functionValue = c ^ (b | ~d);
        wordIndex = (7 * index) % 16;
        round = 3;
      }

      const shifted = add32(
        a,
        functionValue,
        words[offset + wordIndex],
        constants[index],
      );
      const nextA = d;
      d = c;
      c = b;
      b = add32(
        b,
        rotateLeft(shifted, shifts[round][index % 4]),
      );
      a = nextA;
    }

    a = add32(a, originalA);
    b = add32(b, originalB);
    c = add32(c, originalC);
    d = add32(d, originalD);
  }

  return [a, b, c, d].map(littleEndianHex).join("");
}

function md5Bytes(value) {
  const blockLength = (((value.length + 8) >>> 6) + 1) * 16;
  const words = new Int32Array(blockLength);

  for (let index = 0; index < value.length; index += 1) {
    words[index >>> 2] |= value[index] << ((index & 3) * 8);
  }

  words[value.length >>> 2] |= 0x80 << ((value.length & 3) * 8);
  const bitLength = value.length * 8;
  words[blockLength - 2] = bitLength;
  words[blockLength - 1] = Math.floor(bitLength / 4294967296);

  const shifts = [
    [7, 12, 17, 22],
    [5, 9, 14, 20],
    [4, 11, 16, 23],
    [6, 10, 15, 21],
  ];
  const constants = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];

  let a = 0x67452301 | 0;
  let b = 0xefcdab89 | 0;
  let c = 0x98badcfe | 0;
  let d = 0x10325476 | 0;

  for (let offset = 0; offset < blockLength; offset += 16) {
    const originalA = a;
    const originalB = b;
    const originalC = c;
    const originalD = d;

    for (let index = 0; index < 64; index += 1) {
      let functionValue;
      let wordIndex;
      let round;

      if (index < 16) {
        functionValue = (b & c) | (~b & d);
        wordIndex = index;
        round = 0;
      } else if (index < 32) {
        functionValue = (d & b) | (~d & c);
        wordIndex = (5 * index + 1) % 16;
        round = 1;
      } else if (index < 48) {
        functionValue = b ^ c ^ d;
        wordIndex = (3 * index + 5) % 16;
        round = 2;
      } else {
        functionValue = c ^ (b | ~d);
        wordIndex = (7 * index) % 16;
        round = 3;
      }

      const shifted = add32(
        a,
        functionValue,
        words[offset + wordIndex],
        constants[index],
      );
      const nextA = d;
      d = c;
      c = b;
      b = add32(
        b,
        rotateLeft(shifted, shifts[round][index % 4]),
      );
      a = nextA;
    }

    a = add32(a, originalA);
    b = add32(b, originalB);
    c = add32(c, originalC);
    d = add32(d, originalD);
  }

  return [a, b, c, d].map(littleEndianHex).join("");
}

export function createJavdbSignature(timestamp = Math.floor(Date.now() / 1000)) {
  const value = String(timestamp);
  return `${value}.${SIGNATURE_KEY}.${md5(value + SIGNATURE_SECRET)}`;
}

export function createJavdbXjdSignatureForTests(...args) {
  return javdbXjdSignature(...args);
}

export function javdbRequestForTests(path, env, fetchImpl, options = {}) {
  return javdbRequest(path, env, fetchImpl, options);
}

export function getMovieForTests(id, env, fetchImpl, token = "") {
  return getMovieCached(id, env, fetchImpl, token);
}

export function parseJavdbPublicSearchPageForTests(html, page = 1) {
  return parseJavdbPublicSearchPage(html, page);
}

export function parseJavdbPublicMovieDetailForTests(html, fallbackId = "") {
  return parseJavdbPublicMovieDetail(html, fallbackId);
}

function jsonResponse(value, status = 200, extraHeaders = {}) {
  // 客户端（Gson/Jackson 等）按对象解析响应体，空 body 会直接抛
  // “Expected start of the object '{', but had 'EOF'”。这里兜底保证
  // 成功响应永远是合法 JSON。
  return new Response(JSON.stringify(value === undefined ? {} : value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "expires": "0",
      "pragma": "no-cache",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

function errorResponse(status, message) {
  return jsonResponse({
    error: message,
    ErrorCode: status === 401 ? "Unauthorized" : "UnknownError",
    Message: message,
  }, status);
}

function apiOrigin(env) {
  return String(env.JAVDB_API_ORIGIN || DEFAULT_API_ORIGIN).replace(/\/$/, "");
}

const JAVDB_APP_KEY_ID = "zgderkluz0";
const JAVDB_APP_KEY = "e1184d85e8e82e466ecc6d6932462eeae0ef6856f15288222234d107b1f812b6";
const JAVDB_APP_VERSION = "1.9.44";
const JAVDB_APP_VERSION_NUMBER = "10944";
const JAVDB_APP_USER_AGENT = "Dart/3.14 (dart:io)";

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function javdbXjdSignature(
  id,
  secret,
  method,
  path,
  query,
  body,
  timestamp,
  nonce,
) {
  const encoder = new TextEncoder();
  const bodyDigest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  const message = [
    "JD2",
    method,
    path,
    query,
    bytesToHex(bodyDigest),
    String(timestamp),
    nonce,
    id,
  ].join("\n");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return bytesToHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function javdbRequestBody(body) {
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof FormData) {
    const form = new URLSearchParams();
    for (const [key, value] of body.entries()) {
      if (typeof value === "string") form.append(key, value);
    }
    return form.toString();
  }
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return "";
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(body);
  }
  return String(body);
}

function javdbApiError(payload, status) {
  const error = new Error(
    payload?.message || payload?.error || `JavDB API HTTP ${status}`,
  );
  error.action = String(payload?.action || "");
  error.status = Number(status) || 0;
  return error;
}

function validJavdbDeviceCredentials(value) {
  return Boolean(
    value &&
    typeof value.device_id === "string" && value.device_id &&
    typeof value.device_secret === "string" && value.device_secret,
  );
}

async function loadJavdbAuthState(env) {
  const origin = apiOrigin(env);
  const cached = JAVDB_AUTH_STATES.get(origin);
  if (cached) return cached;
  const inflight = JAVDB_AUTH_STATE_INFLIGHT.get(origin);
  if (inflight) return inflight;

  const pending = (async () => {
    let saved;
    const db = playbackDb(env);
    if (db) {
      try {
        saved = await durableDbRead(db, JAVDB_DEVICE_NAMESPACE, origin);
      } catch {
        saved = undefined;
      }
    }
    const state = {
      mode: validJavdbDeviceCredentials(saved) ? "xjd" : "legacy",
      credentials: validJavdbDeviceCredentials(saved) ? {
        device_id: saved.device_id,
        device_secret: saved.device_secret,
      } : null,
      deviceUuid: String(saved?.device_uuid || "") || crypto.randomUUID(),
    };
    JAVDB_AUTH_STATES.set(origin, state);
    return state;
  })().finally(() => {
    JAVDB_AUTH_STATE_INFLIGHT.delete(origin);
  });
  JAVDB_AUTH_STATE_INFLIGHT.set(origin, pending);
  return pending;
}

async function persistJavdbAuthState(env, state) {
  const db = playbackDb(env);
  if (!db || !validJavdbDeviceCredentials(state?.credentials)) return;
  try {
    await durableDbWrite(db, JAVDB_DEVICE_NAMESPACE, apiOrigin(env), {
      ...state.credentials,
      device_uuid: state.deviceUuid,
    });
  } catch {
    // Keep the in-isolate credentials usable if D1 is absent or temporarily unavailable.
  }
}

async function invalidateJavdbAuthState(env, state) {
  const origin = apiOrigin(env);
  state.mode = "legacy";
  state.credentials = null;
  JAVDB_AUTH_STATES.set(origin, state);
  const db = playbackDb(env);
  if (!db) return;
  try {
    await db
      .prepare("DELETE FROM playback_json WHERE namespace = ? AND key = ?")
      .bind(JAVDB_DEVICE_NAMESPACE, origin)
      .run();
  } catch {
    // The new registration overwrites D1 when it succeeds; a failed delete must not block it.
  }
}

async function registerJavdbAnonymousDevice(env, fetchImpl, state, deadline = 0) {
  const origin = apiOrigin(env);
  const inflight = JAVDB_DEVICE_REGISTRATIONS.get(origin);
  if (inflight) return inflight;

  const pending = (async () => {
    const url = new URL(`${origin}/v2/devices`);
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomHex(16);
    const signature = await javdbXjdSignature(
      JAVDB_APP_KEY_ID,
      JAVDB_APP_KEY,
      "POST",
      url.pathname,
      "",
      "",
      timestamp,
      nonce,
    );
    const response = await fetchWithRetry(
      fetchImpl,
      url.toString(),
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "accept-language": "en",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": JAVDB_APP_USER_AGENT,
          "x-jd-key": JAVDB_APP_KEY_ID,
          "x-jd-ts": String(timestamp),
          "x-jd-nonce": nonce,
          "x-jd-sign": signature,
        },
        body: "",
        redirect: "follow",
      },
      FETCH_TIMEOUT_MS,
      deadline,
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.success !== 1) {
      throw javdbApiError(payload, response.status);
    }
    const credentials = payload.data || payload;
    if (!validJavdbDeviceCredentials(credentials)) {
      throw new Error("JavDB anonymous device registration returned incomplete credentials");
    }
    state.mode = "xjd";
    state.credentials = {
      device_id: credentials.device_id,
      device_secret: credentials.device_secret,
    };
    JAVDB_AUTH_STATES.set(origin, state);
    await persistJavdbAuthState(env, state);
    return state;
  })().finally(() => {
    JAVDB_DEVICE_REGISTRATIONS.delete(origin);
  });
  JAVDB_DEVICE_REGISTRATIONS.set(origin, pending);
  return pending;
}

function javdbPublicRequestParams(deviceUuid) {
  return {
    app_channel: "official",
    app_version: JAVDB_APP_VERSION,
    app_version_number: JAVDB_APP_VERSION_NUMBER,
    platform: "android",
    system_version: "13",
    device_model: "Pixel 6",
    device_name: "Pixel",
    device_uuid: deviceUuid,
  };
}

async function javdbXjdHeaders(state, method, url, body, token = "") {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomHex(16);
  const query = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  const credentials = state.credentials;
  const signature = await javdbXjdSignature(
    credentials.device_id,
    credentials.device_secret,
    method,
    url.pathname,
    query,
    body,
    timestamp,
    nonce,
  );
  const headers = new Headers({
    accept: "application/json",
    "accept-language": "en",
    "user-agent": JAVDB_APP_USER_AGENT,
    "x-jd-device": credentials.device_id,
    "x-jd-ts": String(timestamp),
    "x-jd-nonce": nonce,
    "x-jd-sign": signature,
  });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return headers;
}

async function requestJavdbApi(url, method, body, headers, fetchImpl, deadline) {
  const response = await fetchWithRetry(
    fetchImpl,
    url.toString(),
    {
      method,
      headers,
      ...(method === "GET" || method === "HEAD" ? {} : { body }),
      redirect: "follow",
    },
    FETCH_TIMEOUT_MS,
    deadline,
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw javdbApiError(payload, response.status);
  if (payload.success !== undefined && payload.success !== 1) {
    throw javdbApiError(payload, response.status);
  }
  return payload.data === undefined ? payload : payload.data;
}

function isJavdbLegacySignatureError(error) {
  return error?.action === "UpgradeRequired" ||
    /請更新\s*App|请更新\s*App|更新 App 到最新版本/i.test(
      String(error instanceof Error ? error.message : error || ""),
    );
}

function isJavdbInvalidSignatureError(error) {
  return /invalid\s+signature/i.test(
    String(error instanceof Error ? error.message : error || ""),
  );
}

function upstreamOrigin(env) {
  return new URL(env.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).origin;
}

function resolverOrigin(env) {
  return String(env.JAVSTRM_ORIGIN || DEFAULT_RESOLVER_ORIGIN).replace(/\/$/, "");
}

function resolverResolvePath(env) {
  const configured = String(env.JAVSTRM_RESOLVE_PATH || "").trim();
  if (configured) {
    return configured.startsWith("/") ? configured : `/${configured}`;
  }
  const value = env.JAVSTRM_ORIGIN
    ? DEFAULT_RESOLVER_RESOLVE_PATH
    : PUBLIC_RESOLVER_RESOLVE_PATH;
  return value.startsWith("/") ? value : `/${value}`;
}

// 由本服务重写出的 HLS 子资源（分片 / 子清单 / 密钥 / init map）允许落在任意
// 公网域名上：
//   静态白名单对“上游 CDN 域名”完全跟不上节奏（见 MEDIA_SUFFIXES 的注释），
//   而清单里的分片域名是上游当场给的、播放时客户端只向我们请求，漏一个就是
//   整条线路 403（用户反馈的“GetAV 线路播放一直加载 / 卡顿”就是它）。
// 放宽的边界（避免变成内网探测 / 任意代理）：
//   - 只在请求带 hls=1 + kind（segment/key/map/manifest）+ depth>=1 时才生效，
//     也就是只放宽“本服务改写清单后产生的子资源请求”；
//   - 拒绝 IP 字面量、localhost、内网 / 保留后缀与单标签主机名；
//   - 直链源（sourceUrl / 客户端传入的 source）仍然只认静态白名单。
const PRIVATE_HOST_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
  ".in-addr.arpa",
  ".ip6.arpa",
  ".test",
  ".invalid",
  ".example",
];

function isPublicUnicastHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) return false;
  if (host === "localhost") return false;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  // IPv4 / IPv6 字面量一律拒绝：上游媒体 CDN 都是域名。
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(":") || host.includes("[") || host.includes("]")) return false;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) =>
    label.length > 0 && label.length <= 63 &&
    !label.startsWith("-") && !label.endsWith("-"));
}

function hlsChildHostAllowed(hostname) {
  return isPublicUnicastHostname(hostname);
}

function mediaHostAllowed(hostname, env, options = {}) {
  const host = String(hostname || "").toLowerCase();
  if (MEDIA_HOSTS.has(host) || MEDIA_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }

  if (
    String(env.EXTRA_MEDIA_HOSTS || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .includes(host)
  ) {
    return true;
  }

  return options.hlsChild === true && hlsChildHostAllowed(host);
}

function safeMediaUrl(value, env, options = {}) {
  try {
    const raw = String(value || "").trim();
    if (!raw || raw.startsWith("data:")) {
      return null;
    }

    // Resolver responses have used both absolute and root-relative URLs over
    // time. Relative media paths are safe because they are pinned to the
    // configured upstream origin before the host allowlist is checked.
    const url = new URL(raw, upstreamOrigin(env));
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }

    if (
      url.origin === upstreamOrigin(env) ||
      mediaHostAllowed(url.hostname, env, options)
    ) {
      return url;
    }
  } catch {
    return null;
  }

  return null;
}

function directMediaRedirectProfile(sourceUrl, sourceType = "") {
  try {
    const url = new URL(String(sourceUrl || ""));
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "fast-stream.jav.si") {
      return null;
    }
    const type = String(sourceType || "").toLowerCase();
    if (/mpegurl|m3u8/.test(type) || url.pathname.toLowerCase().endsWith(".m3u8")) {
      return null;
    }
    if (!/video\/mp4|application\/mp4/.test(type) &&
        !url.pathname.toLowerCase().endsWith(".mp4")) {
      return null;
    }
    return { url };
  } catch {
    return null;
  }
}

function isDirectMediaSourceUrl(sourceUrl, sourceType = "") {
  return Boolean(directMediaRedirectProfile(sourceUrl, sourceType));
}

function sourceUrlValue(value) {
  if (typeof value === "string") {
    return value;
  }
  if (!value || typeof value !== "object") {
    return "";
  }
  return value.sourceUrl || value.source_url || value.url || value.playUrl ||
    value.play_url || value.directUrl || value.direct_url || value.file ||
    value.src || "";
}

function sourceVariants(payload) {
  const data = payload?.data || payload;
  if (Array.isArray(data)) {
    return data;
  }
  const candidates = [
    data?.variants,
    data?.sources,
    data?.videos,
    data?.streams,
    data?.data?.variants,
    data?.data?.sources,
  ];
  const list = candidates.find((item) => Array.isArray(item) && item.length > 0) ||
    candidates.find(Array.isArray);
  if (list) {
    return list;
  }

  // Some resolver versions return one source object instead of an array.
  return sourceUrlValue(data) ? [data] : [];
}

// 一条解析线路算不算“已经拿到可用播放源”：
// 1) 绝对 URL 或上游根相对路径，走 safeMediaUrl 统一做协议与媒体主机白名单
//    校验，避免把相对地址误判为需要启动自建回退；
// 2) data: 内联 HLS 清单。上游（服务器tiful / 服务器GG）经常把整份 m3u8
//    内联成 data: URI 返回，这种线路本身可以直接播放，必须算作可用线路。
//    旧实现只认 http(s)，于是“上游三份线路全是内联 HLS”的片子（RCTD-740）
//    在这里被判成 0 条可用线路，详情页直接回落到占位源，客户端首屏就只剩
//    “自动线路”。
// 注意：这里只判断“是不是一份能解析出线路的清单”，真正的伪 HLS（分片是
// 图片/字体）仍由 validatedResolvedVideo 在收尾时按分片内容剔除。
function resolverPayloadItemIsPlayable(item, env) {
  const raw = sourceUrlValue(item);
  return Boolean(safeMediaUrl(raw, env)) || Boolean(decodeInlineHls(raw));
}

function resolverPayloadHasUsableSource(payload, env) {
  return sourceVariants(payload).some((item) =>
    resolverPayloadItemIsPlayable(item, env));
}

// 上游解析 JSON 的第一段经常是“伪 HLS”线路（fcjav / javgg 这类：清单里只有
// 一条图片分片，例如 https://lh3.googleusercontent.com/not-a-video.jpg）。
// 整条链收尾时会由 validatedResolvedVideo 逐条探测分片内容把它们剔除，但首屏
// 用的是流式中途快照，等不到那一步：照发的话客户端首屏会先拿到 4 条 1 秒的假
// 线路，真正的 GetAV 线路反而被淹没。这里做一次纯同步的判定——清单里的分片
// 路径“明确是图片 / 字体这类非视频资源”才判为假线路，无法确认的一律保留
// （fail-open），避免把无扩展名的真实分片误杀。
const INLINE_HLS_FAKE_SCAN_MAX_LINES = 24;

function hlsPlaylistLooksDefinitelyFake(playlist) {
  // 不能对整份清单做 split("\n")：内联清单可以到数 MB、上万行，split 会先把
  // 全部行物化成一个字符串数组（每个发布快照都做一次，一次解析链就有 4~5 次），
  // 是 CPU 和内存的双重尖峰。这里改成按换行符惰性扫描，只看前
  // INLINE_HLS_FAKE_SCAN_MAX_LINES 行。
  const text = String(playlist || "");
  let scanned = 0;
  let segments = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    let end = lineEnd;
    if (end > lineStart && text.charCodeAt(end - 1) === 13) end -= 1;
    const value = text.slice(lineStart, end).trim();
    lineStart = lineEnd + 1;
    if (!value || value.startsWith("#")) continue;
    scanned += 1;
    if (!hlsUriLooksLikeNonVideo(value, "https://inline.invalid/")) {
      return false;
    }
    segments += 1;
    if (scanned >= INLINE_HLS_FAKE_SCAN_MAX_LINES) break;
    if (lineEnd >= text.length) break;
  }
  return segments > 0;
}

// 首屏快照没有时间做分片探测，但“签名已经过期”是纯字符串可判定的确定性
// 死源证据（分片必然 403/410）。上游解析器偶尔会在清单里塞进早就过期的
// 签名线路（例如 fcjav 去码版的 kx=…），这类线路如果先进首屏、再被收尾
// 校验剔除，用户就会看到“第一次 8 条、之后 7 条”的源数倒退。这里在发布
// 中途快照前同步剔除，让首屏和缓存后的线路数一致。
// 判定保持 fail-open：扫描窗口内只要出现一条“没有过期参数”或“签名仍然
// 有效”的分片就不判死。
const INLINE_HLS_EXPIRY_SCAN_MAX_LINES = 8;

function hlsPlaylistLooksExpired(playlist, nowMs = Date.now()) {
  const text = String(playlist || "");
  if (!text) return false;
  let scanned = 0;
  let expired = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    let end = lineEnd;
    if (end > lineStart && text.charCodeAt(end - 1) === 13) end -= 1;
    const value = text.slice(lineStart, end).trim();
    lineStart = lineEnd + 1;
    if (!value || value.startsWith("#")) continue;
    scanned += 1;
    // 必须先检查签名，再判断资源类型。fcjav 的过期分片伪装成 .woff2；
    // 若先走“非视频资源”分支，会把确定过期的线路当成普通伪 HLS 放过去。
    const expiresMs = hlsUrlSignedExpiryMs(value);
    if (expiresMs !== null) {
      if (expiresMs >= nowMs) return false;
      expired += 1;
    } else if (!hlsUriLooksLikeNonVideo(value, "https://inline.invalid/")) {
      // 没有可识别的签名参数，无法确定性判死，fail-open 保留整条线路。
      return false;
    }
    if (scanned >= INLINE_HLS_EXPIRY_SCAN_MAX_LINES) break;
    if (lineEnd >= text.length) break;
  }
  return expired > 0;
}

function resolverVariantLooksDefinitelyFake(variant) {
  if (!variant || typeof variant !== "object") return false;
  if (variant.inlinePlaylist) {
    return hlsPlaylistLooksDefinitelyFake(variant.inlinePlaylist) ||
      hlsPlaylistLooksExpired(variant.inlinePlaylist);
  }
  const sourceUrl = String(variant.sourceUrl || "").trim();
  return Boolean(sourceUrl) &&
    (
      hlsUriLooksLikeNonVideo(sourceUrl, "https://inline.invalid/") ||
      hlsSignedUrlExpired(sourceUrl)
    );
}

function withoutDefinitelyFakeVariants(video) {
  const variants = playbackVariants(video);
  if (!variants.length) return video;
  if (!variants.some(resolverVariantLooksDefinitelyFake)) return video;
  return normalizedResolvedVideo(
    variants.filter((variant) => !resolverVariantLooksDefinitelyFake(variant)),
  );
}

function resolverPayloadUsableSourceCount(payload, env) {
  const seen = new Set();
  for (const item of sourceVariants(payload)) {
    const sourceUrl = safeMediaUrl(sourceUrlValue(item), env);
    if (sourceUrl) {
      seen.add(sourceUrl.toString());
      continue;
    }
    if (decodeInlineHls(sourceUrlValue(item))) {
      // 内联清单可能有好几 MB，用长度 + 首尾片段的 md5 作为身份，
      // 避免为去重把整份清单塞进 Set（CPU / 内存都吃不消）。
      seen.add(canonicalResolverSource(item));
    }
  }
  return seen.size;
}

function canonicalResolverSource(item) {
  const raw = String(sourceUrlValue(item) || "").trim();
  if (!raw) return "";
  if (raw.startsWith("data:")) {
    // 内联清单可能有数 MB，不能为了去重对整个字符串做 md5（会同步吃满
    // Worker CPU）。但仅取首尾会把“只有中间清晰度行不同”的多条真实线路
    // 合并成一条；这里按固定比例采样常量个窗口，开销仍是 O(1)。
    const length = raw.length;
    const probes = [raw.slice(0, 96), raw.slice(-96)];
    for (let ratio = 1; ratio <= 7; ratio += 1) {
      const center = Math.floor((length * ratio) / 8);
      probes.push(raw.slice(Math.max(0, center - 48), center + 48));
    }
    return `data:${length}:${md5(`${length}|${probes.join("\u0000")}`)}`;
  }
  try {
    const url = new URL(raw);
    url.hash = "";
    const search = [...url.searchParams.entries()].sort(([left], [right]) =>
      left.localeCompare(right));
    url.search = "";
    for (const [name, value] of search) {
      url.searchParams.append(name, value);
    }
    return url.toString();
  } catch {
    return raw;
  }
}

function resolverVariantKey(item) {
  const source = canonicalResolverSource(item);
  const variant = String(item?.variant || item?.name || item?.id || "")
    .trim()
    .toLowerCase();
  const label = String(item?.label || item?.displayName || "").trim().toLowerCase();
  if (source) {
    // 同一线路名可能由多个来源返回，不能只按 original/reducing 等名称去重；
    // URL 相同且名称也相同才算重复，保留不同 CDN 的真实备用线路。
    return `source:${source}|variant:${variant}|label:${label}`;
  }
  if (variant) {
    return `variant:${variant}`;
  }
  return label ? `label:${label}` : "";
}

function mergeResolverVariants(payloads) {
  const variants = [];
  const seen = new Set();
  payloads.forEach((payload, payloadIndex) => {
    sourceVariants(payload).forEach((item, itemIndex) => {
      const key = resolverVariantKey(item) ||
        `payload:${payloadIndex}:item:${itemIndex}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      variants.push(item);
    });
  });
  return variants;
}

// 解析器偶发把图片 CDN URL 伪装成 HLS 分片（伪 HLS）。这类线路能返回 200
// 的清单，但客户端加载分片后无法解码，表现就是“一直加载中”。
// 只按明确的图片 / 字体资源路径过滤，不能按整个 CDN 域名封禁：同一 CDN
// 也可能承载无扩展名的真实媒体分片。
const INLINE_HLS_SEGMENT_PATTERN = /\.(?:ts|m4s|mp4|aac|m4a)(?:[?#]|$)/i;
const GOOGLE_DRIVE_MEDIA_PATH_PATTERN = /^\/d\/[^/?#]+=d(?:[?#]|$)/i;
const HLS_EMBEDDED_TS_IMAGE_PATTERN = /\.image(?:[?#]|$)/i;
const HLS_EXTINF_PATTERN = /^#EXTINF:/i;
const INLINE_HLS_RESOURCE_PATTERN =
  /[/_.-](?:thumb|cover|css|js)(?:[?#]|$)|[?&](?:contentType|response-content-type)=image\//i;
const HLS_FONT_RESOURCE_PATTERN = /\.(?:woff2?|ttf|otf)(?:[?#]|$)/i;
const HLS_IMAGE_RESOURCE_PATTERN = /\.(?:avif|bmp|gif|jpe?g|png|webp)(?:[?#]|$)/i;
const HLS_AES_KEY_LENGTH = 16;
const HLS_AES_BLOCK_LENGTH = 16;
// 服务器GG / fcjav / javgg 的分片是「固定 70 字节 PNG 外壳 + 纯 TS」的伪 HLS：
// 上游 CDN 把 .image / .woff2 / 无扩展名短链当图片、字体托管，真实内容却是整段
// MPEG-TS，0x47 同步字节固定在 offset 70（样本跨多条线路、index 0~1948 逐个
// 字节一致）。播放器整段直连只会拿到带外壳的 image/png（或 font/woff2），
// 表现为黑屏 / 一直加载 / 花屏，所以这些分片一律回 Worker 代理：代理剥掉外壳、
// 改回 video/mp2t 再吐给播放器。
//
// 2026-10 实测过「清单里写 EXT-X-BYTERANGE，让播放器直接向 CDN 取 bytes=70-16MiB」
// 的零流量方案：CDN 确实会返回 206 + 纯 TS（Content-Range 被 clamp 到真实长度），
// 但真实播放器/ffmpeg 拉这种 4MB+ 的 Range 会长时间不吐字节（8 分钟 0 进度），
// 用户看到的就是黑屏 / 一直加载。可播性优先，这里不再走直连。
//
// 清单改写阶段拿不到响应体，只能用 URI 形状判断；只要分片地址不是「一眼就是普通
// 媒体文件」（.ts/.m4s/.mp4…）就交给代理，未知 CDN 的签名短链也不会漏掉。
const HLS_DIRECT_SEGMENT_PATH_PATTERN =
  /\.(?:ts|m2ts|m4s|mp4|m4v|aac|m4a|mp3|ac3|ec3|webvtt|vtt|key)(?:[?#]|$)/i;

function hlsPathLooksLikeMediaSegment(pathname) {
  return INLINE_HLS_SEGMENT_PATTERN.test(pathname) ||
    GOOGLE_DRIVE_MEDIA_PATH_PATTERN.test(pathname) ||
    HLS_FONT_RESOURCE_PATTERN.test(pathname) ||
    HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname);
}

function hlsPathLooksLikeNonVideo(pathname, search = "") {
  return HLS_IMAGE_RESOURCE_PATTERN.test(pathname) ||
    INLINE_HLS_RESOURCE_PATTERN.test(`${pathname}${search}`);
}

function absoluteHlsUri(value, baseUrl) {
  try {
    return new URL(String(value || "").trim(), baseUrl).toString();
  } catch {
    return "";
  }
}

function hlsUriLooksLikeNonVideo(value, baseUrl) {
  const uri = absoluteHlsUri(value, baseUrl);
  if (!uri) return true;
  try {
    const url = new URL(uri);
    return hlsPathLooksLikeNonVideo(url.pathname, url.search);
  } catch {
    return true;
  }
}

function hlsUriLooksLikeMediaSegment(value, baseUrl) {
  const uri = absoluteHlsUri(value, baseUrl);
  if (!uri) return false;
  try {
    const url = new URL(uri);
    return hlsPathLooksLikeMediaSegment(url.pathname);
  } catch {
    return false;
  }
}

// 上游媒体 CDN 用“带签名的短时效 URL”分发分片（tiktokcdn 的 x-expires、
// worldstatic 的 e、summitdigitalhub 的 kx 等）。签名一旦过期，分片一定返回
// 403/410，客户端表现就是“花屏 / 跳段 / 一直加载中”。这类源常常还在缓存里
// （解析结果缓存 30 分钟、D1 长期层更久），所以必须主动识别，否则会一直把
// 死源挂给播放器。
// 判断只看“明确的过期参数名 + 10~13 位纯数字时间戳 + 已过期”三条同时成立，
// 避免把普通查询串误判成过期。这是确定性证据，不受“清单被截断就没看全”的
// fail-open 影响。
const HLS_EXPIRY_QUERY_NAMES = [
  "x-expires",
  "x_expires",
  "expires",
  "expire",
  "exp",
  "e",
  "kx",
];

// 取出 URL 上的签名过期时间（毫秒）；没有可识别的过期参数时返回 null。
// hlsSignedUrlExpired 与首屏“同步过期判定”共用这一份解析，保证两处判断一致。
function hlsUrlSignedExpiryMs(value) {
  const uri = String(value || "");
  if (!uri) return null;
  let url;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  for (const name of HLS_EXPIRY_QUERY_NAMES) {
    const raw = url.searchParams.get(name);
    if (!raw || !/^\d{9,13}$/.test(raw)) continue;
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) continue;
    // 13 位按毫秒、其余按秒；任何“过去时间”都算过期。
    return numeric > 1e12 ? numeric : numeric * 1000;
  }
  return null;
}

function hlsSignedUrlExpired(value, nowMs = Date.now()) {
  const expiresMs = hlsUrlSignedExpiryMs(value);
  return expiresMs !== null && expiresMs < nowMs;
}

function bytesLookLikeFont(bytes) {
  const signatures = [
    [0x77, 0x4f, 0x46, 0x32], // wOF2
    [0x77, 0x4f, 0x46, 0x46], // wOFF
    [0x4f, 0x54, 0x54, 0x4f], // OTTO
    [0x74, 0x72, 0x75, 0x65], // true
    [0x74, 0x74, 0x63, 0x66], // ttcf
    [0x00, 0x01, 0x00, 0x00],
  ];
  return signatures.some((signature) => bytesStartWith(bytes, signature));
}

function embeddedMpegTsOffset(bytes) {
  if (!bytes?.length) return -1;
  const scanEnd = Math.min(bytes.length - 1, REMOTE_MEDIA_PROBE_BYTES - 1);
  for (let offset = 0; offset <= scanEnd; offset += 1) {
    if (bytes[offset] !== 0x47) continue;
    if (offset > 0) {
      // A PNG/JPEG prefix can contain arbitrary bytes. Require a full TS
      // packet train before accepting a non-zero offset.
      if (
        offset + 376 >= bytes.length ||
        bytes[offset + 188] !== 0x47 ||
        bytes[offset + 376] !== 0x47
      ) {
        continue;
      }
    } else {
      if (
        offset + 188 < bytes.length &&
        bytes[offset + 188] !== 0x47
      ) {
        continue;
      }
      if (
        offset + 376 < bytes.length &&
        bytes[offset + 376] !== 0x47
      ) {
        continue;
      }
    }
    return offset;
  }
  return -1;
}

function bytesLookLikeMpegTs(bytes) {
  return embeddedMpegTsOffset(bytes) >= 0;
}

// MPEG-TS 在 HLS 里是定长包序列：188 字节（标准），少见 192/204（BDAV/FEC）。
// 因此一段完整分片的字节数一定能被包长整除。上游（尤其是不给 Content-Length
// 的 chunked 响应）中途断流时，客户端会拿到“看起来正常、其实少了一截”的分片，
// 解码出来就是花屏 + 跳段，而且位置每次都不一样。这里用包对齐做完整性判定：
// 长度对不齐 = 上游截断，宁可让播放器重试这一段，也不把半段数据当完整片喂进去。
const MPEG_TS_PACKET_SIZES = [188, 192, 204];

function mpegTsLengthAligned(length) {
  const size = Math.max(0, Math.floor(Number(length) || 0));
  if (size <= 0) return true;
  return MPEG_TS_PACKET_SIZES.some((packet) => size % packet === 0);
}

// 太短的负载不做判定：单元测试/占位响应可能只有几字节，真人分片不可能短于
// 几个 TS 包。设个下限避免把非媒体小响应误判成“截断”。
const MPEG_TS_MIN_JUDGE_BYTES = MPEG_TS_PACKET_SIZES[0] * 4;

function mpegTsLengthTruncated(length) {
  const size = Math.max(0, Math.floor(Number(length) || 0));
  if (size < MPEG_TS_MIN_JUDGE_BYTES) return false;
  return !mpegTsLengthAligned(size);
}

function mpegTsStreamTruncated(bytes) {
  if (!bytes || bytes.byteLength < MPEG_TS_MIN_JUDGE_BYTES) return false;
  if (bytes[0] !== 0x47) return false;
  return mpegTsLengthTruncated(bytes.byteLength);
}

function responseLooksLikeTextDocument(bytes) {
  const prefix = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 64))
    .trimStart()
    .toLowerCase();
  return prefix.startsWith("<!doctype") || prefix.startsWith("<html") ||
    prefix.startsWith("{") || prefix.startsWith("[");
}

function mediaContentTypeLooksLikeErrorDocument(contentType) {
  const normalized = String(contentType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return normalized === "text/html" ||
    normalized === "application/xhtml+xml" ||
    normalized === "application/json" ||
    normalized.endsWith("+json");
}

function mediaResponseBodyIsEncoded(headers) {
  const encoding = String(headers?.get?.("content-encoding") || "")
    .trim()
    .toLowerCase();
  return Boolean(encoding && encoding !== "identity");
}

function mediaPayloadLooksLikeErrorDocument(bytes, contentType = "") {
  if (!bytes?.length) return false;
  if (mediaContentTypeLooksLikeErrorDocument(contentType)) return true;

  const prefix = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 2048))
    .trimStart()
    .toLowerCase();
  if (!prefix) return false;
  if (prefix.startsWith("<!doctype") || prefix.startsWith("<html")) {
    return true;
  }
  if (
    /(?:error\s*(?:code)?\s*[:#-]?\s*1022\b|\b1022\b.{0,80}(?:cloudflare|error)|cloudflare.{0,80}\b1022\b)/i
      .test(prefix)
  ) {
    return true;
  }
  return /(?:access denied|forbidden|too many requests|rate limit(?:ed)?)/i
    .test(prefix);
}

function mediaUpstreamInvalidResponse() {
  return new Response("Upstream returned an invalid media response; retry", {
    status: 502,
    statusText: "Bad Gateway",
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": "1",
    },
  });
}

function parseHlsAttributeList(value) {
  const source = String(value || "");
  const attributes = {};
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /[\s,]/.test(source[index])) index += 1;
    const nameStart = index;
    while (index < source.length && source[index] !== "=" && source[index] !== ",") {
      index += 1;
    }
    const name = source.slice(nameStart, index).trim().toUpperCase();
    if (!name || source[index] !== "=") {
      while (index < source.length && source[index] !== ",") index += 1;
      if (source[index] === ",") index += 1;
      continue;
    }
    index += 1;
    while (index < source.length && /\s/.test(source[index])) index += 1;
    let attributeValue = "";
    const quote = source[index];
    if (quote === '"' || quote === "'") {
      index += 1;
      const valueStart = index;
      while (index < source.length && source[index] !== quote) index += 1;
      attributeValue = source.slice(valueStart, index);
      if (source[index] === quote) index += 1;
    } else {
      const valueStart = index;
      while (index < source.length && source[index] !== ",") index += 1;
      attributeValue = source.slice(valueStart, index).trim();
    }
    attributes[name] = attributeValue;
    if (source[index] === ",") index += 1;
  }
  return attributes;
}

function hlsMediaSequence(playlist) {
  const match = /^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/mi.exec(String(playlist || ""));
  const value = Number(match?.[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function hlsSequenceIv(sequence) {
  const iv = new Uint8Array(HLS_AES_BLOCK_LENGTH);
  let value = BigInt(Math.max(0, Math.floor(Number(sequence) || 0)));
  for (let index = iv.length - 1; index >= 0; index -= 1) {
    iv[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return iv;
}

function hlsIvFromHex(value) {
  const normalized = String(value || "").trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{32}$/i.test(normalized)) return null;
  return Uint8Array.from(
    normalized.match(/.{2}/g),
    (byte) => Number.parseInt(byte, 16),
  );
}

async function decryptHlsAes128FirstBlock(
  encryptedBlock,
  keyContext,
  sequence,
) {
  // WebCrypto AES-CBC always removes PKCS#7 padding. A lone 16-byte block can
  // therefore fail even when it decrypts correctly. Build one synthetic final
  // block containing valid padding so WebCrypto returns only the real first
  // block, without trusting that block's last byte as padding.
  const key = await crypto.subtle.importKey(
    "raw",
    keyContext.keyBytes,
    { name: "AES-CBC" },
    false,
    ["decrypt", "encrypt"],
  );
  const iv = keyContext.explicitIv || hlsSequenceIv(sequence);
  const paddingBlock = new Uint8Array(HLS_AES_BLOCK_LENGTH).fill(
    HLS_AES_BLOCK_LENGTH,
  );
  const syntheticTail = new Uint8Array(await crypto.subtle.encrypt(
    {
      name: "AES-CBC",
      iv: encryptedBlock,
    },
    key,
    paddingBlock,
  )).subarray(0, HLS_AES_BLOCK_LENGTH);
  const encrypted = new Uint8Array(HLS_AES_BLOCK_LENGTH * 2);
  encrypted.set(encryptedBlock, 0);
  encrypted.set(syntheticTail, HLS_AES_BLOCK_LENGTH);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    {
      name: "AES-CBC",
      iv,
    },
    key,
    encrypted,
  ));
  return plaintext.length === HLS_AES_BLOCK_LENGTH ? plaintext : null;
}

function remoteHlsValidationExpiredError() {
  const error = new Error("Remote HLS validation budget exhausted");
  error.code = "REMOTE_HLS_VALIDATION_EXPIRED";
  return error;
}

function isRemoteHlsValidationExpired(error) {
  return error?.code === "REMOTE_HLS_VALIDATION_EXPIRED";
}

function remoteHlsValidationBudget(deadline) {
  return {
    deadline: Math.max(0, Number(deadline) || 0),
    remaining: REMOTE_HLS_PROBE_BUDGET,
  };
}

async function fetchRemoteHlsResponse(url, fetchImpl, options = {}) {
  const getavMedia = mediaProxyGetavMediaProfile(url);
  const headers = new Headers({
    accept: options.accept ||
      "application/vnd.apple.mpegurl,application/x-mpegurl,video/*,*/*;q=0.8",
    "user-agent": getavMedia?.userAgent || "Mozilla/5.0",
  });
  if (getavMedia?.origin) {
    headers.set("origin", getavMedia.origin);
  }
  headers.set(
    "referer",
    getavMedia?.referer || "https://www.javdb.com/",
  );
  if (options.range) {
    headers.set("range", `bytes=0-${REMOTE_MEDIA_PROBE_BYTES - 1}`);
  }
  const timeoutMs = remainingRequestMs(
    options.budget?.deadline,
    REMOTE_HLS_PROBE_TIMEOUT_MS,
  );
  if (timeoutMs <= 0) {
    throw remoteHlsValidationExpiredError();
  }
  return fetchWithTimeout(
    fetchImpl,
    url,
    { headers, redirect: "follow" },
    timeoutMs,
  );
}

async function fetchRemoteHlsAesKey(url, fetchImpl, budget) {
  if (!budget || budget.remaining <= 0) {
    throw remoteHlsValidationExpiredError();
  }
  budget.remaining -= 1;
  try {
    const response = await fetchRemoteHlsResponse(url, fetchImpl, {
      accept: "application/octet-stream,*/*;q=0.8",
      budget,
    });
    if (!response?.ok) {
      return {
        keyBytes: null,
        definitiveFailure: REMOTE_MEDIA_DEFINITIVE_FAILURE_STATUSES.has(
          response?.status,
        ),
      };
    }
    const keyBytes = new Uint8Array(await response.arrayBuffer());
    return {
      keyBytes: keyBytes.length === HLS_AES_KEY_LENGTH ? keyBytes : null,
      // An upstream 200 response whose AES key is not exactly 16 bytes is a
      // deterministic format failure, not a temporary network failure.
      definitiveFailure: keyBytes.length !== HLS_AES_KEY_LENGTH,
    };
  } catch (error) {
    if (isRemoteHlsValidationExpired(error)) throw error;
    return { keyBytes: null, definitiveFailure: false };
  }
}

async function hlsKeyContextFromTag(
  line,
  baseUrl,
  fetchImpl,
  budget,
) {
  const attributes = parseHlsAttributeList(
    String(line || "").replace(/^#EXT-X-KEY:/i, ""),
  );
  const method = String(attributes.METHOD || "").trim().toUpperCase();
  if (method === "NONE") {
    return { key: null };
  }
  if (method !== "AES-128" || !attributes.URI) {
    return { invalid: true };
  }
  const keyUrl = absoluteHlsUri(attributes.URI, baseUrl);
  if (!keyUrl) {
    return { invalid: true };
  }
  let explicitIv = null;
  if (attributes.IV) {
    explicitIv = hlsIvFromHex(attributes.IV);
    if (!explicitIv) {
      return { invalid: true };
    }
  }
  const keyResult = await fetchRemoteHlsAesKey(keyUrl, fetchImpl, budget);
  if (!keyResult.keyBytes) {
    return {
      invalid: true,
      definitiveFailure: keyResult.definitiveFailure,
    };
  }
  return {
    key: {
      method: "AES-128",
      keyBytes: keyResult.keyBytes,
      explicitIv,
    },
  };
}

async function hlsPlaylistMediaEntries(
  playlist,
  baseUrl,
  fetchImpl,
  budget,
  inheritedKey = null,
) {
  const text = String(playlist || "");
  const entries = [];
  let activeKey = inheritedKey;
  let sequence = hlsMediaSequence(text);
  const scanEnd = Math.min(text.length, HLS_PLAYLIST_SCAN_MAX_CHARS);
  let lineStart = 0;
  let linesScanned = 0;
  let truncated = scanEnd < text.length;
  while (
    lineStart < scanEnd &&
    linesScanned < HLS_PLAYLIST_SCAN_MAX_LINES
  ) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 || newline > scanEnd ? scanEnd : newline;
    const line = text.slice(lineStart, lineEnd).trim();
    lineStart = newline === -1 || newline >= scanEnd ? scanEnd : newline + 1;
    linesScanned += 1;
    if (!line) {
      continue;
    }
    if (/^#EXT-X-KEY:/i.test(line)) {
      const resolved = await hlsKeyContextFromTag(
        line,
        baseUrl,
        fetchImpl,
        budget,
      );
      if (resolved.invalid) {
        return {
          entries: null,
          truncated,
          definitiveFailure: resolved.definitiveFailure === true,
        };
      }
      activeKey = resolved.key;
      continue;
    }
    if (line.startsWith("#")) {
      continue;
    }
    const uri = absoluteHlsUri(line, baseUrl);
    if (!uri) {
      return { entries: null, truncated };
    }
    entries.push({
      uri,
      key: activeKey,
      sequence,
    });
    sequence += 1;
  }
  // 扫描被行数/字符数上限截断时，剩余内容没有看过，标记 truncated 交由
  // 调用方降级为“未验证”，避免把有效线路误判为坏源。
  if (lineStart < text.length) {
    truncated = true;
  }
  return { entries, truncated };
}

async function probeRemoteHlsSegment(
  url,
  fetchImpl,
  budget,
  keyContext = null,
  sequence = 0,
) {
  if (budget.remaining <= 0) return REMOTE_MEDIA_VERDICT_UNKNOWN;
  budget.remaining -= 1;
  try {
    const response = await fetchRemoteHlsResponse(url, fetchImpl, {
      range: true,
      budget,
    });
    if (!response?.ok) {
      return REMOTE_MEDIA_DEFINITIVE_FAILURE_STATUSES.has(response?.status)
        ? REMOTE_MEDIA_VERDICT_DEAD
        : REMOTE_MEDIA_VERDICT_UNKNOWN;
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
      .subarray(0, REMOTE_MEDIA_PROBE_BYTES);
    if (!bytes.length) return REMOTE_MEDIA_VERDICT_UNKNOWN;
    if (keyContext?.method === "AES-128") {
      const encryptedBlock = bytes.subarray(0, HLS_AES_BLOCK_LENGTH);
      if (encryptedBlock.length !== HLS_AES_BLOCK_LENGTH) {
        return REMOTE_MEDIA_VERDICT_UNKNOWN;
      }
      try {
        const plaintext = await decryptHlsAes128FirstBlock(
          encryptedBlock,
          keyContext,
          sequence,
        );
        return plaintext?.length > 0 && plaintext[0] === 0x47
          ? REMOTE_MEDIA_VERDICT_PLAYABLE
          : REMOTE_MEDIA_VERDICT_DEAD;
      } catch {
        return REMOTE_MEDIA_VERDICT_UNKNOWN;
      }
    }
    if (bytesLookLikeMpegTs(bytes)) return REMOTE_MEDIA_VERDICT_PLAYABLE;
    if (bytesLookLikeFont(bytes) || sniffImageContentType(bytes)) {
      return REMOTE_MEDIA_VERDICT_DEAD;
    }
    if (responseLooksLikeTextDocument(bytes)) return REMOTE_MEDIA_VERDICT_DEAD;
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  } catch {
    // A transient network failure is not evidence that an otherwise valid
    // source is fake. Keep it and let the player decide.
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
}

async function validateHlsPlaylistSource(
  playlist,
  baseUrl,
  fetchImpl,
  budget,
  depth = 0,
  inheritedKey = null,
) {
  if (!String(playlist || "").trimStart().startsWith("#EXTM3U")) {
    return REMOTE_MEDIA_VERDICT_DEAD;
  }
  const { entries, truncated, definitiveFailure } = await hlsPlaylistMediaEntries(
    playlist,
    baseUrl,
    fetchImpl,
    budget,
    inheritedKey,
  );
  if (!entries) {
    return definitiveFailure
      ? REMOTE_MEDIA_VERDICT_DEAD
      : REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  // 清单被扫描上限截断且前段没有任何可探测条目时，无法证明它是坏源，
  // 按未验证保留（fail-open）。
  if (!entries.length) return REMOTE_MEDIA_VERDICT_UNKNOWN;

  let attemptedSegment = false;
  let sawUnknownSegment = false;
  const childEntries = [];
  for (const entry of entries) {
    if (hlsUriLooksLikeNonVideo(entry.uri, baseUrl)) {
      continue;
    }
    if (hlsUriLooksLikeMediaSegment(entry.uri, baseUrl)) {
      attemptedSegment = true;
      // 签名已过期 = 死源：分片必然 403/410，即使清单本身能被截断式扫描
      // 看到也不能按 fail-open 保留，否则播放器点到这条源就花屏/跳段。
      if (hlsSignedUrlExpired(entry.uri)) {
        return REMOTE_MEDIA_VERDICT_DEAD;
      }
      const verdict = await probeRemoteHlsSegment(
        entry.uri,
        fetchImpl,
        budget,
        entry.key,
        entry.sequence,
      );
      if (verdict === REMOTE_MEDIA_VERDICT_PLAYABLE) {
        return REMOTE_MEDIA_VERDICT_PLAYABLE;
      }
      if (verdict === REMOTE_MEDIA_VERDICT_UNKNOWN) sawUnknownSegment = true;
      continue;
    }
    childEntries.push(entry);
  }

  // 截断的清单里，前缀分片探测失败不足以否定整条线路，按未验证保留。
  if (attemptedSegment) {
    return truncated || sawUnknownSegment
      ? REMOTE_MEDIA_VERDICT_UNKNOWN
      : REMOTE_MEDIA_VERDICT_DEAD;
  }
  if (budget.remaining <= 0 || depth >= REMOTE_HLS_PROBE_DEPTH) {
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  let sawUnknownChild = false;
  for (const entry of childEntries.slice(0, 2)) {
    const verdict = await validateRemoteHlsPlaylist(
      entry.uri,
      fetchImpl,
      budget,
      depth + 1,
      entry.key,
    );
    if (verdict === REMOTE_MEDIA_VERDICT_PLAYABLE) {
      return REMOTE_MEDIA_VERDICT_PLAYABLE;
    }
    if (verdict === REMOTE_MEDIA_VERDICT_UNKNOWN) sawUnknownChild = true;
  }
  // 子清单都探测失败时，若清单本身已被截断，剩余子清单可能仍可播放，
  // 同样降级为未验证保留，而不是直接剔除线路。
  return truncated || sawUnknownChild
    ? REMOTE_MEDIA_VERDICT_UNKNOWN
    : REMOTE_MEDIA_VERDICT_DEAD;
}

async function validateRemoteHlsPlaylist(
  url,
  fetchImpl,
  budget,
  depth = 0,
  inheritedKey = null,
) {
  if (budget.remaining <= 0) return REMOTE_MEDIA_VERDICT_UNKNOWN;
  budget.remaining -= 1;

  let response;
  try {
    response = await fetchRemoteHlsResponse(url, fetchImpl, { budget });
  } catch {
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  if (!response?.ok) {
    return REMOTE_MEDIA_DEFINITIVE_FAILURE_STATUSES.has(response?.status)
      ? REMOTE_MEDIA_VERDICT_DEAD
      : REMOTE_MEDIA_VERDICT_UNKNOWN;
  }

  let playlist;
  try {
    playlist = await response.text();
  } catch {
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  return validateHlsPlaylistSource(
    playlist,
    url,
    fetchImpl,
    budget,
    depth,
    inheritedKey,
  );
}

function remoteHlsVariant(variant) {
  if (!variant) return false;
  if (variant.inlinePlaylist) return true;
  if (!variant.sourceUrl) return false;
  return /mpegurl|m3u8/i.test(`${variant.sourceType || ""} ${variant.sourceUrl || ""}`);
}

async function httpMediaVariantLooksPlayable(variant, fetchImpl, budget) {
  if (!variant?.sourceUrl) return REMOTE_MEDIA_VERDICT_UNKNOWN;
  let response;
  try {
    response = await fetchRemoteHlsResponse(
      variant.sourceUrl,
      fetchImpl,
      {
        accept:
          "video/*,application/vnd.apple.mpegurl,application/x-mpegurl," +
          "application/octet-stream;q=0.9,*/*;q=0.5",
        range: true,
        budget,
      },
    );
  } catch {
    // A transient DNS / TLS / timeout failure is not enough evidence to drop
    // a source that the resolver advertised.
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  if (!response) return REMOTE_MEDIA_VERDICT_UNKNOWN;
  if (!response.ok) {
    return REMOTE_MEDIA_DEFINITIVE_FAILURE_STATUSES.has(response.status)
      ? REMOTE_MEDIA_VERDICT_DEAD
      : REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  const mediaFailure = String(
    response.headers.get("x-media-failure") || "",
  ).toLowerCase();
  if (
    mediaFailure.includes("metadata_invalid_reference") ||
    mediaFailure.includes("invalid_reference")
  ) {
    return REMOTE_MEDIA_VERDICT_DEAD;
  }

  const contentType = String(response.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (
    contentType === "text/html" ||
    contentType === "application/xhtml+xml" ||
    contentType === "application/json" ||
    contentType.endsWith("+json")
  ) {
    return REMOTE_MEDIA_VERDICT_DEAD;
  }

  let bytes;
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
      .subarray(0, REMOTE_MEDIA_PROBE_BYTES);
  } catch {
    return REMOTE_MEDIA_VERDICT_UNKNOWN;
  }
  if (!bytes.length) return REMOTE_MEDIA_VERDICT_UNKNOWN;
  // GG 的媒体 CDN 会把 MPEG-TS 藏在 PNG 文件头后面，并且返回 image/png。
  // 必须先检查 TS 包，再按普通图片/字体内容做拒绝。
  if (bytesLookLikeMpegTs(bytes)) return REMOTE_MEDIA_VERDICT_PLAYABLE;
  if (contentType.startsWith("image/")) return REMOTE_MEDIA_VERDICT_DEAD;
  if (sniffImageContentType(bytes) || bytesLookLikeFont(bytes)) {
    return REMOTE_MEDIA_VERDICT_DEAD;
  }
  if (responseLooksLikeTextDocument(bytes)) return REMOTE_MEDIA_VERDICT_DEAD;
  return REMOTE_MEDIA_VERDICT_UNKNOWN;
}

// 上游有时会把同一条视频流包装成多条“URL 不同”的线路（例如 GG / fcjav
// 的伪 HLS 每个分片 URL 都不一样，但字节内容相同）。这类线路发给客户端后，
// 播放器可能在两条“不同线路”之间切换，表现为花屏 / 跳段，而且每次重播出错
// 位置不同。探测时顺手算首个分片的短内容指纹，收尾后按指纹去掉同流线路。
// 指纹只用于同内容去重，缺失或冲突时按 fail-open 保留原线路。
async function attachHlsStreamIdentity(variant, fetchImpl, budget) {
  if (!remoteHlsVariant(variant)) return variant;
  try {
    let playlist = variant.inlinePlaylist || null;
    let baseUrl = variant.inlinePlaylist ? "https://inline.invalid/" : variant.sourceUrl;
    let segment = null;
    // 清单可能是 master（只列子清单）。为了不把 master 和它的媒体清单当成
    // 不同身份，最多往下取两层子清单再找首个视频分片。
    for (let depth = 0; depth < 3 && !segment; depth += 1) {
      if (playlist === null) {
        const response = await fetchRemoteHlsResponse(baseUrl, fetchImpl, { budget });
        if (!response?.ok) return variant;
        playlist = await response.text();
      }
      const entries = await hlsPlaylistMediaEntries(
        playlist,
        baseUrl,
        fetchImpl,
        budget,
      );
      if (!entries.entries) return variant;
      segment = entries.entries.find((entry) =>
        hlsUriLooksLikeMediaSegment(entry.uri, baseUrl));
      if (segment) break;
      const child = entries.entries.find((entry) => /\.m3u8(?:\?|$)/i.test(entry.uri));
      if (!child) return variant;
      playlist = null;
      baseUrl = child.uri;
    }
    if (!segment) return variant;
    const response = await fetchRemoteHlsResponse(segment.uri, fetchImpl, {
      range: true,
      budget,
    });
    if (!response?.ok) return variant;
    const bytes = new Uint8Array(await response.arrayBuffer())
      .subarray(0, REMOTE_MEDIA_PROBE_BYTES);
    if (!bytes.length) return variant;
    return { ...variant, streamIdentity: md5Bytes(bytes) };
  } catch {
    return variant;
  }
}

function dedupeGetavSemanticVariants(variants) {
  const result = [];
  const positions = new Map();
  for (const variant of variants) {
    const key = getavDedupeVariantKey(variant);
    if (!key) {
      result.push(variant);
      continue;
    }
    const existingIndex = positions.get(key);
    if (existingIndex === undefined) {
      positions.set(key, result.length);
      result.push(variant);
      continue;
    }
    const existing = result[existingIndex];
    if (!existing?.streamIdentity && variant?.streamIdentity) {
      result[existingIndex] = variant;
    }
  }
  return result;
}

// GetAV 每次抓页面都会给同一清晰度换一套签名 URL。按 URL 去重抓不住这种情况，
// 于是同一个 4K 会以两条不同签名的线路同时进快照，客户端看到
// “MemoJav GetAV 原版 4K · 1 / · 2”这种重复源。同一 family + quality 只保留
// 一条（优先带分片指纹的那条），其它提供方的线路不受影响。
// 注意：同一清晰度但投递方式不同（例如公开解析站直链 mp4 vs GetAV 的 HLS）
// 是两条真正不同的线路，必须都保留，所以去重键里带上投递类型。
function variantDeliveryKind(variant) {
  if (variant?.inlinePlaylist) return "hls";
  return isHlsManifestSource(
    String(variant?.sourceUrl || ""),
    String(variant?.sourceType || ""),
  )
    ? "hls"
    : "progressive";
}

function dedupeGetavQualityVariants(variants) {
  const list = Array.isArray(variants) ? variants : playbackVariants(variants);
  if (list.length < 2) return variants;
  const result = [];
  const positions = new Map();
  for (const variant of list) {
    const info = getavSemanticVariantInfo(variant);
    if (!info) {
      result.push(variant);
      continue;
    }
    const key = `${info.key}:${variantDeliveryKind(variant)}`;
    const existingIndex = positions.get(key);
    if (existingIndex === undefined) {
      positions.set(key, result.length);
      result.push(variant);
      continue;
    }
    if (!result[existingIndex]?.streamIdentity && variant?.streamIdentity) {
      result[existingIndex] = variant;
    }
  }
  if (result.length === list.length) return variants;
  return Array.isArray(variants) ? result : normalizedResolvedVideo(result);
}

function dedupeSameStreamVariants(variants) {
  variants = dedupeGetavSemanticVariants(dedupeGetavQualityVariants(variants));
  const label = (value) =>
    String(value?.sourceName || value?.label || value?.variant || "").toLowerCase();
  // 首分片指纹相同不代表一定是同一条流：MPEG-TS 分片开头 512 字节里
  // PAT/PMT 表对同一番号的不同清晰度转码完全可能一致（测试 mock 也是这样
  // 复用同一份分片字节）。真实不同质量（4K / 1080P / 720P）绝不能被去重
  // 掉，所以双方都带明确清晰度且数值不同时直接豁免。
  const quality = (value) => {
    const raw = Number(value?.quality ?? value?.Quality);
    const height = Number(
      value?.mediaStreams?.find?.((stream) => stream?.Type === "Video")?.Height,
    );
    return Number.isFinite(raw) && raw > 0
      ? raw
      : Number.isFinite(height) && height > 0 ? height : 0;
  };
  const providerRank = (value) => {
    const name = label(value);
    if (name.includes("getav")) return 0;
    if (name.includes("服务器gg") || name.includes("服务器 gg")) return 1;
    if (name.includes("fcjav") || name.includes("javgg")) return 2;
    return 3;
  };
  const preferred = (value) => `${providerRank(value)}|${label(value)}`;
  const semanticIdentity = (value) => {
    const variant = String(value?.variant || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    // 去重发生在 assignUniqueSourceNames 之前，通常只有上游原始 label；
    // 缓存回放或测试对象可能已经带 sourceName。优先使用原始语义标签，
    // 避免“原版”和“fcjav 原版”被误判成两种线路。
    const sourceLabel = String(value?.label || value?.sourceName || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    return [variant, sourceLabel].filter(Boolean).join("|") || "unknown";
  };
  const byIdentity = new Map();
  for (const variant of variants) {
    const identity = String(variant?.streamIdentity || "").trim();
    if (!identity) continue;
    // 首分片指纹只说明字节前缀相同，不能证明播放线路语义相同。
    // fcjav 原版 / 去码版、javgg 原版 / 去码版等经常共享同一段
    // PAT/PMT 头，却是用户明确可区分的两条源，必须分开去重。
    const key = `${identity}|${semanticIdentity(variant)}`;
    if (!byIdentity.has(key)) byIdentity.set(key, []);
    byIdentity.get(key).push(variant);
  }
  if (!byIdentity.size) return variants;
  const kept = new Set();
  for (const bucket of byIdentity.values()) {
    const qualities = new Set(
      bucket.map(quality).filter((value) => value > 0),
    );
    if (qualities.size > 1) {
      // 同一指纹里出现了多个明确不同的清晰度：这是真实的不同转码，
      // 首分片头相同不能当作同流，全部保留。
      bucket.forEach((variant) => kept.add(variant));
      continue;
    }
    kept.add(bucket.reduce((best, variant) =>
      preferred(variant) < preferred(best) ? variant : best));
  }
  return variants.filter((variant) => {
    const identity = String(variant?.streamIdentity || "").trim();
    return !identity || kept.has(variant);
  });
}

async function videoVariantLooksPlayable(variant, fetchImpl, budget) {
  if (!remoteHlsVariant(variant)) {
    return httpMediaVariantLooksPlayable(variant, fetchImpl, budget);
  }
  if (variant.inlinePlaylist) {
    return validateHlsPlaylistSource(
      variant.inlinePlaylist,
      "https://inline.invalid/",
      fetchImpl,
      budget,
    );
  }
  return validateRemoteHlsPlaylist(
    variant.sourceUrl,
    fetchImpl,
    budget,
  );
}

async function validatedVideoVariants(
  video,
  fetchImpl,
  budgetMs = REMOTE_HLS_VALIDATION_BUDGET_MS,
) {
  const variants = playbackVariants(video);
  if (!variants.length) return [];
  const deadline = Date.now() +
    Math.max(1, Number(budgetMs) || REMOTE_HLS_VALIDATION_BUDGET_MS);

  // 验证阶段与指纹阶段共享同一份 fetch 缓存：同一条线路验证时抓过的
  // 清单 / 分片，指纹阶段直接复用。不缓存的话同一次请求会对上游重复
  // 发 2~3 倍子请求，是 Cloudflare 503/1102 的主要压力来源之一。
  const sharedFetchCache = new Map();
  const cachedFetch = async (url, init = {}) => {
    // drop-in fetchImpl 包装：调用方（fetchRemoteHlsResponse / 探测器）已经
    // 构建好 Headers，这里只按 URL + Range 缓存响应体，原样透传其余参数。
    const range = String(init?.headers?.get?.("range") || "");
    const cacheKey = `${String(url)}|${range}`;
    if (sharedFetchCache.has(cacheKey)) {
      const { status, headers, body } = sharedFetchCache.get(cacheKey);
      return new Response(body, { status, headers });
    }
    const response = await fetchImpl(url, init);
    const body = await response.arrayBuffer();
    sharedFetchCache.set(cacheKey, {
      status: response.status,
      headers: [...response.headers.entries()],
      body,
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };

  const results = new Array(variants.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(REMOTE_HLS_VARIANT_CONCURRENCY, variants.length) },
    async () => {
      while (nextIndex < variants.length) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          results[index] = await videoVariantLooksPlayable(
            variants[index],
            cachedFetch,
            remoteHlsValidationBudget(deadline),
          );
        } catch (error) {
          // 预算耗尽（REMOTE_HLS_VALIDATION_EXPIRED）或任何探测异常都按
          // “未验证”保留线路（fail-open）。否则一条慢 CDN 会让整个
          // PlaybackInfo 抛错，客户端表现为 Connection timeout / 503。
          if (!isRemoteHlsValidationExpired(error)) {
            // 保留一个可观测信号，便于线上排查，但不影响返回。
            console.warn?.("variant validation failed", error?.message || error);
          }
          results[index] = true;
        }
      }
    },
  );
  await Promise.all(workers);
  const playable = variants.filter(
    (_, index) => results[index] !== REMOTE_MEDIA_VERDICT_DEAD,
  );
  const identityDeadline = Date.now() + HLS_STREAM_IDENTITY_BUDGET_MS;
  for (let index = 0; index < playable.length; index += 1) {
    playable[index] = await attachHlsStreamIdentity(
      playable[index],
      cachedFetch,
      remoteHlsValidationBudget(identityDeadline),
    );
  }
  const uniqueStreams = dedupeSameStreamVariants(playable);
  assignUniqueSourceNames(uniqueStreams);
  return uniqueStreams;
}

// 上游有些线路（目前只有 fcjav）只给 "原版 / 去码版" 这类裸标签，提供方只写
// 在 variant 前缀里（fcjav_original / fcjav_reducing_mosaic）。客户端按名称
// 展示时这几条就和其它提供方的线路混在一起，分不清来源。这里把 variant 里的
// 提供方提取出来，补成 "fcjav 原版 / fcjav 去码版"。
// 只认 fcjav：其它提供方（GetAV / 服务器GG）的线路本身就带提供方标签，若从
// variant 前缀再补一次会变成 "服务器GG javgg 原版" 这种重复前缀。
const KNOWN_VARIANT_PROVIDERS = new Set([
  "fcjav",
]);

function providerNameFromVariant(value) {
  const variant = String(value || "").trim();
  const match = variant.match(/^([a-z][a-z0-9-]*)_/i);
  if (!match) return "";
  const provider = match[1].toLowerCase();
  return KNOWN_VARIANT_PROVIDERS.has(provider) ? match[1] : "";
}

function sourceLabelHasProvider(label, provider) {
  const value = String(label || "").trim();
  if (!value) return false;
  if (new RegExp(`[（(]\\s*${provider}\\s*[）)]`, "i").test(value)) return true;
  return value.toLowerCase().startsWith(`${provider.toLowerCase()} `);
}

function providerPrefixedLabel(label, variant) {
  const provider = providerNameFromVariant(variant);
  const value = String(label || "").trim();
  if (!provider || !value || sourceLabelHasProvider(value, provider)) {
    return value;
  }
  return `${provider} ${value}`;
}

function variantDescriptorLabel(variant, provider) {
  const value = String(variant || "").trim();
  if (!value) return "";
  const descriptor = provider
    ? value.slice(provider.length + 1).trim() || value
    : value;
  if (descriptor === "original") return "原版";
  if (/reduc|mosaic/i.test(descriptor)) return "去码版";
  if (/compress|small/i.test(descriptor)) return "压缩版";
  return descriptor;
}

function videoVariantLabel(source, index, total) {
  const label = String(source?.label || "").trim();
  const prefixed = providerPrefixedLabel(label, source?.variant);
  if (prefixed) return prefixed;
  const variant = String(source?.variant || "").trim();
  const provider = providerNameFromVariant(variant);
  const descriptor = variantDescriptorLabel(variant, provider);
  if (descriptor) return provider ? `${provider} ${descriptor}` : descriptor;
  return `线路 ${index + 1}`;
}

function stableMediaSourceText(value) {
  return String(value || "").trim().toLowerCase();
}

// MediaSourceId 必须跟线路身份绑定，不能依赖数组序号。上游经常调整返回顺序，
// 旧实现因此会让同一个 ID 从“原版”跳到“去码版”。URL 以 origin+pathname
// 作为稳定身份，查询参数里的签名只参与并列消歧；内联清单取首尾与长度的
// 指纹，避免每次详情请求都对几百 KB 文本做完整哈希。
function stableMediaSourceReference(variant) {
  const sourceUrl = String(variant?.sourceUrl || "").trim();
  if (sourceUrl) {
    try {
      const url = new URL(sourceUrl);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return `${url.protocol}//${url.host.toLowerCase()}${url.pathname}`;
      }
    } catch {}
  }
  const inlinePlaylist = String(variant?.inlinePlaylist || "").trim();
  if (inlinePlaylist) {
    const length = inlinePlaylist.length;
    const edge = 4096;
    const sample = length <= edge * 3
      ? inlinePlaylist
      : [
        inlinePlaylist.slice(0, edge),
        inlinePlaylist.slice(Math.floor(length / 2), Math.floor(length / 2) + edge),
        inlinePlaylist.slice(-edge),
      ].join("\n");
    return `inline|${length}|${md5(sample)}`;
  }
  return sourceUrl ? `source|${md5(sourceUrl)}` : "source|empty";
}

function stableMediaSourceTieBreaker(variant) {
  return [
    stableMediaSourceReference(variant),
    stableMediaSourceText(variant?.sourceUrl),
    stableMediaSourceText(variant?.inlinePlaylist),
  ].join("|");
}

function stableMediaSourceLabel(variant) {
  const value = String(variant?.label || variant?.sourceName || "").trim();
  return stableMediaSourceText(value.replace(/\s*·\s*\d+\s*$/, ""));
}

function stableMediaSourceVariantEntries(variants) {
  const records = (Array.isArray(variants) ? variants : []).map((variant, index) => {
    const baseKey = [
      stableMediaSourceText(variant?.variant || variant?.title),
      stableMediaSourceLabel(variant),
      String(Number(variant?.quality) || 0),
      stableMediaSourceText(variant?.sourceType).split(";")[0],
      stableMediaSourceReference(variant),
    ].join("|");
    return {
      baseKey,
      index,
      tieBreaker: stableMediaSourceTieBreaker(variant),
    };
  });
  const groups = new Map();
  for (const record of records) {
    const group = groups.get(record.baseKey) || [];
    group.push(record);
    groups.set(record.baseKey, group);
  }
  for (const group of groups.values()) {
    group.sort((left, right) =>
      left.tieBreaker.localeCompare(right.tieBreaker) || left.index - right.index
    );
    group.forEach((record, offset) => {
      record.ordinal = offset + 1;
      record.groupSize = group.length;
      record.identityKey = group.length > 1
        ? `${record.baseKey}|duplicate:${record.ordinal}`
        : record.baseKey;
    });
  }
  return records.sort((left, right) => left.index - right.index);
}

// 多条线路复用同一个上游标签时（例如 4 条 GG 线路都叫“去码版 (服务器GG)”），
// Emby 客户端会按名称把重名源折叠成一条，用户就只看到一个播放源。
// 这里给重名的线路补一个序号，保证每个 MediaSource 名称唯一。
function assignUniqueSourceNames(variants) {
  if (!Array.isArray(variants) || !variants.length) return variants;
  if (variants.length === 1) {
    delete variants[0].sourceName;
    return variants;
  }
  const counts = new Map();
  const bases = variants.map((variant, index) => {
    const base = String(variant?.sourceName || "").trim() ||
      videoVariantLabel(variant, index, variants.length);
    counts.set(base, (counts.get(base) || 0) + 1);
    return base;
  });
  const seen = new Map();
  const stableEntries = stableMediaSourceVariantEntries(variants);
  variants.forEach((variant, index) => {
    const base = bases[index];
    if ((counts.get(base) || 0) > 1) {
      const ordinal = stableEntries[index]?.groupSize > 1
        ? stableEntries[index].ordinal
        : (seen.get(base) || 0) + 1;
      seen.set(base, ordinal);
      variant.sourceName = `${base} · ${ordinal}`;
    } else {
      variant.sourceName = base;
    }
  });
  return variants;
}

function safeMediaContentType(value) {
  const type = String(value || "").toLowerCase();
  return /^(?:video\/[a-z0-9.+-]+|application\/(?:vnd\.apple\.|x-)?mpegurl)$/.test(type)
    ? type
    : "video/mp4";
}

function decodeInlineHls(value) {
  const source = String(value || "");
  if (!source.startsWith("data:") || source.length > MAX_INLINE_HLS_LENGTH) {
    return null;
  }

  const commaIndex = source.indexOf(",");
  if (commaIndex === -1) {
    return null;
  }

  const metadata = source.slice(5, commaIndex).toLowerCase();
  const contentType = metadata.split(";")[0];
  if (!INLINE_HLS_CONTENT_TYPES.has(contentType)) {
    return null;
  }

  try {
    const payload = source.slice(commaIndex + 1);
    const playlist = metadata.split(";").includes("base64")
      ? new TextDecoder().decode(
          Uint8Array.from(atob(payload), (character) => character.charCodeAt(0)),
        )
      : decodeURIComponent(payload);
    return playlist.trimStart().startsWith("#EXTM3U") ? playlist : null;
  } catch {
    return null;
  }
}

function mediaProxyGetavMediaProfile(sourceUrl) {
  try {
    const host = new URL(sourceUrl).hostname.toLowerCase();
    // GetAV 的媒体 CDN 会对不兼容的 User-Agent 返回 403。
    if (host === "worldstatic.com" || host.endsWith(".worldstatic.com")) {
      return {
        origin: GETAV_MEDIA_ORIGIN,
        referer: GETAV_MEDIA_REFERER,
        userAgent: GETAV_MEDIA_USER_AGENT,
      };
    }
  } catch {}
  return null;
}

function isGetavMediaSourceUrl(sourceUrl) {
  return Boolean(mediaProxyGetavMediaProfile(sourceUrl));
}

// 302 直链无法替客户端改写 User-Agent，因此只有上游 CDN 明确接受的首段
// UA（浏览器 / VLC / Emby / Infuse / ExoPlayer / Lavf）才走直链。okhttp、
// curl、空 UA 或未知播放器统一回退到同源代理，代理侧会改成 Mozilla/5.0。
function getavClientAllowsDirectRedirect(userAgent) {
  const normalized = String(userAgent || "").trim().toLowerCase();
  if (!normalized) return false;
  // 播放器 UA 不一定是首段产品名，例如：
  //   "Infuse-Direct/7.8" / "ExoPlayerLib/1.5.1"
  // 因此按产品 token 匹配，而不是只看 UA 的第一个斜杠前片段。
  const products = normalized.match(/[a-z0-9][a-z0-9._-]*/g) || [];
  return products.some((product) => {
    if (GETAV_DIRECT_USER_AGENTS.has(product)) return true;
    return product === "infuse-direct";
  });
}

function mediaProxyRequestHeaders(request, env, sourceUrl = "", options = {}) {
  const upstream = upstreamOrigin(env);
  const getavMedia = mediaProxyGetavMediaProfile(sourceUrl);
  const headers = new Headers({
    accept: request.headers.get("accept") ||
      "application/vnd.apple.mpegurl,application/x-mpegurl,video/*,*/*;q=0.8",
    // Exact media ranges are only meaningful for the on-wire representation.
    // Ask for identity encoding so Content-Length / Content-Range continue to
    // describe the bytes we forward and can resume after a short read.
    "accept-encoding": "identity",
    origin: getavMedia?.origin || upstream,
    "user-agent": getavMedia?.userAgent ||
      request.headers.get("user-agent") ||
      "Mozilla/5.0",
  });
  headers.set(
    "referer",
    getavMedia?.referer || `${upstream}/`,
  );
  // HLS 清单必须拿到完整文本，Range/条件请求可能只返回前缀或 304，
  // 后续就无法重写清单中的密钥和分片地址。
  if (!options.hlsManifest) {
    for (const name of ["range", "if-range", "if-none-match", "if-modified-since"]) {
      const value = request.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
  }
  return headers;
}

function requestUsesMediaSegmentCache(request, sourceUrl, options = {}) {
  if (request.method !== "GET") return false;
  const requestUrl = new URL(request.url);
  const kind = String(requestUrl.searchParams.get("kind") || "").toLowerCase();
  if (kind === "key" || kind === "manifest" || kind === "map") {
    return false;
  }
  if (options.hlsManifest) return false;
  if (kind === "segment") return true;

  let pathname = "";
  try {
    pathname = new URL(sourceUrl).pathname;
  } catch {
    return false;
  }
  return /\.(?:ts|m4s|aac|m4a)(?:[?#]|$)/i.test(pathname) ||
    GOOGLE_DRIVE_MEDIA_PATH_PATTERN.test(pathname) ||
    HLS_FONT_RESOURCE_PATTERN.test(pathname) ||
    HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname);
}

// 临时签名参数会在分片重试 / seek 时轮换，但字节对象并没有变化。过去直接对完整
// URL 做哈希，token 一变就 miss，播放器会对同一分片反复回源，既增加 503 概率，
// 也会放大偶发短读造成的花屏。这里只剥离明确的鉴权参数，保留 path 和其余查询
// 参数，并对参数排序；像 segment=、range=、quality= 这类决定对象身份的字段仍
// 参与 key，避免不同分片错误串缓存。
const MEDIA_SEGMENT_VOLATILE_QUERY_PARAMS = new Set([
  "auth",
  "authorization",
  "download_token",
  "expire",
  "expires",
  "expires_at",
  "expiration",
  "hdntl",
  "hdnts",
  "jwt",
  "key-pair-id",
  "play_token",
  "policy",
  "sig",
  "signature",
  "token",
  "x-expires",
  "x-amz-algorithm",
  "x-amz-credential",
  "x-amz-date",
  "x-amz-expires",
  "x-amz-security-token",
  "x-amz-signature",
  "x-amz-signedheaders",
  "x-goog-algorithm",
  "x-goog-credential",
  "x-goog-date",
  "x-goog-expires",
  "x-goog-security-token",
  "x-goog-signature",
  "x-goog-signedheaders",
]);

function mediaSegmentCacheUrl(sourceUrl) {
  const raw = String(sourceUrl || "");
  try {
    const url = new URL(raw);
    url.hash = "";
    const stableParams = [];
    for (const [name, value] of url.searchParams) {
      if (MEDIA_SEGMENT_VOLATILE_QUERY_PARAMS.has(name.toLowerCase())) {
        continue;
      }
      stableParams.push([name, value]);
    }
    stableParams.sort(([leftName, leftValue], [rightName, rightValue]) => {
      const byName = leftName.localeCompare(rightName);
      return byName !== 0 ? byName : leftValue.localeCompare(rightValue);
    });
    url.search = "";
    for (const [name, value] of stableParams) {
      url.searchParams.append(name, value);
    }
    return url.toString();
  } catch {
    return raw;
  }
}

function mediaSegmentCacheKey(sourceUrl) {
  return `media-segment-v2|${md5(mediaSegmentCacheUrl(sourceUrl))}`;
}

function mediaSegmentNeedsEmbeddedTsNormalization(sourceUrl, encrypted = false) {
  let pathname = "";
  try {
    pathname = new URL(sourceUrl).pathname;
  } catch {
    return false;
  }
  // AES 加密分片没有明文 TS 包序列，不能探测或剥离外壳；加密参数必须和
  // proxyMediaResponse 的 embeddedTsCandidate 保持同一判断，否则会多发一次
  // 0-511 探测，再把客户端 Range 请求落到兜底路径。
  return (
    HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname) ||
    HLS_FONT_RESOURCE_PATTERN.test(pathname)
  ) && !encrypted;
}

function parseSingleByteRange(value, total) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(value).trim());
  if (!match || (!match[1] && !match[2])) {
    return { invalid: true };
  }
  const size = Math.max(0, Math.floor(Number(total) || 0));
  if (size <= 0) return { unsatisfiable: true };

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Math.floor(Number(match[2]) || 0);
    if (suffixLength <= 0) return { invalid: true };
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Math.floor(Number(match[1]) || 0);
    end = match[2] ? Math.floor(Number(match[2]) || 0) : size - 1;
  }
  if (start >= size) return { unsatisfiable: true };
  end = Math.min(end, size - 1);
  if (end < start) return { invalid: true };
  return { start, end };
}

function parseMediaContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(
    String(value || "").trim(),
  );
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    (total !== null && (!Number.isSafeInteger(total) || total <= end))
  ) {
    return null;
  }
  return { start, end, total };
}

function mediaRangeResponseMatchesRequest(rangeHeader, responseHeaders) {
  const requestMatch = /^bytes=(\d*)-(\d*)$/i.exec(
    String(rangeHeader || "").trim(),
  );
  if (!requestMatch || (!requestMatch[1] && !requestMatch[2])) {
    return null;
  }
  const contentRange = parseMediaContentRange(
    responseHeaders?.get("content-range") || "",
  );
  if (!contentRange) return false;
  const expected = parseSingleByteRange(
    rangeHeader,
    contentRange.total ?? contentRange.end + 1,
  );
  if (!expected || expected.invalid || expected.unsatisfiable) return null;

  const contentLength = Number(responseHeaders?.get("content-length"));
  if (
    Number.isSafeInteger(contentLength) &&
    contentLength > 0 &&
    contentLength !== contentRange.end - contentRange.start + 1
  ) {
    return false;
  }
  return expected.start === contentRange.start &&
    expected.end === contentRange.end;
}

function mediaRangeValidator(kind, value) {
  const normalizedKind = String(kind || "").trim().toLowerCase();
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return null;
  if (normalizedKind === "etag") {
    // If-Range requires a strong comparison. A weak ETag cannot prove that two
    // responses refer to the same representation, even when the text matches.
    if (/^W\//i.test(normalizedValue)) return null;
    return { kind: "etag", value: normalizedValue };
  }
  if (
    normalizedKind === "last-modified" &&
    Number.isFinite(Date.parse(normalizedValue))
  ) {
    return { kind: "last-modified", value: normalizedValue };
  }
  return null;
}

function mediaRangeValidatorFromHeaders(headers) {
  if (!headers?.get) return null;
  const etag = mediaRangeValidator("etag", headers.get("etag"));
  if (etag) return etag;
  return mediaRangeValidator(
    "last-modified",
    headers.get("last-modified"),
  );
}

function mediaRangeValidatorFromMetadata(metadata) {
  return mediaRangeValidator(
    metadata?.rangeValidatorKind,
    metadata?.rangeValidatorValue,
  );
}

function setMediaRangeIfRangeHeader(headers, validator) {
  const normalized = mediaRangeValidator(
    validator?.kind,
    validator?.value,
  );
  if (!normalized || !headers?.set) return null;
  headers.set("if-range", normalized.value);
  return normalized;
}

function clearMediaRangeRequestConditions(headers) {
  if (!headers?.delete) return headers;
  for (const name of [
    "if-match",
    "if-range",
    "if-none-match",
    "if-modified-since",
  ]) {
    headers.delete(name);
  }
  return headers;
}

function mediaRangeResponseValidatorFailure(responseHeaders, expected) {
  const normalizedExpected = mediaRangeValidator(
    expected?.kind,
    expected?.value,
  );
  if (!normalizedExpected) return "validator-unavailable";
  if (!responseHeaders?.get) return `validator-missing-${normalizedExpected.kind}`;
  if (normalizedExpected.kind === "etag") {
    const actual = mediaRangeValidator("etag", responseHeaders.get("etag"));
    if (!actual) return "validator-missing-etag";
    return actual.value === normalizedExpected.value
      ? ""
      : "validator-mismatch-etag";
  }
  const actual = mediaRangeValidator(
    "last-modified",
    responseHeaders.get("last-modified"),
  );
  if (!actual) return "validator-missing-last-modified";
  return Date.parse(actual.value) === Date.parse(normalizedExpected.value)
    ? ""
    : "validator-mismatch-last-modified";
}

function mediaSegmentPrefixMetadata(
  prefixLength,
  upstreamTotal,
  contentType = "video/mp2t",
  rangeValidator = null,
) {
  const prefix = Math.floor(Number(prefixLength));
  const total = Math.floor(Number(upstreamTotal));
  if (
    !Number.isSafeInteger(prefix) ||
    !Number.isSafeInteger(total) ||
    prefix < 0 ||
    total <= prefix
  ) {
    return null;
  }
  return {
    prefixLength: prefix,
    upstreamTotal: total,
    contentType: contentType || "video/mp2t",
    rangeValidatorKind: rangeValidator?.kind || "",
    rangeValidatorValue: rangeValidator?.value || "",
  };
}

function embeddedTsVirtualRange(value, metadata) {
  const virtualTotal = metadata.upstreamTotal - metadata.prefixLength;
  return parseSingleByteRange(value, virtualTotal);
}

// 解析清单改写时写进代理地址的 vsplit/vpart。任何不合法组合都返回 null，
// 调用方按“普通整段请求”处理，绝不会把错位的字节区间当成子分片返回。
function normalizeHlsVirtualPart(value) {
  if (!value) return null;
  const split = Math.floor(Number(value.split));
  const part = Math.floor(Number(value.part));
  if (
    !Number.isSafeInteger(split) ||
    !Number.isSafeInteger(part) ||
    split < 2 ||
    split > HLS_VIRTUAL_SPLIT_MAX_PARTS ||
    part < 0 ||
    part >= split
  ) {
    return null;
  }
  return { split, part };
}

// 把“虚拟总长度”切成 N 段，并把非末尾段对齐到完整的 MPEG-TS 包：
// 前 N-1 段取完整的 floor(packets/N) 个包，最后一段吃掉剩余包和可能的尾字节。
// 各段首尾相接、拼起来仍与整段逐字节一致，但每个子分片都从同步字节 0x47 开始。
function hlsVirtualPartBounds(part, total) {
  if (!part) return null;
  const size = Math.floor(Number(total));
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  const packetCount = Math.floor(size / HLS_TS_PACKET_BYTES);
  const basePackets = Math.floor(packetCount / part.split);
  const base = basePackets * HLS_TS_PACKET_BYTES;
  if (base <= 0) return null;
  const start = base * part.part;
  if (start >= size) return null;
  const end = part.part === part.split - 1 ? size - 1 : start + base - 1;
  if (end < start) return null;
  return { start, end, length: end - start + 1 };
}

function hlsVirtualPartRangeHeader(part, total, requestedRangeHeader = "") {
  const bounds = hlsVirtualPartBounds(part, total);
  if (!bounds) return "";
  const requested = requestedRangeHeader
    ? parseSingleByteRange(requestedRangeHeader, bounds.length)
    : null;
  if (requested && !requested.invalid && !requested.unsatisfiable) {
    return {
      header: `bytes=${bounds.start + requested.start}-${
        bounds.start + requested.end
      }`,
      bounds,
      total: Math.floor(Number(total)),
    };
  }
  return {
    header: `bytes=${bounds.start}-${bounds.end}`,
    bounds,
    total: Math.floor(Number(total)),
  };
}

// 从“已经整段缓冲好的记录”里切出 [start, end]：探测拿不到总长度时
// （上游既不回 Content-Range 也不回 Content-Length）的降级路径，
// 结果字节仍然精确，只是走一次单连接下载。
function mediaRecordSliceResponse(record, start, end) {
  if (!record?.bytes) return null;
  const size = record.bytes.byteLength;
  if (size <= 0) return null;
  const from = Math.max(0, Math.min(size - 1, Math.floor(Number(start) || 0)));
  const to = Math.max(from, Math.min(size - 1, Math.floor(Number(end) || 0)));
  const body = record.bytes.slice(from, to + 1);
  const headers = new Headers(record.headers || []);
  headers.set("accept-ranges", "bytes");
  headers.set("content-range", `bytes ${from}-${to}/${size}`);
  headers.set("content-length", String(body.byteLength));
  headers.set("cache-control", "no-store");
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

function embeddedTsMappedRange(range, metadata) {
  return `bytes=${range.start + metadata.prefixLength}-${
    range.end + metadata.prefixLength
  }`;
}

function embeddedTsRangeResponse(body, metadata, range) {
  const headers = new Headers({
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "content-length": String(body.byteLength),
    "content-range": `bytes ${range.start}-${range.end}/${
      metadata.upstreamTotal - metadata.prefixLength
    }`,
    "content-type": metadata.contentType || "video/mp2t",
    [MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER]: "1",
  });
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

// 和 embeddedTsRangeResponse 语义完全一致，只是响应体来自有界并行 Range
// 管道：长度/区间/类型都由 metadata 推导，不依赖上游原始头。
function embeddedTsParallelRangeResponse(parallel, metadata, range) {
  const total = parallel.total;
  if (
    !parallel?.body &&
    parallel?.bytes?.byteLength !== total
  ) {
    return null;
  }
  const headers = new Headers({
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "content-length": String(total),
    "content-range": `bytes ${range.start}-${range.end}/${
      metadata.upstreamTotal - metadata.prefixLength
    }`,
    "content-type": metadata.contentType || "video/mp2t",
    [MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER]: "1",
  });
  if (parallel.timing) {
    headers.set(MEDIA_PARALLEL_RANGE_HEADER, `range;${parallel.timing}`);
  }
  return new Response(
    parallel.body ? guardExactMediaStreamBody(parallel.body, total) : parallel.bytes,
    {
      status: 206,
      statusText: "Partial Content",
      headers,
    },
  );
}

// 整段伪 TS 请求的并行响应：与普通 200 流保持相同的外部语义，但响应体直接
// 来自按序 Range 管道，不再先建立一条完整的上游 200 连接。
function embeddedTsParallelWholeResponse(parallel, metadata) {
  const total = metadata.upstreamTotal - metadata.prefixLength;
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    parallel.total !== total ||
    (!parallel.body && parallel.bytes?.byteLength !== total)
  ) {
    return null;
  }
  const headers = new Headers({
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "content-length": String(total),
    "content-type": metadata.contentType || "video/mp2t",
    [MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER]: "1",
  });
  if (parallel.timing) {
    headers.set(MEDIA_PARALLEL_RANGE_HEADER, `hit;${parallel.timing}`);
  }
  return new Response(
    parallel.body
      ? guardExactMediaStreamBody(parallel.body, total)
      : parallel.bytes,
    {
      status: 200,
      statusText: "OK",
      headers,
    },
  );
}

// 空闲超时的生效值：生产默认 MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS；测试用
// env 覆盖成几十毫秒，才跑得出“上游挂着不吐字节”的场景（和 RESOLVE_DEBUG
// 一样由 handleEmbyInternal 在每次请求开始时刷新）。
let mediaStreamIdleTimeoutMs = MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS;
let mediaParallelRangeEnabled = MEDIA_PARALLEL_RANGE_DEFAULT_ENABLED;
let mediaParallelRangeOpenStaggerMs = MEDIA_PARALLEL_RANGE_OPEN_STAGGER_MS;
let mediaParallelRangeExpandWindowMs = MEDIA_PARALLEL_RANGE_EXPAND_WINDOW_MS;

function applyMediaStreamEnv(env) {
  mediaStreamIdleTimeoutMs = positiveEnvMilliseconds(
    env,
    "MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS",
    MEDIA_SEGMENT_STREAM_IDLE_TIMEOUT_MS,
  );
  const parallel = String(env?.MEDIA_PARALLEL_RANGE_ENABLED || "")
    .trim()
    .toLowerCase();
  mediaParallelRangeEnabled = parallel
    ? /^(?:1|true|yes|on)$/.test(parallel)
    : MEDIA_PARALLEL_RANGE_DEFAULT_ENABLED;
  mediaParallelRangeOpenStaggerMs = positiveEnvMilliseconds(
    env,
    "MEDIA_PARALLEL_RANGE_OPEN_STAGGER_MS",
    MEDIA_PARALLEL_RANGE_OPEN_STAGGER_MS,
  );
  mediaParallelRangeExpandWindowMs = positiveEnvMilliseconds(
    env,
    "MEDIA_PARALLEL_RANGE_EXPAND_WINDOW_MS",
    MEDIA_PARALLEL_RANGE_EXPAND_WINDOW_MS,
  );
}

// 虚拟 HLS 分段的段数：默认关闭，可用 HLS_VIRTUAL_SPLIT_PARTS 覆盖。
// 传 1（或更小）保持整段代理，避免子分片缺少独立解码上下文。
let hlsVirtualSplitParts = HLS_VIRTUAL_SPLIT_PARTS;
function applyHlsVirtualSplitEnv(env) {
  const raw = env?.HLS_VIRTUAL_SPLIT_PARTS;
  if (raw === undefined || raw === null || raw === "") {
    hlsVirtualSplitParts = HLS_VIRTUAL_SPLIT_PARTS;
    return;
  }
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value)) {
    hlsVirtualSplitParts = HLS_VIRTUAL_SPLIT_PARTS;
    return;
  }
  hlsVirtualSplitParts = value <= 1
    ? 0
    : Math.min(HLS_VIRTUAL_SPLIT_MAX_PARTS, value);
}

// 带空闲超时的 read：超过 idleTimeoutMs 没有新字节就 reject，避免挂死的上游
// 把这次请求（以及实例）一起吊住。取消底层 reader 由调用方统一处理，避免
// reader.cancel() 反过来触发当前 ReadableStream 的 cancel 生命周期。
function readMediaStreamChunk(reader, idleTimeoutMs) {
  if (!(idleTimeoutMs > 0)) return reader.read();
  let timer = null;
  const idle = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("media stream stalled")),
      idleTimeoutMs,
    );
  });
  return Promise.race([reader.read(), idle]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

// A long media response may survive several independent CDN disconnects. Once a
// continuation starts delivering new bytes it has made progress and must not
// consume the same budget as three consecutive rejected continuation attempts.
// Keep both a failure fuse and a generous absolute fuse so a malicious or broken
// upstream cannot keep one Worker request alive by endlessly making no progress.
const MEDIA_STREAM_RESUME_MAX_CONSECUTIVE_FAILURES = 3;
const MEDIA_STREAM_RESUME_MAX_SUCCESSES = 32;
const MEDIA_UPSTREAM_CONTINUATION_FETCHERS = new WeakMap();
const MEDIA_UPSTREAM_PARALLEL_RANGE_FETCHERS = new WeakMap();
const MEDIA_UPSTREAM_PARALLEL_RANGE_HOSTS = new WeakMap();

function rememberMediaContinuationFetcher(response, fetchRange) {
  if (response && typeof fetchRange === "function") {
    MEDIA_UPSTREAM_CONTINUATION_FETCHERS.set(response, fetchRange);
  }
  return response;
}

function mediaContinuationFetcherFor(response) {
  return response
    ? MEDIA_UPSTREAM_CONTINUATION_FETCHERS.get(response) || null
    : null;
}

function rememberMediaParallelRangeTransport(response, fetchRange, host) {
  if (!response || typeof fetchRange !== "function") return response;
  MEDIA_UPSTREAM_PARALLEL_RANGE_FETCHERS.set(response, fetchRange);
  MEDIA_UPSTREAM_PARALLEL_RANGE_HOSTS.set(response, String(host || ""));
  return response;
}

function mediaParallelRangeFetcherFor(response) {
  return response
    ? MEDIA_UPSTREAM_PARALLEL_RANGE_FETCHERS.get(response) || null
    : null;
}

function mediaParallelRangeHostFor(response) {
  return response
    ? MEDIA_UPSTREAM_PARALLEL_RANGE_HOSTS.get(response) || ""
    : "";
}

function mediaContinuationResponseFailure(
  response,
  start,
  end,
  expectedTotal = 0,
  expectedValidator = null,
) {
  if (!response) return "no-response";
  if (response.status !== 206) return `status-${response.status}`;
  if (!response.body) return "no-body";
  if (mediaResponseBodyIsEncoded(response.headers)) {
    return `content-encoding-${response.headers.get("content-encoding")}`;
  }
  if (
    mediaContentTypeLooksLikeErrorDocument(
      response.headers.get("content-type") || "",
    )
  ) {
    return `error-document-${response.headers.get("content-type")}`;
  }
  const contentRange = parseMediaContentRange(
    response.headers.get("content-range") || "",
  );
  if (!contentRange) return "missing-content-range";
  if (contentRange.start !== start || contentRange.end !== end) {
    return `range-mismatch-${contentRange.start}-${contentRange.end}`;
  }
  if (expectedTotal > 0) {
    if (contentRange.total === null) {
      return "missing-content-range-total";
    }
    if (contentRange.total !== expectedTotal) {
      return `total-mismatch-${contentRange.total}-${expectedTotal}`;
    }
  }
  const validatorFailure = mediaRangeResponseValidatorFailure(
    response.headers,
    expectedValidator,
  );
  if (validatorFailure) return validatorFailure;
  const expectedLength = end - start + 1;
  if (response.headers.has("content-length")) {
    const rawContentLength = String(
      response.headers.get("content-length") || "",
    ).trim();
    const contentLength = Number(rawContentLength);
    if (
      !/^\d+$/.test(rawContentLength) ||
      !Number.isSafeInteger(contentLength) ||
      contentLength !== expectedLength
    ) {
      return `length-mismatch-${rawContentLength}-${expectedLength}`;
    }
  }
  return "";
}

async function cancelMediaResponseBody(response, reason = undefined) {
  try {
    await response?.body?.cancel?.(reason);
  } catch {}
}

// 将已经探测过的前缀、剩余块和原始 reader 合成一条连续的初始流。后续若发生
// 短读，由 resumableExactMediaStreamBody 从当前绝对偏移继续，而不是重复前缀。
function mediaBodyFromInitialChunks(
  prefix,
  remainder,
  reader,
  complete,
) {
  let prefixOffset = 0;
  let remainderOffset = 0;
  let sourceComplete = complete === true;
  return new ReadableStream({
    async pull(controller) {
      if (prefixOffset < (prefix?.byteLength || 0)) {
        const chunk = prefix.subarray(prefixOffset);
        prefixOffset = prefix.byteLength;
        controller.enqueue(chunk);
        return;
      }
      if (remainderOffset < (remainder?.byteLength || 0)) {
        const chunk = remainder.subarray(remainderOffset);
        remainderOffset = remainder.byteLength;
        controller.enqueue(chunk);
        return;
      }
      if (sourceComplete || !reader) {
        controller.close();
        return;
      }
      let result;
      try {
        result = await readMediaStreamChunk(reader, mediaStreamIdleTimeoutMs);
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {}
        controller.error(error);
        return;
      }
      if (result.done) {
        sourceComplete = true;
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    cancel(reason) {
      return reader?.cancel?.(reason);
    },
  });
}

// 字节精确、可续传的媒体流。已经发送给客户端的字节永远不会重发：
// 短读或读错误后，用 Range 从 delivered 对应的绝对偏移重新获取剩余区间。
// 续传响应必须严格匹配请求区间、总长度和 Content-Length，否则整条流失败。
function resumableExactMediaStreamBody(body, expectedBytes, options = {}) {
  const expected = Math.max(0, Math.floor(Number(expectedBytes) || 0));
  const absoluteStart = Math.floor(Number(options.absoluteStart) || 0);
  const skipBytes = Math.max(0, Math.floor(Number(options.skipBytes) || 0));
  const expectedTotal = Math.max(
    0,
    Math.floor(Number(options.expectedTotal) || 0),
  );
  const requestedMaxConsecutiveFailures = Number(
    options.maxConsecutiveResumeFailures ?? options.maxResumes,
  );
  const maxConsecutiveFailures =
    Number.isFinite(requestedMaxConsecutiveFailures)
      ? Math.max(0, Math.floor(requestedMaxConsecutiveFailures))
      : MEDIA_STREAM_RESUME_MAX_CONSECUTIVE_FAILURES;
  const requestedMaxSuccessfulResumes = Number(
    options.maxSuccessfulResumes,
  );
  const maxSuccessfulResumes =
    Number.isFinite(requestedMaxSuccessfulResumes)
      ? Math.max(0, Math.floor(requestedMaxSuccessfulResumes))
      : MEDIA_STREAM_RESUME_MAX_SUCCESSES;
  const fetchRange = typeof options.fetchRange === "function"
    ? options.fetchRange
    : null;
  const rangeValidator = mediaRangeValidator(
    options.rangeValidator?.kind,
    options.rangeValidator?.value,
  );
  const onChunk = typeof options.onChunk === "function"
    ? options.onChunk
    : null;
  const onComplete = typeof options.onComplete === "function"
    ? options.onComplete
    : null;
  const validateComplete = typeof options.validateComplete === "function"
    ? options.validateComplete
    : null;
  const validateChunk = typeof options.validateChunk === "function"
    ? options.validateChunk
    : null;
  const signal = options.signal || null;
  const absoluteEnd = expected > 0
    ? absoluteStart + skipBytes + expected - 1
    : -1;
  if (
    expected > 0 &&
    (
      !Number.isSafeInteger(absoluteStart) ||
      absoluteStart < 0 ||
      !Number.isSafeInteger(absoluteEnd)
    )
  ) {
    return new ReadableStream({
      start(controller) {
        controller.error(new Error("invalid media stream byte range"));
      },
    });
  }

  let reader = body?.getReader?.() || null;
  let delivered = 0;
  let skipRemaining = skipBytes;
  let consecutiveResumeFailures = 0;
  let successfulResumes = 0;
  let continuationAwaitingProgress = false;
  let finished = false;
  let primaryError = null;
  let continuationValidationError = null;
  let truncationError = null;
  let lastError = null;

  const resumeFailure = (fallback) => {
    return primaryError ||
      continuationValidationError ||
      truncationError ||
      lastError ||
      fallback;
  };

  const fail = async (controller, error) => {
    if (finished) return;
    finished = true;
    try {
      await reader?.cancel?.(error);
    } catch {}
    reader = null;
    controller.error(error);
  };

  const noteContinuationProgress = () => {
    if (!continuationAwaitingProgress) return;
    continuationAwaitingProgress = false;
    primaryError = null;
    continuationValidationError = null;
    truncationError = null;
    lastError = null;
    successfulResumes += 1;
    consecutiveResumeFailures = 0;
  };

  const noteContinuationWithoutProgress = () => {
    if (!continuationAwaitingProgress) return;
    continuationAwaitingProgress = false;
    consecutiveResumeFailures += 1;
    continuationValidationError =
      new Error("media continuation ended without new bytes");
    lastError = continuationValidationError;
  };

  const resume = async () => {
    if (!fetchRange || expected <= 0 || delivered >= expected) return false;
    const targetStart = absoluteStart +
      (skipBytes - skipRemaining) +
      delivered;
    if (targetStart > absoluteEnd) return false;
    while (
      consecutiveResumeFailures < maxConsecutiveFailures &&
      successfulResumes < maxSuccessfulResumes
    ) {
      if (signal?.aborted) {
        lastError = new Error("media stream aborted");
        primaryError = primaryError || lastError;
        return false;
      }
      try {
        await reader?.cancel?.("media continuation requested");
      } catch {}
      reader = null;
      let response = null;
      try {
        response = await fetchRange(
          targetStart,
          absoluteEnd,
          rangeValidator,
        );
      } catch (error) {
        consecutiveResumeFailures += 1;
        lastError = error;
        continue;
      }
      const failure = mediaContinuationResponseFailure(
        response,
        targetStart,
        absoluteEnd,
        expectedTotal,
        rangeValidator,
      );
      if (failure) {
        consecutiveResumeFailures += 1;
        const rejectedRange = parseMediaContentRange(
          response?.headers?.get?.("content-range") || "",
        );
        const ignoredContinuationRange =
          rejectedRange &&
          targetStart !== absoluteStart &&
          rejectedRange.start === absoluteStart &&
          rejectedRange.end === absoluteEnd;
        const transportFailure =
          failure.startsWith("status-") || failure === "no-response";
        continuationValidationError = ignoredContinuationRange ||
            transportFailure
          ? continuationValidationError
          : new Error(`media continuation rejected: ${failure}`);
        lastError = new Error(
          ignoredContinuationRange
            ? `media continuation ignored range: ${failure}`
            : `media continuation rejected: ${failure}`,
        );
        await cancelMediaResponseBody(response, failure);
        continue;
      }
      reader = response.body.getReader();
      // A validated 206 only opens a candidate continuation. It becomes a
      // successful resume after the first newly delivered byte; otherwise a
      // zero-length 206 could refresh the failure budget forever.
      continuationAwaitingProgress = true;
      return true;
    }
    if (successfulResumes >= maxSuccessfulResumes) {
      lastError = new Error(
        `media continuation limit reached: ${successfulResumes}`,
      );
    }
    return false;
  };

  return new ReadableStream({
    async pull(controller) {
      while (!finished) {
        if (delivered >= expected && expected > 0) {
          finished = true;
          try {
            await reader?.cancel?.("media stream complete");
          } catch {}
          reader = null;
          try {
            await onComplete?.();
          } catch (error) {
            controller.error(error);
            return;
          }
          controller.close();
          return;
        }
        if (!reader) {
          if (expected <= 0) {
            finished = true;
            try {
              await onComplete?.();
            } catch (error) {
              controller.error(error);
              return;
            }
            controller.close();
            return;
          }
          if (!await resume()) {
            await fail(
              controller,
              resumeFailure(
                new Error(`media range truncated: ${delivered}/${expected}`),
              ),
            );
            return;
          }
          continue;
        }

        let result;
        try {
          result = await readMediaStreamChunk(
            reader,
            options.idleTimeoutMs ?? mediaStreamIdleTimeoutMs,
          );
        } catch (error) {
          if (finished) return;
          noteContinuationWithoutProgress();
          lastError = error;
          primaryError = error;
          try {
            await reader.cancel(error);
          } catch {}
          reader = null;
          if (!await resume()) {
            await fail(
              controller,
              resumeFailure(
                new Error(`media range interrupted: ${delivered}/${expected}`),
              ),
            );
            return;
          }
          continue;
        }

        // A client may cancel while readMediaStreamChunk() is waiting on the
        // upstream. That read can resolve after cancellation, so do not let it
        // start a continuation request for a playback session that already ended.
        if (finished) return;
        if (result.done) {
          noteContinuationWithoutProgress();
          reader = null;
          if (expected > 0 && delivered < expected) {
            truncationError =
              new Error(`media range truncated: ${delivered}/${expected}`);
            if (!await resume()) {
              await fail(
                controller,
                resumeFailure(
                  new Error(
                    `media range truncated: ${delivered}/${expected}`,
                  ),
                ),
              );
              return;
            }
            continue;
          }
          if (expected <= 0) {
            finished = true;
            try {
              validateComplete?.(delivered);
              await onComplete?.();
            } catch (error) {
              controller.error(error);
              return;
            }
            controller.close();
          }
          return;
        }

        const rawChunk = result.value instanceof Uint8Array
          ? result.value
          : new Uint8Array(result.value);
        if (!rawChunk.byteLength) continue;
        let chunk = rawChunk;
        if (skipRemaining > 0) {
          if (chunk.byteLength <= skipRemaining) {
            skipRemaining -= chunk.byteLength;
            continue;
          }
          chunk = chunk.subarray(skipRemaining);
          skipRemaining = 0;
        }
        const remaining = expected > 0
          ? expected - delivered
          : chunk.byteLength;
        if (expected > 0 && chunk.byteLength > remaining) {
          chunk = chunk.subarray(0, remaining);
        }
        try {
          await validateChunk?.(chunk, delivered);
          await onChunk?.(chunk, delivered);
        } catch (error) {
          await fail(controller, error);
          return;
        }
        if (chunk.byteLength > 0) noteContinuationProgress();
        delivered += chunk.byteLength;
        controller.enqueue(chunk);
        if (expected > 0 && delivered >= expected) {
          finished = true;
          try {
            await reader?.cancel?.("media range complete");
          } catch {}
          reader = null;
          try {
            await onComplete?.();
          } catch (error) {
            controller.error(error);
            return;
          }
          controller.close();
        }
        return;
      }
    },
    async cancel(reason) {
      finished = true;
      try {
        await reader?.cancel?.(reason);
      } catch {}
      reader = null;
    },
  });
}

// 流式透传 + 空闲超时：上游 body 原样转发，只是长时间没有新字节时主动失败。
function guardMediaStreamBody(
  body,
  idleTimeoutMs = mediaStreamIdleTimeoutMs,
) {
  if (!body || !(idleTimeoutMs > 0)) return body;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      let result;
      try {
        result = await readMediaStreamChunk(reader, idleTimeoutMs);
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {}
        controller.error(error);
        return;
      }
      if (result.done) {
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

// 精确透传一段媒体数据：上游必须至少提供 expectedBytes 个字节。
// 上游提前结束会让流失败，避免把截断分片静默交给播放器；上游多送时只转发
// 请求区间并取消剩余流，避免错误长度污染响应。
function guardExactMediaStreamBody(body, expectedBytes) {
  const expected = Math.max(
    0,
    Math.floor(Number(expectedBytes) || 0),
  );
  if (!body || expected <= 0) return body;
  const reader = body.getReader();
  let delivered = 0;
  return new ReadableStream({
    async pull(controller) {
      if (delivered >= expected) {
        controller.close();
        return;
      }
      let result;
      try {
        result = await readMediaStreamChunk(reader, mediaStreamIdleTimeoutMs);
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {}
        controller.error(error);
        return;
      }
      if (result.done) {
        controller.error(
          new Error(`media range truncated: ${delivered}/${expected}`),
        );
        return;
      }
      const chunk = result.value instanceof Uint8Array
        ? result.value
        : new Uint8Array(result.value);
      if (!chunk.byteLength) return;
      const remaining = expected - delivered;
      const output = chunk.byteLength > remaining
        ? chunk.subarray(0, remaining)
        : chunk;
      delivered += output.byteLength;
      controller.enqueue(output);
      if (delivered >= expected) {
        try {
          await reader.cancel("media range complete");
        } catch {}
        controller.close();
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

// 把一段连续字节切成固定 512KB 的连续子区间，最后一块允许较短。
// 返回 null 表示“这段不值得/不允许并行”，调用方回退单连接。
function mediaParallelRangePlan(start, end, options = {}) {
  const first = Math.floor(Number(start));
  const last = Math.floor(Number(end));
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 0 ||
    last < first
  ) {
    return null;
  }
  const total = last - first + 1;
  const maxChunks = Math.max(
    1,
    Math.floor(Number(options.maxChunks) || MEDIA_PARALLEL_RANGE_MAX_CHUNKS),
  );
  const chunkBytes = Math.max(
    1,
    Math.floor(
      Number(options.chunkBytes) || MEDIA_PARALLEL_RANGE_CHUNK_BYTES,
    ),
  );
  const minBytes = Math.max(
    1,
    Math.floor(Number(options.minBytes) || MEDIA_PARALLEL_RANGE_MIN_BYTES),
  );
  const maxTotalBytes = Math.max(
    1,
    Math.floor(
      Number(options.maxTotalBytes) || MEDIA_PARALLEL_RANGE_MAX_TOTAL_BYTES,
    ),
  );
  if (maxChunks < 2 || total < minBytes || total > maxTotalBytes) return null;
  const chunkCount = Math.min(maxChunks, Math.ceil(total / chunkBytes));
  if (chunkCount < 2) return null;
  const parts = [];
  let cursor = first;
  for (let index = 0; index < chunkCount; index += 1) {
    const length = Math.min(chunkBytes, last - cursor + 1);
    if (length <= 0) break;
    parts.push({
      start: cursor,
      end: cursor + length - 1,
      length,
    });
    cursor += length;
  }
  return parts;
}

// 并行分块的响应头必须精确证明“这就是我请求的那一段”：状态 206、带
// Content-Range、区间与请求一致、长度一致、不是错误文档。任何一条不满足都
// 说明这条上游在糊弄 Range，直接放弃并行（回退单连接），绝不把错位字节拼进去。
function parallelMediaRangePartFailure(
  response,
  part,
  expectedTotal = 0,
  expectedValidator = null,
) {
  if (!response) return "no-response";
  if (response.status !== 206) return `status-${response.status}`;
  if (!response.body) return "no-body";
  if (mediaResponseBodyIsEncoded(response.headers)) {
    return `content-encoding-${response.headers.get("content-encoding")}`;
  }
  if (
    mediaContentTypeLooksLikeErrorDocument(
      response.headers.get("content-type") || "",
    )
  ) {
    return `error-document-${response.headers.get("content-type")}`;
  }
  const contentRange = parseMediaContentRange(
    response.headers.get("content-range") || "",
  );
  if (!contentRange) {
    return `bad-content-range-${response.headers.get("content-range") || ""}`;
  }
  if (contentRange.start !== part.start || contentRange.end !== part.end) {
    return `range-mismatch-${contentRange.start}-${contentRange.end}`;
  }
  if (expectedTotal > 0 && contentRange.total !== expectedTotal) {
    return `total-mismatch-${contentRange.total}-${expectedTotal}`;
  }
  const validatorFailure = mediaRangeResponseValidatorFailure(
    response.headers,
    expectedValidator,
  );
  if (validatorFailure) return validatorFailure;
  const contentLength = Number(response.headers.get("content-length"));
  if (
    Number.isSafeInteger(contentLength) &&
    contentLength > 0 &&
    contentLength !== part.length
  ) {
    return `length-mismatch-${contentLength}-${part.length}`;
  }
  return "";
}

function parallelMediaRangePartMatches(
  response,
  part,
  expectedTotal = 0,
  expectedValidator = null,
) {
  return !parallelMediaRangePartFailure(
    response,
    part,
    expectedTotal,
    expectedValidator,
  );
}

function mediaParallelRangeHostAllowed(host) {
  if (!host) return true;
  const entry = MEDIA_PARALLEL_RANGE_FAILURES.get(host);
  if (!entry) return true;
  if (entry.until > Date.now()) return false;
  // 只有“禁用窗口已经过期”才清空计数。若无条件 delete，失败次数会在每次
  // 读取时被重置，阈值永远到不了，等于没有负缓存。
  if (entry.until > 0) MEDIA_PARALLEL_RANGE_FAILURES.delete(host);
  return true;
}

function mediaParallelRangeFailureIsDeterministic(failure) {
  const value = String(failure || "").toLowerCase();
  if (!value) return false;
  if (
    value.startsWith("fetch-error-") ||
    value.startsWith("read-error-") ||
    value.startsWith("short-read-")
  ) {
    return false;
  }
  if (/^status-(?:408|425|429|500|502|503|504|524)$/.test(value)) {
    return false;
  }
  return value === "status-200" ||
    /^status-(?:400|401|403|404|410|416)$/.test(value) ||
    value.startsWith("bad-content-range") ||
    value.startsWith("range-mismatch") ||
    value.startsWith("validator-mismatch") ||
    value.includes("error-document") ||
    value.includes("encoded");
}

function mediaParallelRangeFailureIsIgnorable(failure) {
  const value = String(failure || "").toLowerCase();
  return !value ||
    value === "aborted" ||
    value === "client-aborted" ||
    value === "host-disabled" ||
    value === "validator-unavailable" ||
    value === "not-planned" ||
    value === "fanout-busy";
}

function noteMediaParallelRangeFailure(host, failure = "") {
  if (!host) return;
  if (mediaParallelRangeFailureIsIgnorable(failure)) return;
  const entry = MEDIA_PARALLEL_RANGE_FAILURES.get(host) || {
    failures: 0,
    until: 0,
  };
  if (mediaParallelRangeFailureIsDeterministic(failure)) {
    entry.failures = MEDIA_PARALLEL_RANGE_FAILURE_LIMIT;
    entry.until = Date.now() + MEDIA_PARALLEL_RANGE_INCOMPATIBLE_DISABLE_MS;
    MEDIA_PARALLEL_RANGE_FAILURES.set(host, entry);
    return;
  }
  entry.failures += 1;
  if (entry.failures >= MEDIA_PARALLEL_RANGE_FAILURE_LIMIT) {
    entry.until = Date.now() + MEDIA_PARALLEL_RANGE_DISABLE_MS;
  }
  MEDIA_PARALLEL_RANGE_FAILURES.set(host, entry);
}

function noteMediaParallelRangeSuccess(host) {
  if (host) MEDIA_PARALLEL_RANGE_FAILURES.delete(host);
}

function mediaUpstreamHostOf(sourceUrl) {
  try {
    return new URL(String(sourceUrl || "")).host.toLowerCase();
  } catch {
    return "";
  }
}

function mediaUpstreamConnectionLimit(env) {
  const configured = Math.floor(
    Number(env?.MEDIA_UPSTREAM_CONNECTIONS_PER_HOST),
  );
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(8, Math.max(1, configured));
  }
  return mediaParallelRangeEnabled
    ? MEDIA_UPSTREAM_CONNECTION_PARALLEL_MAX
    : MEDIA_UPSTREAM_CONNECTION_MAX;
}

function mediaUpstreamGlobalConnectionLimit(env) {
  const configured = Math.floor(
    Number(env?.MEDIA_UPSTREAM_CONNECTIONS_GLOBAL),
  );
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(16, Math.max(1, configured));
  }
  return mediaParallelRangeEnabled
    ? MEDIA_UPSTREAM_CONNECTION_PARALLEL_GLOBAL_MAX
    : MEDIA_UPSTREAM_CONNECTION_GLOBAL_MAX;
}

// 媒体请求不能分别套“全局锁”和“主机锁”：外层拿到全局槽后如果卡在主机锁上，
// 会占着预算却不开连接，随后同主机的其他请求也可能形成死锁。这里用一个调度器
// 同时维护两维占用。pump 会跳过暂时被主机限制的 waiter，让其他主机继续前进，
// 因此一个慢 CDN 不会堵住整个队列。
function createMediaUpstreamScheduler({
  queueLimit = MEDIA_UPSTREAM_CONNECTION_QUEUE_LIMIT,
} = {}) {
  const maxWaiters = Math.max(0, Math.floor(Number(queueLimit) || 0));
  let active = 0;
  let generation = 0;
  const activeByHost = new Map();
  const waiters = new Set();

  const hostActive = (host) => activeByHost.get(host) || 0;
  const canGrant = (waiter) =>
    active < waiter.globalMax &&
    hostActive(waiter.host) < waiter.hostMax;

  const removeWaiter = (waiter, error = null) => {
    if (!waiters.delete(waiter) || waiter.settled) return false;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
    if (error) {
      waiter.reject(error);
    }
    return true;
  };

  function pump() {
    for (const waiter of Array.from(waiters)) {
      if (!canGrant(waiter)) continue;
      waiters.delete(waiter);
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
      active += 1;
      activeByHost.set(waiter.host, hostActive(waiter.host) + 1);
      const leaseGeneration = generation;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        // reset() invalidates old leases. This matters when a test/hot-reload
        // starts a fresh scheduler while a previous body is still unwinding.
        if (leaseGeneration !== generation) return;
        active = Math.max(0, active - 1);
        const remaining = hostActive(waiter.host) - 1;
        if (remaining > 0) {
          activeByHost.set(waiter.host, remaining);
        } else {
          activeByHost.delete(waiter.host);
        }
        pump();
      });
    }
  }

  const acquire = ({
    host,
    globalMax,
    hostMax,
    waitMs = MEDIA_UPSTREAM_CONNECTION_WAIT_MS,
    signal = null,
  }) => new Promise((resolve, reject) => {
    const normalizedHost = String(host || "").toLowerCase();
    const waiter = {
      host: normalizedHost,
      globalMax: Math.max(1, Math.floor(Number(globalMax) || 1)),
      hostMax: Math.max(1, Math.floor(Number(hostMax) || 1)),
      timer: null,
      signal,
      onAbort: null,
      settled: false,
      resolve: null,
      reject,
    };
    const abortError = () => {
      const error = new Error(MEDIA_UPSTREAM_CONNECTION_WAIT_ABORTED);
      error.name = "AbortError";
      return error;
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (canGrant(waiter)) {
      waiter.settled = true;
      active += 1;
      activeByHost.set(normalizedHost, hostActive(normalizedHost) + 1);
      const leaseGeneration = generation;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        if (leaseGeneration !== generation) return;
        active = Math.max(0, active - 1);
        const remaining = hostActive(normalizedHost) - 1;
        if (remaining > 0) {
          activeByHost.set(normalizedHost, remaining);
        } else {
          activeByHost.delete(normalizedHost);
        }
        pump();
      });
      return;
    }
    if (waiters.size >= maxWaiters) {
      reject(new Error(MEDIA_UPSTREAM_CONNECTION_OVERLOAD));
      return;
    }

    waiter.resolve = (release) => resolve(release);
    waiter.onAbort = () => {
      removeWaiter(waiter, abortError());
    };
    signal?.addEventListener?.("abort", waiter.onAbort, { once: true });
    waiters.add(waiter);
    const budget = Math.max(0, Number(waitMs) || 0);
    waiter.timer = setTimeout(() => {
      removeWaiter(
        waiter,
        new Error(MEDIA_UPSTREAM_CONNECTION_WAIT_TIMEOUT),
      );
    }, budget);
  });

  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiters.size;
    },
    activeByHost(host) {
      return hostActive(String(host || "").toLowerCase());
    },
    acquire(host, env, options = {}) {
      return acquire({
        host,
        globalMax: mediaUpstreamGlobalConnectionLimit(env),
        hostMax: mediaUpstreamConnectionLimit(env),
        waitMs: options.waitMs,
        signal: options.signal,
      });
    },
    reset() {
      generation += 1;
      for (const waiter of Array.from(waiters)) {
        removeWaiter(waiter, new Error("media upstream scheduler reset"));
      }
      active = 0;
      activeByHost.clear();
    },
  };
}

const MEDIA_UPSTREAM_SCHEDULER = createMediaUpstreamScheduler();

// Parallel Range sessions are intentionally non-blocking. Queueing one behind a
// busy CDN would hold the caller's fallback stream open and multiply timeouts.
function createMediaParallelRangeCoordinator({
  globalMax = MEDIA_PARALLEL_FANOUT_GLOBAL_MAX,
  hostMax = MEDIA_PARALLEL_FANOUT_HOST_MAX,
} = {}) {
  const normalizedGlobalMax = Math.max(1, Math.floor(Number(globalMax) || 1));
  const normalizedHostMax = Math.max(1, Math.floor(Number(hostMax) || 1));
  let active = 0;
  let generation = 0;
  const activeByHost = new Map();
  const hostActive = (host) => activeByHost.get(host) || 0;

  return {
    get active() {
      return active;
    },
    activeByHost(host) {
      return hostActive(String(host || "").toLowerCase());
    },
    tryAcquire(host) {
      const normalizedHost = String(host || "").toLowerCase();
      if (
        active >= normalizedGlobalMax ||
        hostActive(normalizedHost) >= normalizedHostMax
      ) {
        return null;
      }
      active += 1;
      activeByHost.set(normalizedHost, hostActive(normalizedHost) + 1);
      const leaseGeneration = generation;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (leaseGeneration !== generation) return;
        active = Math.max(0, active - 1);
        const remaining = hostActive(normalizedHost) - 1;
        if (remaining > 0) {
          activeByHost.set(normalizedHost, remaining);
        } else {
          activeByHost.delete(normalizedHost);
        }
      };
    },
    reset() {
      generation += 1;
      active = 0;
      activeByHost.clear();
    },
  };
}

const MEDIA_PARALLEL_RANGE_COORDINATOR = createMediaParallelRangeCoordinator();

// 连接租约不能随着 fetch() 返回响应头就释放：真正的上游套接字仍然被响应体
// 占用。这里把租约绑定到 body 的完成/取消/异常，确保同一主机不会因为只拿到
// 响应头就提前放行下一条连接。
function leaseMediaUpstreamResponseBody(response, releaseLease) {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseLease();
  };
  if (!response?.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (error) {
        release();
        try {
          await reader.cancel(error);
        } catch {}
        controller.error(error);
      }
    },
    async cancel(reason) {
      // A cancellation may itself wait on a dead upstream socket. Release the
      // scheduler slot first so a replacement Range request can make progress.
      release();
      try {
        await reader.cancel(reason);
      } catch {}
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// 有界、按序的 Range 管道：同时打开固定四段。当前段边读边向下游发送，其余
// 三段在后台完整预取，因此任何时刻最多四路在途，且下游永远按原始字节顺序
// 收到数据。某段中途短读/断流时，从尚未发送的字节位置改走一条单 Range
// 续传；若续传也失败，让响应体报错，播放器会重试整段，绝不会把截断或错位
// 数据当成完整分片。
async function openLegacyParallelMediaRangeStream(
  start,
  end,
  fetchRange,
  options = {},
) {
  const plan = mediaParallelRangePlan(start, end, options);
  if (!plan || typeof fetchRange !== "function") {
    return { error: "not-planned" };
  }
  const host = String(options.host || "");
  if (!mediaParallelRangeHostAllowed(host)) {
    return { error: "host-disabled" };
  }
  const expectedValidator = mediaRangeValidator(
    options.rangeValidator?.kind,
    options.rangeValidator?.value,
  );
  if (!expectedValidator) return { error: "validator-unavailable" };
  const expectedTotal = Math.floor(Number(options.expectedTotal) || 0);
  const startedAt = Date.now();
  const states = new Array(plan.length);
  const openPromises = new Map();
  let activeIndex = 0;
  let activePart = null;
  let activeReader = null;
  let activeBuffered = null;
  let activeBufferedOffset = 0;
  let activeDelivered = 0;
  let fallbackTried = false;
  let finished = false;

  const cancelReader = async (reader) => {
    if (!reader) return;
    try {
      await reader.cancel();
    } catch {}
  };
  const cancelAll = async () => {
    await cancelReader(activeReader);
    await Promise.all(states.filter(Boolean).map(async (state) => {
      await cancelReader(state.prefetchReader);
      state.prefetchReader = null;
      try {
        await state.prefetchPromise;
      } catch {}
      try {
        await state.response?.body?.cancel?.();
      } catch {}
    }));
  };
  const fail = async (error, response = null) => {
    await cancelAll();
    noteMediaParallelRangeFailure(host, error);
    return {
      error,
      status: response?.status || 0,
      contentRange: response?.headers?.get("content-range") || "",
    };
  };
  const openPart = (index) => {
    if (openPromises.has(index)) return openPromises.get(index);
    const promise = (async () => {
      const part = plan[index];
      let response = null;
      const partStartedAt = Date.now();
      try {
        response = await fetchRange(
          `bytes=${part.start}-${part.end}`,
          expectedValidator,
        );
      } catch (error) {
        return {
          part,
          response: null,
          headerMs: Date.now() - partStartedAt,
          failure: `fetch-error-${error?.name || "unknown"}`,
        };
      }
      const failure = parallelMediaRangePartFailure(
        response,
        part,
        expectedTotal,
        expectedValidator,
      );
      return {
        part,
        response,
        headerMs: Date.now() - partStartedAt,
        failure,
        prefetch: null,
        prefetchError: "",
        prefetchReader: null,
        prefetchPromise: null,
      };
    })();
    openPromises.set(index, promise);
    return promise;
  };
  const loadPart = async (index) => {
    if (!states[index]) states[index] = await openPart(index);
    return states[index];
  };
  const prefetchPart = (index) => {
    if (index >= plan.length) return;
    const state = states[index];
    if (!state || state.failure || state.prefetchPromise) return;
    state.prefetchPromise = readMediaBodyFullyWithIdleTimeout(
      state.response,
      state.part.length,
      {
        onReader(reader) {
          state.prefetchReader = reader;
        },
      },
    ).then((result) => {
      state.prefetch = result;
      if (
        !result?.complete ||
        result.bytes?.byteLength !== state.part.length
      ) {
        state.prefetchError = `short-read-${
          result?.bytes?.byteLength || 0
        }/${state.part.length}`;
      }
      return result;
    }).catch((error) => {
      state.prefetchError = `read-error-${error?.name || "unknown"}`;
      return null;
    });
  };
  // 先把所有段的响应头验证完再返回 Response。这样上游不支持 Range、返回错误
  // 文档或区间不符时还没有向下游发送任何字节，可以安全回退到单连接。
  const initial = await Promise.all(plan.map((_, index) => loadPart(index)));
  const invalid = initial.find((state) => state.failure);
  if (invalid) {
    return fail(
      invalid.failure || "invalid-response",
      invalid.response,
    );
  }
  // 当前段边读边发，其余段同时预取。计划最多 4 段，因此这个窗口正好覆盖
  // 实测能在 10 秒内取完 4.1MB 分片的 4 路并发，又不会扩大连接数。
  for (let index = 1; index < plan.length; index += 1) {
    prefetchPart(index);
  }

  const retryActivePart = async () => {
    if (finished) return false;
    if (!activePart || activeDelivered >= activePart.length) return true;
    if (fallbackTried) return false;
    fallbackTried = true;
    await cancelReader(activeReader);
    activeReader = null;
    const retryStart = activePart.start + activeDelivered;
    const retryPart = {
      start: retryStart,
      end: activePart.end,
      length: activePart.end - retryStart + 1,
    };
    if (retryPart.length <= 0) return true;
    let response = null;
    try {
      response = await fetchRange(
        `bytes=${retryPart.start}-${retryPart.end}`,
        expectedValidator,
      );
    } catch {
      return false;
    }
    if (finished) {
      try {
        await response?.body?.cancel?.();
      } catch {}
      return false;
    }
    const failure = parallelMediaRangePartFailure(
      response,
      retryPart,
      expectedTotal,
      expectedValidator,
    );
    if (failure) {
      try {
        await response?.body?.cancel?.();
      } catch {}
      return false;
    }
    activePart = retryPart;
    activeReader = response.body.getReader();
    activeDelivered = 0;
    return true;
  };
  const activatePart = async (index) => {
    const state = await loadPart(index);
    if (state.failure) return false;
    activeIndex = index;
    activePart = state.part;
    activeReader = null;
    activeBuffered = null;
    activeBufferedOffset = 0;
    activeDelivered = 0;
    fallbackTried = false;
    if (index > 0) {
      await state.prefetchPromise;
      if (
        state.prefetch?.complete &&
        state.prefetch.bytes?.byteLength === state.part.length
      ) {
        activeBuffered = state.prefetch.bytes;
      } else if (!await retryActivePart()) {
        return false;
      }
    } else {
      activeReader = state.response.body.getReader();
    }
    return true;
  };
  const finishActivePart = async () => {
    await cancelReader(activeReader);
    activeReader = null;
    activePart = null;
    activeBuffered = null;
    activeBufferedOffset = 0;
    activeDelivered = 0;
    fallbackTried = false;
    activeIndex += 1;
  };

  const body = new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (finished) {
          controller.close();
          return;
        }
        if (!activePart) {
          if (activeIndex >= plan.length) {
            finished = true;
            noteMediaParallelRangeSuccess(host);
            controller.close();
            return;
          }
          if (!await activatePart(activeIndex)) {
            noteMediaParallelRangeFailure(host, "read-error-stream");
            controller.error(new Error("parallel media range unavailable"));
            return;
          }
        }

        if (activeBuffered) {
          const length = Math.min(
            64 * 1024,
            activeBuffered.byteLength - activeBufferedOffset,
          );
          if (length > 0) {
            const chunk = activeBuffered.subarray(
              activeBufferedOffset,
              activeBufferedOffset + length,
            );
            activeBufferedOffset += length;
            activeDelivered += length;
            controller.enqueue(chunk);
            if (activeBufferedOffset >= activeBuffered.byteLength) {
              await finishActivePart();
            }
            return;
          }
          await finishActivePart();
          continue;
        }

        let result;
        try {
          result = await readMediaStreamChunk(
            activeReader,
            mediaStreamIdleTimeoutMs,
          );
        } catch {
          if (finished) return;
          if (await retryActivePart()) continue;
          noteMediaParallelRangeFailure(host, "read-error-stream");
          controller.error(
            new Error(`parallel media range interrupted: ${activeIndex}`),
          );
          return;
        }
        if (result.done) {
          if (finished) return;
          if (activeDelivered < activePart.length) {
            if (await retryActivePart()) continue;
            noteMediaParallelRangeFailure(host, "short-read");
            controller.error(
              new Error(
                `parallel media range truncated: ${activeDelivered}/${activePart.length}`,
              ),
            );
            return;
          }
          await finishActivePart();
          continue;
        }
        const chunk = result.value instanceof Uint8Array
          ? result.value
          : new Uint8Array(result.value);
        if (!chunk.byteLength) continue;
        const remaining = activePart.length - activeDelivered;
        const output = chunk.byteLength > remaining
          ? chunk.subarray(0, remaining)
          : chunk;
        activeDelivered += output.byteLength;
        controller.enqueue(output);
        if (activeDelivered >= activePart.length) {
          await finishActivePart();
        }
        return;
      }
    },
    async cancel() {
      finished = true;
      await cancelAll();
    },
  });

  return {
    body,
    total: plan.reduce((sum, part) => sum + part.length, 0),
    timing: `ordered;${Date.now() - startedAt}ms;window=${plan.length}`,
  };
}

// 有界、按序的 Range 管道：按 512KB 分块，初始两路，只有首块完成且第二块
// 在启动预算内完整到达时才扩到最多四块。当前块边收边发给播放器，后续块在
// 后台预取；任何时刻都按原始字节顺序输出。
// 某块中途短读/断流时，从尚未收到的偏移改走单 Range 续传；续传仍失败则让
// 响应体报错，由播放器重试整段。绝不能把截断或错位的数据当成完整分片下发。
// 注意：这里不能先 await 把整段读完再返回，否则 4MB 分片的首字节要等十几秒，
// HLS 播放器会超时、重试并跳过该段，表现就是“卡顿 + 花屏 + 跳段”。
async function openRollingParallelMediaRangeStream(
  start,
  end,
  fetchRange,
  options = {},
) {
  const plan = mediaParallelRangePlan(start, end, options);
  if (!plan || typeof fetchRange !== "function") {
    return { error: "not-planned" };
  }
  const host = String(options.host || "");
  if (!mediaParallelRangeHostAllowed(host)) {
    return { error: "host-disabled" };
  }
  const expectedValidator = mediaRangeValidator(
    options.rangeValidator?.kind,
    options.rangeValidator?.value,
  );
  if (!expectedValidator) return { error: "validator-unavailable" };
  const releaseFanout = MEDIA_PARALLEL_RANGE_COORDINATOR.tryAcquire(host);
  if (!releaseFanout) {
    return { error: "fanout-busy" };
  }
  const expectedTotal = Math.floor(Number(options.expectedTotal) || 0);
  const startedAt = Date.now();
  const maxWindowSize = Math.min(
    plan.length,
    Math.max(
      MEDIA_PARALLEL_RANGE_MIN_WINDOW,
      Math.floor(Number(options.window) || MEDIA_PARALLEL_RANGE_WINDOW),
    ),
  );
  let windowSize = Math.min(plan.length, MEDIA_PARALLEL_RANGE_MIN_WINDOW);
  const states = new Array(plan.length);
  const openPromises = new Map();
  let currentIndex = 0;
  let currentState = null;
  let currentReader = null;
  let currentBuffered = null;
  let currentBufferedOffset = 0;
  let currentDelivered = 0;
  let currentAttempts = 0;
  let nextOpenIndex = 0;
  let aborted = false;
  let finished = false;
  let fanoutReleased = false;
  let lastFailure = "";
  let abortListener = null;

  const releaseFanoutLease = () => {
    if (fanoutReleased) return;
    fanoutReleased = true;
    releaseFanout();
  };
  const waitForOpenStagger = () =>
    new Promise((resolve) => setTimeout(resolve, mediaParallelRangeOpenStaggerMs));

  const cancelReader = async (reader) => {
    if (!reader) return;
    try {
      await reader.cancel();
    } catch {}
  };
  const cancelState = async (state) => {
    if (!state) return;
    await cancelReader(state.prefetchReader);
    state.prefetchReader = null;
    try {
      await state.response?.body?.cancel?.();
    } catch {}
    state.response = null;
    state.prefetchBytes = null;
  };
  const cancelAll = async () => {
    aborted = true;
    await cancelReader(currentReader);
    currentReader = null;
    await Promise.all(states.filter(Boolean).map(cancelState));
    await Promise.allSettled(
      states.filter(Boolean).map((state) => state.prefetchPromise),
    );
    for (const state of states) {
      if (!state) continue;
      state.response = null;
      state.prefetchBytes = null;
      state.prefetchPromise = null;
    }
    releaseFanoutLease();
  };
  const detachAbortListener = () => {
    if (!abortListener || !options.signal?.removeEventListener) return;
    options.signal.removeEventListener("abort", abortListener);
    abortListener = null;
  };
  if (options.signal?.aborted) {
    await cancelAll();
    return { error: "client-aborted" };
  }
  if (options.signal?.addEventListener) {
    abortListener = () => {
      if (finished || aborted) return;
      aborted = true;
      void cancelAll();
    };
    options.signal.addEventListener("abort", abortListener, { once: true });
  }
  const fail = async (error, response = null) => {
    await cancelAll();
    noteMediaParallelRangeFailure(host, error);
    return {
      error,
      status: response?.status || 0,
      contentRange: response?.headers?.get("content-range") || "",
    };
  };
  const openPart = (index) => {
    if (openPromises.has(index)) return openPromises.get(index);
    const promise = (async () => {
      const part = plan[index];
      let response = null;
      const partStartedAt = Date.now();
      try {
        response = await fetchRange(
          `bytes=${part.start}-${part.end}`,
          expectedValidator,
        );
      } catch (error) {
        return {
          part,
          response: null,
          headerMs: Date.now() - partStartedAt,
          failure: `fetch-error-${error?.name || "unknown"}`,
        };
      }
      if (aborted) {
        try {
          await response?.body?.cancel?.();
        } catch {}
        return {
          part,
          response: null,
          headerMs: Date.now() - partStartedAt,
          failure: "aborted",
        };
      }
      const failure = parallelMediaRangePartFailure(
        response,
        part,
        expectedTotal,
        expectedValidator,
      );
      return {
        part,
        response,
        headerMs: Date.now() - partStartedAt,
        failure,
        prefetchBytes: null,
        prefetchComplete: false,
        prefetchError: "",
        prefetchReader: null,
        prefetchPromise: null,
      };
    })();
    openPromises.set(index, promise);
    return promise;
  };
  const loadPart = async (index) => {
    if (!states[index]) states[index] = await openPart(index);
    return states[index];
  };
  // 后续块完整预取到固定 512KB 缓冲。短读只续传缺失区间，最多三次尝试；
  // 调用方在激活该块时再等待这个 promise，因此不会阻塞当前块的发送。
  const prefetchPart = (index) => {
    if (index >= plan.length) return;
    const state = states[index];
    if (!state || state.failure || state.prefetchPromise) return;
    state.prefetchPromise = (async () => {
      const bytes = new Uint8Array(state.part.length);
      let delivered = 0;
      let response = state.response;
      for (
        let attempt = 0;
        attempt < MEDIA_PARALLEL_RANGE_MAX_ATTEMPTS;
        attempt += 1
      ) {
        if (aborted) break;
        if (attempt > 0 || !response) {
          const retryStart = state.part.start + delivered;
          const retryPart = {
            start: retryStart,
            end: state.part.end,
            length: state.part.end - retryStart + 1,
          };
          if (retryPart.length <= 0) break;
          try {
            response = await fetchRange(
              `bytes=${retryPart.start}-${retryPart.end}`,
              expectedValidator,
            );
          } catch (error) {
            state.prefetchError = `fetch-error-${
              error?.name || "unknown"
            }`;
            response = null;
            continue;
          }
          if (aborted) {
            try {
              await response?.body?.cancel?.();
            } catch {}
            response = null;
            break;
          }
          const failure = parallelMediaRangePartFailure(
            response,
            retryPart,
            expectedTotal,
            expectedValidator,
          );
          if (failure) {
            state.prefetchError = failure;
            try {
              await response?.body?.cancel?.();
            } catch {}
            response = null;
            continue;
          }
        }
        if (!response?.body) {
          state.prefetchError = "no-body";
          response = null;
          continue;
        }
        const reader = response.body.getReader();
        state.prefetchReader = reader;
        let completed = false;
        try {
          while (delivered < state.part.length) {
            const result = await readMediaStreamChunk(
              reader,
              mediaStreamIdleTimeoutMs,
            );
            if (result.done) break;
            const chunk = result.value instanceof Uint8Array
              ? result.value
              : new Uint8Array(result.value);
            if (!chunk.byteLength) continue;
            const remaining = state.part.length - delivered;
            const output = chunk.byteLength > remaining
              ? chunk.subarray(0, remaining)
              : chunk;
            bytes.set(output, delivered);
            delivered += output.byteLength;
            if (delivered >= state.part.length) {
              completed = true;
              try {
                await reader.cancel("parallel range complete");
              } catch {}
              break;
            }
          }
        } catch (error) {
          state.prefetchError = `read-error-${error?.name || "unknown"}`;
        } finally {
          state.prefetchReader = null;
          if (completed) {
            try {
              reader.releaseLock();
            } catch {}
          } else {
            await cancelReader(reader);
          }
        }
        if (completed) break;
        state.prefetchError = state.prefetchError ||
          `short-read-${delivered}/${state.part.length}`;
        response = null;
      }
      state.prefetchBytes = bytes.subarray(0, delivered);
      state.prefetchComplete = !aborted &&
        delivered === state.part.length;
      return state;
    })().catch((error) => {
      state.prefetchError = `read-error-${error?.name || "unknown"}`;
      state.prefetchBytes = new Uint8Array(0);
      state.prefetchComplete = false;
      return state;
    });
  };
  // 初始只开两路，并在请求起点之间留出短间隔。响应头必须全部有效后才开始
  // 向下游发送，任何一路不兼容都可以安全回退到调用方原有的单连接。
  const initialCount = Math.min(windowSize, plan.length);
  nextOpenIndex = initialCount;
  const initialPromises = [loadPart(0)];
  for (let index = 1; index < initialCount; index += 1) {
    await waitForOpenStagger();
    initialPromises.push(loadPart(index));
  }
  const initial = await Promise.all(initialPromises);
  if (aborted) {
    await cancelAll();
    return { error: "aborted" };
  }
  const invalid = initial.find((state) => state.failure);
  if (invalid) {
    return fail(
      invalid.failure || "invalid-response",
      invalid.response,
    );
  }
  // 当前块边读边发，窗口内其余块并行预取。
  for (let index = 1; index < initialCount; index += 1) {
    prefetchPart(index);
  }

  const resetCurrent = () => {
    currentState = null;
    currentReader = null;
    currentBuffered = null;
    currentBufferedOffset = 0;
    currentDelivered = 0;
    currentAttempts = 0;
  };
  const openFutureWindow = async () => {
    const target = Math.min(plan.length - 1, currentIndex + windowSize - 1);
    const opening = [];
    while (nextOpenIndex <= target) {
      const index = nextOpenIndex;
      nextOpenIndex += 1;
      opening.push(loadPart(index).then((state) => {
        if (aborted) return cancelState(state);
        if (state.failure) return;
        prefetchPart(index);
      }).catch(() => {}));
      if (nextOpenIndex <= target) await waitForOpenStagger();
    }
    await Promise.all(opening);
  };
  const maybeExpandWindow = async () => {
    if (windowSize >= maxWindowSize || plan.length <= windowSize) return;
    // Expand only after the first chunk has been fully delivered and the second
    // 512KB chunk arrived within the startup budget. One slow hop keeps the
    // session at two connections instead of multiplying pressure.
    if (currentIndex !== 1) return;
    if (
      Date.now() - startedAt >
        mediaParallelRangeExpandWindowMs
    ) {
      return;
    }
    const second = states[1];
    if (!second || second.failure || !second.prefetchPromise) return;
    await second.prefetchPromise;
    if (
      aborted ||
      !second.prefetchComplete ||
      second.prefetchBytes?.byteLength !== second.part.length ||
      Date.now() - startedAt > mediaParallelRangeExpandWindowMs
    ) {
      return;
    }
    windowSize = maxWindowSize;
  };
  const finishCurrent = async () => {
    const completedState = currentState;
    await cancelReader(currentReader);
    resetCurrent();
    if (completedState) {
      completedState.response = null;
      completedState.prefetchBytes = null;
      completedState.prefetchPromise = null;
    }
    currentIndex += 1;
    await maybeExpandWindow();
    // Only after the stability decision may the window grow from two to four.
    await openFutureWindow();
  };
  const activateCurrent = async () => {
    const state = states[currentIndex] || await loadPart(currentIndex);
    if (aborted) return false;
    if (state.failure) {
      lastFailure = state.failure;
      return false;
    }
    resetCurrent();
    currentState = state;
    if (currentIndex === 0) {
      currentReader = state.response.body.getReader();
      currentAttempts = 1;
      return true;
    }
    if (!state.prefetchPromise) prefetchPart(currentIndex);
    await state.prefetchPromise;
    if (aborted) return false;
    if (
      !state.prefetchComplete ||
      state.prefetchBytes?.byteLength !== state.part.length
    ) {
      lastFailure = state.prefetchError ||
        `short-read-${state.prefetchBytes?.byteLength || 0}/${state.part.length}`;
      return false;
    }
    currentBuffered = state.prefetchBytes;
    currentDelivered = currentBuffered.byteLength;
    currentAttempts = MEDIA_PARALLEL_RANGE_MAX_ATTEMPTS;
    return true;
  };
  const retryCurrentPart = async () => {
    if (
      aborted ||
      !currentState ||
      currentDelivered >= currentState.part.length ||
      currentAttempts >= MEDIA_PARALLEL_RANGE_MAX_ATTEMPTS
    ) {
      return false;
    }
    await cancelReader(currentReader);
    currentReader = null;
    currentAttempts += 1;
    const retryStart = currentState.part.start + currentDelivered;
    const retryPart = {
      start: retryStart,
      end: currentState.part.end,
      length: currentState.part.end - retryStart + 1,
    };
    let response = null;
    try {
      response = await fetchRange(
        `bytes=${retryPart.start}-${retryPart.end}`,
        expectedValidator,
      );
    } catch (error) {
      lastFailure = `fetch-error-${error?.name || "unknown"}`;
      return false;
    }
    if (finished) {
      try {
        await response?.body?.cancel?.();
      } catch {}
      return false;
    }
    const failure = parallelMediaRangePartFailure(
      response,
      retryPart,
      expectedTotal,
      expectedValidator,
    );
    if (failure) {
      lastFailure = failure;
      try {
        await response?.body?.cancel?.();
      } catch {}
      return false;
    }
    currentReader = response.body.getReader();
    return true;
  };

  const body = new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (finished) {
          controller.close();
          return;
        }
        if (!currentState) {
          if (currentIndex >= plan.length) {
            finished = true;
            noteMediaParallelRangeSuccess(host);
            releaseFanoutLease();
            controller.close();
            return;
          }
          if (!await activateCurrent()) {
            await cancelAll();
            noteMediaParallelRangeFailure(host, lastFailure);
            controller.error(new Error("parallel media range unavailable"));
            return;
          }
        }

        if (currentBuffered) {
          const length = Math.min(
            64 * 1024,
            currentBuffered.byteLength - currentBufferedOffset,
          );
          if (length > 0) {
            const chunk = currentBuffered.subarray(
              currentBufferedOffset,
              currentBufferedOffset + length,
            );
            currentBufferedOffset += length;
            controller.enqueue(chunk);
            if (currentBufferedOffset >= currentBuffered.byteLength) {
              await finishCurrent();
            }
            return;
          }
          await finishCurrent();
          continue;
        }

        for (;;) {
          if (aborted) return;
          if (!currentReader) {
            if (currentAttempts >= MEDIA_PARALLEL_RANGE_MAX_ATTEMPTS) {
              await cancelAll();
              noteMediaParallelRangeFailure(host, lastFailure);
              controller.error(
                new Error(
                  `parallel media range interrupted: ${currentIndex}`,
                ),
              );
              return;
            }
            if (!await retryCurrentPart()) continue;
          }
          let result;
          try {
            result = await readMediaStreamChunk(
              currentReader,
              mediaStreamIdleTimeoutMs,
            );
          } catch {
            lastFailure = "read-error-stream";
            currentReader = null;
            continue;
          }
          if (result.done) {
            currentReader = null;
            if (currentDelivered < currentState.part.length) {
              lastFailure =
                `short-read-${currentDelivered}/${currentState.part.length}`;
              continue;
            }
            await finishCurrent();
            return;
          }
          const chunk = result.value instanceof Uint8Array
            ? result.value
            : new Uint8Array(result.value);
          if (!chunk.byteLength) continue;
          const remaining = currentState.part.length - currentDelivered;
          const output = chunk.byteLength > remaining
            ? chunk.subarray(0, remaining)
            : chunk;
          currentDelivered += output.byteLength;
          controller.enqueue(output);
          if (currentDelivered >= currentState.part.length) {
            await finishCurrent();
          }
          return;
        }
      }
    },
    async cancel() {
      finished = true;
      detachAbortListener();
      await cancelAll();
    },
  });
  return {
    body,
    total: plan.reduce((sum, part) => sum + part.length, 0),
    timing: `streamed;${Date.now() - startedAt}ms;window=${windowSize};chunks=${
      plan.length
    }`,
  };
}

// 带空闲超时地把上游响应体整段读完。
//  - complete=false 表示中途断流或长时间不吐字节（挂死连接）：调用方必须按
//    失败处理。旧实现直接 await upstream.arrayBuffer()，挂死连接会一直吊着这次
//    请求（最后客户端弹 Connection timeout），而 chunked 上游断流时 arrayBuffer()
//    会把半段数据当成完整响应返回，正是“花屏 + 跳段”的来源。
async function readMediaBodyFullyWithIdleTimeout(
  upstream,
  expectedBytes = 0,
  options = {},
) {
  const expected = Math.max(0, Math.floor(Number(expectedBytes) || 0));
  if (!upstream?.body) {
    return expected > 0
      ? { bytes: null, complete: false }
      : { bytes: new Uint8Array(), complete: true };
  }
  const reader = upstream.body.getReader();
  options.onReader?.(reader);
  // 并行 Range 已知每个子块的精确长度。直接预分配目标缓冲区可以避免
  // “先累积若干 chunk，再复制到最终 Uint8Array”造成的双份内存峰值；在
  // Cloudflare Workers 上多个 HLS 分片并发时，这部分峰值会直接放大 1102。
  const exact = expected > 0 ? new Uint8Array(expected) : null;
  const chunks = exact ? null : [];
  let total = 0;
  try {
    for (;;) {
      const result = await readMediaStreamChunk(reader, mediaStreamIdleTimeoutMs);
      if (result.done) break;
      const chunk = result.value instanceof Uint8Array
        ? result.value
        : new Uint8Array(result.value);
      if (!chunk.byteLength) continue;
      if (exact) {
        if (total + chunk.byteLength > expected) {
          try {
            await reader.cancel("media range exceeded declared length");
          } catch {}
          return { bytes: null, complete: false };
        }
        exact.set(chunk, total);
      } else {
        chunks.push(chunk);
      }
      total += chunk.byteLength;
    }
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {}
    return { bytes: null, complete: false };
  }
  if (exact) {
    if (total !== expected) return { bytes: null, complete: false };
    return { bytes: exact, complete: true };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, complete: true };
}

// 部分 MP4/普通媒体上游会忽略客户端 Range 的结束位置，把请求点后面的整段
// 文件都发回来。播放器拿到的 Content-Range 却远大于实际需要的 1KB/几 MB，
// 表现为读取失控、卡顿、退出时连接被拖挂。这里在代理出口把响应体截到
// 客户端请求的精确区间，并同步修正响应头。
function trimMediaRangeResponseBody(upstream, request, headers, options = {}) {
  const rangeHeader = request.headers.get("range");
  const rangeValidator =
    mediaRangeValidator(
      options.rangeValidator?.kind,
      options.rangeValidator?.value,
    ) ||
    mediaRangeValidatorFromHeaders(upstream.headers);
  const contentRange = parseMediaContentRange(
    headers.get("content-range") || "",
  );
  const requestMatch = /^bytes=(\d+)-(\d+)$/i.exec(
    String(rangeHeader || "").trim(),
  );
  const requestedStart = requestMatch ? Number(requestMatch[1]) : NaN;
  const requestedEnd = requestMatch ? Number(requestMatch[2]) : NaN;
  if (
    !contentRange ||
    !Number.isSafeInteger(requestedStart) ||
    !Number.isSafeInteger(requestedEnd) ||
    requestedStart < contentRange.start ||
    requestedEnd < requestedStart ||
    requestedEnd > contentRange.end ||
    requestedEnd >= contentRange.end
  ) {
    return { body: upstream.body, status: upstream.status };
  }

  headers.set(
    "content-range",
    `bytes ${requestedStart}-${requestedEnd}/${contentRange.total ?? "*"}`,
  );
  headers.set("content-length", String(requestedEnd - requestedStart + 1));
  headers.delete("transfer-encoding");

  if (!upstream.body) return { body: null, status: 206 };
  const body = resumableExactMediaStreamBody(
    upstream.body,
    requestedEnd - requestedStart + 1,
    {
      absoluteStart: contentRange.start,
      skipBytes: requestedStart - contentRange.start,
      expectedTotal: contentRange.total ?? 0,
      fetchRange: options.fetchRange ||
        mediaContinuationFetcherFor(upstream),
      rangeValidator,
      signal: options.signal,
      maxResumes: options.maxResumes,
    },
  );
  return {
    body,
    status: 206,
  };
}

function embeddedTsMappedResponse(upstream, metadata, range, options = {}) {
  if (
    !upstream.body ||
    mediaResponseBodyIsEncoded(upstream.headers) ||
    upstream.headers.get(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER) === "1"
  ) {
    return null;
  }
  const headers = new Headers();
  for (const name of [
    "accept-ranges",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "no-store");
  headers.set("content-length", String(range.end - range.start + 1));
  headers.set(
    "content-range",
    `bytes ${range.start}-${range.end}/${
      metadata.upstreamTotal - metadata.prefixLength
    }`,
  );
  headers.set("content-type", metadata.contentType || "video/mp2t");
  headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
  const upstreamRange = parseMediaContentRange(
    upstream.headers.get("content-range") || "",
  );
  const mappedStart = range.start + metadata.prefixLength;
  const absoluteStart = upstreamRange?.start ?? mappedStart;
  const rangeValidator =
    mediaRangeValidator(
      options.rangeValidator?.kind,
      options.rangeValidator?.value,
    ) ||
    mediaRangeValidatorFromMetadata(metadata) ||
    mediaRangeValidatorFromHeaders(upstream.headers);
  const body = resumableExactMediaStreamBody(
    upstream.body,
    range.end - range.start + 1,
    {
      absoluteStart,
      skipBytes: Math.max(0, mappedStart - absoluteStart),
      expectedTotal: metadata.upstreamTotal,
      fetchRange: options.fetchRange ||
        mediaContinuationFetcherFor(upstream),
      rangeValidator,
      signal: options.signal,
      maxResumes: options.maxResumes,
    },
  );
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

function normalizedMediaSegmentBytes(bytes, contentType = "") {
  const embeddedOffset = embeddedMpegTsOffset(bytes);
  if (embeddedOffset < 0) {
    return {
      bytes,
      contentType,
      embedded: false,
    };
  }
  return {
    bytes: embeddedOffset > 0 ? bytes.slice(embeddedOffset) : bytes,
    contentType: "video/mp2t",
    embedded: true,
  };
}

function mediaRecordResponse(record, request) {
  if (!record?.bytes) return null;
  const headers = new Headers();
  for (const [name, value] of record.headers || []) {
    headers.set(name, value);
  }
  headers.set("content-length", String(record.bytes.byteLength));
  if (record.contentRange) {
    headers.set("content-range", record.contentRange);
  } else {
    headers.delete("content-range");
  }
  return new Response(record.bytes, {
    status: record.status || 200,
    statusText: record.statusText || "OK",
    headers,
  });
}

async function bufferMediaSegmentResponse(upstream, sourceUrl) {
  const originalContentType = String(
    upstream.headers.get("content-type") || "",
  ).split(";")[0].trim().toLowerCase();

  // 带空闲超时地整段读完（见 readMediaBodyFullyWithIdleTimeout）。上游挂死或
  // chunked 断流都返回 truncated，调用方不会再把它当完整分片下发/缓存。
  const buffered = await readMediaBodyFullyWithIdleTimeout(upstream);
  if (!buffered.complete || !buffered.bytes) {
    return { truncated: true };
  }
  const bytes = buffered.bytes;
  const expectedUpstreamBytes = expectedUpstreamBodyBytes(upstream.headers);
  if (
    expectedUpstreamBytes > 0 &&
    bytes.byteLength !== expectedUpstreamBytes
  ) {
    // 即使截断长度刚好满足 MPEG-TS 包对齐，也不能把声明区间之外的数据
    // 当成完整分片：一旦写入缓存，后续重试会一直播放同一段坏数据。
    return {
      expectedUpstreamBytes,
      receivedUpstreamBytes: bytes.byteLength,
      truncated: true,
    };
  }
  const errorDocument = mediaPayloadLooksLikeErrorDocument(
    bytes,
    originalContentType,
  );
  const embeddedOffset = embeddedMpegTsOffset(bytes);
  const normalized = normalizedMediaSegmentBytes(bytes, originalContentType);
  // 剥掉 PNG/图片外壳后如果是一段 MPEG-TS，就必须包对齐；对不齐说明上游把
  // 分片截断了，返回 truncated 让上层重取或回可重试错误，而不是喂半段数据。
  const truncated = mpegTsStreamTruncated(normalized.bytes);
  let pathname = "";
  try {
    pathname = new URL(sourceUrl).pathname;
  } catch {}
  const imageCandidate = originalContentType.startsWith("image/") ||
    HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname);

  const headers = new Headers();
  for (const name of [
    "accept-ranges",
    "content-type",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("content-length", String(bytes.byteLength));
  headers.set(
    "content-type",
    normalized.contentType || originalContentType || "application/octet-stream",
  );
  const upstreamContentRange = upstream.headers.get("content-range") || "";
  const contentRange = normalized.embedded && upstreamContentRange
    ? adjustedContentRangeAfterPrefix(
      upstreamContentRange,
      embeddedOffset,
      normalized.bytes.byteLength,
    )
    : upstreamContentRange;
  if (!normalized.embedded) {
    for (const name of ["etag", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  headers.set("accept-ranges", "bytes");

  // 只有完整的 200 响应才能作为本地断点续传缓存；真实图片、错误响应和
  // 上游自行返回的 206 仍原样返回，避免把 PNG 前缀当成完整视频分片。
  const rangeable = !errorDocument &&
    upstream.ok &&
    upstream.status === 200 &&
    !(imageCandidate && !normalized.embedded);
  const cacheable = rangeable &&
    !truncated &&
    bytes.byteLength > 0 &&
    bytes.byteLength <= MAX_CACHED_MEDIA_SEGMENT_BYTES;

  return {
    record: {
      bytes: normalized.bytes,
      headers: [...headers.entries()],
      status: upstream.status,
      statusText: upstream.statusText,
      contentRange,
      rangeable,
    },
    cacheable,
    embeddedOffset,
    errorDocument,
    originalContentType,
    truncated,
  };
}

async function readMediaResponsePrefix(upstream, maxBytes) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 0));
  if (!upstream.body) {
    return { bytes: new Uint8Array(), complete: true };
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  let complete = false;
  try {
    while (total < limit) {
      const result = await reader.read();
      if (result.done) {
        complete = true;
        break;
      }
      const chunk = result.value instanceof Uint8Array
        ? result.value
        : new Uint8Array(result.value);
      const remaining = limit - total;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.slice(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    if (!complete) {
      try {
        await reader.cancel();
      } catch {}
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, complete };
}

// 与 readMediaResponsePrefix 不同，这里不能为了探测前缀而取消上游流：
// 探测完成后还要把“已经读到的前缀”和剩余字节原样交给客户端。
async function readMediaResponsePrefixKeepingReader(body, maxBytes) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 0));
  if (!body) {
    return {
      bytes: new Uint8Array(),
      reader: null,
      complete: true,
      remainder: null,
    };
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let complete = false;
  let remainder = null;
  try {
    while (total < limit) {
      const result = await reader.read();
      if (result.done) {
        complete = true;
        break;
      }
      const chunk = result.value instanceof Uint8Array
        ? result.value
        : new Uint8Array(result.value);
      const remaining = limit - total;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.slice(0, remaining));
        total += remaining;
        remainder = chunk.slice(remaining);
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {}
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, reader, complete, remainder };
}

function streamMediaBodyWithPrefix(
  prefix,
  remainder,
  reader,
  complete,
  options = {},
) {
  const expectedBytes = Math.max(
    0,
    Math.floor(Number(options.expectedBytes) || 0),
  );
  const cacheLimit = Math.max(
    0,
    Math.floor(Number(options.cacheLimit) || 0),
  );
  const cacheKey = options.cacheKey || "";
  const cacheHeaders = options.cacheHeaders instanceof Headers
    ? options.cacheHeaders
    : new Headers();
  const cacheStatus = Number(options.cacheStatus) || 200;
  const cacheStatusText = String(options.cacheStatusText || "OK");
  const cacheContentRange = String(options.cacheContentRange || "");
  const expectMpegTs = options.expectMpegTs === true;
  const canCache = Boolean(
    cacheKey &&
    expectedBytes > 0 &&
    cacheLimit > 0 &&
    expectedBytes <= cacheLimit,
  );
  const cacheBytes = canCache ? new Uint8Array(expectedBytes) : null;
  let cacheOffset = 0;

  const appendCache = (chunk) => {
    if (!cacheBytes || !chunk?.byteLength) return;
    if (cacheOffset + chunk.byteLength > cacheBytes.byteLength) {
      cacheOffset = -1;
      return;
    }
    cacheBytes.set(chunk, cacheOffset);
    cacheOffset += chunk.byteLength;
  };

  const storeCache = () => {
    if (
      !cacheBytes ||
      cacheOffset < 0 ||
      cacheOffset !== cacheBytes.byteLength
    ) {
      return;
    }
    MEDIA_SEGMENT_BODY_CACHE.write(cacheKey, {
      bytes: cacheBytes,
      headers: [...cacheHeaders.entries()],
      status: cacheStatus,
      statusText: cacheStatusText,
      contentRange: cacheContentRange,
      rangeable: true,
    });
  };

  const validateComplete = (delivered) => {
    if (
      expectedBytes === 0 &&
      expectMpegTs &&
      mpegTsLengthTruncated(delivered)
    ) {
      throw new Error(
        `media segment truncated: ${delivered}B not MPEG-TS aligned`,
      );
    }
  };

  const initialBody = mediaBodyFromInitialChunks(
    prefix,
    remainder,
    reader,
    complete,
  );
  return resumableExactMediaStreamBody(initialBody, expectedBytes, {
    absoluteStart: options.absoluteStart,
    expectedTotal: options.expectedTotal,
    fetchRange: options.fetchRange,
    rangeValidator: options.rangeValidator,
    maxResumes: options.maxResumes,
    signal: options.signal,
    validateChunk: options.validateChunk,
    onChunk: appendCache,
    validateComplete,
    onComplete: storeCache,
  });
}

async function streamEmbeddedTsMediaResponse(upstream, sourceUrl, options = {}) {
  if (!upstream?.body) return null;
  const rangeValidator =
    mediaRangeValidator(
      options.rangeValidator?.kind,
      options.rangeValidator?.value,
    ) ||
    mediaRangeValidatorFromHeaders(upstream.headers);
  const originalContentType = String(
    upstream.headers.get("content-type") || "",
  ).split(";")[0].trim().toLowerCase();
  const prefixResult = await readMediaResponsePrefixKeepingReader(
    upstream.body,
    REMOTE_MEDIA_PROBE_BYTES,
  );
  const prefix = prefixResult.bytes;
  if (
    mediaPayloadLooksLikeErrorDocument(prefix, originalContentType)
  ) {
    try {
      await prefixResult.reader?.cancel?.();
    } catch {}
    return {
      errorDocument: true,
      response: mediaUpstreamInvalidResponse(),
    };
  }

  const embeddedOffset = embeddedMpegTsOffset(prefix);
  // fetch 会自动解压响应体。压缩响应不能沿用上游 Content-Length /
  // Content-Range 推导剥离后的长度，否则客户端会按错误长度提前截断，
  // 表现为播放卡住或花屏。这里只对未压缩响应做精确长度映射。
  const contentEncoded = mediaResponseBodyIsEncoded(upstream.headers);
  const upstreamBodyBytes = contentEncoded
    ? 0
    : expectedUpstreamBodyBytes(upstream.headers);
  const parsedUpstreamRange = contentEncoded
    ? null
    : parseMediaContentRange(
      upstream.headers.get("content-range") || "",
    );
  const sourceStart = parsedUpstreamRange?.start ?? 0;
  const sourceTotal = parsedUpstreamRange?.total ??
    (
      upstream.status === 200 && upstreamBodyBytes > 0
        ? upstreamBodyBytes
        : 0
    );
  if (embeddedOffset < 0) {
    const headers = mediaProxyResponseHeaders(upstream);
    // 这里已经检查过前 512 字节并确认不是伪 TS 分片。带上内部标记，
    // 避免 proxyMediaResponse 再次把同一个流送进剥壳探测。
    headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
    const body = streamMediaBodyWithPrefix(
      prefix,
      prefixResult.remainder,
      prefixResult.reader,
      prefixResult.complete,
      {
        cacheKey: "",
        cacheLimit: 0,
        expectedBytes: upstreamBodyBytes,
        expectedTotal: sourceTotal,
        absoluteStart: sourceStart,
        fetchRange: options.fetchRange,
        rangeValidator,
        signal: options.signal,
      },
    );
    return {
      embedded: false,
      response: new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      }),
    };
  }

  const normalizedBodyBytes = upstreamBodyBytes > 0
    ? Math.max(0, upstreamBodyBytes - embeddedOffset)
    : 0;
  const upstreamTotal = upstreamBodyBytes > 0 ? upstreamBodyBytes : null;
  const cacheKey = upstream.status === 200
    ? String(options.cacheKey || "")
    : "";
  if (cacheKey && upstreamTotal) {
    const metadata = mediaSegmentPrefixMetadata(
      embeddedOffset,
      upstreamTotal,
      "video/mp2t",
      rangeValidator,
    );
    if (metadata) {
      MEDIA_SEGMENT_PREFIX_CACHE.write(cacheKey, metadata);
    }
  }
  const headers = mediaProxyResponseHeaders(upstream);
  headers.set("accept-ranges", "bytes");
  headers.set("content-type", "video/mp2t");
  headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
  headers.delete("etag");
  headers.delete("last-modified");
  if (!contentEncoded && normalizedBodyBytes > 0) {
    headers.set("content-length", String(normalizedBodyBytes));
  } else {
    headers.delete("content-length");
  }

  const upstreamContentRange = contentEncoded
    ? ""
    : upstream.headers.get("content-range") || "";
  if (
    !contentEncoded &&
    upstream.status === 206 &&
    upstreamContentRange &&
    normalizedBodyBytes > 0
  ) {
    const adjusted = adjustedContentRangeAfterPrefix(
      upstreamContentRange,
      embeddedOffset,
      normalizedBodyBytes,
    );
    if (adjusted) {
      headers.set("content-range", adjusted);
    } else {
      headers.delete("content-range");
    }
  } else {
    headers.delete("content-range");
  }

  const normalizedPrefix = embeddedOffset > 0
    ? prefix.slice(embeddedOffset)
    : prefix;
  // 已确认是 MPEG-TS（embeddedOffset>=0 找到过包序列）。当上游不给
  // Content-Length（normalizedBodyBytes=0）时，靠包对齐兜底检测截断。
  const cacheOptions = {
    expectedBytes: normalizedBodyBytes,
    expectedTotal: sourceTotal,
    absoluteStart: sourceStart + embeddedOffset,
    fetchRange: options.fetchRange,
    rangeValidator,
    signal: options.signal,
    expectMpegTs: true,
    cacheKey,
    cacheLimit: MAX_CACHED_MEDIA_SEGMENT_BYTES,
    cacheHeaders: headers,
    cacheStatus: upstream.status,
    cacheStatusText: upstream.statusText,
  };
  let body = null;
  // 整段伪 TS 请求（HLS 播放器通常直接 GET 整段）是单连接限速的最大受害者：
  // 4.1MB 的分片单连接要 60~70 秒，而这一段只有 10 秒时长。这里用已经探测到
  // 的真实长度把 TS 负载（去掉图片前缀后的部分）按固定上限并行拉回来，再按
  // 顺序交给同一套“长度 + 包对齐 + 缓存”逻辑下发。并行失败就继续用原来这条
  // 已经建好的单连接流，行为与旧实现完全一致。
  if (
    mediaParallelRangeEnabled &&
    !options.parallelTransportDisabled &&
    typeof options.fetchParallelRange === "function" &&
    upstream.status === 200 &&
    !contentEncoded &&
    upstreamTotal > 0 &&
    normalizedBodyBytes > 0
  ) {
    const parallel = await openRollingParallelMediaRangeStream(
      embeddedOffset,
      upstreamTotal - 1,
      options.fetchParallelRange,
      {
        expectedTotal: upstreamTotal,
        rangeValidator,
        host: options.parallelHost || "",
        signal: options.signal,
      },
    );
    if (parallel?.total === normalizedBodyBytes) {
      headers.set(
        MEDIA_PARALLEL_RANGE_HEADER,
        `hit;${parallel.timing || ""}`,
      );
      try {
        await prefixResult.reader?.cancel?.();
      } catch {}
      body = streamMediaBodyWithPrefix(
        parallel.body ? new Uint8Array(0) : parallel.bytes,
        null,
        parallel.body ? parallel.body.getReader() : null,
        !parallel.body,
        // 并行管道本身已经按段占用最多 8MB。再复制一份完整分片到本地缓存会在
        // 多个 HLS 请求重叠时把内存峰值翻倍，正是 1102 的高风险来源。
        { ...cacheOptions, cacheKey: "", cacheLimit: 0 },
      );
    } else {
      headers.set(
        MEDIA_PARALLEL_RANGE_HEADER,
        `fallback-${parallel?.error || "null"}`,
      );
    }
  }
  if (!body) {
    body = streamMediaBodyWithPrefix(
      normalizedPrefix,
      prefixResult.remainder,
      prefixResult.reader,
      prefixResult.complete,
      cacheOptions,
    );
  }
  return {
    embedded: true,
    prefixLength: embeddedOffset,
    upstreamTotal,
    response: new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    }),
  };
}

// HEAD 请求在伪 HLS 分片上必须给出与 GET 一致的语义头部。上游把 TS 装在
// PNG/图片外壳里：Content-Type 是 image/png，Content-Length 还包含外壳前缀。
// 若原样转发，播放器在取流前先发一次 HEAD 时会看到 image/png，直接判定
// “这不是视频”，表现就是花屏 / 跳段 / 一直加载中。这里复用前缀缓存；未命中
// 时只回源探测前 REMOTE_MEDIA_PROBE_BYTES 字节（不下载整段），算出真实类型和
// 长度后写进缓存。探测失败时至少把类型纠正为 video/mp2t，绝不把图片类型透传。
async function probeEmbeddedTsSegmentMetadata(
  sourceUrl,
  request,
  env,
  options,
  cacheKey,
) {
  const fetchImpl = typeof options?.fetchImpl === "function"
    ? options.fetchImpl
    : fetch;
  try {
    const probeHeaders = mediaProxyRequestHeaders(request, env, sourceUrl, {});
    clearMediaRangeRequestConditions(probeHeaders);
    probeHeaders.set(
      "range",
      `bytes=0-${Math.max(0, REMOTE_MEDIA_PROBE_BYTES - 1)}`,
    );
    const probe = await fetchWithTimeout(
      fetchImpl,
      sourceUrl,
      { method: "GET", headers: probeHeaders, redirect: "follow" },
      MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS,
    );
    const prefix = await readMediaResponsePrefix(
      probe,
      REMOTE_MEDIA_PROBE_BYTES,
    );
    const offset = embeddedMpegTsOffset(prefix.bytes);
    const range = parseMediaContentRange(
      probe.headers.get("content-range") || "",
    );
    const contentLength = Number(probe.headers.get("content-length"));
    const complete = prefix.complete ||
      (probe.status === 200 &&
        Number.isSafeInteger(contentLength) &&
        contentLength === prefix.bytes.byteLength);
    const total = range?.total ??
      (probe.status === 200 && Number.isSafeInteger(contentLength)
        ? contentLength
        : complete
          ? prefix.bytes.byteLength
          : null);
    const rangeStartsAtZero = !range || range.start === 0;
    if (offset >= 0 && total && rangeStartsAtZero) {
      const metadata = mediaSegmentPrefixMetadata(
        offset,
        total,
        "video/mp2t",
        mediaRangeValidatorFromHeaders(probe.headers),
      );
      if (metadata) {
        if (cacheKey) MEDIA_SEGMENT_PREFIX_CACHE.write(cacheKey, metadata);
        return metadata;
      }
    }
  } catch {}
  return null;
}

async function applyEmbeddedTsHeadHeaders(
  upstream,
  sourceUrl,
  request,
  env,
  options,
  headers,
) {
  headers.set("content-type", "video/mp2t");
  headers.set("accept-ranges", "bytes");
  headers.delete("etag");
  headers.delete("last-modified");
  headers.delete("content-range");
  const cacheKey = mediaSegmentCacheKey(sourceUrl);
  let metadata = MEDIA_SEGMENT_PREFIX_CACHE.read(cacheKey) || null;
  if (!metadata) {
    metadata = await probeEmbeddedTsSegmentMetadata(
      sourceUrl,
      request,
      env,
      options,
      cacheKey,
    );
  }
  const length = metadata && metadata.upstreamTotal > 0
    ? Math.max(0, metadata.upstreamTotal - metadata.prefixLength)
    : 0;
  if (length > 0) {
    headers.set("content-length", String(length));
  } else {
    headers.delete("content-length");
  }
  return headers;
}

function responseFromBufferedBytes(upstream, bytes) {
  const headers = new Headers(upstream.headers);
  headers.delete("content-encoding");
  headers.set("content-length", String(bytes.byteLength));
  return new Response(bytes, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

function mediaSegmentRecordHeaders(upstream, byteLength) {
  const headers = new Headers();
  for (const name of [
    "accept-ranges",
    "content-type",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("content-length", String(byteLength));
  headers.set("accept-ranges", "bytes");
  return headers;
}

function mediaRecordHeader(record, name) {
  if (!record?.headers) return null;
  for (const [headerName, value] of record.headers) {
    if (String(headerName).toLowerCase() === name.toLowerCase()) {
      return String(value);
    }
  }
  return null;
}

function mediaRecordHasValidator(record) {
  return Boolean(
    mediaRecordHeader(record, "etag") ||
    mediaRecordHeader(record, "last-modified"),
  );
}

function mediaEtagListMatches(value, etag) {
  if (!value || !etag) return false;
  const target = String(etag).trim();
  return String(value).split(",").some((candidate) => {
    const item = candidate.trim();
    if (item === "*") return true;
    return item.replace(/^W\//i, "") === target.replace(/^W\//i, "");
  });
}

function mediaCacheConditionalDecision(record, request) {
  if (!record || !request?.headers) return "use";
  const etag = mediaRecordHeader(record, "etag");
  const lastModified = mediaRecordHeader(record, "last-modified");

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) {
    if (!etag) return "bypass";
    if (mediaEtagListMatches(ifNoneMatch, etag)) return "not-modified";
  } else {
    const ifModifiedSince = request.headers.get("if-modified-since");
    if (ifModifiedSince) {
      const since = Date.parse(ifModifiedSince);
      const modified = Date.parse(lastModified || "");
      if (!Number.isFinite(since) || !Number.isFinite(modified)) {
        return "bypass";
      }
      if (modified <= since) return "not-modified";
    }
  }

  const ifRange = request.headers.get("if-range");
  if (!ifRange) return "use";
  const value = ifRange.trim();
  if (/^(?:W\/)?"/.test(value)) {
    if (!etag) return "bypass";
    const strongMatch =
      !/^W\//i.test(value) &&
      !/^W\//i.test(etag) &&
      value === etag;
    return strongMatch ? "use" : "bypass";
  }
  const rangeDate = Date.parse(value);
  const modified = Date.parse(lastModified || "");
  if (
    !Number.isFinite(rangeDate) ||
    !Number.isFinite(modified) ||
    modified > rangeDate
  ) {
    return "bypass";
  }
  return "use";
}

function mediaSegmentRecordForBytes(upstream, bytes) {
  const headers = mediaSegmentRecordHeaders(upstream, bytes.byteLength);
  return {
    bytes,
    headers: [...headers.entries()],
    status: upstream.status,
    statusText: upstream.statusText,
    rangeable: true,
  };
}

async function streamCompleteMediaSegmentResponse(
  upstream,
  cacheKey,
  options = {},
) {
  if (
    upstream.status !== 200 ||
    !upstream.body ||
    mediaResponseBodyIsEncoded(upstream.headers)
  ) {
    return null;
  }
  const contentLength = Number(upstream.headers.get("content-length"));
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    return null;
  }
  const contentType = upstream.headers.get("content-type") || "";
  if (mediaContentTypeLooksLikeErrorDocument(contentType)) {
    try {
      await upstream.body.cancel();
    } catch {}
    return mediaUpstreamInvalidResponse();
  }

  const shouldCache = Boolean(
    cacheKey &&
    contentLength <= MAX_CACHED_MEDIA_SEGMENT_BYTES,
  );
  const cacheBytes = shouldCache ? new Uint8Array(contentLength) : null;
  let cacheOffset = 0;
  let stored = false;
  const store = () => {
    if (stored || !cacheBytes || cacheOffset !== cacheBytes.byteLength) return;
    stored = true;
    MEDIA_SEGMENT_BODY_CACHE.write(
      cacheKey,
      mediaSegmentRecordForBytes(upstream, cacheBytes),
    );
  };
  const body = resumableExactMediaStreamBody(upstream.body, contentLength, {
    absoluteStart: 0,
    expectedTotal: contentLength,
    fetchRange: options.fetchRange,
    rangeValidator:
      mediaRangeValidator(
        options.rangeValidator?.kind,
        options.rangeValidator?.value,
      ) ||
      mediaRangeValidatorFromHeaders(upstream.headers),
    signal: options.signal,
    validateChunk: (chunk, offset) => {
      if (
        offset === 0 &&
        mediaPayloadLooksLikeErrorDocument(chunk, contentType)
      ) {
        throw new Error("upstream media error document");
      }
    },
    onChunk: (chunk, offset) => {
      if (!cacheBytes) return;
      if (offset + chunk.byteLength > cacheBytes.byteLength) {
        throw new Error("media segment length exceeded");
      }
      cacheBytes.set(chunk, offset);
      cacheOffset = offset + chunk.byteLength;
    },
    onComplete: store,
  });
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: mediaProxyResponseHeaders(upstream),
  });
}

function cachedMediaSegmentResponse(record, request) {
  if (!record?.bytes) return null;
  const headers = new Headers(record.headers || []);
  headers.set("accept-ranges", "bytes");
  const conditionalDecision = mediaCacheConditionalDecision(record, request);
  if (conditionalDecision === "bypass") return null;
  if (conditionalDecision === "not-modified") {
    headers.delete("content-range");
    headers.set("cache-control", "no-store");
    headers.set("content-length", "0");
    return new Response(null, {
      status: 304,
      statusText: "Not Modified",
      headers,
    });
  }
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader || record.rangeable === false || record.status !== 200) {
    return mediaRecordResponse(record, request);
  }

  const range = parseSingleByteRange(rangeHeader, record.bytes.byteLength);
  // Malformed or unsupported ranges are allowed to fall back to the complete
  // representation. An empty response here would make the player abandon an
  // otherwise valid segment.
  if (!range || range.invalid) return mediaRecordResponse(record, request);
  if (range.unsatisfiable) {
    headers.set("content-range", `bytes */${record.bytes.byteLength}`);
    headers.set("content-length", "0");
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers,
    });
  }
  const body = record.bytes.slice(range.start, range.end + 1);
  headers.set(
    "content-range",
    `bytes ${range.start}-${range.end}/${record.bytes.byteLength}`,
  );
  headers.set("content-length", String(body.byteLength));
  headers.set("cache-control", "no-store");
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

function bufferedMediaResultResponse(result, request) {
  if (result?.errorDocument) return mediaUpstreamInvalidResponse();
  if (result?.response) return result.response;
  if (result?.record) {
    return cachedMediaSegmentResponse(result.record, request);
  }
  return null;
}

// Range 缓存键：同一分片的不同 Range 分开缓存，互不影响。
function mediaSegmentRangeCacheKey(cacheKey, rangeHeader) {
  return `${cacheKey}|range|${String(rangeHeader || "").trim().toLowerCase()}`;
}

// 把上游 206 响应的元数据（Content-Range / Content-Type / ETag 等）连同
// 这一段 Range 的字节一起记下来，供“完全相同的 Range”本地重放。
function mediaRangeRecordForBytes(upstream, bytes) {
  const headers = mediaSegmentRecordHeaders(upstream, bytes.byteLength);
  const contentRange = upstream.headers.get("content-range") || "";
  if (contentRange) {
    headers.set("content-range", contentRange);
  }
  // Range 响应是临时的：本地内存缓存就够，别让 Cloudflare 再存一份。
  headers.set("cache-control", "no-store");
  return {
    bytes,
    headers: [...headers.entries()],
    status: upstream.status,
    statusText: upstream.statusText,
    contentRange,
    rangeable: true,
  };
}

// 推断“这段响应体本应有多少字节”，用来识别上游中途断流（短读）：
//  - 有 content-length 且响应体没被压缩 → 就是 content-length；
//  - 上游是 chunked（不给 content-length）的 206 → 用 content-range 算
//    end - start + 1。实测 GetAV 分片就是这种：响应头声明
//    “bytes 0-2744239/2744240”，实际只送 866890 字节就结束。
// 拿不到任何长度信息时返回 0，表示“无从判断”，不做截断检查。
function expectedUpstreamBodyBytes(headers) {
  if (!headers || mediaResponseBodyIsEncoded(headers)) return 0;
  const contentLength = Number(headers.get("content-length"));
  if (Number.isSafeInteger(contentLength) && contentLength > 0) {
    return contentLength;
  }
  const range = parseMediaContentRange(headers.get("content-range") || "");
  if (range) {
    const length = range.end - range.start + 1;
    if (Number.isSafeInteger(length) && length > 0) return length;
  }
  return 0;
}

// Range 响应“边透传边缓存”：
//  - 字节一到就转发给客户端（首个字节 = 上游 TTFB），不再等整段下载完；
//  - 完整读完后写进 Range 缓存，完全相同的 Range 下次直接本地命中；
//  - 只有体积不超过上限的 Range 才缓存（Range 分块通常 ~1 MB），超限只透传。
function teeMediaRangeResponseBody(
  upstream,
  rangeKey,
  maxBytes,
  options = {},
) {
  if (!upstream.body) return upstream;
  const contentLength = Number(upstream.headers.get("content-length"));
  const contentRange = parseMediaContentRange(
    upstream.headers.get("content-range") || "",
  );
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const hasValidator = Boolean(
    upstream.headers.get("etag") || upstream.headers.get("last-modified"),
  );
  const rangeValidator =
    mediaRangeValidator(
      options.rangeValidator?.kind,
      options.rangeValidator?.value,
    ) ||
    mediaRangeValidatorFromHeaders(upstream.headers);
  const expectedBytes = expectedUpstreamBodyBytes(upstream.headers);
  const cacheableBytes = contentLength > 0 ? contentLength : expectedBytes;
  const shouldCache = hasValidator &&
    Number.isSafeInteger(cacheableBytes) &&
    cacheableBytes > 0 &&
    cacheableBytes <= limit;
  const buffer = shouldCache ? new Uint8Array(cacheableBytes) : null;
  let offset = 0;
  let stored = false;
  const contentType = upstream.headers.get("content-type") || "";
  const store = () => {
    if (stored || !buffer || offset !== buffer.byteLength) return;
    stored = true;
    MEDIA_SEGMENT_RANGE_CACHE.write(
      rangeKey,
      mediaRangeRecordForBytes(upstream, buffer),
    );
  };
  const body = resumableExactMediaStreamBody(upstream.body, expectedBytes, {
    absoluteStart: contentRange?.start ?? 0,
    expectedTotal: contentRange?.total ?? 0,
    fetchRange: options.fetchRange,
    rangeValidator,
    signal: options.signal,
    validateChunk: (chunk, delivered) => {
      if (
        delivered === 0 &&
        mediaPayloadLooksLikeErrorDocument(chunk, contentType)
      ) {
        throw new Error("upstream media error document");
      }
    },
    onChunk: (chunk, delivered) => {
      if (!buffer) return;
      if (delivered + chunk.byteLength > buffer.byteLength) {
        throw new Error("media range length exceeded");
      }
      buffer.set(chunk, delivered);
      offset = delivered + chunk.byteLength;
    },
    onComplete: store,
  });
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: mediaProxyResponseHeaders(upstream),
  });
}

async function fetchMediaUpstreamResponse(
  request,
  sourceUrl,
  env,
  fetchImpl,
  options = {},
) {
  const headers = mediaProxyRequestHeaders(request, env, sourceUrl, options);
  const usesMediaSegmentCache = requestUsesMediaSegmentCache(
    request,
    sourceUrl,
    options,
  );
  const requestUrl = new URL(request.url);
  // 隐藏诊断开关：只用于线上 A/B 对比单连接与并行 Range，不写回 HLS 清单。
  const parallelTransportDisabled =
    requestUrl.searchParams.get("_parallel") === "0";
  const requestEncrypted = requestUrl.searchParams.get("encrypted") === "1";
  const needsEmbeddedTsNormalization =
    mediaSegmentNeedsEmbeddedTsNormalization(sourceUrl, requestEncrypted);
  const headersTimeoutMs = positiveEnvMilliseconds(
    env,
    "MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS",
    MEDIA_UPSTREAM_HEADERS_TIMEOUT_MS,
  );
  const headersDeadline = Number(options.headersDeadline) > 0
    ? Number(options.headersDeadline)
    : 0;
  const headersAttemptTimeoutMs = positiveEnvMilliseconds(
    env,
    "MEDIA_UPSTREAM_HEADERS_ATTEMPT_TIMEOUT_MS",
    MEDIA_UPSTREAM_HEADERS_ATTEMPT_TIMEOUT_MS,
  );
  const headersMaxAttempts = Math.max(
    1,
    Math.min(2, Math.floor(
      positiveEnvMilliseconds(
        env,
        "MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS",
        MEDIA_UPSTREAM_HEADERS_MAX_ATTEMPTS,
      ),
    )),
  );
  const upstreamTimeoutResponse = () => new Response(null, {
    status: 504,
    statusText: "Gateway Timeout",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      [MEDIA_UPSTREAM_TIMEOUT_HEADER]: "1",
    },
  });
  const requestAbortedResponse = () => new Response(null, {
    status: 499,
    statusText: "Client Closed Request",
    headers: {
      "cache-control": "no-store",
      [MEDIA_UPSTREAM_TIMEOUT_HEADER]: "client-aborted",
    },
  });
  const requestWasAborted = () => request.signal?.aborted === true;
  const mediaUpstreamHost = mediaUpstreamHostOf(sourceUrl);
  // 单次尝试：只负责“拿到响应头”，超时/连接中断都折算成合成的 504。
  const fetchUpstreamOnce = async (
    requestHeaders,
    attemptBudgetMs,
    requestDeadline,
  ) => {
    const gateWaitMs = requestDeadline > 0
      ? Math.max(0, requestDeadline - Date.now())
      : MEDIA_UPSTREAM_CONNECTION_WAIT_MS;
    let releaseLease;
    try {
      releaseLease = await MEDIA_UPSTREAM_SCHEDULER.acquire(
        mediaUpstreamHost,
        env,
        {
          waitMs: gateWaitMs,
          signal: request.signal,
        },
      );
    } catch (error) {
      if (requestWasAborted() || error?.name === "AbortError") {
        return requestAbortedResponse();
      }
      return upstreamTimeoutResponse();
    }
    const remainingMs = requestDeadline > 0
      ? Math.min(attemptBudgetMs, requestDeadline - Date.now())
      : attemptBudgetMs;
    if (remainingMs <= 0) {
      releaseLease();
      return upstreamTimeoutResponse();
    }
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        sourceUrl,
        {
          method: request.method,
          headers: requestHeaders,
          redirect: "follow",
          signal: request.signal,
        },
        remainingMs,
      );
      return leaseMediaUpstreamResponseBody(response, releaseLease);
    } catch (error) {
      // 连接被中断、DNS 失败、上游不回响应头 —— 统一按“这条线路不可用”处理。
      releaseLease();
      if (requestWasAborted()) {
        return requestAbortedResponse();
      }
      return upstreamTimeoutResponse();
    }
  };
  // “这次响应值不值得换条连接重试”：只重试明确的边缘限流/网关错误。
  // 502 常由 CDN 边缘瞬时换节点产生，恢复后第二次通常可成功；500/501
  // 等其他普通上游错误仍直接返回，避免把上游故障放大成重试风暴。
  const isRetryableUpstreamResponse = (response) => {
    if (!response) return true;
    if (response.headers.get(MEDIA_UPSTREAM_TIMEOUT_HEADER)) return true;
    return response.status === 502 ||
      response.status === 503 ||
      response.status === 504 ||
      response.status === 524;
  };

  // 一次媒体请求内“等响应头”的循环：
  //   - 每条线路的总预算 = min(headersTimeoutMs(6s), 本次播放剩余的换线预算)；
  //   - 预算内切成最多 3 次短尝试（每次 ≤2.5s），任一次拿到响应头就返回；
  //   - “超时”和“上游 5xx”都算可重试：抖动恢复后第 2 次通常就成功，
  //     播放器不会再看到 7 秒长尾，也不会因为一次 5xx 直接弹 Playback failed。
  // 旧实现是“总预算一次性交给一次 fetch”，抖动要干等满 6 秒才 504，
  // 且合成的超时被 fetchUpstreamWithRetry 判成“不可重试”，一次抖动就报废整条线路。
  const fetchUpstream = async (requestHeaders = headers) => {
    const deadline = Math.min(
      headersDeadline > 0 ? headersDeadline : Number.POSITIVE_INFINITY,
      Date.now() + headersTimeoutMs,
    );
    let lastResponse = null;
    for (let attempt = 0; attempt < headersMaxAttempts; attempt += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const attemptBudgetMs = Math.min(headersAttemptTimeoutMs, remainingMs);
      const response = await fetchUpstreamOnce(
        requestHeaders,
        attemptBudgetMs,
        deadline,
      );
      lastResponse = response;
      if (!isRetryableUpstreamResponse(response)) {
        return response;
      }
      try {
        await response?.body?.cancel?.();
      } catch {}
      if (attempt + 1 >= headersMaxAttempts) break;
      const retryAfterMs = retryAfterMilliseconds(response.headers);
      const waitMs = Math.min(
        Math.max(MEDIA_UPSTREAM_RETRY_DELAY_MS, retryAfterMs),
        Math.max(0, deadline - Date.now() - 1),
      );
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    return lastResponse ?? upstreamTimeoutResponse();
  };
  // 上游 5xx / 连接抖动都在 fetchUpstream 内部按“短尝试 + 重试”处理，
  // 这里保留别名，调用方语义不变。
  const fetchUpstreamRaw = (requestHeaders = headers) =>
    fetchUpstream(requestHeaders);
  let fetchMediaContinuationRange = null;
  let fetchMediaParallelRange = null;
  const fetchUpstreamWithRetry = async (requestHeaders = headers) => {
    const response = await fetchUpstreamRaw(requestHeaders);
    rememberMediaContinuationFetcher(
      response,
      fetchMediaContinuationRange,
    );
    return rememberMediaParallelRangeTransport(
      response,
      fetchMediaParallelRange,
      mediaUpstreamHost,
    );
  };
  fetchMediaContinuationRange = (start, end, expectedValidator = null) => {
    const continuationStart = Math.floor(Number(start));
    const continuationEnd = Math.floor(Number(end));
    if (
      !Number.isSafeInteger(continuationStart) ||
      !Number.isSafeInteger(continuationEnd) ||
      continuationStart < 0 ||
      continuationEnd < continuationStart
    ) {
      return Promise.reject(new Error("invalid media continuation range"));
    }
    const continuationHeaders = new Headers(headers);
    clearMediaRangeRequestConditions(continuationHeaders);
    continuationHeaders.set(
      "range",
      `bytes=${continuationStart}-${continuationEnd}`,
    );
    continuationHeaders.set("accept-encoding", "identity");
    setMediaRangeIfRangeHeader(continuationHeaders, expectedValidator);
    // Use the same per-host/global scheduler and transient retry loop as the
    // original request. Calling fetch() directly here would bypass both.
    return fetchUpstreamRaw(continuationHeaders);
  };
  // 服务端并行 Range 用的取数函数：沿用同一条线路的请求头（origin / referer /
  // user-agent），只替换 Range。条件请求头必须去掉，否则内部换区间的请求会被
  // 上游按“条件不满足”回 304 / 空体。
  //
  // 这个函数必须在“不启用分段缓存”的提前返回之前创建。直接播放路径和
  // 无扩展名媒体不会走下面的缓存分支，但它们仍可能在 proxyMediaResponse()
  // 中识别出 PNG/font 外壳里的 TS；如果这里还是 null，响应就登记不到并行
  // Range 传输能力，只能退回单连接。
  fetchMediaParallelRange = (rangeHeader, expectedValidator = null) => {
    const parallelHeaders = new Headers(headers);
    clearMediaRangeRequestConditions(parallelHeaders);
    parallelHeaders.set("range", rangeHeader);
    parallelHeaders.set("accept-encoding", "identity");
    // A CDN may redirect the same signed URL to different object replicas. If
    // the probe exposed a validator, require every Range to refer to that same
    // representation. A mismatch is handled as an incompatible Range response
    // and falls back to one ordered stream.
    setMediaRangeIfRangeHeader(parallelHeaders, expectedValidator);
    return fetchUpstreamWithRetry(parallelHeaders);
  };
  const fetchParallelRange = fetchMediaParallelRange;
  const parallelHost = mediaUpstreamHostOf(sourceUrl);

  // 虚拟 HLS 子分片：清单里已经把一条伪 TS 分片拆成 vsplit 条等长子区间。
  // 这里把虚拟偏移映射回「PNG / 字体外壳之后」的真实上游字节。任一环节
  // 不能证明区间精确时直接落回原有整段逻辑，绝不拼接错位数据。
  const virtualPart = normalizeHlsVirtualPart({
    split: requestUrl.searchParams.get(HLS_VIRTUAL_SPLIT_COUNT_PARAM),
    part: requestUrl.searchParams.get(HLS_VIRTUAL_SPLIT_PART_PARAM),
  });
  if (virtualPart && requestEncrypted === false) {
    let virtualPath = "";
    try {
      virtualPath = new URL(sourceUrl).pathname;
    } catch {}
    if (hlsVirtualSplitPathEligible(virtualPath)) {
      const virtualCacheKey = mediaSegmentCacheKey(sourceUrl);
      let virtualMetadata = MEDIA_SEGMENT_PREFIX_CACHE.read(virtualCacheKey);
      if (!virtualMetadata) {
        const probeHeaders = new Headers(headers);
        clearMediaRangeRequestConditions(probeHeaders);
        probeHeaders.set(
          "range",
          `bytes=0-${Math.max(0, REMOTE_MEDIA_PROBE_BYTES - 1)}`,
        );
        const probe = await fetchUpstreamWithRetry(probeHeaders);
        const probePrefix = await readMediaResponsePrefix(
          probe,
          REMOTE_MEDIA_PROBE_BYTES,
        );
        const probeOffset = embeddedMpegTsOffset(probePrefix.bytes);
        const probeRange = parseMediaContentRange(
          probe.headers.get("content-range") || "",
        );
        const probeLength = Number(probe.headers.get("content-length"));
        const probeTotal = probeRange?.total ??
          (probe.status === 200 &&
            Number.isSafeInteger(probeLength)
            ? probeLength
            : null);
        if (
          probeOffset >= 0 &&
          probeTotal &&
          (!probeRange || probeRange.start === 0)
        ) {
          virtualMetadata = mediaSegmentPrefixMetadata(
            probeOffset,
            probeTotal,
            "video/mp2t",
            mediaRangeValidatorFromHeaders(probe.headers),
          );
          if (virtualMetadata) {
            MEDIA_SEGMENT_PREFIX_CACHE.write(
              virtualCacheKey,
              virtualMetadata,
            );
          }
        }
      }

      const virtualValidator = mediaRangeValidatorFromMetadata(virtualMetadata);
      if (virtualMetadata && virtualValidator) {
        const virtualTotal = virtualMetadata.upstreamTotal -
          virtualMetadata.prefixLength;
        const partBounds = hlsVirtualPartBounds(virtualPart, virtualTotal);
        if (partBounds) {
          const requestedRangeHeader = request.headers.get("range");
          const virtualRange = requestedRangeHeader
            ? parseSingleByteRange(requestedRangeHeader, partBounds.length)
            : { start: 0, end: partBounds.length - 1 };
          if (virtualRange?.unsatisfiable) {
            return new Response(null, {
              status: 416,
              statusText: "Range Not Satisfiable",
              headers: {
                "accept-ranges": "bytes",
                "content-length": "0",
                "content-range": `bytes */${partBounds.length}`,
              },
            });
          }
          if (
            virtualRange &&
            !virtualRange.invalid &&
            virtualRange.start >= 0 &&
            virtualRange.end < partBounds.length
          ) {
            const mappedStart = virtualMetadata.prefixLength +
              partBounds.start + virtualRange.start;
            const mappedEnd = virtualMetadata.prefixLength +
              partBounds.start + virtualRange.end;
            const expectedLength = virtualRange.end - virtualRange.start + 1;
            const mappedHeaders = new Headers(headers);
            for (const name of [
              "if-match",
              "if-range",
              "if-none-match",
              "if-modified-since",
            ]) {
              mappedHeaders.delete(name);
            }
            mappedHeaders.set("range", `bytes=${mappedStart}-${mappedEnd}`);
            mappedHeaders.set("accept-encoding", "identity");
            setMediaRangeIfRangeHeader(mappedHeaders, virtualValidator);
            const partUpstream = await fetchUpstreamWithRetry(mappedHeaders);
            const partRange = parseMediaContentRange(
              partUpstream.headers.get("content-range") || "",
            );
            const partLength = Number(
              partUpstream.headers.get("content-length"),
            );
            const partRangeMatches = partRange &&
              partRange.start === mappedStart &&
              partRange.end === mappedEnd &&
              partRange.total === virtualMetadata.upstreamTotal;
            const partLengthMatches = !Number.isSafeInteger(partLength) ||
              partLength === expectedLength;
            const partValidatorFailure =
              mediaRangeResponseValidatorFailure(
                partUpstream.headers,
                virtualValidator,
              );
            if (
              partUpstream.status === 206 &&
              partUpstream.body &&
              !mediaResponseBodyIsEncoded(partUpstream.headers) &&
              partRangeMatches &&
              partLengthMatches &&
              !partValidatorFailure &&
              !mediaContentTypeLooksLikeErrorDocument(
                partUpstream.headers.get("content-type") || "",
              )
            ) {
              const responseHeaders = mediaProxyResponseHeaders(partUpstream);
              responseHeaders.set("accept-ranges", "bytes");
              responseHeaders.set("cache-control", "no-store");
              responseHeaders.set("content-type", "video/mp2t");
              responseHeaders.set("content-length", String(expectedLength));
              responseHeaders.set(
                MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER,
                "1",
              );
              responseHeaders.set(
                HLS_VIRTUAL_SPLIT_HEADER,
                `hit;${virtualPart.part + 1}/${virtualPart.split}`,
              );
              if (requestedRangeHeader) {
                responseHeaders.set(
                  "content-range",
                  `bytes ${virtualRange.start}-${virtualRange.end}/${
                    partBounds.length
                  }`,
                );
              } else {
                responseHeaders.delete("content-range");
              }
              return new Response(
                resumableExactMediaStreamBody(
                  partUpstream.body,
                  expectedLength,
                  {
                    absoluteStart: mappedStart,
                    expectedTotal: virtualMetadata.upstreamTotal,
                    fetchRange: fetchMediaContinuationRange,
                    rangeValidator: virtualValidator,
                    signal: request.signal,
                  },
                ),
                {
                  status: requestedRangeHeader ? 206 : 200,
                  statusText: requestedRangeHeader
                    ? "Partial Content"
                    : "OK",
                  headers: responseHeaders,
                },
              );
            }
            try {
              await partUpstream.body?.cancel();
            } catch {}
            if (partValidatorFailure) {
              MEDIA_SEGMENT_PREFIX_CACHE.forget(virtualCacheKey);
            }
          }
        }
      }
    }
  }

  if (!usesMediaSegmentCache) {
    return fetchUpstreamWithRetry();
  }

  const cacheKey = mediaSegmentCacheKey(sourceUrl);
  const cached = MEDIA_SEGMENT_BODY_CACHE.read(cacheKey);
  if (cached) {
    const response = cachedMediaSegmentResponse(cached, request);
    if (response) return response;
  }

  if (usesMediaSegmentCache && !needsEmbeddedTsNormalization) {
    if (request.headers.has("range")) {
      // Range 请求原样透传给上游：首个字节 = 上游 TTFB，多个 Range 并行下载
      // （多线程加速 / 断点续传）不会被串行化成一条连接。完整收到这一段
      // Range 后缓存下来，完全相同的 Range 重试直接本地命中、不再回源。
      // 旧实现会先把整段分片完整下载再在内存里切片返回，首个字节要等整段
      // 下完（实测 GetAV 4K 分片 6.8 秒），播放因此一直卡。
      const rangeHeader = request.headers.get("range");
      const rangeKey = mediaSegmentRangeCacheKey(cacheKey, rangeHeader);
      const cachedRange = MEDIA_SEGMENT_RANGE_CACHE.read(rangeKey);
      if (cachedRange?.bytes && mediaRecordHasValidator(cachedRange)) {
        const response = cachedMediaSegmentResponse(cachedRange, request);
        if (response) return response;
        if (request.headers.has("if-range")) {
          MEDIA_SEGMENT_RANGE_CACHE.forget(rangeKey);
        }
      }
      // 同一分片的“整段下载”已经在进行（例如另一个没带 Range 的请求）：
      // 等它一次，避免同一分片被下载两遍。没有在下载时不做任何等待。
      if (MEDIA_SEGMENT_BODY_CACHE.hasPending(cacheKey)) {
        const buffered = await MEDIA_SEGMENT_BODY_CACHE.coalesce(
          cacheKey,
          async () => null,
        );
        if (buffered?.bytes) {
          const response = cachedMediaSegmentResponse(buffered, request);
          if (response) return response;
        }
      }
      const upstream = await fetchUpstreamWithRetry();
      if (
        upstream.status !== 206 ||
        mediaResponseBodyIsEncoded(upstream.headers)
      ) {
        upstream.headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
        return upstream;
      }
      if (
        mediaContentTypeLooksLikeErrorDocument(
          upstream.headers.get("content-type") || "",
        )
      ) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return mediaUpstreamInvalidResponse();
      }
      const rangeMatches = mediaRangeResponseMatchesRequest(
        rangeHeader,
        upstream.headers,
      );
      if (rangeMatches === false) {
        // 上游可能返回一个更大的 206 区间（例如把请求点后的整段 MP4 都发回
        // 来）。这不是媒体错误文档；交给 proxyMediaResponse 修剪成客户端
        // 请求的精确区间，同时不能写入 Range 缓存。
        const upstreamRange = parseMediaContentRange(
          upstream.headers.get("content-range") || "",
        );
        const requestedRange = parseSingleByteRange(
          rangeHeader,
          upstreamRange?.total ?? upstreamRange?.end + 1 ?? 0,
        );
        if (
          !upstreamRange ||
          !requestedRange ||
          requestedRange.invalid ||
          requestedRange.unsatisfiable ||
          upstreamRange.start > requestedRange.start ||
          upstreamRange.end < requestedRange.end
        ) {
          try {
            await upstream.body?.cancel();
          } catch {}
          MEDIA_SEGMENT_RANGE_CACHE.forget(rangeKey);
          return mediaUpstreamInvalidResponse();
        }
        MEDIA_SEGMENT_RANGE_CACHE.forget(rangeKey);
        upstream.headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
        return upstream;
      }
      upstream.headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
      return teeMediaRangeResponseBody(
        upstream,
        rangeKey,
        MAX_CACHED_MEDIA_SEGMENT_RANGE_BYTES,
        {
          fetchRange: fetchMediaContinuationRange,
          signal: request.signal,
        },
      );
    }
    // 非 Range 的整段请求：有 Content-Length 时走流式（能精确检测截断），
    // 否则整段缓冲并按 MPEG-TS 包对齐校验完整性。上游中途断流（chunked 断流
    // 时旧实现会静默把半段数据当完整分片下发）时换一条连接重取一次；仍失败就
    // 回可重试的 502，让播放器重试这一段，而不是解码出花屏 + 跳段。
    let bufferedResult = null;
    for (let attempt = 0; attempt < 2 && !bufferedResult; attempt += 1) {
      const upstream = await fetchUpstreamWithRetry();
      const response = await streamCompleteMediaSegmentResponse(
        upstream,
        cacheKey,
        {
          fetchRange: fetchMediaContinuationRange,
          signal: request.signal,
        },
      );
      if (response) return response;
      const result = await bufferMediaSegmentResponse(upstream, sourceUrl);
      if (result?.errorDocument) return mediaUpstreamInvalidResponse();
      if (!result?.truncated) {
        bufferedResult = result;
      }
    }
    if (!bufferedResult?.record) return mediaUpstreamInvalidResponse();
    if (bufferedResult.cacheable) {
      MEDIA_SEGMENT_BODY_CACHE.write(cacheKey, bufferedResult.record);
    }
    return cachedMediaSegmentResponse(bufferedResult.record, request);
  }

  const cacheEmbeddedTsResult = (
    result,
    upstreamContentRange = "",
    rangeValidator = null,
  ) => {
    if (!result?.record) return result;
    if (result.cacheable && !result.errorDocument) {
      MEDIA_SEGMENT_BODY_CACHE.write(cacheKey, result.record);
    }
    if (result.embeddedOffset >= 0) {
      const upstreamRange = parseMediaContentRange(upstreamContentRange);
      const rawLength = result.record.bytes.byteLength + result.embeddedOffset;
      const upstreamTotal = upstreamRange?.total ?? rawLength;
      const metadata = mediaSegmentPrefixMetadata(
        result.embeddedOffset,
        upstreamTotal,
        "video/mp2t",
        rangeValidator,
      );
      if (metadata) {
        MEDIA_SEGMENT_PREFIX_CACHE.write(cacheKey, metadata);
      }
    }
    return result;
  };

  const bufferFullEmbeddedTsResponse = () =>
    MEDIA_SEGMENT_BODY_CACHE.coalesce(cacheKey, async () => {
      const fullHeaders = new Headers(headers);
      fullHeaders.delete("range");
      const upstream = await fetchUpstreamWithRetry(fullHeaders);
      const result = await bufferMediaSegmentResponse(upstream, sourceUrl);
      return cacheEmbeddedTsResult(
        result,
        upstream.headers.get("content-range") || "",
        mediaRangeValidatorFromHeaders(upstream.headers),
      );
    });

  const requestedRangeHeader = request.headers.get("range");
  if (!requestedRangeHeader) {
    // 并行不可用时仍走原来的完整单连接流，保留所有旧站点的兼容行为。
    const fetchSingleConnectionResponse = async () => {
      const upstream = await fetchUpstreamWithRetry();
      const result = await streamEmbeddedTsMediaResponse(
        upstream,
        sourceUrl,
        {
          cacheKey,
          // 已经决定走单连接时，不能再让剥壳函数额外开四路 Range，否则
          // 一次客户端请求仍会同时占用五条上游连接。
          parallelTransportDisabled: true,
          fetchRange: fetchMediaContinuationRange,
          signal: request.signal,
        },
      );
      if (result?.response) return result.response;
      return upstream;
    };

    if (
      !mediaParallelRangeEnabled ||
      parallelTransportDisabled ||
      typeof fetchParallelRange !== "function"
    ) {
      return fetchSingleConnectionResponse();
    }

    // 热缓存直接使用已知的外壳偏移和上游总长度。冷缓存只探测 512 字节，
    // 绝不先下载整段再丢弃，否则播放器一次请求会占用五条上游连接。
    let metadata = MEDIA_SEGMENT_PREFIX_CACHE.read(cacheKey);
    if (!metadata) {
      const probeHeaders = new Headers(headers);
      clearMediaRangeRequestConditions(probeHeaders);
      probeHeaders.set(
        "range",
        `bytes=0-${Math.max(0, REMOTE_MEDIA_PROBE_BYTES - 1)}`,
      );
      const probe = await fetchUpstreamWithRetry(probeHeaders);
      let probeBodyClaimed = false;
      try {
        // 上游忽略 Range 时，这条 200 响应本身就是完整的单连接流。继续读取
        // 它并走旧版剥壳逻辑，不能再丢弃后重新请求一次；小分片和预热请求
        // 会因此稳定保持一次回源。
        if (probe.status === 200 && probe.body) {
          const replay = await streamEmbeddedTsMediaResponse(
            probe,
            sourceUrl,
            {
              cacheKey,
              parallelTransportDisabled: true,
              fetchRange: fetchMediaContinuationRange,
              signal: request.signal,
            },
          );
          if (replay?.response) {
            probeBodyClaimed = true;
            return replay.response;
          }
        }
        if (
          probe.status === 206 &&
          !mediaResponseBodyIsEncoded(probe.headers) &&
          !mediaContentTypeLooksLikeErrorDocument(
            probe.headers.get("content-type") || "",
          )
        ) {
          const probeRange = parseMediaContentRange(
            probe.headers.get("content-range") || "",
          );
          const expectedEnd = probeRange?.total
            ? Math.min(
              REMOTE_MEDIA_PROBE_BYTES - 1,
              probeRange.total - 1,
            )
            : -1;
          const expectedBytes = expectedEnd >= 0 ? expectedEnd + 1 : 0;
          const contentLength = Number(
            probe.headers.get("content-length"),
          );
          const contentLengthMatches =
            !probe.headers.has("content-length") ||
            (
              Number.isSafeInteger(contentLength) &&
              contentLength === expectedBytes
            );
          if (
            probeRange &&
            probeRange.start === 0 &&
            probeRange.end === expectedEnd &&
            expectedBytes > 0 &&
            contentLengthMatches
          ) {
            const probePrefix = await readMediaResponsePrefix(
              probe,
              REMOTE_MEDIA_PROBE_BYTES,
            );
            const probeOffset = embeddedMpegTsOffset(probePrefix.bytes);
            if (
              probePrefix.bytes.byteLength === expectedBytes &&
              probeOffset >= 0 &&
              !mediaPayloadLooksLikeErrorDocument(
                probePrefix.bytes,
                probe.headers.get("content-type") || "",
              )
            ) {
              metadata = mediaSegmentPrefixMetadata(
                probeOffset,
                probeRange.total,
                "video/mp2t",
                mediaRangeValidatorFromHeaders(probe.headers),
              );
              if (metadata) {
                MEDIA_SEGMENT_PREFIX_CACHE.write(cacheKey, metadata);
              }
              // 512 字节探测已经覆盖整个对象时没有后续 Range 可开。直接复用
              // 已读字节做类型/前缀规范化，避免小对象再发一次完整 GET。
              if (
                metadata &&
                probePrefix.bytes.byteLength === probeRange.total
              ) {
                const replayHeaders = new Headers(probe.headers);
                replayHeaders.delete("content-range");
                replayHeaders.set(
                  "content-length",
                  String(probeRange.total),
                );
                const replay = await streamEmbeddedTsMediaResponse(
                  new Response(probePrefix.bytes, {
                    status: 200,
                    statusText: "OK",
                    headers: replayHeaders,
                  }),
                  sourceUrl,
                  {
                    cacheKey,
                    parallelTransportDisabled: true,
                    fetchRange: fetchMediaContinuationRange,
                    signal: request.signal,
                  },
                );
                if (replay?.response) {
                  probeBodyClaimed = true;
                  return replay.response;
                }
              }
            }
          }
        }
      } catch {
        metadata = null;
      } finally {
        if (!probeBodyClaimed) {
          try {
            await probe.body?.cancel?.();
          } catch {}
        }
      }
    }

    if (metadata) {
      const parallel = await openRollingParallelMediaRangeStream(
        metadata.prefixLength,
        metadata.upstreamTotal - 1,
        fetchParallelRange,
        {
          expectedTotal: metadata.upstreamTotal,
          rangeValidator: mediaRangeValidatorFromMetadata(metadata),
          host: parallelHost,
          signal: request.signal,
        },
      );
      const response = embeddedTsParallelWholeResponse(parallel, metadata);
      if (response) return response;
    }

    return fetchSingleConnectionResponse();
  }

  let metadata = MEDIA_SEGMENT_PREFIX_CACHE.read(cacheKey);
  let probeBytes = null;
  let probeStatus = 0;
  if (!metadata) {
    const probeHeaders = new Headers(headers);
    clearMediaRangeRequestConditions(probeHeaders);
    probeHeaders.set(
      "range",
      `bytes=0-${Math.max(0, REMOTE_MEDIA_PROBE_BYTES - 1)}`,
    );
    const probe = await fetchUpstreamWithRetry(probeHeaders);
    const probePrefix = await readMediaResponsePrefix(
      probe,
      REMOTE_MEDIA_PROBE_BYTES,
    );
    probeBytes = probePrefix.bytes;
    probeStatus = probe.status;

    const probeOffset = embeddedMpegTsOffset(probeBytes);
    const probeRange = parseMediaContentRange(
      probe.headers.get("content-range") || "",
    );
    const contentLength = Number(probe.headers.get("content-length"));
    const probeComplete = probePrefix.complete ||
      (probe.status === 200 &&
        Number.isSafeInteger(contentLength) &&
        contentLength === probeBytes.byteLength);
    const upstreamTotal = probeRange?.total ??
      (probe.status === 200 && Number.isSafeInteger(contentLength)
        ? contentLength
        : probeComplete
          ? probeBytes.byteLength
          : null);
    const rangeStartsAtZero = !probeRange || probeRange.start === 0;
    if (probeOffset >= 0 && upstreamTotal && rangeStartsAtZero) {
      metadata = mediaSegmentPrefixMetadata(
        probeOffset,
        upstreamTotal,
        "video/mp2t",
        mediaRangeValidatorFromHeaders(probe.headers),
      );
      if (metadata) {
        MEDIA_SEGMENT_PREFIX_CACHE.write(cacheKey, metadata);
      }
    }

    if (!metadata) {
      const upstream = await fetchUpstreamWithRetry(headers);
      // 前缀探测已经消费/取消过响应体，这里必须用原始 Range 重新拉取；
      // 继续沿用探测 Range 会把分片开头返回给播放器的中段请求。
      upstream.headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
      return upstream;
    }

    if (probe.status === 200 && probeComplete) {
      const result = cacheEmbeddedTsResult(
        await bufferMediaSegmentResponse(
          responseFromBufferedBytes(probe, probeBytes),
          sourceUrl,
        ),
        probe.headers.get("content-range") || "",
        mediaRangeValidatorFromHeaders(probe.headers),
      );
      const response = bufferedMediaResultResponse(result, request);
      if (response) return response;
    }
  }

  const range = embeddedTsVirtualRange(requestedRangeHeader, metadata);
  if (!range || range.invalid) {
    const result = await bufferFullEmbeddedTsResponse();
    const response = bufferedMediaResultResponse(result, request);
    if (response) return response;
    return fetchUpstreamWithRetry();
  }
  if (range.unsatisfiable) {
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers: {
        "accept-ranges": "bytes",
        "content-length": "0",
        "content-range": `bytes */${
          metadata.upstreamTotal - metadata.prefixLength
        }`,
      },
    });
  }

  if (probeBytes && probeStatus === 206) {
    const probeStart = metadata.prefixLength + range.start;
    const probeEnd = metadata.prefixLength + range.end;
    if (
      probeStart >= metadata.prefixLength &&
      probeEnd < probeBytes.byteLength
    ) {
      return embeddedTsRangeResponse(
        probeBytes.slice(probeStart, probeEnd + 1),
        metadata,
        range,
      );
    }
  }

  const mappedStart = range.start + metadata.prefixLength;
  const mappedEnd = range.end + metadata.prefixLength;
  // 播放器有时会用一次 Range 请求取整段（bytes=0-）。这种大区间走单连接同样
  // 会被限速拖死，所以只对覆盖整段 90% 以上的 Range 做服务端并行。普通 seek /
  // 断点续传的小 Range 直接透传，绝不能在一次客户端 Range 里再套 2~4 路 Range。
  const requestedLength = range.end - range.start + 1;
  const virtualTotal = metadata.upstreamTotal - metadata.prefixLength;
  const parallelEligible = mediaParallelRangeEnabled &&
    !parallelTransportDisabled &&
    requestedLength >= Math.ceil(
      virtualTotal * MEDIA_PARALLEL_RANGE_FULL_REQUEST_RATIO,
    );
  const parallel = parallelEligible
    ? await openRollingParallelMediaRangeStream(
      mappedStart,
      mappedEnd,
      fetchParallelRange,
      {
        expectedTotal: metadata.upstreamTotal,
        rangeValidator: mediaRangeValidatorFromMetadata(metadata),
        host: parallelHost,
        signal: request.signal,
      },
    )
    : null;
  if (
    parallel &&
    (parallel.body || parallel.bytes) &&
    parallel.total === range.end - range.start + 1
  ) {
    return embeddedTsParallelRangeResponse(
      parallel,
      metadata,
      range,
    );
  }

  const metadataValidator = mediaRangeValidatorFromMetadata(metadata);
  const mappedHeaders = new Headers(headers);
  for (const name of [
    "if-match",
    "if-range",
    "if-none-match",
    "if-modified-since",
  ]) {
    mappedHeaders.delete(name);
  }
  mappedHeaders.set("range", embeddedTsMappedRange(range, metadata));
  mappedHeaders.set("accept-encoding", "identity");
  setMediaRangeIfRangeHeader(mappedHeaders, metadataValidator);
  const mappedUpstream = await fetchUpstreamWithRetry(mappedHeaders);
  const mappedRange = parseMediaContentRange(
    mappedUpstream.headers.get("content-range") || "",
  );
  const mappedLength = Number(mappedUpstream.headers.get("content-length"));
  const mappedRangeMatches = Boolean(
    mappedRange &&
    mappedRange.start === mappedStart &&
    mappedRange.end === mappedEnd &&
    mappedRange.total === metadata.upstreamTotal,
  );
  const mappedLengthMatches = !Number.isSafeInteger(mappedLength) ||
    mappedLength === range.end - range.start + 1;
  const mappedValidatorFailure = metadataValidator
    ? mediaRangeResponseValidatorFailure(
      mappedUpstream.headers,
      metadataValidator,
    )
    : "";
  if (
    mappedUpstream.status === 206 &&
    mappedRangeMatches &&
    mappedLengthMatches &&
    !mappedValidatorFailure
  ) {
    const response = embeddedTsMappedResponse(
      mappedUpstream,
      metadata,
      range,
      {
        fetchRange: fetchMediaContinuationRange,
        rangeValidator: metadataValidator,
        signal: request.signal,
      },
    );
    if (response) return response;
  }

  if (mappedUpstream.status === 200) {
    const fullValidatorFailure = metadataValidator
      ? mediaRangeResponseValidatorFailure(
        mappedUpstream.headers,
        metadataValidator,
      )
      : "";
    if (fullValidatorFailure) {
      MEDIA_SEGMENT_PREFIX_CACHE.forget(cacheKey);
      try {
        await mappedUpstream.body?.cancel();
      } catch {}
      const fallbackResult = await bufferFullEmbeddedTsResponse();
      const fallbackResponse = bufferedMediaResultResponse(
        fallbackResult,
        request,
      );
      if (fallbackResponse) return fallbackResponse;
      return fetchUpstreamWithRetry();
    }
    const result = cacheEmbeddedTsResult(
      await bufferMediaSegmentResponse(mappedUpstream, sourceUrl),
      mappedUpstream.headers.get("content-range") || "",
      mediaRangeValidatorFromHeaders(mappedUpstream.headers),
    );
    const response = bufferedMediaResultResponse(result, request);
    if (response) return response;
  } else {
    try {
      await mappedUpstream.body?.cancel();
    } catch {}
  }

  const result = await bufferFullEmbeddedTsResponse();
  const response = bufferedMediaResultResponse(result, request);
  if (response) return response;
  return fetchUpstreamWithRetry();
}

function mediaProxyResponseHeaders(upstream, options = {}) {
  const partialResponse = upstream.status === 206 ||
    Boolean(upstream.headers.get("content-range"));
  const cacheableMediaSegment = options.cacheableMediaSegment === true &&
    !partialResponse;
  const headers = new Headers({
    "access-control-allow-origin": "*",
    "access-control-expose-headers":
      "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
    "cache-control": cacheableMediaSegment
      ? `public, max-age=${MEDIA_SEGMENT_CACHE_MAX_AGE_SECONDS}, stale-while-revalidate=30`
      : "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const name of [
    "accept-ranges",
    "content-range",
    "content-type",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  if (upstream.headers.get(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER) === "1") {
    headers.set(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER, "1");
  }
  // 透传并行 Range 诊断头：内部响应（来自 streamEmbeddedTsMediaResponse）
  // 打的标记会在这里被重新组装头部时丢掉，导致线上无法判断是命中还是回退。
  const parallelDiagnostic = upstream.headers.get(MEDIA_PARALLEL_RANGE_HEADER);
  if (parallelDiagnostic) {
    headers.set(MEDIA_PARALLEL_RANGE_HEADER, parallelDiagnostic);
  }
  const virtualDiagnostic = upstream.headers.get(HLS_VIRTUAL_SPLIT_HEADER);
  if (virtualDiagnostic) {
    headers.set(HLS_VIRTUAL_SPLIT_HEADER, virtualDiagnostic);
  }
  // fetch 通常已经解压响应体；继续转发压缩前的 Content-Length 会让
  // 客户端读到错误长度并卡在播放器缓冲阶段。
  if (!mediaResponseBodyIsEncoded(upstream.headers)) {
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) {
      headers.set("content-length", contentLength);
    }
  }
  return headers;
}

function hlsRewriteDepth(value) {
  const depth = Math.floor(Number(value));
  if (!Number.isFinite(depth) || depth < 0) return 0;
  return Math.min(MAX_HLS_REWRITE_DEPTH, depth);
}

function isHlsManifestSource(sourceUrl, sourceType = "") {
  if (/mpegurl|m3u8/i.test(String(sourceType || ""))) {
    return true;
  }
  let pathname = "";
  try {
    pathname = new URL(sourceUrl).pathname.toLowerCase();
  } catch {
    pathname = "";
  }
  return /\.m3u8?$/i.test(pathname);
}

function requestTargetsHlsManifest(request, sourceUrl = "") {
  const requestUrl = new URL(request.url);
  const kind = String(requestUrl.searchParams.get("kind") || "").toLowerCase();
  if (kind === "manifest") {
    return true;
  }
  if (kind === "segment" || kind === "key" || kind === "map") {
    return false;
  }
  return isHlsManifestSource(
    sourceUrl,
    requestUrl.searchParams.get("sourceType") || "",
  ) || /\.m3u8?$/i.test(requestUrl.pathname);
}

function hlsProxyUrl(value, baseUrl, requestUrl, depth, options = {}) {
  let target;
  try {
    target = new URL(value, baseUrl);
  } catch {
    return value;
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return value;
  }

  const proxyPath = publicRoutePath(requestUrl, "/emby-media/");
  const proxyUrl = new URL(proxyPath, new URL(requestUrl).origin);
  proxyUrl.searchParams.set("url", target.toString());
  proxyUrl.searchParams.set(
    "depth",
    String(Math.min(MAX_HLS_REWRITE_DEPTH, Math.max(0, depth) + 1)),
  );
  if (options.hls) {
    proxyUrl.searchParams.set("hls", "1");
  }
  if (options.kind) {
    proxyUrl.searchParams.set("kind", options.kind);
  }
  if (options.encrypted) {
    proxyUrl.searchParams.set("encrypted", "1");
  }
  // 虚拟 HLS 子区间：同一个上游地址 + 段号，服务端按固定字节区间返回。
  const virtualPart = normalizeHlsVirtualPart(options.virtualPart);
  if (virtualPart) {
    proxyUrl.searchParams.set(
      HLS_VIRTUAL_SPLIT_COUNT_PARAM,
      String(virtualPart.split),
    );
    proxyUrl.searchParams.set(
      HLS_VIRTUAL_SPLIT_PART_PARAM,
      String(virtualPart.part),
    );
  }
  return proxyUrl.toString();
}

function rewriteHlsTagUris(line, baseUrl, requestUrl, depth) {
  if (!/^#EXT-X-(?:KEY|MAP|MEDIA|SESSION-KEY|I-FRAME-STREAM-INF|PART|PRELOAD-HINT|RENDITION-REPORT):/i.test(line)) {
    return line;
  }
  const kind = /^#EXT-X-(?:KEY|SESSION-KEY):/i.test(line)
    ? "key"
    : /^#EXT-X-MAP:/i.test(line)
      ? "map"
      : "manifest";
  return line.replace(
    /(\bURI\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^,]*))/gi,
    (match, prefix, doubleQuoted, singleQuoted, unquoted) => {
      const value = doubleQuoted ?? singleQuoted ?? String(unquoted || "").trim();
      const rewritten = hlsProxyUrl(value, baseUrl, requestUrl, depth, {
        hls: true,
        kind,
      });
      if (doubleQuoted !== undefined) return `${prefix}"${rewritten}"`;
      if (singleQuoted !== undefined) return `${prefix}'${rewritten}'`;
      return `${prefix}${rewritten}`;
    },
  );
}

// 判定一个 HLS 分片 URI 是否必须经过 Worker 代理。
// 普通的 .ts / .m4s / .mp4 分片可以直连上游，实现零 Worker 媒体流量。
// 以下三类必须代理：
//   1) .image 伪 HLS 分片（PNG 外壳需要剥离，否则花屏/跳段）
//   2) 字体文件（可能同时用作 AES-128 密钥或加密分片，需要解码）
//   3) 图片文件（可能是伪装成图片的伪 HLS 数据）
function hlsSegmentShouldProxy(url) {
  const pathname = url.pathname.toLowerCase();
  if (
    HLS_FONT_RESOURCE_PATTERN.test(pathname) ||
    HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname) ||
    HLS_IMAGE_RESOURCE_PATTERN.test(pathname)
  ) {
    return true;
  }
  // 服务器GG / fcjav / javgg 的分片 CDN 域名每部片子都不一样（qooglecdn.com、
  // *.tiktokcdn.com、*.creativegrowthworld.site…），路径还可能是 "/" 或
  // /v4/xxx/seg-1-f1-v1-a1.woff2 这种假扩展名，无法在改写阶段枚举。
  // 因此反过来判：只有一眼就是普通媒体文件的分片才直连，其余一律走代理剥壳。
  return !HLS_DIRECT_SEGMENT_PATH_PATTERN.test(pathname);
}

function hlsSegmentDirectUrl(line, baseUrl, requestUrl, depth, encrypted) {
  let target;
  try {
    target = new URL(line, baseUrl);
  } catch {
    return hlsProxyUrl(line, baseUrl, requestUrl, depth, {
      hls: true,
      kind: "segment",
      encrypted,
    });
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return hlsProxyUrl(line, baseUrl, requestUrl, depth, {
      hls: true,
      kind: "segment",
      encrypted,
    });
  }
  if (hlsSegmentShouldProxy(target)) {
    return hlsProxyUrl(line, baseUrl, requestUrl, depth, {
      hls: true,
      kind: "segment",
      encrypted,
    });
  }
  return target.toString();
}

function rewriteGetavDeliveryPlaylist(source, baseUrl, requestUrl, depth) {
  let base;
  let requestOrigin;
  try {
    base = new URL(String(baseUrl || ""));
    requestOrigin = new URL(String(requestUrl || "")).origin;
  } catch {
    return null;
  }
  if (
    base.hostname !== "static.worldstatic.com" ||
    !base.pathname.includes("/cdn/assets/deliveries/v2/") ||
    !source.includes("#EXT-X-KEY:") ||
    !/\/seg-\d+\.woff2(?:\?|$)/i.test(source)
  ) {
    return null;
  }

  const proxyPath = publicRoutePath(requestUrl, "/emby-media/");
  const proxyBase = `${requestOrigin}${proxyPath}?url=`;
  const childDepth = Math.min(MAX_HLS_REWRITE_DEPTH, Math.max(0, depth) + 1);
  const encodeCompactTarget = (target) => target.replace(/[%?&# +]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
  );
  const compactChildUrl = (value, kind, encrypted = false) => {
    const raw = String(value || "").trim();
    let target;
    if (raw.startsWith("/cdn/assets/deliveries/v2/")) {
      target = `${base.origin}${raw}`;
    } else if (raw.startsWith(`${base.origin}/cdn/assets/deliveries/v2/`)) {
      target = raw;
    } else {
      return null;
    }
    return `${proxyBase}${encodeCompactTarget(target)}&depth=${childDepth}&hls=1&kind=${kind}` +
      (encrypted ? "&encrypted=1" : "");
  };

  const output = [];
  let encrypted = false;
  for (const rawLine of source.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      output.push(rawLine);
      continue;
    }
    if (line.startsWith("#")) {
      if (/^#EXT-X-KEY:/i.test(line)) {
        const method = /\bMETHOD=([^,]+)/i.exec(line)?.[1] || "";
        encrypted = method.trim().toUpperCase() === "AES-128";
        output.push(rawLine.replace(
          /(\bURI\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^,]*))/i,
          (match, prefix, doubleQuoted, singleQuoted, unquoted) => {
            const value = doubleQuoted ?? singleQuoted ?? String(unquoted || "").trim();
            const rewritten = compactChildUrl(value, "key") ||
              hlsProxyUrl(value, baseUrl, requestUrl, depth, {
                hls: true,
                kind: "key",
              });
            if (doubleQuoted !== undefined) return `${prefix}"${rewritten}"`;
            if (singleQuoted !== undefined) return `${prefix}'${rewritten}'`;
            return `${prefix}${rewritten}`;
          },
        ));
      } else {
        output.push(rawLine);
      }
      continue;
    }

    output.push(compactChildUrl(line, "segment", encrypted) ||
      hlsSegmentDirectUrl(line, baseUrl, requestUrl, depth, encrypted));
  }
  return output.join("\n");
}

function hlsExtInfSeconds(line) {
  const match = /^#EXTINF:\s*([^,]+)/i.exec(String(line || ""));
  if (!match) return 0;
  const duration = Number(match[1]);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function hlsSegmentHandleBreakingTag(line) {
  return /^#EXT-X-(?:BYTERANGE|KEY|MAP|DISCONTINUITY|GAP)(?::|\s|$)/i.test(
    String(line || ""),
  );
}

function formatHlsDuration(value) {
  const micros = Math.round(Number(value) * 1_000_000);
  if (!Number.isSafeInteger(micros) || micros < 0) {
    return "0.000000";
  }
  const whole = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000).padStart(6, "0");
  return `${whole}.${fraction}`;
}

function hlsVirtualSplitPathEligible(pathname) {
  return HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname) ||
    HLS_FONT_RESOURCE_PATTERN.test(pathname) ||
    HLS_IMAGE_RESOURCE_PATTERN.test(pathname);
}

// 只拆分必须经过 Worker 剥外壳、且 URI 形状明确是伪 TS 的分片。普通媒体
// 分片继续直连或整段透传，AES/带 BYTERANGE 的片也不拆分，避免字节错位。
function hlsVirtualSplitForSegment(
  line,
  baseUrl,
  encrypted,
  duration,
  splitParts,
) {
  if (encrypted) return null;
  const parts = Math.floor(Number(splitParts));
  if (!Number.isSafeInteger(parts) || parts < 2 ||
      parts > HLS_VIRTUAL_SPLIT_MAX_PARTS) {
    return null;
  }
  let target;
  try {
    target = new URL(line, baseUrl);
  } catch {
    return null;
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return null;
  }
  if (!hlsSegmentShouldProxy(target)) return null;
  if (!hlsVirtualSplitPathEligible(target.pathname)) return null;

  const durationMicros = Math.round(Number(duration) * 1_000_000);
  if (
    !Number.isSafeInteger(durationMicros) ||
    durationMicros < parts
  ) {
    return null;
  }
  const baseMicros = Math.floor(durationMicros / parts);
  if (baseMicros <= 0) return null;
  const result = [];
  for (let part = 0; part < parts; part += 1) {
    const partMicros = part === parts - 1
      ? durationMicros - baseMicros * (parts - 1)
      : baseMicros;
    result.push({
      part: { split: parts, part },
      duration: partMicros / 1_000_000,
    });
  }
  return result;
}

function rewriteHlsManifest(playlist, manifestUrl, requestUrl, depth, options = {}) {
  const source = String(playlist || "");
  if (!source.trimStart().startsWith("#EXTM3U")) {
    return source;
  }
  if (hlsVirtualSplitParts === 0) {
    const getavRewrite = rewriteGetavDeliveryPlaylist(
      source,
      manifestUrl,
      requestUrl,
      depth,
    );
    if (getavRewrite !== null) return getavRewrite;
  }
  const baseUrl = String(manifestUrl || upstreamOrigin({}));
  const splitParts = options.virtualSplit === false
    ? 0
    : hlsVirtualSplitParts;
  const output = [];
  let encrypted = false;
  let segmentProtected = false;
  let segmentDiscontinuity = false;
  let segmentMap = false;
  let segmentByteRange = false;
  let nextUriKind = "";
  // 待处理的 #EXTINF：记下它在 output 里的下标与时长。等真正读到分片 URI 时
  // 再决定“原样保留一行”还是“替换成 N 条虚拟子区间”。只有中间没有出现
  // EXT-X-BYTERANGE / KEY / MAP / DISCONTINUITY 时才算“可安全拆分”。
  let pendingExtInf = null;
  for (const rawLine of source.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      output.push(rawLine);
      continue;
    }
    if (line.startsWith("#")) {
      if (/^#EXT-X-VERSION:/i.test(line)) {
        output.push(rawLine);
        continue;
      }
      output.push(rewriteHlsTagUris(rawLine, baseUrl, requestUrl, depth));
      if (/^#EXT-X-KEY:/i.test(line)) {
        const attributes = parseHlsAttributeList(
          line.replace(/^#EXT-X-KEY:/i, ""),
        );
        const method = String(attributes.METHOD || "").trim().toUpperCase();
        encrypted = method === "AES-128";
        segmentProtected = Boolean(method) && method !== "NONE";
      }
      if (/^#EXT-X-MAP:/i.test(line)) {
        segmentMap = true;
      }
      if (/^#EXT-X-DISCONTINUITY(?::|\s|$)/i.test(line)) {
        segmentDiscontinuity = true;
      }
      if (/^#EXT-X-BYTERANGE:/i.test(line)) {
        segmentByteRange = true;
      }
      if (/^#EXT-X-STREAM-INF:/i.test(line)) {
        nextUriKind = "manifest";
      }
      if (HLS_EXTINF_PATTERN.test(line)) {
        pendingExtInf = {
          index: output.length - 1,
          duration: hlsExtInfSeconds(line),
          splittable: !segmentProtected &&
            !segmentDiscontinuity &&
            !segmentMap &&
            !segmentByteRange,
        };
      } else if (pendingExtInf && hlsSegmentHandleBreakingTag(line)) {
        // BYTERANGE / KEY / MAP / DISCONTINUITY 都会改变“这一段字节从哪开始”，
        // 此时再按等长切区间会算错偏移，直接放弃拆分。
        pendingExtInf = null;
      }
      continue;
    }
    const kind = nextUriKind || "segment";
    nextUriKind = "";
    if (kind === "segment") {
      // 普通媒体文件（.ts/.m4s/.mp4…）直连 CDN 省流量，伪 HLS 分片走本地代理
      // 剥掉 PNG/字体外壳后回 video/mp2t（详见 hlsSegmentShouldProxy 注释）。
      const split = splitParts >= 2 && pendingExtInf?.splittable
        ? hlsVirtualSplitForSegment(
          line,
          baseUrl,
          encrypted,
          pendingExtInf.duration,
          splitParts,
        )
        : null;
      if (split) {
        // 先把原来的单条 #EXTINF 移除，再展开成 N 条等长子区间。
        if (pendingExtInf.index < output.length) {
          output.splice(pendingExtInf.index, 1);
        }
        for (const entry of split) {
          output.push(`#EXTINF:${formatHlsDuration(entry.duration)},`);
          output.push(hlsProxyUrl(line, baseUrl, requestUrl, depth, {
            hls: true,
            kind: "segment",
            encrypted,
            virtualPart: entry.part,
          }));
        }
      } else {
        output.push(hlsSegmentDirectUrl(line, baseUrl, requestUrl, depth, encrypted));
      }
    } else {
      // 子清单（master -> variant）仍走代理，便于继续重写子清单。
      output.push(hlsProxyUrl(line, baseUrl, requestUrl, depth, {
        hls: true,
        kind,
        encrypted,
      }));
    }
    pendingExtInf = null;
    segmentDiscontinuity = false;
    segmentByteRange = false;
  }
  return output.join("\n");
}

// rewriteHlsManifest 的带缓存包装：输出只依赖「部署源 + 目标清单地址 + depth
// + 输入清单内容」，前三个进缓存键，最后一个在命中时按内容复核。清单是一次
// 解析就固定的字符串，复核等价于一次长度 + 内容比较（V8 对等长字符串走
// memcmp），比重新改写一千多行便宜得多。没命中就照常改并写回。
// 两个计数器只用于测试与排查：能直接证明同一份清单的重复改写被省掉。
let rewrittenHlsCacheHits = 0;
let rewrittenHlsCacheMisses = 0;

function rewriteHlsManifestCached(playlist, manifestUrl, requestUrl, depth) {
  const source = String(playlist || "");
  let origin = "";
  try {
    origin = new URL(String(requestUrl || "")).origin;
  } catch {
    origin = "";
  }
  const key = `${origin}|${hlsRewriteDepth(depth)}|${String(manifestUrl || "")}`;
  const cached = REWRITTEN_HLS_CACHE.read(key);
  if (cached && cached.playlist === source) {
    rewrittenHlsCacheHits += 1;
    return cached.output;
  }
  rewrittenHlsCacheMisses += 1;
  const output = rewriteHlsManifest(source, manifestUrl, requestUrl, depth);
  REWRITTEN_HLS_CACHE.write(key, { playlist: source, output });
  return output;
}

function isGetavPrefetchMediaUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(String(value || ""));
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return host === "worldstatic.com" || host.endsWith(".worldstatic.com");
  } catch {
    return false;
  }
}

function directHlsSegmentUrls(playlist, manifestUrl) {
  let baseUrl;
  try {
    baseUrl = new URL(String(manifestUrl || ""));
  } catch {
    return [];
  }
  const urls = [];
  const seen = new Set();
  let nextUriKind = "";
  for (const rawLine of String(playlist || "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (/^#EXT-X-STREAM-INF:/i.test(line)) {
        nextUriKind = "manifest";
      }
      continue;
    }
    const kind = nextUriKind;
    nextUriKind = "";
    // Master playlist 的后继 URI 是子清单，真正分片的预热会在子清单返回时触发。
    if (kind === "manifest") continue;
    let target;
    try {
      target = new URL(line, baseUrl);
    } catch {
      continue;
    }
    if (target.protocol !== "https:" && target.protocol !== "http:") continue;
    const key = target.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(target);
  }
  return urls;
}

function getavPrefetchLimit(env) {
  const configured = Number(env?.GETAV_HLS_PREFETCH_SEGMENTS);
  if (Number.isFinite(configured)) {
    return Math.min(4, Math.max(0, Math.floor(configured)));
  }
  return GETAV_HLS_PREFETCH_SEGMENTS;
}

function pruneGetavPrefetchRecent(now) {
  for (const [key, warmedAt] of GETAV_HLS_PREFETCH_RECENT) {
    if (now - warmedAt >= GETAV_HLS_PREFETCH_RECENT_MS) {
      GETAV_HLS_PREFETCH_RECENT.delete(key);
    }
  }
}

function pruneGetavSegmentMap(now) {
  for (const [key, entry] of GETAV_HLS_NEXT_SEGMENTS) {
    if (now - entry.createdAt >= GETAV_HLS_SEGMENT_MAP_TTL_MS) {
      GETAV_HLS_NEXT_SEGMENTS.delete(key);
    }
  }
}

function registerGetavSegmentSequence(segmentUrls, now) {
  const getavUrls = segmentUrls.filter(isGetavPrefetchMediaUrl);
  if (getavUrls.length < 2) return;
  pruneGetavSegmentMap(now);
  for (let index = 0; index < getavUrls.length - 1; index += 1) {
    if (GETAV_HLS_NEXT_SEGMENTS.size >= GETAV_HLS_SEGMENT_MAP_MAX_ENTRIES) break;
    const next = getavUrls
      .slice(index + 1, index + 1 + GETAV_HLS_ROLLING_PREFETCH_SEGMENTS)
      .map((url) => url.toString());
    if (next.length) {
      GETAV_HLS_NEXT_SEGMENTS.set(getavUrls[index].toString(), {
        createdAt: now,
        next,
      });
    }
  }
}

async function warmGetavSegment(
  target,
  env,
  fetchImpl,
  deadline,
) {
  const remainingMs = deadline - Date.now();
  const key = target.toString();
  if (remainingMs <= 0) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs);
  try {
    const response = await fetchImpl(key, {
      method: "GET",
      headers: new Headers({
        accept: "video/*,application/octet-stream,*/*;q=0.8",
        origin: GETAV_MEDIA_ORIGIN,
        referer: GETAV_MEDIA_REFERER,
        "user-agent": GETAV_MEDIA_USER_AGENT,
      }),
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {}
      return;
    }
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
      }
    }
    GETAV_HLS_PREFETCH_RECENT.set(key, Date.now());
  } catch {
    // 预热是纯优化：超时、断流或 CDN 抖动都不影响真实播放请求。
  } finally {
    clearTimeout(timer);
    GETAV_HLS_PREFETCH_IN_FLIGHT.delete(key);
  }
}

function queueGetavPrefetchTargets(
  targets,
  request,
  env,
  fetchImpl,
  ctx,
) {
  if (
    request.method !== "GET" ||
    typeof fetchImpl !== "function" ||
    !ctx ||
    typeof ctx.waitUntil !== "function"
  ) {
    return;
  }
  const now = Date.now();
  pruneGetavPrefetchRecent(now);
  const queuedTargets = targets
    .filter((url) => {
      const key = url.toString();
      return !GETAV_HLS_PREFETCH_IN_FLIGHT.has(key) &&
        !GETAV_HLS_PREFETCH_RECENT.has(key);
    });
  if (!queuedTargets.length) return;

  for (const target of queuedTargets) {
    GETAV_HLS_PREFETCH_IN_FLIGHT.add(target.toString());
  }
  const deadline = Date.now() + GETAV_HLS_PREFETCH_BUDGET_MS;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= queuedTargets.length) return;
      await warmGetavSegment(
        queuedTargets[index],
        env,
        fetchImpl,
        deadline,
      );
    }
  };
  const workers = Array.from(
    { length: Math.min(GETAV_HLS_PREFETCH_CONCURRENCY, queuedTargets.length) },
    () => worker(),
  );
  ctx.waitUntil(Promise.all(workers).catch(() => {}));
}

function scheduleGetavHlsPrefetch(
  playlist,
  manifestUrl,
  request,
  env,
  fetchImpl,
  ctx,
) {
  const limit = getavPrefetchLimit(env);
  if (limit <= 0) return;
  const targets = directHlsSegmentUrls(playlist, manifestUrl);
  registerGetavSegmentSequence(targets, Date.now());
  queueGetavPrefetchTargets(
    targets.filter(isGetavPrefetchMediaUrl).slice(0, limit),
    request,
    env,
    fetchImpl,
    ctx,
  );
}

function scheduleGetavRollingPrefetch(
  sourceUrl,
  request,
  env,
  fetchImpl,
  ctx,
) {
  if (
    request.method !== "GET" ||
    typeof fetchImpl !== "function" ||
    !ctx ||
    typeof ctx.waitUntil !== "function"
  ) {
    return;
  }
  const now = Date.now();
  pruneGetavSegmentMap(now);
  const entry = GETAV_HLS_NEXT_SEGMENTS.get(String(sourceUrl || ""));
  if (!entry) return;
  const targets = entry.next
    .map((value) => {
      try {
        return new URL(value);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter(isGetavPrefetchMediaUrl);
  queueGetavPrefetchTargets(targets, request, env, fetchImpl, ctx);
}

function isHlsResponse(upstream, sourceUrl) {
  const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
  if (INLINE_HLS_CONTENT_TYPES.has(contentType.split(";")[0].trim())) {
    return true;
  }
  let pathname = "";
  try {
    pathname = new URL(upstream.url || sourceUrl).pathname.toLowerCase();
  } catch {
    pathname = "";
  }
  return /\.m3u8?$/i.test(pathname);
}

function adjustedContentRangeAfterPrefix(contentRange, prefixLength, bodyLength) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(
    String(contentRange || "").trim(),
  );
  if (!match) return "";
  const upstreamStart = Number(match[1]);
  const upstreamTotal = match[3] === "*" ? null : Number(match[3]);
  const virtualStart = Math.max(0, upstreamStart - prefixLength);
  const virtualEnd = virtualStart + Math.max(0, bodyLength - 1);
  const virtualTotal = upstreamTotal === null
    ? "*"
    : String(Math.max(0, upstreamTotal - prefixLength));
  return `bytes ${virtualStart}-${virtualEnd}/${virtualTotal}`;
}

async function proxyMediaResponse(
  upstream,
  sourceUrl,
  request,
  env,
  depth = 0,
  options = {},
) {
  const requestUrl = new URL(request.url);
  const kind = String(requestUrl.searchParams.get("kind") || "").toLowerCase();
  const encrypted = requestUrl.searchParams.get("encrypted") === "1";
  const hlsManifestRequest = requestTargetsHlsManifest(request, sourceUrl);
  const cacheableMediaSegment =
    request.method === "GET" &&
    !request.headers.has("range") &&
    !hlsManifestRequest &&
    kind !== "key" &&
    kind !== "manifest" &&
    kind !== "map" &&
    upstream.status >= 200 &&
    upstream.status < 300;
  const headers = mediaProxyResponseHeaders(upstream, {
    cacheableMediaSegment,
  });
  const prefixAdjusted =
    headers.get(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER) === "1";
  headers.delete(MEDIA_SEGMENT_PREFIX_ADJUSTED_HEADER);
  const upstreamType = String(headers.get("content-type") || "").toLowerCase();
  if (
    request.method === "GET" &&
    kind === "segment" &&
    upstream.status >= 200 &&
    upstream.status < 300
  ) {
    scheduleGetavRollingPrefetch(
      sourceUrl,
      request,
      env,
      options.fetchImpl,
      options.ctx,
    );
  }
  if (
    kind === "key" ||
    (encrypted && (!upstreamType || upstreamType.startsWith("font/")))
  ) {
    headers.set("content-type", "application/octet-stream");
  }
  let pathname = "";
  try {
    pathname = new URL(sourceUrl).pathname;
  } catch {}
  // fcjav / GetAV 的伪分片外壳除了 image/png，还常见 font/woff2；这类明文
  // 分片必须进入剥壳路径，否则外壳字节会被原样透传，播放器解码失败后表现
  // 为花屏 / 跳段。AES 加密分片没有明文 TS 包序列，不能按外壳剥离。
  const embeddedTsCandidate = upstreamType.startsWith("image/") ||
    (upstreamType.startsWith("font/") && !encrypted) ||
    (HLS_EMBEDDED_TS_IMAGE_PATTERN.test(pathname) ||
      HLS_FONT_RESOURCE_PATTERN.test(pathname)) && !encrypted;
  if (request.method === "HEAD" || !upstream.body) {
    // 伪 HLS 分片的上游外壳是 image/png，且 Content-Length 含前缀。播放器在
    // 取流前先发 HEAD 时会根据这里的头部判断“能不能播”；原样透传图片类型会
    // 让它直接放弃（花屏 / 跳段 / 一直加载中）。这里把头部纠正成真实的
    // video/mp2t 语义（未命中前缀缓存时只探测前几百字节，不下载整段）。
    if (request.method === "HEAD" && embeddedTsCandidate && !prefixAdjusted) {
      await applyEmbeddedTsHeadHeaders(
        upstream,
        sourceUrl,
        request,
        env,
        options,
        headers,
      );
    }
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  if (embeddedTsCandidate && !prefixAdjusted && kind !== "key") {
    const cacheKey = request.method === "GET" &&
      !request.headers.has("range") &&
      !hlsManifestRequest &&
      kind !== "key" &&
      kind !== "manifest" &&
      kind !== "map"
      ? mediaSegmentCacheKey(sourceUrl)
      : "";
    const result = await streamEmbeddedTsMediaResponse(
      upstream,
      sourceUrl,
      {
        cacheKey,
        parallelTransportDisabled:
          requestUrl.searchParams.get("_parallel") === "0",
        fetchRange: mediaContinuationFetcherFor(upstream),
        fetchParallelRange: mediaParallelRangeFetcherFor(upstream),
        parallelHost: mediaParallelRangeHostFor(upstream),
        signal: request.signal,
      },
    );
    if (result?.response) return result.response;
  }

  if (
    !isHlsResponse(upstream, sourceUrl) ||
    // 某些上游把整文件 MP4 挂在 .m3u8 形式的 stream URL 后面。这时不能只看
    // 请求路径是否像清单，要看上游实际 Content-Type：返回视频媒体的 206
    // 仍然要修剪，否则播放器请求 1KB 会被拖成几百 MB。
    (upstream.status === 206 && !hlsManifestRequest) ||
    (upstream.status === 206 && !upstreamType.includes("mpegurl"))
  ) {
    const trimmed = trimMediaRangeResponseBody(
      upstream,
      request,
      headers,
      {
        fetchRange: mediaContinuationFetcherFor(upstream),
        signal: request.signal,
      },
    );
    const body = trimmed.body === upstream.body
      ? guardMediaStreamBody(trimmed.body)
      : trimmed.body;
    return new Response(body, {
      status: trimmed.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  const text = await upstream.text();
  if (!text.trimStart().startsWith("#EXTM3U")) {
    headers.delete("content-length");
    headers.delete("content-range");
    return new Response(text, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  const finalUrl = upstream.url || sourceUrl;
  const rewritten = rewriteHlsManifestCached(text, finalUrl, request.url, depth);
  scheduleGetavHlsPrefetch(
    text,
    finalUrl,
    request,
    env,
    options.fetchImpl,
    options.ctx,
  );
  headers.delete("content-range");
  headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
  const rewrittenBytes = new TextEncoder().encode(rewritten);
  headers.set("content-length", String(rewrittenBytes.byteLength));
  return new Response(rewrittenBytes, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

// 解析器常把整段 HLS 清单塞进 data URL，完整 JSON 可能超过 700KB。
// variants 数组里的对象会逐个到达，不能看到第一条就按空闲时间截断：前面的
// 伪 HLS 线路可能先到，真实的 GetAV 线路还在后面。这里持续读取，直到数组
// 完整、响应流正常结束或总预算耗尽。
// 解析链调试日志默认关闭。一次解析要打十几条 JSON.stringify + console.log，
// 在 Workers 上这是实打实的 CPU / 墙钟开销：冷启动实例本来就在 5~8 秒的解析
// 链上，再叠一层日志就更容易被判 exceededCpu（503 / 1102）。
// 抓 bug 时给环境变量 RESOLVE_DEBUG=1 打开（tail 才看得到）。
let resolveDebugEnabled = false;
function applyResolveDebugEnv(env) {
  resolveDebugEnabled = String(env?.RESOLVE_DEBUG ?? "") === "1";
}
function dbgResolve(tag, code, data) {
  if (!resolveDebugEnabled) return;
  try {
    console.log(JSON.stringify({ dbg: "resolve", tag, code, ...data }));
  } catch {
    // 日志失败不影响解析。
  }
}

async function readResolverJsonResponse(response, options = {}) {
  const timeoutMs = Math.max(
    1,
    Number(options.timeoutMs) || RESOLVER_FIRST_VARIANT_TIMEOUT_MS,
  );
  // 上游这份 JSON 是“挤牙膏”式流：整包（700KB~1.5MB）常常要 6~9 秒才结束，
  // 但线路对象是逐个到达的。允许调用方注册 onVariants：每解析出一个完整线路
  // 对象就回调一次，详情页首屏才能在“第一条线路到达”时重新计时，而不是等到
  // 整包结束——那时首屏预算早已耗尽，客户端只看到自建补源的那 1 条。
  const onVariants = typeof options.onVariants === "function"
    ? options.onVariants
    : null;
  const parser = createResolverVariantParser();
  let emittedVariantCount = 0;
  const flushVariants = () => {
    if (!onVariants) return;
    const count = parser.count();
    if (count <= emittedVariantCount) return;
    emittedVariantCount = count;
    try {
      onVariants({ variants: parser.variants() });
    } catch {
      // 回调异常不能打断响应体读取。
    }
  };
  const timeoutAt = Date.now() + timeoutMs;
  let pendingRead = null;
  const readWithDeadline = async (reader, deadline) => {
    if (!pendingRead) {
      // A timed-out Promise.race must not leave a reader.read() running in the
      // background while the next loop starts another read on the same stream.
      pendingRead = reader.read().then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    }
    let timer;
    const timedOut = Symbol("timedOut");
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve(timedOut),
        Math.max(0, deadline - Date.now()),
      );
    });
    let result;
    try {
      result = await Promise.race([pendingRead, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (result === timedOut) {
      return null;
    }
    pendingRead = null;
    if (result.error) {
      throw result.error;
    }
    return result.value;
  };

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await withTimeout(response.text(), timeoutMs);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Resolver returned non-JSON (${response.status})`);
    }
    if (onVariants) {
      parser.push(text);
      flushVariants();
    }
    return payload;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (Date.now() < timeoutAt) {
      const chunk = await readWithDeadline(reader, timeoutAt);
      if (!chunk) {
        break;
      }
      if (chunk.done) {
        parser.push(decoder.decode());
        flushVariants();
        const payload = parser.payload();
        if (payload) return payload;
        throw new Error(`Resolver returned non-JSON (${response.status})`);
      }
      parser.push(decoder.decode(chunk.value, { stream: true }));
      flushVariants();
      if (parser.complete()) {
        return parser.payload();
      }
    }
    flushVariants();
    const payload = parser.payload();
    if (payload) {
      return payload;
    }
    throw new Error("Resolver response timed out");
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 响应体可能已经被上游结束；取消失败不影响已解析的线路。
    }
  }
}

function getToken(request, url) {
  const queryToken =
    url.searchParams.get("api_key") ||
    url.searchParams.get("ApiKey") ||
    url.searchParams.get("access_token") ||
    url.searchParams.get("AccessToken");
  if (queryToken) {
    return queryToken;
  }

  const directToken =
    request.headers.get("x-emby-token") ||
    request.headers.get("x-mediabrowser-token");
  if (directToken) {
    return directToken;
  }

  const authorization =
    request.headers.get("x-emby-authorization") ||
    request.headers.get("authorization") ||
    "";
  const tokenMatch = authorization.match(/\bToken\s*[=:]\s*"?([^",\s]+)/i);
  if (tokenMatch) {
    return tokenMatch[1];
  }

  const bearerMatch = authorization.match(/^Bearer\s+([^\s]+)/i);
  return bearerMatch ? bearerMatch[1] : "";
}

function requestDeviceId(request) {
  const header =
    request.headers.get("x-emby-authorization") ||
    request.headers.get("x-mediabrowser-authorization") ||
    request.headers.get("authorization") ||
    "";
  const match = header.match(/(?:^|[,\s])DeviceId\s*=\s*"?([^",\s]+)/i);
  if (match) {
    return match[1];
  }
  return String(request.headers.get("x-emby-device-id") || "");
}

function routePath(requestUrl) {
  const path = new URL(requestUrl).pathname;
  const withoutPrefix = /^\/emby(?:\/|$)/i.test(path)
    ? path.slice("/emby".length)
    : path;
  return withoutPrefix.replace(/\/+$/, "") || "/";
}

function isLocalMediaPath(path) {
  return /^\/emby-media(?:\/|$)/i.test(String(path || ""));
}

function normalizeClientPath(path) {
  return path
    .replace(/^\/Users\/[^/]+\/Items(?=\/|$)/i, "/Items")
    // 有些客户端的“继续观看”走 /Users/{uid}/Resume，之前会落到 404，
    // 客户端于是退回自己本地缓存的列表——表现就是“移除了又出现”。
    .replace(/^\/Users\/[^/]+\/Resume(?:\/.*)?$/i, "/Items/Resume")
    .replace(/^\/Users\/[^/]+\/Suggestions$/i, "/Suggestions");
}

function publicRoutePath(requestUrl, path) {
  const requestPath = new URL(requestUrl).pathname;
  return /^\/emby(?:\/|$)/i.test(requestPath) ? `/emby${path}` : path;
}

function serverId(env) {
  return String(env.EMBY_SERVER_ID || "bbjavdb-emby");
}

function serverVersion(env) {
  return String(env.EMBY_SERVER_VERSION || "4.8.0.0");
}

function guestAccessEnabled(env) {
  // 默认开放免密码访客：客户端不输账号密码也能直接进服务。若部署了
  // EMBY_GUEST_ACCESS=false/0/no/off，则必须先 AuthenticateByName。
  const value = String(env.EMBY_GUEST_ACCESS ?? "true").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(value);
}

function guestToken(env) {
  return String(env.EMBY_GUEST_TOKEN || DEFAULT_GUEST_TOKEN);
}

// 默认“本地信任登录”：不要求真实 JavDB 账号，随便输入的用户名都能登录成功。
// 只有显式设置 EMBY_REAL_JAVDB_LOGIN=true 时，才回到“必须真实 JavDB 账号验证”。
function realJavdbLoginEnabled(env) {
  // 上游详情/搜索接口现在已要求真实 JWT；默认启用真实 JavDB 登录，
  // 让客户端输入的账号产生的 token 能透传到数据接口。老部署仍可通过
  // EMBY_REAL_JAVDB_LOGIN=false/0/no/off 回到本地信任登录。
  const value = String(env.EMBY_REAL_JAVDB_LOGIN ?? "true").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(value);
}

// 固定登录密码：设置 EMBY_LOGIN_PASSWORD 后，密码必须与它一致才能登录；
// 未设置时则仅要求“必须填写密码”（任意非空密码都可通过）。
function loginPassword(env) {
  return String(env.EMBY_LOGIN_PASSWORD || "").trim();
}

function virtualUser(env = {}, name = "JAVDB Guest", hasPassword = false) {
  return {
    Id: USER_ID,
    Name: name,
    ServerId: serverId(env),
    HasPassword: hasPassword,
    HasConfiguredPassword: hasPassword,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: !hasPassword,
    LastLoginDate: new Date().toISOString(),
    LastActivityDate: new Date().toISOString(),
    Configuration: {
      PlayDefaultAudioTrack: true,
      SubtitleLanguagePreference: "zh-CN",
      DisplayMissingEpisodes: false,
      GroupedFolders: [],
      SubtitleMode: "Default",
      DisplayCollectionsView: false,
      EnableLocalPassword: false,
      OrderedViews: [],
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: false,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
    },
    Policy: {
      IsAdministrator: false,
      IsHidden: false,
      IsDisabled: false,
      BlockedTags: [],
      EnableUserPreferenceAccess: true,
      AccessSchedules: [],
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: true,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: true,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: true,
      EnableContentDeletion: false,
      EnableContentDownloading: true,
      EnableSyncTranscoding: true,
      EnableMediaConversion: true,
      EnableAllFolders: true,
      EnabledFolders: [],
      EnableContentDeletionFromFolders: [],
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: -1,
      IsProtected: false,
      EnablePublicSharing: true,
      RemoteClientBitrateLimit: 0,
      AuthenticationProviderId: "DefaultAuthenticationProvider",
      PasswordResetProviderId: "DefaultPasswordResetProvider",
      SyncPlayAccess: "CreateAndJoin",
    },
  };
}

// 上游请求统一加超时与一次重试：解析/数据接口首次冷启动或瞬时抖动时，
// 客户端不会因为某个上游一直不返回而无限转圈。媒体流（播放/字幕/图片）
// 是长连接，不走这里，避免中途被超时打断。
const FETCH_TIMEOUT_MS = 10000;
const FETCH_MAX_ATTEMPTS = 2;
// Emby 客户端常见的 HTTP 超时在 10 秒左右。详情页与 PlaybackInfo 共用同一个
// 绝对截止时间，元数据、播放源和字幕不能再各自累计等待。
// 实测回退解析端冷启动要 6~21 秒（主解析器若被停用更是完全不可用），旧值
// 8200 会把“刚好差一点点就返回真实线路”的那批请求提前截断成占位源。放宽到
// 9200，仍低于客户端约 10 秒的超时；真正超时的请求会由 resolveVideo 的
// onPartial 早发布拿到已经解析出的线路，不会退回空源。
//
// 但总截止线同时被“先取影片元数据”吃掉一部分：线上实测冷启动
// 取元数据要 1.0~1.5 秒，留给播放源解析的只剩 7.5~8.0 秒，而公共解析器冷启动
// 实测要 6.6~8.7 秒——两者几乎重合，“第一次点开只有一条/占位源，退出再点才变多”
// 就是在这个边界上随机复现的。这里把总截止线提到 9.2 秒（仍低于客户端 ~10 秒），
// 并把元数据预算从 4.2 秒收到 3.6 秒（元数据正常 <1.5 秒，只有上游真的挂住才会
// 用满），把差额让给播放源解析。
const ITEM_REQUEST_DEADLINE_MS = 9200;
const ITEM_METADATA_BUDGET_MS = 3600;
// 播放源解析接口是第三方现场抓取：响应头有时很快，但 700KB 左右的 JSON
// 会慢慢挤牙膏。整个请求（包括响应体读取）必须控制在客户端等待预算内，
// 否则 PlaybackInfo 会因为一个解析源而超时。
// 首个完整线路允许等到真实解析出来；拿到线路后只再短暂收集更多线路。
// 45 秒是“宁可等满也不失败”的旧值：实测上游最坏 8.7 秒吐完，45 秒只会让
// 卡住的解析链把实例占了半分钟（邻请求 503/1102）。15 秒留出近一倍余量，
// 又能在上游真的挂住时尽早放手——中途拿到的线路已经通过 onVariants 发布了。
const RESOLVER_FIRST_VARIANT_TIMEOUT_MS = 15000;
// 主源和回退源并发返回；第一条有效结果到达后，再给另一条最多这么久合并。
// 回退源的完整 4 条线路常在 2.5-4.5 秒内到达。窗口过大（旧值 12s）会让
// 详情页冷启动整体超过 10 秒，客户端直接“Connection timeout”；这里收到
// 首条可用线路后只再等 5 秒合并其余线路，超时结果仍会在后台补进缓存。
const RESOLVER_SECONDARY_MERGE_MS = 5000;
// 解析端点顺序不固定：可能一个端点先返回伪 HLS（data: 清单），真实线路要等另一个
// 端点更久才补齐。先到的结果里没有任何 http(s) 直链时放宽合并窗口，避免只拿到
// 单条/伪线路；已经有真实地址时只做短暂合并。
const RESOLVER_THIN_MERGE_MS = 7000;
// 第三方 resolver 失效时，直接在服务端抓取公开页面补齐播放源。页面抓取本身
// 很快，但不能让一个慢站点拖住 PlaybackInfo；到达首个自建结果后只再等一小段
// 合并另一条链路的清晰度。
const SELF_HOSTED_FIRST_SOURCE_TIMEOUT_MS = 7000;
// Jina 代理取 GetAV 页面在冷启动时约需 4-5 秒。若 Javtiful 先返回并只等
// 4 秒，Pages 会经常只保留 GG 的 2 条伪 HLS，直到缓存过期都不再补 GetAV。
const SELF_HOSTED_SECONDARY_MERGE_MS = 5000;
const SELF_HOSTED_THIN_MERGE_MS = 6000;
// 公开解析器已经返回少量线路时，只给它一个较短的补源窗口；超时或失败仍保留
// 已经验证通过的公开线路，不能为了追求更多清晰度拖满 PlaybackInfo 预算。
// 详情页/PlaybackInfo 的预算远小于这条补源链的耗时；公共线路已经先发布出去
// （见 resolveVideo 的 onPartial），所以这里只留一个较短的补源窗口，让“完整
// 结果”更快落地到缓存，用户第二次点开就能命中全部线路。
const SELF_HOSTED_SUPPLEMENT_WAIT_MS = 3500;
const RESOLVER_SOURCE_TARGET_COUNT = 4;
const SELF_HOSTED_PAGE_TIMEOUT_MS = 9000;
const SELF_HOSTED_PAGE_USER_AGENT = "Mozilla/5.0";
const JAVDB_PUBLIC_ORIGIN = "https://javdb.com";
const JAVTIFUL_ORIGIN = "https://javtiful.com";
const GETAV_ORIGIN = GETAV_MEDIA_ORIGIN;
const JINA_READER_ORIGIN = "https://r.jina.ai";
const SELF_HOSTED_VARIANT_LIMIT = 8;

// Jina Reader 是 Worker 侧唯一能抓到 getav.net 的通道（getav 对机房 IP 直接
// 返回 403 质询页，第三方 CORS 代理同样被挡）。但匿名调用是"按来源 IP 限流"
// 的：Cloudflare 出口 IP 被大量租户共享，线上实测连续 4 次重试全部 429，
// 结果是 GetAV 的 720P/480P 永远抓不到，而且每点一次详情页就把额度再烧一遍。
// 这里做两件事：
//   1) 支持 JINA_API_KEY（配置后额度从 ~20 RPM 提到 200 RPM，基本不再 429）；
//   2) 429 后进入冷却期，冷却期内直接跳过 Jina，不再重试放大限流。
const JINA_RATE_LIMIT_COOLDOWN_MS = 45 * 1000;
let jinaCooldownUntil = 0;

// 备用渲染通道：Jina 的匿名额度按来源 IP 计，Cloudflare 出口 IP 被大量租户
// 共享，线上经常整分钟 429。Microlink 用另一套机房渲染同一个页面，返回的是
// 执行过 JS 的 HTML（含 videoSources 的全部清晰度），作为 Jina 之后的第二
// 次机会；只在 Jina 拿不全时才启动，避免白烧额度。
const MICROLINK_READER_ORIGIN = "https://api.microlink.io";
const MICROLINK_READER_TIMEOUT_MS = 12 * 1000;
// 备用渲染启动得越早越好：Jina 匿名额度经常整分钟 429，等它返回再启动
// 备用通道，整条解析会多等 4~5 秒，直接错过详情页/自建补源的合并窗口。
const MICROLINK_FALLBACK_DELAY_MS = 300;
// 等备用通道的时间必须落在自建补源合并预算（3.5 秒）之内，否则收尾快照
// 只能拿到 4K/1080P，补出来的 720P/480P 赶不上本次返回。
const MICROLINK_WAIT_MS = 3000;

function microlinkReaderUrl(pageUrl, env) {
  const params = new URLSearchParams({
    url: String(pageUrl),
    meta: "false",
    "data.html.selector": "html",
    "data.html.type": "html",
    timeout: "20s",
  });
  const key = String(env?.MICROLINK_API_KEY ?? "").trim();
  if (key) params.set("apiKey", key);
  return `${MICROLINK_READER_ORIGIN}/?${params.toString()}`;
}

function microlinkRenderedHtml(body) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(body || ""));
  } catch {
    return "";
  }
  const html = parsed?.data?.html;
  return typeof html === "string" ? html : "";
}

function jinaReaderHeaders(env, extra = {}) {
  const headers = { "x-respond-with": "html", ...extra };
  const key = String(env?.JINA_API_KEY ?? "").trim();
  if (key) headers.authorization = `Bearer ${key}`;
  return headers;
}

function jinaRateLimited() {
  return Date.now() < jinaCooldownUntil;
}

function noteJinaRateLimit(retryAfterSeconds) {
  const seconds = Number(retryAfterSeconds);
  const cooldown = Number.isFinite(seconds) && seconds > 0
    ? Math.max(JINA_RATE_LIMIT_COOLDOWN_MS, Math.min(300, seconds) * 1000)
    : JINA_RATE_LIMIT_COOLDOWN_MS;
  const until = Date.now() + cooldown;
  if (until > jinaCooldownUntil) jinaCooldownUntil = until;
}

function resolverMergeBudget(env, baseMs) {
  const override = Number(env?.RESOLVER_MERGE_BUDGET_MS);
  if (Number.isFinite(override) && override > 0) {
    return override;
  }
  return baseMs;
}

function selfHostedMergeBudget(env) {
  const override = Number(env?.SELF_HOSTED_MERGE_BUDGET_MS);
  if (Number.isFinite(override) && override > 0) {
    return override;
  }
  return SELF_HOSTED_SUPPLEMENT_WAIT_MS;
}

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const sourceSignal = options.signal;
  const abortFromSource = () => {
    controller.abort(sourceSignal?.reason);
  };
  if (sourceSignal?.aborted) {
    abortFromSource();
  } else if (sourceSignal?.addEventListener) {
    sourceSignal.addEventListener("abort", abortFromSource, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    sourceSignal?.removeEventListener?.("abort", abortFromSource);
  }
}

function remainingRequestMs(deadline, fallbackMs = FETCH_TIMEOUT_MS) {
  const fallback = Math.max(0, Number(fallbackMs) || 0);
  const absolute = Number(deadline);
  if (!Number.isFinite(absolute) || absolute <= 0) {
    return fallback;
  }
  return Math.max(0, Math.min(fallback, absolute - Date.now()));
}

function positiveEnvMilliseconds(env, name, fallbackMs) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) && value > 0 ? value : fallbackMs;
}

function retryAfterMilliseconds(headers) {
  const value = String(headers?.get("retry-after") || "").trim();
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(0, Math.floor(seconds * 1000));
  }
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return 0;
  return Math.max(0, date - Date.now());
}

async function fetchWithRetry(
  fetchImpl,
  url,
  options = {},
  timeoutMs = FETCH_TIMEOUT_MS,
  deadline = 0,
) {
  let lastError;
  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt += 1) {
    const attemptTimeoutMs = remainingRequestMs(deadline, timeoutMs);
    if (attemptTimeoutMs <= 0) {
      throw new Error("request deadline exceeded");
    }
    try {
      return await fetchWithTimeout(fetchImpl, url, options, attemptTimeoutMs);
    } catch (error) {
      lastError = error;
      if (attempt < FETCH_MAX_ATTEMPTS) {
        const waitMs = remainingRequestMs(deadline, 250 * attempt);
        if (waitMs <= 0) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }
  throw lastError;
}

// ---------- 访问加速缓存 ----------
// Worker 实例会被反复复用。这里把“影片元数据 / 播放源与字幕解析结果 / 分类列表页”
// 在进程内缓存一小段时间，并把同一个 key 的并发请求合并成一次回源。
// 效果：同一部片或同一页数据在一次浏览里只回源一次，翻页回退、返回再进、
// 以及起播时的等待都会明显缩短。
const MOVIE_CACHE_TTL_MS = 10 * 60 * 1000;
const RESOLVE_CACHE_TTL_MS = 30 * 60 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const JAVDB_PUBLIC_SEARCH_PAGE_CACHE_TTL_MS = 3 * 60 * 1000;
const JAVDB_PUBLIC_SEARCH_PAGE_CACHE_MAX_ENTRIES = 200;
// “没翻到底”的列表结果只在内存里留这么久：足够吸收同一瞬间的并发重试，
// 又不会把一份少了几百条的列表钉住整整一分钟（客户端刷新后立刻能重新扫到全量）。
const TRUNCATED_LIST_CACHE_TTL_MS = 10 * 1000;
// 分类 / 搜索列表页在“共享边缘缓存”里的存活时间，比进程内缓存长得多。
// 关键词搜索（尤其是标签 / 演员 / 片商）冷启动要全量扫描约 20 页上游，
// 是最重的一条路径；如果共享缓存也只活 60 秒，那么每个新实例、每分钟都要
// 重算一次，并发一上来就会撞 Cloudflare 1102（资源超限）。
// 这里把共享副本留 5 分钟：进程内仍是 60 秒（同一实例的连续请求即刻命中），
// 换实例 / 换请求时则直接复用共享结果，不再回源重扫。
const LIST_EDGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MOVIE_CACHE_ENTRIES = 2000;
const MAX_RESOLVE_CACHE_ENTRIES = 1000;
// 解析过程中的“部分结果”缓存：公共解析器已经拿到的线路会先落到这里。
// 详情页 / PlaybackInfo 的解析预算（3s / 12s）远小于自建补源（Javtiful /
// GetAV）的耗时，如果非要等补源结束才对外可见，客户端就只能一直看到
// “自动线路（解析中）”的占位源——用户反馈的“点开资源永远在解析中、
// 点播放一直加载中”就是这个原因。
// TTL 故意很短：完整结果（含补源）落地到 RESOLVE_VIDEO_CACHE 后，
// 这份中途快照就没有意义了；万一后台补源被 Worker 回收打断，也只会
// 影响 20 秒，不会让“只有两条源”的结果污染 30 分钟缓存。
// 冷启动的“完整补源”偶尔要超过一个详情请求的 8 秒预算。若只保留 20 秒，
// 用户在详情页停留一会儿后，后续请求既拿不到完整结果，也拿不到已发布的
// 真实线路快照，就会退回“自动线路”。这里延长到 60 秒：覆盖一次详情页
// 浏览，又不会像完整缓存那样长期钉住少线路的半成品；完整结果落地时仍会
// 主动清掉这份快照。
const PARTIAL_RESOLVE_TTL_MS = 60 * 1000;
const MAX_LIST_CACHE_ENTRIES = 400;
// 全量扫描类列表（搜索 / 标签 / 演员 / 自定义排序）的“扫描窗口”：整轮上游扫描
// 只做一次，把前 LIST_PAGE_WINDOW 条按窗口缓存，客户端翻页时从窗口里切。
// 背景：列表缓存键里带了 StartIndex，客户端每翻一页都会把上游 40 页重扫一遍
// （实测每页 1.5-2.1 秒），这是翻页变慢、以及 Worker 撞 Cloudflare 1102
// （CPU / 内存超限）最主要的来源。
// 只在“结果与 StartIndex 无关”的全量扫描路径上启用，切片语义与旧实现完全一致。
const LIST_PAGE_WINDOW = 300;
const LIST_WINDOW_TTL_MS = 5 * 60 * 1000;
// 窗口条目约 300 条影片（几百 KB），必须单独限量：若混进 400 条的普通列表缓存，
// 高并发下会把实例内存打爆（同样是 1102）。
const MAX_LIST_WINDOW_ENTRIES = 4;
// Keep a small number of complete segments per Worker instance. HLS players
// often re-request the same segment with several byte ranges while seeking or
// resuming; caching the complete body keeps those ranges local instead of
// repeatedly downloading the CDN object.
// GetAV 的 4K 分片约 13.4 MB。为了优先消除 503 / 1102，不再把这么大的整段
// 长期留在实例内存；超过 8 MB 的分片仍会正常透传，只是不写完整分片缓存，
// 由客户端的 Range / 断点续传请求继续处理。分片缓存只影响重复回源次数，
// 不影响播放正确性。
const MEDIA_SEGMENT_BODY_CACHE_MAX_ENTRIES = 2;
// 单个 Range 响应的本地缓存。多线程 HLS 播放器（“m3u8 多线程加速 / 断点
// 续传”那类实现）会把同一分片拆成多个 Range 并行拉取，还会对同一 Range
// 反复重试。旧实现为了“同一分片只回源一次”，把 Range 请求改成“先完整下载
// 整段、再在内存里切片返回”：首个字节必须等整段下完（实测 GetAV 4K 分片
// 要 6.8 秒），播放器缓冲直接被抽空，表现为一直卡；而且它把客户端的并行
// 下载强行串行成一条连接，客户端的多线程加速彻底失效。
// 现在改回“Range 原样透传 + 边传边缓存”：
//   - 首个字节 = 上游 TTFB，不再等整段下载完；
//   - 每个 Range 各走一条连接，客户端的并行加速真正生效；
//   - 完整收到某一段 Range 后按“分片 + Range”缓存，完全相同的 Range
//     （断点续传重试、seek 回看）直接命中本地，不再回源。
// 单条上限 2 MB：Range 分块通常 ~1 MB，缓存的是“块”而不是 13 MB 的整段，
// 同样的内存预算能覆盖更多请求，也不会再把实例内存打爆（Cloudflare 1102）。
const MEDIA_SEGMENT_RANGE_CACHE_MAX_ENTRIES = 12;
const MAX_CACHED_MEDIA_SEGMENT_RANGE_BYTES = 2 * 1024 * 1024;
// 伪 PNG/TS 分片只需要缓存“PNG 前缀长度”和上游总长度。这个元数据很小，
// 可以比完整分片多留很多条，让并发 Range 请求不用反复探测同一分片。
const MEDIA_SEGMENT_PREFIX_CACHE_MAX_ENTRIES = 1024;
const MAX_CACHED_MEDIA_SEGMENT_BYTES = 8 * 1024 * 1024;
// 条数上限之外再加一道“总字节上限”。媒体分片缓存的条目大小差得很远
// （GetAV 4K 分片 13.4 MB，HLS Range 块约 1 MB），只数条数时并发下载很容易
// 让单实例内存冲上七八十 MB，转成 Cloudflare 1102（内存超限）。
// 8 MB + 12 MB 仍然覆盖“seek / 断点续传时少回源”的常见场景，
// 但把媒体缓存的内存峰值继续压低，给解析 JSON、字幕和并发响应体留出余量。
const MEDIA_SEGMENT_BODY_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MEDIA_SEGMENT_RANGE_CACHE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;

// 清单改写结果缓存（不是分片缓存）。
// 服务器GG / fcjav / 服务器tiful 的“原版 / 去码版”线路会给出一份上千行的
// HLS 清单（实测单条 1908 行 / 约 310 KB）。每行分片 URI 都要 new URL()
// 解析、再把签名参数整体编码进 /emby-media/ 代理地址，单次改写实测约 6.5 ms。
// 客户端的典型行为是“退出详情页再进来 / 播放器进度条拖动重试 / 多线程加速
// 播放器并发拉同一份清单”，于是同一份清单会被反复改写；6.5 ms 已经贴着
// Workers 默认 CPU 预算，冷启动实例叠上解析开销后就会返回 Cloudflare
// 1102（Worker exceeded resource limits，客户端只看到 503）。
// 这里把“改写后的清单”按部署源 + 目标清单地址 + depth 记一小段时间，并且
// 只在输入清单内容与写入时完全一致时才复用，因此重新解析出的新清单不会被
// 旧结果顶掉。缓存同时持有原始清单和改写结果，必须按两份字符串合计记账，
// 再加一道 8 MB 总字节上限，避免高并发时反过来把 isolate 内存推高。
const REWRITTEN_HLS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_REWRITTEN_HLS_CACHE_ENTRIES = 24;
const MAX_REWRITTEN_HLS_CACHE_BYTES = 8 * 1024 * 1024;

function rewrittenHlsEntryBytes(entry) {
  const playlistLength = String(entry?.playlist || "").length;
  const outputLength = String(entry?.output || "").length;
  const playlistBytes = Number.isSafeInteger(playlistLength) && playlistLength > 0
    ? playlistLength
    : 0;
  const outputBytes = Number.isSafeInteger(outputLength) && outputLength > 0
    ? outputLength
    : 0;
  return playlistBytes + outputBytes;
}

// 媒体缓存条目都形如 { bytes: Uint8Array, headers, ... }，按实际字节数记账。
function mediaCacheEntryBytes(record) {
  const length = record?.bytes?.byteLength;
  return Number.isSafeInteger(length) && length > 0 ? length : 0;
}

// sizeOf / maxTotalBytes：媒体分片缓存只按“条数”限流是不够的 —— 24 条 Range
// 缓存每条约 1-2 MB，多个分片并发下载时，光这一张 Map 就能吃掉几十 MB，
// Cloudflare 1102（内存超限）就是这么撞上的。再加一道“总字节上限”：
// 写入时按 sizeOf(value) 记账，超了就从最久未用的一端淘汰。
// 播放源解析结果同样要按字节限流：解析器会把整段 HLS 清单内联成 data URL，
// 单个番号的结果经常几百 KB、个别可以到数 MB。旧实现只按“条数 1000”限流，
// 一台热点 isolate 连续解析几百个番号就能把内存推过 128 MB —— 这就是用户
// 反复遇到的 503 / 1102（Worker exceeded resource limits）。
function resolvedVideoCacheEntryBytes(video) {
  let bytes = 0;
  for (const variant of playbackVariants(video)) {
    bytes += String(variant?.sourceUrl || "").length;
    bytes += String(variant?.inlinePlaylist || "").length;
    bytes += 256;
  }
  return bytes;
}

function createTtlCache(ttlMs, maxEntries, options = {}) {
  const entries = new Map();
  const pending = new Map();
  const sizeOf = typeof options.sizeOf === "function" ? options.sizeOf : null;
  const maxTotalBytes = Number.isFinite(options.maxTotalBytes) &&
      options.maxTotalBytes > 0
    ? Math.floor(options.maxTotalBytes)
    : 0;
  let totalBytes = 0;
  let generation = 0;

  const drop = (key) => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    entries.delete(key);
    if (entry.size > 0) totalBytes -= entry.size;
    return entry.value;
  };

  const read = (key) => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      drop(key);
      return undefined;
    }
    // 命中后挪到末尾，容量满时优先淘汰最久没用到的键。
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  };

  // ttlOverrideMs：个别结果需要比全局 TTL 更短的存活时间（例如“没翻到底”的
  // 列表：只用来吸收同一瞬间的并发请求，不能像完整结果那样长时间复用）。
  const write = (key, value, ttlOverrideMs = 0) => {
    const lifetime = Number.isFinite(ttlOverrideMs) && ttlOverrideMs > 0
      ? ttlOverrideMs
      : ttlMs;
    const size = sizeOf
      ? Math.max(0, Math.floor(Number(sizeOf(value)) || 0))
      : 0;
    drop(key);
    entries.set(key, { value, expires: Date.now() + lifetime, size });
    totalBytes += size;
    while (
      entries.size > maxEntries ||
      (maxTotalBytes > 0 && totalBytes > maxTotalBytes)
    ) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      drop(oldest);
    }
  };

  const run = async (key, compute, cacheResult) => {
    const cached = read(key);
    if (cached !== undefined) return cached;
    const running = pending.get(key);
    if (running) return running;
    const startedAtGeneration = generation;
    const task = (async () => {
      const value = await compute();
      if (
        cacheResult &&
        value !== undefined &&
        value !== null &&
        generation === startedAtGeneration
      ) {
        write(key, value);
      }
      return value;
    })();
    pending.set(key, task);
    try {
      return await task;
    } finally {
      pending.delete(key);
    }
  };

  return {
    read,
    write,
    // 手动丢弃某个 key（例如缓存里的直链已失效，需要重新解析）。
    forget: (key) => {
      drop(key);
      pending.delete(key);
    },
    // 只丢弃缓存值、保留同一 key 正在进行的解析：用于“缓存内容不可信
    // （例如只剩单线路的残次品）但并发去重不能被打断”的场景。
    forgetEntry: (key) => {
      drop(key);
    },
    // 同一个 key 的并发请求只回源一次；失败不缓存，等下次再试。
    fetch: (key, compute) => run(key, compute, true),
    // 只复用同一 key 正在进行中的请求，不把结果写进缓存。
    coalesce: (key, compute) => run(key, compute, false),
    hasPending: (key) => pending.has(key),
    clear: () => {
      generation += 1;
      entries.clear();
      pending.clear();
      totalBytes = 0;
    },
  };
}

const MOVIE_CACHE = createTtlCache(MOVIE_CACHE_TTL_MS, MAX_MOVIE_CACHE_ENTRIES);
// 播放源解析结果按“条数 + 总字节”双重限流：条数上限保证 LRU 行为可预期，
// 字节上限才是防 1102 的关键（见 resolvedVideoCacheEntryBytes 的注释）。
const MAX_RESOLVE_VIDEO_CACHE_ENTRIES = 160;
const MAX_RESOLVE_VIDEO_CACHE_BYTES = 16 * 1024 * 1024;
const RESOLVE_VIDEO_CACHE = createTtlCache(
  RESOLVE_CACHE_TTL_MS,
  MAX_RESOLVE_VIDEO_CACHE_ENTRIES,
  {
    sizeOf: resolvedVideoCacheEntryBytes,
    maxTotalBytes: MAX_RESOLVE_VIDEO_CACHE_BYTES,
  },
);
// 只存“解析到一半”的公共线路快照，见 PARTIAL_RESOLVE_TTL_MS 的注释。
// 半成品快照比完整结果更“胖”（每条链路刚发布的快照都是整份内联清单），
// 但活得更短，所以字节上限再收紧一档。
const MAX_PARTIAL_RESOLVE_CACHE_ENTRIES = 32;
const MAX_PARTIAL_RESOLVE_CACHE_BYTES = 8 * 1024 * 1024;
const PARTIAL_RESOLVE_CACHE = createTtlCache(
  PARTIAL_RESOLVE_TTL_MS,
  MAX_PARTIAL_RESOLVE_CACHE_ENTRIES,
  {
    sizeOf: resolvedVideoCacheEntryBytes,
    maxTotalBytes: MAX_PARTIAL_RESOLVE_CACHE_BYTES,
  },
);
const RESOLVE_SUBTITLE_CACHE = createTtlCache(RESOLVE_CACHE_TTL_MS, MAX_RESOLVE_CACHE_ENTRIES);
const LIST_CACHE = createTtlCache(LIST_CACHE_TTL_MS, MAX_LIST_CACHE_ENTRIES);
const JAVDB_PUBLIC_SEARCH_PAGE_CACHE = createTtlCache(
  JAVDB_PUBLIC_SEARCH_PAGE_CACHE_TTL_MS,
  JAVDB_PUBLIC_SEARCH_PAGE_CACHE_MAX_ENTRIES,
);
const LIST_WINDOW_CACHE = createTtlCache(LIST_WINDOW_TTL_MS, MAX_LIST_WINDOW_ENTRIES);
const API_TOKEN_CACHE = createTtlCache(60 * 1000, 500);
const SHARED_API_TOKEN_CACHE = createTtlCache(10 * 60 * 1000, 1);
const JAVDB_DEVICE_NAMESPACE = "javdb-anonymous-device-v1";
const JAVDB_AUTH_STATES = new Map();
const JAVDB_AUTH_STATE_INFLIGHT = new Map();
const JAVDB_DEVICE_REGISTRATIONS = new Map();
// 详情接口要求 JWT 时，刚从列表点进来的条目仍需要从公开页面解析真实番号。
const MOVIE_ID_TO_NUMBER_CACHE = createTtlCache(MOVIE_CACHE_TTL_MS, 5000);
const MEDIA_SEGMENT_BODY_CACHE = createTtlCache(
  MEDIA_SEGMENT_CACHE_MAX_AGE_SECONDS * 1000,
  MEDIA_SEGMENT_BODY_CACHE_MAX_ENTRIES,
  {
    sizeOf: mediaCacheEntryBytes,
    maxTotalBytes: MEDIA_SEGMENT_BODY_CACHE_MAX_TOTAL_BYTES,
  },
);
const MEDIA_SEGMENT_PREFIX_CACHE = createTtlCache(
  MEDIA_SEGMENT_CACHE_MAX_AGE_SECONDS * 1000,
  MEDIA_SEGMENT_PREFIX_CACHE_MAX_ENTRIES,
);
const MEDIA_SEGMENT_RANGE_CACHE = createTtlCache(
  MEDIA_SEGMENT_CACHE_MAX_AGE_SECONDS * 1000,
  MEDIA_SEGMENT_RANGE_CACHE_MAX_ENTRIES,
  {
    sizeOf: mediaCacheEntryBytes,
    maxTotalBytes: MEDIA_SEGMENT_RANGE_CACHE_MAX_TOTAL_BYTES,
  },
);
// 清单改写结果：同一份上游清单被反复改写时直接复用，省掉上千次 URL 解析。
const REWRITTEN_HLS_CACHE = createTtlCache(
  REWRITTEN_HLS_CACHE_TTL_MS,
  MAX_REWRITTEN_HLS_CACHE_ENTRIES,
  {
    sizeOf: rewrittenHlsEntryBytes,
    maxTotalBytes: MAX_REWRITTEN_HLS_CACHE_BYTES,
  },
);

// ---------- 边缘缓存（跨实例复用） ----------
// 上面的缓存只活在“当前 Worker 实例”的内存里：实例重启、扩容、换节点后就全部失效，
// 于是每次冷启动都要重新回源，“第一次总是慢”主要就慢在这里。
// 下面把最热的几类结果（影片元数据 / 播放源解析 / 字幕列表 / 分类列表页）
// 再写一份到 Cloudflare 的边缘缓存：不同客户端、不同实例都能直接命中；
// 缓存键做哈希、不含登录信息，既不会串号也不会泄漏 token。
let edgeCacheOrigin = "";

const EDGE_NAMESPACE_MOVIE = "movie";
const EDGE_NAMESPACE_MOVIE_ID_NUMBER = "movie-id-number";
const EDGE_NAMESPACE_VIDEO = "video";
// 解析中途的“公共线路快照”单独用一个命名空间：它和 EDGE_NAMESPACE_VIDEO 里
// 的“完整结果”绝不能混，否则别的 isolate 会把半成品当成最终结果而不去补源。
const EDGE_NAMESPACE_VIDEO_PARTIAL = "video-partial";
const EDGE_NAMESPACE_SUBTITLE = "subtitle";
const EDGE_NAMESPACE_LIST = "list";
const EDGE_NAMESPACE_PUBLIC_SEARCH = "public-search";
// 解析器原始 JSON 单独缓一份（键 = code+lang，本身就是解析接口的 URL）。
// 上游这份 JSON 冷启动要 6.6~8.7 秒才吐完，而同一个番号的线路在几分钟内不会
// 变：缓存下来后，“首屏没等到的第二次请求”“退出详情页 20 秒后的重拉”
// “并发打进来的 PlaybackInfo”都能立刻拿到全部线路，不再各付一次冷启动。
const EDGE_NAMESPACE_RESOLVER = "resolver-json";

function edgeCacheStore() {
  try {
    return typeof caches !== "undefined" && caches && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

function edgeCacheRequest(namespace, key) {
  if (!edgeCacheOrigin) {
    return null;
  }
  try {
    return new Request(
      `${edgeCacheOrigin}/__emby-cache/v1/${namespace}/${md5(String(key))}`,
      { method: "GET" },
    );
  } catch {
    return null;
  }
}

async function edgeCacheRead(namespace, key) {
  const store = edgeCacheStore();
  const cacheKey = store ? edgeCacheRequest(namespace, key) : null;
  if (!store || !cacheKey) {
    return undefined;
  }
  try {
    const hit = await store.match(cacheKey);
    if (!hit) {
      return undefined;
    }
    const value = await hit.json();
    return value === undefined || value === null ? undefined : value;
  } catch {
    return undefined;
  }
}

async function edgeCacheWrite(namespace, key, value, ttlSeconds) {
  const store = edgeCacheStore();
  const cacheKey = store ? edgeCacheRequest(namespace, key) : null;
  if (!store || !cacheKey) {
    return;
  }
  try {
    const seconds = Math.max(30, Math.round(Number(ttlSeconds) || 30));
    await store.put(cacheKey, new Response(JSON.stringify(value), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        // 边缘缓存按响应头里的 max-age 决定存活时间。
        "cache-control": `public, max-age=${seconds}`,
      },
    }));
  } catch {
    // 边缘缓存写失败（不支持、配额等）不能影响正常返回。
  }
}

function forgetEdgeCache(namespace, key) {
  const store = edgeCacheStore();
  const cacheKey = store ? edgeCacheRequest(namespace, key) : null;
  if (!store || !cacheKey) {
    return;
  }
  try {
    store.delete(cacheKey).catch(() => {});
  } catch {
    // 忽略：删不掉也不影响本次播放。
  }
}

// 图片内容只跟“影片 + 尺寸”有关：把 api_key / UserId 这类随会话变化的参数剔除，
// 不同客户端、不同登录状态就能共用同一份图片边缘缓存，命中率更高。
function edgeImageCacheKey(url) {
  const parts = [];
  for (const name of ["maxWidth", "maxHeight", "width", "height", "quality", "tag"]) {
    const value = url.searchParams.get(name);
    if (value) {
      parts.push(`${name}=${value}`);
    }
  }
  return new Request(
    `${url.origin}/__emby-cache/v1/image/${md5(`${url.pathname}|${parts.join("&")}`)}`,
    { method: "GET" },
  );
}

// 分类 / 演员列表页的两级缓存：内存命中直接返回；内存没有但边缘有就回填内存；
// 两边都没有才回源上游（回源结果非空时再写一份到边缘）。
async function cachedListPage(cacheKey, ttlSeconds, compute) {
  const cached = LIST_CACHE.read(cacheKey);
  if (cached !== undefined) return cached;
  const shared = await edgeCacheRead(EDGE_NAMESPACE_LIST, cacheKey);
  if (shared !== undefined) {
    LIST_CACHE.write(cacheKey, shared);
    return shared;
  }
  const page = await LIST_CACHE.coalesce(cacheKey, compute);
  if (page && Array.isArray(page.movies) && page.movies.length > 0) {
    if (page.truncated) {
      // 没翻到底的结果（上游抖动，或撞上翻页预算提前收尾）“少了几百条”。
      // 这种结果绝不能进共享边缘缓存（5 分钟）或内存缓存（60 秒）：一旦被
      // 缓存住，客户端在接下来几分钟里一直看到同一份缺量的列表，两端数量
      // 也会互相矛盾（用户反馈的“搜索资源变少”）。这里只留 10 秒，
      // 用来吸收同一瞬间的并发重试。
      LIST_CACHE.write(cacheKey, page, TRUNCATED_LIST_CACHE_TTL_MS);
    } else {
      LIST_CACHE.write(cacheKey, page);
      await edgeCacheWrite(EDGE_NAMESPACE_LIST, cacheKey, page, ttlSeconds);
    }
  }
  return page;
}

// 全量扫描路径的“窗口复用”：整轮扫描只做一次，翻页时从窗口里切。
// 只对 needAll（结果与 StartIndex / requiredCount 无关）的路径调用；
// 那条路径下 requiredCount 只用于切片，所以复用的结果与逐页重扫完全一致。
// 扫描没到底（上游抖动 / 撞上翻页预算）且窗口不够翻时返回 null，
// 由调用方退回原来的“按页重扫”，避免给出错位的分页。
async function windowedListScan(windowKey, startIndex, limit, computeWindow) {
  let window = LIST_WINDOW_CACHE.read(windowKey);
  if (window === undefined) {
    window = await LIST_WINDOW_CACHE.coalesce(windowKey, () => computeWindow(LIST_PAGE_WINDOW));
    // 没翻到底的窗口同样不能缓存：它少了几百条，缓存 5 分钟会让翻页、重进
    // 搜索结果页的客户端一直拿到缺量列表。只做并发合并，扫描窗口本身不留。
    if (window && !window.truncated) {
      LIST_WINDOW_CACHE.write(windowKey, window);
    }
  }
  if (!window || !Array.isArray(window.movies)) return null;
  if (window.truncated && startIndex + limit > window.movies.length) return null;
  return {
    movies: window.movies.slice(startIndex, startIndex + limit),
    totalRecordCount: window.totalRecordCount,
    truncated: window.truncated,
    libraryEntries: window.libraryEntries,
  };
}

// 并发抓取上游分页：原来一页一页顺序请求，首次打开分类/演员页要等很久。
// 现在按页码小批量并发抓取、再按页码顺序合并，同时保留“够用就提前停止”的快速路径。
// 并发度实测（同一批 20 个上游分页）：6 并发要 15.4 秒，而且总有分页卡到 10 秒
// 超时后重试（长尾拖垮整轮扫描，搜索因此撞上翻页预算、只返回一半结果）；
// 12 并发只要 5.7 秒、没有超时。上游在更高并发下会整体挂起（20 并发实测有请求
// 卡住 5 分钟），所以定在 12。
const SOURCE_PAGE_CONCURRENCY = 12;
// 单次“列表 / 搜索”翻页扫描的墙钟预算（毫秒）。
// 上游偶发抖动时，单个分页要等满 FETCH_TIMEOUT_MS 再重试一次，最坏能把一次搜索
// 拖到 20 秒以上，客户端就报 “Connection timeout”。这里给整轮扫描一个绝对截止
// 时间：预算内没翻完就按“没翻到底”返回已有结果（上层本来就是这样处理部分结果的），
// 用略少的条数换取“不再超时”。12 并发下正常一次全量扫描（约 20 页上游分页）
// 实测 6 秒左右，9 秒预算留了余量；再往上调就会逼近客户端自己的请求超时
// （Emby 客户端约 10 秒），反而会被客户端砍断。
const LIST_SCAN_DEADLINE_MS = 9000;

async function fetchPagesInParallel(options) {
  const {
    maxPages,
    pageSize,
    needAll,
    enough,
    fetchPage,
    collect,
    isPageExhausted,
    concurrency = SOURCE_PAGE_CONCURRENCY,
    initialConcurrency = concurrency,
    deadline = 0,
  } = options;

  let sourcePage = 1;
  while (sourcePage <= maxPages) {
    if (!needAll && enough()) {
      return false;
    }
    if (deadline && Date.now() >= deadline) {
      // 预算耗尽：不再开新批次，按“没翻到底”返回，避免拖过客户端超时。
      return false;
    }
    const batch = [];
    const batchConcurrency = sourcePage === 1
      ? Math.max(1, Math.min(concurrency, Number(initialConcurrency) || concurrency))
      : concurrency;
    for (let page = sourcePage; page < sourcePage + batchConcurrency && page <= maxPages; page += 1) {
      batch.push(page);
    }
    const results = await Promise.all(batch.map(async (page) => {
      try {
        return { page, movies: await fetchPage(page) };
      } catch {
        return { page, movies: null };
      }
    }));
    results.sort((left, right) => left.page - right.page);

    for (const result of results) {
      if (result.movies === null) {
        // 这一页抓取失败：不要继续往后翻，交给上层按“没翻到底”处理。
        if (result.page === sourcePage) return false;
        continue;
      }
      const movies = Array.isArray(result.movies) ? result.movies : [];
      if (movies.length) {
        collect(movies);
      }
      const pageIsExhausted = typeof isPageExhausted === "function"
        ? isPageExhausted(movies, result.page)
        : movies.length < pageSize;
      if (pageIsExhausted) {
        // 这一页不满一页，说明已经翻到结果末尾。
        return true;
      }
    }
    sourcePage += batch.length;
  }
  return false;
}
async function javdbRequest(path, env, fetchImpl, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const body = javdbRequestBody(options.body);
  const origin = apiOrigin(env);
  const state = await loadJavdbAuthState(env);

  const makeUrl = (modern) => {
    const url = new URL(`${origin}${path}`);
    if (modern) {
      for (const [key, value] of Object.entries(javdbPublicRequestParams(state.deviceUuid))) {
        url.searchParams.set(key, value);
      }
    }
    if (options.query) {
      Object.entries(options.query).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== "") {
          url.searchParams.set(key, String(value));
        }
      });
    }
    if (modern) url.searchParams.sort();
    return url;
  };

  const perform = async (modern) => {
    const url = makeUrl(modern);
    const requestBody = modern ? body : options.body;
    let headers;
    if (modern) {
      headers = await javdbXjdHeaders(state, method, url, body, options.token || "");
    } else {
      headers = new Headers(options.headers);
      headers.set("accept", "application/json");
      headers.set("user-agent", "Mozilla/5.0");
      headers.set("jdsignature", createJavdbSignature());
      if (options.token) headers.set("authorization", options.token);
    }
    if (modern && method !== "GET" && method !== "HEAD") {
      headers.set("content-type", "application/x-www-form-urlencoded");
    }
    return requestJavdbApi(url, method, requestBody, headers, fetchImpl, options.deadline);
  };

  if (state.mode === "xjd") {
    try {
      return await perform(true);
    } catch (error) {
      if (error?.action !== "DeviceExpired" && !isJavdbInvalidSignatureError(error)) {
        throw error;
      }
      await invalidateJavdbAuthState(env, state);
      const refreshed = await registerJavdbAnonymousDevice(
        env,
        fetchImpl,
        state,
        options.deadline,
      );
      return perform(Boolean(refreshed.credentials));
    }
  }

  try {
    return await perform(false);
  } catch (error) {
    if (!isJavdbLegacySignatureError(error) && !isJavdbInvalidSignatureError(error)) {
      throw error;
    }
    let registered;
    try {
      registered = await registerJavdbAnonymousDevice(
        env,
        fetchImpl,
        state,
        options.deadline,
      );
    } catch {
      throw error;
    }
    return perform(Boolean(registered.credentials));
  }
}

async function upstreamJson(path, env, fetchImpl) {
  const response = await fetchWithRetry(fetchImpl, new URL(path, upstreamOrigin(env)).toString(), {
    headers: { accept: "application/json" },
    redirect: "follow",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || payload.error || `Upstream HTTP ${response.status}`);
  }
  return payload;
}

// 解析器原始 JSON 的缓存时长：同一番号的线路在几分钟内是稳定的，5 分钟足够覆盖
// “首屏 → 客户端 20 秒后重拉 → 用户退出详情页再重进”这一串请求。
const RESOLVER_JSON_CACHE_TTL_MS = 5 * 60 * 1000;
// 本实例内存副本：边缘缓存读一次要跨一次 caches.default 并把 1MB+ 的 JSON 重新
// 解析一遍（这才是 CPU 大头），命中后放内存里直接复用解析好的对象。
const RESOLVER_JSON_MEMORY = new Map();
// 每份解析 JSON 常见 0.7~1.8 MB（内联 HLS 清单），8 份就是十几 MB 常驻内存。
// 它只是“避免重复解析”的加速层，边缘缓存仍在，所以只留最近 2 份，并再按
// 实际线路字符串大小限制总字节数；单份就超过预算的大 JSON 直接不驻留。
const RESOLVER_JSON_MEMORY_MAX_ENTRIES = 2;
const RESOLVER_JSON_MEMORY_MAX_BYTES = 4 * 1024 * 1024;
let resolverJsonMemoryBytes = 0;
// 同一 URL 的并发回源合并成一次。典型场景：详情页 Items 与紧接着的 PlaybackInfo
// 同时打同一个番号，两条链路各要 8~9 秒——不合并等于把冷启动付两遍。
const RESOLVER_JSON_INFLIGHT = new Map();

function isCacheableResolverJson(payload) {
  return Boolean(payload && typeof payload === "object" && sourceVariants(payload).length);
}

function resolverJsonPayloadBytes(payload) {
  let bytes = 128;
  for (const variant of sourceVariants(payload)) {
    bytes += 128;
    if (typeof variant === "string") {
      bytes += variant.length;
      continue;
    }
    if (!variant || typeof variant !== "object") continue;
    const raw = sourceUrlValue(variant);
    if (typeof raw === "string") bytes += raw.length;
    for (const key of [
      "name",
      "title",
      "quality",
      "label",
      "type",
      "sourceType",
      "source_type",
      "referer",
      "origin",
    ]) {
      const value = variant[key];
      if (typeof value === "string") bytes += value.length;
    }
  }
  return Math.max(1, Math.floor(bytes));
}

function dropResolverJsonMemory(key) {
  const entry = RESOLVER_JSON_MEMORY.get(key);
  if (!entry) return false;
  RESOLVER_JSON_MEMORY.delete(key);
  resolverJsonMemoryBytes = Math.max(
    0,
    resolverJsonMemoryBytes - Math.max(0, Number(entry.size) || 0),
  );
  return true;
}

function storeResolverJsonMemory(key, payload) {
  if (!isCacheableResolverJson(payload)) return;
  const size = resolverJsonPayloadBytes(payload);
  dropResolverJsonMemory(key);
  if (size > RESOLVER_JSON_MEMORY_MAX_BYTES) return;
  RESOLVER_JSON_MEMORY.set(key, { at: Date.now(), payload, size });
  resolverJsonMemoryBytes += size;
  while (
    RESOLVER_JSON_MEMORY.size > RESOLVER_JSON_MEMORY_MAX_ENTRIES ||
    resolverJsonMemoryBytes > RESOLVER_JSON_MEMORY_MAX_BYTES
  ) {
    const oldest = RESOLVER_JSON_MEMORY.keys().next().value;
    if (oldest === undefined) break;
    dropResolverJsonMemory(oldest);
  }
}

function clearResolverJsonMemory() {
  RESOLVER_JSON_MEMORY.clear();
  resolverJsonMemoryBytes = 0;
}

async function fetchResolverJsonUpstream(url, env, fetchImpl, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVER_FIRST_VARIANT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(String(url), {
      headers: { accept: "application/json" },
      redirect: "follow",
      signal: controller.signal,
    });
    const payload = await readResolverJsonResponse(response, {
      timeoutMs: RESOLVER_FIRST_VARIANT_TIMEOUT_MS,
      onVariants: options.onVariants,
    });
    if (!response.ok) {
      const detail = payload.code ? ` [code=${payload.code}]` : "";
      throw new Error(`${payload.message || payload.error || `Resolver HTTP ${response.status}`}${detail}`);
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

async function resolverJsonUrl(url, env, fetchImpl, options = {}) {
  const key = String(url);
  const onVariants = typeof options.onVariants === "function"
    ? options.onVariants
    : null;
  // 命中缓存时也要把已经解析好的线路回调一次：调用方（resolveVideo）靠这个
  // 回调发布首屏快照，缓存命中反而更快出现多线路。
  const emitCachedVariants = (payload) => {
    if (!onVariants) return;
    const variants = sourceVariants(payload);
    if (!variants.length) return;
    try {
      onVariants({ variants: variants.slice() });
    } catch {
      // 回调异常不影响本次解析。
    }
  };

  const memory = RESOLVER_JSON_MEMORY.get(key);
  if (memory && Date.now() - memory.at < RESOLVER_JSON_CACHE_TTL_MS) {
    dbgResolve("rjson-mem-hit", "", { url: key.slice(0, 90) });
    emitCachedVariants(memory.payload);
    return memory.payload;
  }
  if (memory) {
    dropResolverJsonMemory(key);
  }

  try {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_RESOLVER, key);
    if (isCacheableResolverJson(shared)) {
      dbgResolve("rjson-edge-hit", "", { url: key.slice(0, 90) });
      storeResolverJsonMemory(key, shared);
      emitCachedVariants(shared);
      return shared;
    }
  } catch {
    // 边缘缓存读失败按“没缓存”处理，继续回源。
  }

  const inflight = RESOLVER_JSON_INFLIGHT.get(key);
  if (inflight) {
    // 并发合并：只打一次上游，后到的订阅者共享同一份流式线路回调。
    dbgResolve("rjson-inflight-join", "", { url: key.slice(0, 90) });
    if (onVariants) inflight.subscribers.push(onVariants);
    return inflight.promise;
  }
  dbgResolve("rjson-upstream-start", "", { url: key.slice(0, 90) });
  const upstreamStartedAt = Date.now();
  const entry = { subscribers: onVariants ? [onVariants] : [], promise: null };
  entry.promise = fetchResolverJsonUpstream(url, env, fetchImpl, {
    onVariants: (payload) => {
      for (const subscriber of entry.subscribers) {
        try {
          subscriber(payload);
        } catch {
          // 单个订阅者异常不影响其它订阅者。
        }
      }
    },
  }).then(
    (payload) => {
      if (RESOLVER_JSON_INFLIGHT.get(key) === entry) {
        RESOLVER_JSON_INFLIGHT.delete(key);
      }
      if (isCacheableResolverJson(payload)) {
        dbgResolve("rjson-upstream-done", "", {
          url: key.slice(0, 90),
          ms: Date.now() - upstreamStartedAt,
          n: sourceVariants(payload).length,
        });
        storeResolverJsonMemory(key, payload);
        // 不 await：1MB+ 的序列化不该追加到已经等了 8 秒的响应上。
        // 失败只影响下一次请求能否命中，不影响本次结果。
        edgeCacheWrite(
          EDGE_NAMESPACE_RESOLVER,
          key,
          payload,
          RESOLVER_JSON_CACHE_TTL_MS / 1000,
        ).catch(() => {});
      }
      return payload;
    },
    (error) => {
      if (RESOLVER_JSON_INFLIGHT.get(key) === entry) {
        RESOLVER_JSON_INFLIGHT.delete(key);
      }
      throw error;
    },
  );
  RESOLVER_JSON_INFLIGHT.set(key, entry);
  return entry.promise;
}

async function resolverJson(path, env, fetchImpl) {
  return resolverJsonUrl(`${resolverOrigin(env)}${path}`, env, fetchImpl);
}

function movieFromPayload(payload) {
  return payload?.movie || payload?.data?.movie || payload?.data || payload;
}

function moviesFromPayload(payload) {
  return payload?.movies || payload?.data?.movies || [];
}

function isJavdbAuthRequiredError(error) {
  if (["JWTVerificationError", "LoginRequired", "Unauthorized", "TokenInvalid", "TokenExpired"]
    .includes(String(error?.action || ""))) {
    return true;
  }
  return /請登錄帳號|请登录账号|請登錄|请登录|JWTVerificationError|UpgradeRequired|請更新\s*App|请更新\s*App|更新 App 到最新版本/i
    .test(String(error instanceof Error ? error.message : error || ""));
}

function cachedMovieById(id, env, upstreamToken) {
  const key = movieCacheKey(id, env, upstreamToken);
  return MOVIE_CACHE.read(key) ?? undefined;
}

function tagName(tag) {
  return typeof tag === "string" ? tag : tag?.name || "";
}

function hasChineseSubtitles(movie) {
  return Boolean(movie?.has_cnsub || Number(movie?.play_subtitle || 0) > 0);
}

function isPlayableChinese(movie) {
  return Boolean(movie?.can_play) && hasChineseSubtitles(movie);
}

function exactSearchCode(searchTerm) {
  return movieNumberFromText(String(searchTerm || "").trim());
}

function movieNumberPrefixForExactCode(code) {
  return /^([a-z]{2,6})-\d{2,5}$/i.exec(String(code || ""))?.[1] || "";
}

function isMovieNumberPrefixSearch(searchTerm) {
  const term = String(searchTerm || "").trim();
  return /^[a-z]{2,6}\d{0,4}$/i.test(term) && !exactSearchCode(term);
}

// 上游对“单个汉字/单字母”这种极短关键词直接返回 0 条（实测 q=母 → 0 条，
// q=人 / q=大 / q=A / q=1 同样为 0），必须补通配符才搜得到（q=母* → 950 条）。
// 多字符关键词加不加 "*" 结果数量一致（母亲 / 温泉 / 时间停止 / nsps 实测相同），
// 所以只在短关键词上补，既修好单字搜索，又不改变既有搜索语义。
function upstreamSearchQuery(searchTerm, exactCode) {
  const term = String(searchTerm || "").trim();
  if (!term || exactCode || term.includes("*")) {
    return term;
  }
  return [...term].length <= 2 ? `${term}*` : term;
}

function decodeJavdbHtmlEntities(value) {
  return String(value || "")
    .replace(/&#x([\da-f]{1,6});?/gi, (_match, code) => {
      try { return String.fromCodePoint(Number.parseInt(code, 16)); } catch { return ""; }
    })
    .replace(/&#(\d{1,7});?/g, (_match, code) => {
      try { return String.fromCodePoint(Number.parseInt(code, 10)); } catch { return ""; }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function javdbHtmlText(value) {
  return decodeJavdbHtmlEntities(
    String(value || "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?\s*>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

function javdbHtmlAttribute(attributes, name) {
  const escapedName = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `(?:^|\\s)${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(String(attributes || ""));
  return decodeJavdbHtmlEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "");
}

function javdbHtmlElements(html, tagName, className) {
  const found = [];
  const pattern = new RegExp(
    `<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`,
    "gi",
  );
  for (const match of String(html || "").matchAll(pattern)) {
    const classes = javdbHtmlAttribute(match[1], "class").split(/\s+/);
    if (classes.includes(className)) {
      found.push({ attributes: match[1], html: match[2] });
    }
  }
  return found;
}

function javdbHtmlAnchorTexts(html) {
  const values = [];
  for (const match of String(html || "").matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const value = javdbHtmlText(match[2]);
    if (value) values.push(value);
  }
  return [...new Set(values)];
}

function parseJavdbPublicSearchPage(html, currentPage = 1) {
  const sourceHtml = String(html || "");
  const movies = [];
  const seen = new Set();
  for (const match of sourceHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = match[1] || "";
    const classes = javdbHtmlAttribute(attrs, "class").split(/\s+/);
    if (!classes.includes("box")) continue;
    const href = javdbHtmlAttribute(attrs, "href");
    let url;
    try {
      url = new URL(href, JAVDB_PUBLIC_ORIGIN);
    } catch {
      continue;
    }
    if (url.hostname !== new URL(JAVDB_PUBLIC_ORIGIN).hostname) continue;
    const id = url.pathname.match(/^\/v\/([^/]+)\/?$/i)?.[1] || "";
    if (!id || seen.has(id)) continue;

    const card = match[2] || "";
    const titleMarkup = javdbHtmlElements(card, "div", "video-title")[0]?.html || "";
    const title = javdbHtmlText(titleMarkup) || javdbHtmlAttribute(attrs, "title");
    const number = movieNumberFromText(title);
    const imageAttrs = card.match(/<img\b([^>]*)>/i)?.[1] || "";
    const cover = absoluteHttpUrl(
      javdbHtmlAttribute(imageAttrs, "src") || javdbHtmlAttribute(imageAttrs, "data-src"),
      JAVDB_PUBLIC_ORIGIN,
    );
    const releaseText = javdbHtmlText(
      javdbHtmlElements(card, "div", "meta")[0]?.html || "",
    );
    const releaseDate = releaseText.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || "";
    const tagMarkup = javdbHtmlElements(card, "div", "tags")[0]?.html || "";
    const tags = javdbHtmlElements(tagMarkup, "span", "tag")
      .map((entry) => javdbHtmlText(entry.html))
      .filter(Boolean);
    const cardText = javdbHtmlText(card);
    movies.push({
      id,
      number,
      title,
      origin_title: title,
      cover_url: cover,
      release_date: releaseDate,
      tags,
      actors: [],
      can_play: /\btag-can-play\b|可播放|playable/i.test(attrs + card),
      has_cnsub: /中文字幕|中文字幕|中文字幕/i.test(cardText),
    });
    seen.add(id);
  }

  const hasNextPage = [...sourceHtml.matchAll(/href=["']([^"']+)["']/gi)]
    .some((match) => {
      const href = decodeJavdbHtmlEntities(match[1]).replace(/&amp;/g, "&");
      try {
        const url = new URL(href, JAVDB_PUBLIC_ORIGIN);
        return Number(url.searchParams.get("page") || 0) > currentPage;
      } catch {
        return false;
      }
    });
  const isSearchPage = movies.length > 0 ||
    /class=["'][^"']*\b(?:movie-list|empty-message)\b[^"']*["']/i.test(sourceHtml);
  return { movies, hasNextPage, isSearchPage };
}

async function loadJavdbPublicSearchPage(
  searchTerm,
  page,
  fetchImpl,
  deadline = 0,
  env = {},
) {
  const url = new URL("/search", JAVDB_PUBLIC_ORIGIN);
  url.searchParams.set("q", String(searchTerm || "").trim());
  if (page > 1) url.searchParams.set("page", String(page));
  const pageBudget = () => deadline > 0
    ? Math.max(0, deadline - Date.now())
    : SELF_HOSTED_PAGE_TIMEOUT_MS;
  const directBudget = Math.min(2500, pageBudget());
  if (directBudget > 0) {
    try {
      const html = await fetchSelfHostedPageText(
        fetchImpl,
        url,
        {
          accept: "text/html,application/xhtml+xml",
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        directBudget,
        { maxAttempts: 1 },
      );
      if (!/<(?:!doctype\s+html|html|a)\b/i.test(html)) {
        throw new Error("JavDB public search returned non-HTML");
      }
      const parsed = parseJavdbPublicSearchPage(html, page);
      if (parsed.isSearchPage) return parsed;
    } catch {
      // JavDB may answer anonymous edge requests with a login page.
    }
  }

  let lastError = null;
  const jinaBudget = pageBudget();
  if (jinaBudget > 0 && !jinaRateLimited()) {
    const jinaUrl = new URL(
      `${JINA_READER_ORIGIN}/http://javdb.com${url.pathname}${url.search}`,
    );
    try {
      const html = await fetchSelfHostedPageText(
        fetchImpl,
        jinaUrl,
        {
          accept: "text/html",
          "x-respond-with": "html",
          "user-agent": SELF_HOSTED_PAGE_USER_AGENT,
        },
        Math.min(SELF_HOSTED_PAGE_TIMEOUT_MS, jinaBudget),
        {
          maxAttempts: 1,
          onRateLimit: (retryAfter) => noteJinaRateLimit(retryAfter),
        },
      );
      if (!/<(?:!doctype\s+html|html|a)\b/i.test(html)) {
        throw new Error("JavDB reader returned non-HTML");
      }
      const publicResult = parseJavdbPublicSearchPage(html, page);
      if (publicResult.isSearchPage) return publicResult;
      throw new Error("JavDB reader did not return a search results page");
    } catch (error) {
      lastError = error;
      if (/\b429\b/.test(String(error instanceof Error ? error.message : error))) {
        noteJinaRateLimit(0);
      }
    }
  }

  const microlinkBudget = pageBudget();
  if (microlinkBudget > 0) {
    try {
      const body = await fetchSelfHostedPageText(
        fetchImpl,
        microlinkReaderUrl(url, env),
        {},
        Math.min(MICROLINK_READER_TIMEOUT_MS, microlinkBudget),
        { maxAttempts: 1 },
      );
      const html = microlinkRenderedHtml(body);
      if (!html) throw new Error("JavDB Microlink reader returned no HTML");
      const publicResult = parseJavdbPublicSearchPage(html, page);
      if (!publicResult.isSearchPage) {
        throw new Error("JavDB Microlink reader did not return a search results page");
      }
      return publicResult;
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) throw lastError;
  throw new Error("JavDB public search deadline reached");
}

function isJavdbPublicSearchPage(value) {
  return Boolean(
    value?.isSearchPage === true &&
    Array.isArray(value.movies) &&
    typeof value.hasNextPage === "boolean",
  );
}

async function fetchJavdbPublicSearchPage(
  searchTerm,
  page,
  fetchImpl,
  deadline = 0,
  env = {},
) {
  const key = [
    "javdb-public-search-v2",
    String(searchTerm || "").trim().toLowerCase(),
    Math.max(1, Number(page) || 1),
  ].join("|");
  const cached = JAVDB_PUBLIC_SEARCH_PAGE_CACHE.read(key);
  if (isJavdbPublicSearchPage(cached)) return cached;

  return JAVDB_PUBLIC_SEARCH_PAGE_CACHE.fetch(key, async () => {
    const current = JAVDB_PUBLIC_SEARCH_PAGE_CACHE.read(key);
    if (isJavdbPublicSearchPage(current)) return current;
    const shared = await edgeCacheRead(EDGE_NAMESPACE_PUBLIC_SEARCH, key);
    if (isJavdbPublicSearchPage(shared)) {
      JAVDB_PUBLIC_SEARCH_PAGE_CACHE.write(key, shared);
      return shared;
    }

    const result = await loadJavdbPublicSearchPage(
      searchTerm,
      page,
      fetchImpl,
      deadline,
      env,
    );
    if (isJavdbPublicSearchPage(result)) {
      await edgeCacheWrite(
        EDGE_NAMESPACE_PUBLIC_SEARCH,
        key,
        result,
        JAVDB_PUBLIC_SEARCH_PAGE_CACHE_TTL_MS / 1000,
      );
    }
    return result;
  });
}

function movieMatchesExactSearch(movie, code) {
  if (!code) return false;
  return movieNumberFromText(movieNumber(movie)) === code;
}

function sourceFilterForSearch(library, code) {
  // 上游的 subtitle 过滤会把 RCTD-740 错当成 RCTD-340；精确番号搜索
  // 改用 can_play，再在本地按完整番号校正。
  return code ? "can_play" : library.sourceFilter;
}

function prioritizeExactSearchResults(movies, code) {
  if (!code || !Array.isArray(movies) || movies.length < 2) {
    return movies;
  }
  const exact = [];
  for (const movie of movies) {
    if (movieMatchesExactSearch(movie, code)) {
      exact.push(movie);
    }
  }
  // 精确番号命中时，上游模糊搜索常把 RCTD-340 之类的相近番号混进来。
  // 只保留完全匹配，避免客户端搜索结果里出现无法播放或错误的目标。
  return exact.length ? exact : movies;
}

// 搜索页的一轮抓取。精确番号首轮仍按上游的 can_play 过滤；若没有找到
// 完全匹配，再省略 movie_filter_by 重试一次，避免上游错误过滤掉目标资源。
async function collectSearchRoundMovies(options) {
  const {
    movies,
    seen,
    searchTerm,
    exactCode,
    filterBy,
    env,
    fetchImpl,
    upstreamToken,
    needsFullCatalog = false,
    requiredCount = 0,
    deadline = 0,
    acceptMovie,
    onFailure = () => {},
  } = options;

  // 单字关键词要补 "*" 上游才返回结果（见 upstreamSearchQuery 注释）。
  const upstreamQuery = upstreamSearchQuery(searchTerm, exactCode);
  const pageHasMore = new Map();
  const publicOnlyGuestSearch = !upstreamToken &&
    String(env.JAVDB_PUBLIC_SEARCH_ONLY || "").toLowerCase() === "true";

  return fetchPagesInParallel({
    maxPages: SEARCH_MAX_SOURCE_PAGES,
    pageSize: SEARCH_SOURCE_PAGE_SIZE,
    needAll: needsFullCatalog && !exactCode,
    concurrency: needsFullCatalog && !exactCode ? SOURCE_PAGE_CONCURRENCY : 1,
    initialConcurrency: 1,
    deadline,
    enough: () => exactCode
      ? movies.some((movie) => movieMatchesExactSearch(movie, exactCode))
      : movies.length >= requiredCount,
    fetchPage: async (page) => {
      let apiMovies = [];
      let apiError = null;
      if (!publicOnlyGuestSearch) {
        try {
          apiMovies = moviesFromPayload(await javdbRequest("/v2/search", env, fetchImpl, {
            query: {
              q: upstreamQuery,
              page,
              type: "movie",
              movie_filter_by: filterBy,
              limit: SEARCH_SOURCE_PAGE_SIZE,
            },
            token: upstreamToken,
            deadline,
          }));
        } catch (error) {
          apiError = error;
        }
      }

      const apiHasExactMatch = exactCode &&
        apiMovies.some((movie) => movieMatchesExactSearch(movie, exactCode));
      const shouldFetchPublic = publicOnlyGuestSearch || Boolean(apiError) ||
        (apiMovies.length < SEARCH_SOURCE_PAGE_SIZE && !apiHasExactMatch);
      let publicPage = null;
      let publicError = null;
      if (shouldFetchPublic) {
        try {
          publicPage = await fetchJavdbPublicSearchPage(
            searchTerm,
            page,
            fetchImpl,
            deadline,
            env,
          );
        } catch (error) {
          publicError = error;
        }
      }
      if (apiError && !publicPage) {
        onFailure(apiError);
        throw apiError;
      }
      if (apiMovies.length === 0 && !publicPage) {
        const error = publicError ||
          new Error("JavDB search sources are temporarily unavailable");
        onFailure(error);
        throw error;
      }
      pageHasMore.set(page, {
        apiAvailable: !publicOnlyGuestSearch && !apiError,
        apiCount: apiMovies.length,
        api: apiMovies.length >= SEARCH_SOURCE_PAGE_SIZE,
        publicAvailable: Boolean(publicPage),
        public: Boolean(publicPage?.hasNextPage),
      });
      return [...apiMovies, ...(publicPage?.movies || [])];
    },
    isPageExhausted: (_pageMovies, page) => {
      const status = pageHasMore.get(page);
      if (
        status?.apiAvailable &&
        !status.publicAvailable &&
        status.apiCount < SEARCH_SOURCE_PAGE_SIZE
      ) {
        return false;
      }
      return Boolean(status) &&
        (!status.apiAvailable || !status.api) &&
        (!status.publicAvailable || !status.public);
    },
    collect: (pageMovies) => {
      for (const movie of pageMovies) {
        if (!acceptMovie(movie) && !movieMatchesExactSearch(movie, exactCode)) {
          continue;
        }
        const key = String(movie.id ?? movie.number ?? "");
        if (key && !seen.has(key)) {
          seen.add(key);
          movies.push(movie);
        }
      }
    },
  });
}

function bytesStartWith(bytes, signature, offset = 0) {
  return bytes.length >= offset + signature.length &&
    signature.every((value, index) => bytes[offset + index] === value);
}

function sniffImageContentType(bytes) {
  for (const signature of IMAGE_SIGNATURES) {
    if (bytesStartWith(bytes, signature.bytes)) {
      return signature.contentType;
    }
  }
  if (
    bytesStartWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytesStartWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  if (
    bytesStartWith(bytes, [0x66, 0x74, 0x79, 0x70], 4) &&
    (
      bytesStartWith(bytes, [0x61, 0x76, 0x69, 0x66], 8) ||
      bytesStartWith(bytes, [0x61, 0x76, 0x69, 0x73], 8)
    )
  ) {
    return "image/avif";
  }
  return null;
}

function xorImageBytes(bytes, key, skip = 0) {
  const output = new Uint8Array(Math.max(bytes.length - skip, 0));
  for (let index = skip; index < bytes.length; index += 1) {
    output[index - skip] = bytes[index] ^ key;
  }
  return output;
}

function decodeImagePrefix(bytes) {
  const directType = sniffImageContentType(bytes);
  if (directType) {
    return { bytes, contentType: directType, xorKey: null };
  }

  if (bytes.length > 1) {
    const xorKey = bytes[0];
    const decoded = xorImageBytes(bytes, xorKey, 1);
    const contentType = sniffImageContentType(decoded);
    if (contentType) {
      return { bytes: decoded, contentType, xorKey };
    }
  }

  for (let skip = 0; skip <= 2; skip += 1) {
    const decoded = xorImageBytes(bytes, 0x7f, skip);
    const contentType = sniffImageContentType(decoded);
    if (contentType) {
      return { bytes: decoded, contentType, xorKey: 0x7f };
    }
  }

  return { bytes, contentType: null, xorKey: null };
}

async function decodeImageBody(body) {
  if (!body) {
    return { body: null, contentType: null };
  }

  const reader = body.getReader();
  const chunks = [];
  let byteLength = 0;
  while (byteLength < 12) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    chunks.push(result.value);
    byteLength += result.value.byteLength;
  }
  const prefix = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoded = decodeImagePrefix(prefix);
  const decodedBody = new ReadableStream({
    start(controller) {
      if (decoded.bytes.byteLength > 0) {
        controller.enqueue(decoded.bytes);
      }
    },
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          controller.close();
          return;
        }
        controller.enqueue(
          decoded.xorKey === null
            ? result.value
            : xorImageBytes(result.value, decoded.xorKey),
        );
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { body: decodedBody, contentType: decoded.contentType };
}

function imageContentType(imageUrl, declaredType, detectedType) {
  if (detectedType) {
    return detectedType;
  }
  const normalized = String(declaredType || "").toLowerCase();
  if (normalized.startsWith("image/")) {
    return declaredType;
  }

  const pathname = imageUrl.pathname.toLowerCase();
  for (const [extension, contentType] of IMAGE_CONTENT_TYPES) {
    if (pathname.endsWith(extension)) {
      return contentType;
    }
  }

  return "image/jpeg";
}

// 展示用影片名称：番号 + 完整标题，例如 “JUR-799 息子の友人と…”；
// 若标题本身已带番号前缀（如 “ABC-123 xxx”），就不再重复拼接。
// 影片真正的“片名”候选：按“越接近原始片名越优先”排序。
// series_name / series 是系列名，不是影片标题（“标题只剩系列名”的根因就是拿它当片名），
// 所以与系列名完全相同的候选会被跳过。
function movieTitleCandidates(movie) {
  const seriesName = String(movie?.series_name || movie?.series || "").trim();
  const seen = new Set();
  const candidates = [];
  for (const raw of [
    movie?.origin_title,
    movie?.original_title,
    movie?.title,
    movie?.name,
  ]) {
    const text = String(raw || "").trim();
    if (!text || seen.has(text)) continue;
    if (seriesName && text === seriesName) continue;
    seen.add(text);
    candidates.push(text);
  }
  return candidates;
}

// 番号 + 完整片名，例如 “JUR-799 息子の友人と…”。
// 片名本身已带番号前缀（如 “ABC-123 xxx”）时不再重复拼接；
// 找不到真正的片名时只返回番号，绝不拿系列名冒充片名。
function resolveMovieTitle(movie) {
  const number = movieNumber(movie);
  const candidates = movieTitleCandidates(movie);
  if (!candidates.length) return number ? String(number) : "";
  return joinNumberAndTitle(number, candidates[0]);
}

function movieDisplayName(movie) {
  return resolveMovieTitle(movie) || String(movie?.id || "");
}

// 番号(品番)常见形态:ABC-123 / ABC123 / 123456_789 / 259LUXU-1234。
// 只认“字母+数字”或“数字+分隔符+数字”这类明确的番号样式,避免把普通标题误当番号。
// 从标题里切出候选番号:按非字母数字的字符切开(含全角括号、顿号等)。
const NUMBER_TOKEN_SPLITTER = /[^A-Za-z0-9_-]+/;
const NUMBER_TOKEN_PATTERNS = [
  /^[A-Za-z]{2,6}-\d{2,5}$/,
  /^[A-Za-z]{2,6}\d{2,5}$/,
  /^\d{4,6}[-_]\d{2,4}$/,
  /^\d{2,4}[A-Za-z]{2,6}[-_]?\d{2,5}$/,
];

function looksLikeMovieNumber(token) {
  return NUMBER_TOKEN_PATTERNS.some((pattern) => pattern.test(token));
}

// 全角字母数字 / 各种横线统一成半角:否则 “JUR–799”“ＪＵ－７９９” 这类写法会被切碎,
// 番号就提取不出来(标题里只剩中文名,客户端看起来就是“标题不完整”)。
function normalizeNumberText(value) {
  return String(value || "")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63]/g, "-");
}

// 字母段和数字段被空格 / 横线分开时也整体识别(如 “JUR 799”“JUR-799”)。
const NUMBER_PAIR_PATTERN = /([A-Za-z]{2,6})[\s\-_]{0,3}(\d{2,5})(?![0-9])/;
// 标题里的这些“字母+数字”是画质 / 编码标记,不是番号。
const NUMBER_PAIR_BLOCKLIST = new Set([
  "HD", "FHD", "UHD", "SD", "WEB", "MP4", "AVI", "MOV", "MKV", "WMV",
  "HEVC", "AVC", "X264", "X265", "H264", "H265",
]);

// 从一段文字里提取番号:先整段匹配,再按词切,最后兜底“字母 + 数字”组合。
function movieNumberFromText(raw) {
  const text = normalizeNumberText(raw).trim();
  if (!text) return "";
  const upper = text.toUpperCase();
  if (looksLikeMovieNumber(upper)) {
    return upper;
  }
  for (const token of upper.split(NUMBER_TOKEN_SPLITTER)) {
    const value = token.trim();
    if (value && looksLikeMovieNumber(value)) {
      return value;
    }
  }
  const pair = NUMBER_PAIR_PATTERN.exec(upper);
  if (pair) {
    const letter = pair[1].toUpperCase();
    if (!NUMBER_PAIR_BLOCKLIST.has(letter)) {
      return letter + "-" + pair[2];
    }
  }
  return "";
}

// 取影片番号:优先用上游字段,字段缺失时从标题里兜底提取。
// (上游个别条目 number/number_letter 为空,以前会让客户端标题丢掉 JUR-799 这类番号。)
function movieNumber(movie) {
  const letterField = normalizeNumberText(movie?.number_letter || "").trim().toUpperCase();
  const numberField = normalizeNumberText(movie?.number || "").trim().toUpperCase();
  // 上游偶尔把番号拆成 number_letter + number 两个字段(如 “JUR” + “799”),
  // 这里先拼回完整番号,再去标题里兜底。
  if (/^[A-Z]{2,6}$/.test(letterField) && /^\d{2,5}$/.test(numberField)) {
    return letterField + "-" + numberField;
  }
  if (/^[A-Z]{2,6}$/.test(numberField) && /^\d{2,5}$/.test(letterField)) {
    return numberField + "-" + letterField;
  }
  // 上游字段有值就以它为准(保持原行为),只在字段为空时才从标题兜底提取。
  const explicit = normalizeNumberText(
    movie?.number || movie?.number_letter || movie?.code || "",
  ).trim().toUpperCase();
  if (explicit) {
    return explicit;
  }
  const candidates = [
    movie?.title,
    movie?.origin_title,
    movie?.original_title,
    movie?.name,
  ];
  for (const raw of candidates) {
    const found = movieNumberFromText(raw);
    if (found) return found;
  }
  return "";
}

function joinNumberAndTitle(number, title) {
  const text = String(title || "").trim();
  const code = String(number || "").trim();
  if (!code) return text;
  if (!text) return code;
  const pattern = movieNumberMatcher(code);
  // 标题里的番号可能是全角写法(ＪＵＲ－７９９)、或用了异体横线(–/—);
  // 匹配前先做一次等长规范化,命中后再按同样的下标从原标题里切掉,
  // 这样既不会重复拼接,也不会改动标题原文。normalizeNumberText 是逐字符
  // 一对一替换,所以下标可以直接复用。
  const haystack = normalizeNumberText(text);
  const match = pattern ? pattern.exec(haystack) : null;
  if (!match) {
    return (code + " " + text).trim();
  }
  if (match.index === 0) {
    return text;
  }
  const stripped = (text.slice(0, match.index) + text.slice(match.index + match[0].length))
    .replace(EDGE_SEPARATORS, " ")
    .trim();
  return stripped ? (code + " " + stripped).trim() : code;
}

// 番号匹配:忽略大小写,并允许 JUR-799 / JUR799 / JUR 799 之间的分隔符差异。
const EDGE_SEPARATORS = /^[\s\-_\u3001,\uFF0C\u3002:\uFF1A\[\]\(\)\uFF08\uFF09]+|[\s\-_\u3001,\uFF0C\u3002:\uFF1A\[\]\(\)\uFF08\uFF09]+$/g;

function movieNumberMatcher(code) {
  const parts = [];
  for (const ch of String(code || "")) {
    if (/[A-Za-z0-9]/.test(ch)) {
      parts.push(ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    } else {
      parts.push("[\\s\\-_]*");
    }
  }
  if (!parts.length) return null;
  try {
    return new RegExp(parts.join(""), "i");
  } catch {
    return null;
  }
}

// 原始标题同样带上番号:部分客户端(Emby 安卓/TV)优先显示 OriginalTitle,
// 以前显示的是没有番号的日文原标题,看起来就像标题不完整。
function movieOriginalTitle(movie) {
  return resolveMovieTitle(movie);
}

function movieDisplayDate(movie) {
  const raw = String(
    movie?.release_date ||
    movie?.released_at ||
    movie?.delivery_date ||
    movie?.online_date ||
    movie?.publish_date ||
    movie?.published_at ||
    movie?.date ||
    movie?.created_at ||
    ""
  ).trim();
  if (!raw) return "";
  const match = raw.match(/(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
}

function movieTagline(movie) {
  const date = movieDisplayDate(movie);
  return date ? `配信開始日 ${date}` : "";
}

function movieTaglines(movie) {
  const tagline = movieTagline(movie);
  return tagline ? [tagline] : undefined;
}

// 上游影片详情里的 preview_images 是“预览剧照”数组，元素形如
// { thumb_url, large_url }。Emby 客户端详情页的“艺术图（Backdrop）”就用它来填：
// 有剧照才返回，没剧照就不给 BackdropImageTags，避免客户端显示空白区块。
// 注意：只有 /v4/movies/{id} 详情接口会返回真实图片地址；
// /v2/search 的列表项只带 has_preview_images 标记，preview_images 是空数组。
// 第一张固定用资源封面（用户要求“艺术图第一张改成资源封面”），后面才是预览剧照。
// 只接受预览项的 large_url/url：thumb_url 是列表用的小图，上游有时还把它指向封面，
// 若继续回退会把同一张封面以模糊缩略图再放进艺术图。
function normalizedImageUrlKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const pathname = url.pathname
      .replace(/\/+$/, "")
      .replace(/\/small_covers\//gi, "/covers/")
      .toLowerCase();
    return `${url.hostname.toLowerCase()}${pathname}`;
  } catch {
    return raw
      .split(/[?#]/, 1)[0]
      .replace(/\/+$/, "")
      .replace(/\/small_covers\//gi, "/covers/")
      .toLowerCase();
  }
}

function isCoverImageUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  try {
    return /(?:^|\/)(?:small_)?covers\//i.test(new URL(raw).pathname);
  } catch {
    return /(?:^|\/)(?:small_)?covers\//i.test(raw.split(/[?#]/, 1)[0]);
  }
}

// 上游会把封面本身塞进预览图列表的第一张（形如 {番号}_l_0.jpg），而且常常是低清版：
// 客户端按 BackdropImageTags 逐张取图时就会看到两张资源封面，其中一张还是模糊图。
// URL 前缀过滤（covers / small_covers）拦不住这种 samples 目录下的封面派生图，
// 所以按文件名判断：去掉结尾的“大小标记 + 序号”后，基础名和封面图文件名同源的、
// 序号为 0 的那张直接跳过。序号非 0 的（真正的剧照预览）照常保留。
const IMAGE_PREVIEW_INDEX_PATTERN = /^(.+?)[_\-.](?:[a-z]{1,3}[_\-.]|)(\d{1,3})$/;
// 有些站点的封面本身也带尺寸标记（covers/xxx_l.jpg），而预览图是
// samples/xxx_l_0.jpg。去掉结尾的尺寸标记后两边基础名才会一致，
// 否则同一张封面会以“模糊预览图”的形式再出现一次。
const IMAGE_SIZE_SUFFIX_PATTERN =
  /^(.+?)[_\-.](?:l|b|s|m|o|h|thumb|small|big|large|orig)$/i;

// 文件名：去掉目录、扩展名并转小写。封面和预览图的“同源”判定都基于它。
function imageFileName(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let pathname = raw;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    pathname = raw.split(/[?#]/, 1)[0];
  }
  return (pathname.split("/").pop() || "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase();
}

// 封面文件的基础名：只剥掉结尾的尺寸标记（covers/test_l.jpg → test）。
// 封面绝不能套用“序号”规则：封面名本身可能以数字结尾（ssis-123.jpg），
// 按序号切分会把基础名截成 ssis，与预览图 samples/ssis-123_l_0.jpg 的
// 基础名对不上，那张模糊的封面派生图就会作为第二张“资源封面”混进艺术图。
function imageBaseName(value) {
  const name = imageFileName(value);
  if (!name) return null;
  const size = IMAGE_SIZE_SUFFIX_PATTERN.exec(name);
  return size?.[1] || name;
}

function imageFileStem(value) {
  const name = imageFileName(value);
  if (!name) return null;
  const match = IMAGE_PREVIEW_INDEX_PATTERN.exec(name);
  if (match && match[1]) {
    return { base: match[1], index: Number(match[2]) };
  }
  const size = IMAGE_SIZE_SUFFIX_PATTERN.exec(name);
  // size=false 说明这个名字既没有序号也没有尺寸标记，跟封面无关。
  return { base: size?.[1] || name, index: null, sized: Boolean(size) };
}

// 与封面同源的“模糊封面图”：上游把封面塞进预览列表时，文件名要么是
// 封面派生图（samples/<封面基础名>_l_0.jpg，序号 0），要么直接是封面本身的
// 缩放版（samples/<封面基础名>_l.jpg，没有序号）。真正的剧照预览一定带
// 序号（_1、_2…），所以只丢这两种，序号非 0 的照常保留。
function isCoverDerivedPreview(value, coverBase) {
  if (!coverBase) return false;
  const info = imageFileStem(value);
  if (!info || info.base !== coverBase) return false;
  return info.index === 0 || (info.index === null && info.sized === true);
}

function movieBackdropImages(movie) {
  const raw = movie?.preview_images;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const urls = [];
  const cover = String(movie?.cover_url || movie?.thumb_url || "").trim();
  const coverKey = normalizedImageUrlKey(cover);
  const coverBase = imageBaseName(cover);
  const seen = new Set();
  if (cover) {
    urls.push(cover);
    if (coverKey) seen.add(coverKey);
  }
  for (const entry of raw) {
    const value = typeof entry === "string"
      ? entry
      : entry?.large_url || entry?.url || "";
    const url = String(value || "").trim();
    const key = normalizedImageUrlKey(url);
    if (
      !url ||
      !key ||
      seen.has(key) ||
      isCoverImageUrl(url) ||
      isCoverDerivedPreview(url, coverBase) ||
      (coverKey && key === coverKey)
    ) continue;
    seen.add(key);
    urls.push(url);
    if (urls.length >= BACKDROP_IMAGE_LIMIT) {
      break;
    }
  }
  return urls;
}

// pendingSources=true 表示“播放源还在后台解析”，此时把 20 秒的时间桶拼进
// ETag 的指纹里，客户端最多 20 秒就能看到一次版本变化并重拉详情。
// 详情 DTO 的“艺术图版本”：把 20 秒时间桶拼进每张艺术图的 tag。Emby 客户端
// 用 tag 拼图片请求地址（/Items/{id}/Images/Backdrop/{i}?tag=…），tag 不变时
// 永远命中本地缓存。用户要求“退出详情页 20 秒后再进来要重新加载艺术图”，
// 所以详情 DTO 里把 tag 按同一个时间桶换掉。
// 只作用于详情 DTO：列表/首页 DTO 不拼，否则滚动列表时封面会被反复下载。
// 主封面（Primary）也不拼：它几乎不变，重新下载只增加流量没有收益。
// 艺术图 tag 里的“这是哪一张图”指纹：内容不同就必须是不同的 tag。
// 旧实现 tag 只有下标（"1-art-v2-<桶>"），一旦列表错位（例如去掉了封面
// 派生的模糊首图，原下标 1 变成另一张图），下标 1 的 tag 在同一个 20 秒桶里
// 完全没变，客户端继续用本地缓存里那张旧图——用户看到的就是“改完了还是
// 两张资源封面/模糊图”。FNV-1a 只用来区分图片，不需要加密强度。
function backdropTagFingerprint(value) {
  let hash = 0x811c9dc5;
  const text = String(value || "");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function refreshDetailBackdropTags(item, movie) {
  if (!item || !Array.isArray(item.BackdropImageTags) || !item.BackdropImageTags.length) {
    return;
  }
  const bucket = Math.floor(Date.now() / PENDING_SOURCES_ETAG_BUCKET_MS);
  const urls = movie ? movieBackdropImages(movie) : [];
  item.BackdropImageTags = item.BackdropImageTags.map((tag, index) => {
    const url = urls[index] || "";
    const fingerprint = backdropTagFingerprint(normalizedImageUrlKey(url));
    return `${index}-${fingerprint}-art-v3-${bucket}`;
  });
}

function itemEtag(item, options = {}) {
  // refreshSources=true 时把“20 秒时间桶”计入指纹：
  // - 解析还没完成（占位源）：客户端必须尽快重拉，否则一直停在“解析中”；
  // - 解析已完成：用户要求“退出详情页 20 秒后再进来要重新加载全部视频源、
  //   字幕和艺术图”。Emby 客户端会把整份 DTO 存在本地库里，指纹不变就只
  //   会拿到 304，于是永远显示上一次部署时缓存的旧详情页。
  //   带上时间桶后，跨桶的请求必然指纹不同 → 服务端回 200 + 最新 DTO。
  const refreshSources = options.refreshSources === true ||
    options.pendingSources === true;
  const userData = item?.UserData || {};
  const sources = Array.isArray(item?.MediaSources)
    ? item.MediaSources.map((source) => ({
      Id: source?.Id || "",
      MediaSourceId: source?.MediaSourceId || "",
      Name: source?.Name || "",
      Container: source?.Container || "",
      Type: source?.Type || "",
      RunTimeTicks: Number(source?.RunTimeTicks) || 0,
    }))
    : [];
  const stableDto = {
    version: ITEM_DTO_ETAG_VERSION,
    ...(refreshSources
      ? {
        SourcesRefreshBucket: Math.floor(
          Date.now() / PENDING_SOURCES_ETAG_BUCKET_MS,
        ),
      }
      : {}),
    Id: item?.Id || "",
    Name: item?.Name || "",
    OriginalTitle: item?.OriginalTitle || "",
    Overview: item?.Overview || "",
    PremiereDate: item?.PremiereDate || "",
    ProductionYear: item?.ProductionYear || 0,
    RunTimeTicks: Number(item?.RunTimeTicks) || 0,
    Genres: item?.Genres || [],
    Tags: item?.Tags || [],
    People: item?.People || [],
    Studios: item?.Studios || [],
    ImageTags: item?.ImageTags || {},
    BackdropImageTags: item?.BackdropImageTags || [],
    MediaSourceCount: Number(item?.MediaSourceCount) || sources.length,
    MediaSources: sources,
    Played: Boolean(userData.Played),
    PlayCount: Number(userData.PlayCount) || 0,
    IsFavorite: Boolean(userData.IsFavorite),
    PlaybackPositionTicks: Number(userData.PlaybackPositionTicks) || 0,
    PlayedPercentage: Number(userData.PlayedPercentage) || 0,
  };
  return `"${md5(JSON.stringify(stableDto))}"`;
}

function requestHasMatchingEtag(request, etag) {
  const header = String(request?.headers?.get("if-none-match") || "").trim();
  if (!header) return false;
  const normalizedEtag = String(etag || "").replace(/^W\//i, "");
  return header.split(",").map((value) => value.trim()).some((value) =>
    value === "*" || value.replace(/^W\//i, "") === normalizedEtag
  );
}

function itemJsonResponse(item, request, options = {}) {
  const pendingSources = options.pendingSources === true;
  const refreshSources = pendingSources || options.refreshSources === true;
  const etag = itemEtag(item, { refreshSources });
  item.Etag = etag;
  const headers = {
    etag,
    "cache-control": "no-store",
    expires: "0",
    pragma: "no-cache",
  };
  // 诊断用：把详情页各阶段耗时放在响应头里。线上排查“首屏几个播放源、为什么
  // 慢、是不是被 MemoJav 兜底拖长”时不必再开 RESOLVE_DEBUG 重放日志。
  // 只暴露毫秒数，不含任何上游地址或凭证，客户端/播放器会忽略这个头。
  if (options.timing && typeof options.timing === "object") {
    const parts = Object.entries(options.timing)
      .filter(([, ms]) => Number.isFinite(Number(ms)))
      .map(([name, ms]) => `${name};dur=${Math.max(0, Math.round(Number(ms)))}`);
    if (parts.length) headers["server-timing"] = parts.join(", ");
  }
  // refreshSources 时绝不回 304：Emby 客户端把整份 DTO 存在本地库里，
  // 304 会让它继续用“没有播放源、没有播放按钮”或“上一次部署时的旧详情页”。
  // 始终回 200 + 变化的 ETag，客户端才会在重新进入详情页时替换成最新内容。
  if (!refreshSources && requestHasMatchingEtag(request, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ...headers,
        "access-control-allow-origin": "*",
      },
    });
  }
  return jsonResponse(item, 200, headers);
}

function mapMovie(movie, requestUrl, env = {}, parentId = CHINESE_PLAYABLE_LIBRARY_ID) {
  const id = String(movie.id ?? movie.number ?? "");
  const number = movieNumber(movie);
  if (id && number && id !== number) {
    MOVIE_ID_TO_NUMBER_CACHE.write(id, number);
    // 进程内映射只在同一个 Worker 实例有效。边缘缓存让它跨实例存活，
    // 避免列表命中 A 实例、详情请求落到 B 实例时匿名兜底查错番号。
    edgeCacheWrite(
      EDGE_NAMESPACE_MOVIE_ID_NUMBER,
      movieIdNumberCacheKey(id, env),
      number,
      MOVIE_CACHE_TTL_MS / 1000,
    ).catch(() => {});
  }
  const image = movie.cover_url || movie.thumb_url || "";
  const backdropImages = movieBackdropImages(movie);
  const displayDate = movieDisplayDate(movie);
  const date = displayDate || movie.release_date || movie.released_at || "";
  const year = Number.parseInt(String(date).slice(0, 4), 10);
  const duration = Number(movie.duration || 0);
  // 上游返回的标签（巨乳 / 单体作品 / 4K 等）同时当作“类别”和“标签”用；
  // “中文字幕”是本服务自己补的一个可点击筛选标签。
  // 注意：不再补“可播放”这个标签（按需求，类别/标签里不显示它），
  // 但点任意类别/标签搜出来的列表仍然只包含可播放的作品（由各片库的筛选保证）。
  const sourceTags = [...new Set((movie.tags || []).map(tagName).filter(Boolean))];
  const tags = sourceTags.slice();
  if (hasChineseSubtitles(movie)) {
    tags.unshift("中文字幕");
  }
  const uniqueTags = [...new Set(tags)];
  // 演员信息：Id 用 person:<演员名> 编码。客户端在详情里点击演员后，
  // 服务端能凭这个 Id 反查出演员名，再回源搜索出该演员“可播放”的作品。
  // （原实现 Id 用的是 JavDB 演员数字 id，无法反查演员名，点击演员没有结果。）
  const actors = (movie.actors || []).filter(Boolean).map((actor) => {
    const actorName = actor.name || actor;
    return {
      Name: actorName,
      Type: "Actor",
      Id: actorName ? "person:" + actorName : String(actor.id || actorName || ""),
    };
  });
  const item = {
    Id: id,
    ServerId: serverId(env),
    ParentId: parentId,
    Name: movieDisplayName(movie),
    OriginalTitle: movieOriginalTitle(movie) || movieDisplayName(movie) || id,
    SortName: movieDisplayName(movie),
    Type: "Movie",
    IsFolder: false,
    CanDelete: false,
    CanDownload: true,
    SupportsSync: true,
    PlayAccess: "Full",
    LocationType: "Remote",
    MediaType: "Video",
    VideoType: "VideoFile",
    Container: "mp4",
    Tagline: movieTagline(movie) || undefined,
    Taglines: movieTaglines(movie),
    Overview: String(movie?.summary || "").trim(),
    PremiereDate: (() => {
      const d = String(displayDate || date || "").trim();
      return d ? (d.includes("T") ? d : d + "T00:00:00.000Z") : undefined;
    })(),
    ProductionYear: Number.isFinite(year) ? year : undefined,
    ReleaseDate: displayDate || undefined,
    RunTimeTicks: duration > 0 ? Math.round(duration * 60 * 10_000_000) : undefined,
    Genres: uniqueTags,
    Tags: uniqueTags,
    // 详情页里的“类别 / 标签”是可点击的：Id 带前缀，客户端点下去会带
    // GenreIds / TagIds 回来，服务端再按名字回源搜索。
    GenreItems: uniqueTags.map((name) => ({ Name: name, Id: genreIdForName(name) })),
    TagItems: uniqueTags.map((name) => ({ Name: name, Id: tagIdForName(name) })),
    People: actors,
    ImageTags: image ? { Primary: id } : {},
    // 用上游预览剧照当“艺术图”：客户端凭这里的 tag + 下标请求
    // /Items/{id}/Images/Backdrop/{index}，服务端再回源取真实图片。
    BackdropImageTags: backdropImages.map((_, index) => String(index)),
    PrimaryImageAspectRatio: image ? 0.667 : undefined,
    ProviderIds: { JavDB: id },
    UserData: {
      Played: false,
      PlayCount: 0,
      IsFavorite: false,
      PlaybackPositionTicks: 0,
    },
  };

  // 片商 / 导演 / 系列：Id 同样带前缀，点进去也能按名字回源搜索
  //（原来导演用的是数字 id，点开是空列表）。
  const studioName = String(movie.maker_name || "").trim();
  if (studioName) {
    item.Studios = [{ Name: studioName, Id: studioIdForName(studioName) }];
  } else if (movie.maker_id) {
    item.Studios = [{ Name: String(movie.maker_id), Id: String(movie.maker_id) }];
  }
  const directorName = String(movie.director_name || "").trim();
  if (directorName) {
    item.People.push({
      Name: directorName,
      Type: "Director",
      Id: personIdForName(directorName),
    });
  } else if (movie.director_id) {
    item.People.push({
      Name: String(movie.director_id),
      Type: "Director",
      Id: String(movie.director_id),
    });
  }
  const seriesName = String(movie.series_name || "").trim();
  // 不再写 SeriesName / SeriesId：Emby 客户端详情页会优先用 SeriesName 当大标题，
  // 于是出现“标题只剩系列名”（例如 GVH-385 只显示系列名）的情况。
  // 片名统一走 Name，系列仍放在下面的“类别 / 标签”里，点击照样能按系列名搜到可播放作品。
  // 系列也放进“类别 / 标签”：详情页标签栏里能直接看到系列名，
  // 点了按系列名回源搜索（搜索结果同样只会是可播放作品）。
  if (seriesName && !uniqueTags.includes(seriesName)) {
    uniqueTags.push(seriesName);
    item.Genres = uniqueTags.slice();
    item.Tags = uniqueTags.slice();
    item.GenreItems.push({ Name: seriesName, Id: genreIdForName(seriesName) });
    item.TagItems.push({ Name: seriesName, Id: tagIdForName(seriesName) });
  }

  item.Etag = itemEtag(item);
  return item;
}

async function apiToken(token, env, fetchImpl = fetch) {
  const value = String(token || "").trim();
  if (!value || value === guestToken(env)) {
    return sharedUpstreamToken(env, fetchImpl);
  }
  // 会话查询本身也是一次存储读取，这里缓存一小段时间，避免每个请求都查一遍。
  // 只有“真实 JavDB 会话”的 token 才透传给上游数据接口；
  // “本地信任登录”生成的随机 token 一律不带，避免被 JavDB 当成无效会话拒绝。
  return API_TOKEN_CACHE.fetch(value, async () => {
    const record = await lookupSessionRecord(env, value);
    if (record && record.trusted === true) {
      return sharedUpstreamToken(env, fetchImpl);
    }
    return value;
  });
}

async function sharedUpstreamToken(env, fetchImpl) {
  const username = String(env.JAVDB_SHARED_USERNAME || "").trim();
  const password = String(env.JAVDB_SHARED_PASSWORD || "").trim();
  if (!username || !password) {
    return "";
  }
  const form = new FormData();
  form.set("username", username);
  form.set("password", password);
  form.set("device_uuid", `emby-shared-${serverId(env)}`);
  form.set("device_name", "Emby Shared");
  form.set("device_model", "Emby Compatible");
  form.set("platform", "android");
  form.set("system_version", "Emby Compatible");
  form.set("app_channel", "official");
  form.set("app_version", "emby-bridge");
  form.set("app_version_number", "1.0.0");
  const jwt = await SHARED_API_TOKEN_CACHE.fetch("shared", async () => {
    try {
      const data = await javdbRequest("/v1/sessions", env, fetchImpl, {
        method: "POST",
        body: form,
      });
      const value = String(data?.token || "").trim();
      if (!value) throw new Error("JavDB shared authentication failed");
      return value;
    } catch {
      // 没配置账号、账号失效或网络抖动时退回匿名请求；这比把整页变成
      // 502 更符合“访客仍能看公开列表”的行为。搜索/详情一旦上游要求
      // JWT，调用方会自然收到失败，部署端只需要修复共享账号。
      return "";
    }
  });
  return jwt;
}
function movieCacheKey(id, env, upstreamToken) {
  return `${apiOrigin(env)}|${upstreamToken ? "u" : "g"}|${String(id)}`;
}

function movieIdNumberCacheKey(id, env) {
  return `${apiOrigin(env)}|id2number|${String(id || "")}`;
}

function preferredExactSearchMovie(movies, searchTerm, exactCode) {
  const expectedId = String(searchTerm || "").trim();
  const matches = (Array.isArray(movies) ? movies : []).filter((movie) => {
    if (exactCode) {
      return movieMatchesExactSearch(movie, exactCode);
    }
    return expectedId && String(movie?.id || "") === expectedId;
  });
  if (!matches.length) return null;
  return matches.find(isPlayableChinese) ||
    matches.find((movie) => Boolean(movie?.can_play)) ||
    matches[0];
}

async function findMovieByExactSearch(
  id,
  env,
  fetchImpl,
  upstreamToken,
  deadline,
) {
  const searchTerm = String(id || "").trim();
  const exactCode = exactSearchCode(searchTerm);
  if (!searchTerm) return null;

  let lastError = null;
  for (const filterBy of ["can_play", ""]) {
    let payload;
    try {
      payload = await javdbRequest("/v2/search", env, fetchImpl, {
        query: {
          q: searchTerm,
          type: "movie",
          movie_filter_by: filterBy,
          limit: SEARCH_SOURCE_PAGE_SIZE,
        },
        token: upstreamToken,
        deadline,
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    const candidate = preferredExactSearchMovie(
      moviesFromPayload(payload),
      searchTerm,
      exactCode,
    );
    if (!candidate) continue;

    const candidateId = String(candidate.id || "").trim();
    if (!candidateId || candidateId === searchTerm) {
      return candidate;
    }
    try {
      const detail = movieFromPayload(await javdbRequest(
        `/v4/movies/${encodeURIComponent(candidateId)}`,
        env,
        fetchImpl,
        { token: upstreamToken, deadline },
      ));
      if (detail?.id || detail?.number) {
        return detail;
      }
    } catch (error) {
      lastError = error;
    }
    return candidate;
  }
  if (lastError) throw lastError;
  return null;
}

function parseJavdbPublicMovieDetail(html, fallbackId = "") {
  const canonical = String(html || "").match(
    /<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i,
  )?.[1] || "";
  let id = String(fallbackId || "").trim();
  try {
    id = new URL(decodeJavdbHtmlEntities(canonical), JAVDB_PUBLIC_ORIGIN)
      .pathname.match(/^\/v\/([^/]+)\/?$/i)?.[1] || id;
  } catch {
    // Keep the requested item id when canonical metadata is missing or malformed.
  }

  const title = javdbHtmlText(
    javdbHtmlElements(html, "strong", "current-title")[0]?.html ||
    String(html || "").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "",
  ).replace(/\s*\|\s*JavDB.*$/i, "").trim();
  const coverAttrs = String(html || "").match(
    /<img\b([^>]*\bclass=["'][^"']*\bvideo-cover\b[^"']*["'][^>]*)>/i,
  )?.[1] || "";
  const cover = absoluteHttpUrl(
    javdbHtmlAttribute(coverAttrs, "src"),
    JAVDB_PUBLIC_ORIGIN,
  );

  const movie = {
    id,
    title,
    origin_title: title,
    cover_url: cover,
    release_date: "",
    duration: 0,
    actors: [],
    tags: [],
    preview_images: [],
    can_play: /class=["'][^"']*\bplay-button\b/i.test(String(html || "")),
    has_cnsub: /中文字幕|中文字幕|中字/i.test(javdbHtmlText(html)),
  };
  movie.number = decodeJavdbHtmlEntities(
    String(html || "").match(/data-clipboard-text=["']([^"']+)["']/i)?.[1] || "",
  );

  const panelBlocks = javdbHtmlElements(html, "div", "panel-block");
  for (const entry of panelBlocks) {
    const block = entry.html;
    const label = javdbHtmlText(
      block.match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i)?.[1] || "",
    );
    const valueMarkup = javdbHtmlElements(block, "span", "value")[0]?.html || block;
    const value = javdbHtmlText(valueMarkup);
    const links = javdbHtmlAnchorTexts(valueMarkup);
    if (/番號|番号|品番/i.test(label)) {
      const clipboardNumber = block.match(/data-clipboard-text=["']([^"']+)["']/i)?.[1] || "";
      movie.number = decodeJavdbHtmlEntities(clipboardNumber) ||
        movieNumberFromText(value);
    } else if (/日期|發行日期|上映/i.test(label)) {
      movie.release_date = value.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || "";
    } else if (/時長|时长|片長|片长/i.test(label)) {
      const duration = value.match(/\b(\d{1,3})\s*(?:分鐘|分钟|分|min)/i) ||
        value.match(/^\s*(\d{1,3})\s*$/);
      movie.duration = Number(duration?.[1]) || 0;
    } else if (/導演|导演/i.test(label)) {
      movie.director_name = links[0] || value;
    } else if (/片商|製作商|制作商/i.test(label)) {
      movie.maker_name = links[0] || value;
    } else if (/系列/i.test(label)) {
      movie.series_name = links[0] || value;
    } else if (/類別|类别/i.test(label)) {
      movie.tags.push(...links);
    } else if (/演員|演员/i.test(label)) {
      movie.actors.push(...links.map((name) => ({ name })));
    }
  }
  movie.number = movie.number || movieNumberFromText(title);
  movie.tags = [...new Set(movie.tags.filter(Boolean))];
  movie.actors = [...new Map(
    movie.actors.filter((actor) => actor.name).map((actor) => [actor.name, actor]),
  ).values()];

  for (const anchor of String(html || "").matchAll(/<a\b([^>]*)>/gi)) {
    const href = javdbHtmlAttribute(anchor[1], "href");
    let imageUrl;
    try {
      imageUrl = new URL(href, JAVDB_PUBLIC_ORIGIN);
    } catch {
      continue;
    }
    if (imageUrl.hostname !== "c0.jdbstatic.com" || !/\/samples\//i.test(imageUrl.pathname)) {
      continue;
    }
    movie.preview_images.push({ large_url: imageUrl.toString() });
  }
  movie.preview_images = [...new Map(
    movie.preview_images.map((image) => [image.large_url, image]),
  ).values()];
  if (!movie.id || !movie.title) return null;
  return movie;
}

// JavDB 网页详情可匿名读取；播放线路仍由独立解析链解析，避免用其它目录替代 JavDB。
async function fallbackJavdbMovie(id, env, fetchImpl, deadline = 0) {
  const cachedNumber = MOVIE_ID_TO_NUMBER_CACHE.read(String(id || ""));
  let edgeNumber;
  if (!cachedNumber) {
    edgeNumber = await edgeCacheRead(
      EDGE_NAMESPACE_MOVIE_ID_NUMBER,
      movieIdNumberCacheKey(id, env),
    );
  }
  const knownNumber = cachedNumber || edgeNumber;
  const code = exactSearchCode(id) ||
    (knownNumber ? movieNumberFromText(knownNumber) : "") ||
    normalizedCodeToken(id);
  const rawId = String(id || "").trim();
  // JavDB public ids are mixed-case slugs such as DR50v3; uppercase番号 must
  // still go through the public search page instead of being treated as an id.
  const looksLikePublicId = /^[A-Za-z0-9]{4,16}$/.test(rawId) &&
    /[A-Za-z]/.test(rawId) &&
    rawId !== rawId.toUpperCase();
  let detailUrl = looksLikePublicId
    ? new URL(`/v/${encodeURIComponent(rawId)}`, JAVDB_PUBLIC_ORIGIN)
    : null;
  if (!detailUrl && code && selfHostedSearchCode(code)) {
    const search = await fetchJavdbPublicSearchPage(code, 1, fetchImpl, deadline);
    const match = search.movies.find((movie) => movieMatchesExactSearch(movie, code));
    if (match?.id) {
      detailUrl = new URL(`/v/${encodeURIComponent(match.id)}`, JAVDB_PUBLIC_ORIGIN);
    }
  }
  if (!detailUrl) return null;
  const remaining = deadline > 0 ? deadline - Date.now() : SELF_HOSTED_PAGE_TIMEOUT_MS;
  if (remaining <= 0) return null;
  const html = await fetchSelfHostedPageText(
    fetchImpl,
    detailUrl,
    { accept: "text/html", "user-agent": SELF_HOSTED_PAGE_USER_AGENT },
    Math.min(SELF_HOSTED_PAGE_TIMEOUT_MS, remaining),
    { maxAttempts: 1 },
  );
  const movie = parseJavdbPublicMovieDetail(html, rawId);
  if (!movie?.id || !movie?.title) return null;
  MOVIE_CACHE.write(movieCacheKey(rawId, env, ""), movie);
  MOVIE_CACHE.write(movieCacheKey(movie.id, env, ""), movie);
  return movie;
}

async function getMovie(id, env, fetchImpl, token = "", options = {}) {
  const upstreamToken = typeof options.upstreamToken === "string"
    ? options.upstreamToken
    : await apiToken(token, env, fetchImpl);
  const deadline = Number(options.deadline) || 0;
  const code = exactSearchCode(id);
  let directError = null;
  let direct = null;
  try {
    direct = movieFromPayload(await javdbRequest(
      `/v4/movies/${encodeURIComponent(id)}`,
      env,
      fetchImpl,
      { token: upstreamToken, deadline },
    ));
  } catch (error) {
    // 上游已把匿名详情查询切换为登录态。对客户端而言，这是“需要重新
    // 登录”，而不是当前实现误透传的 502；同时首页/列表刚拿到的条目
    // 本来就包含详情页必需的字段，先用进程内缓存兜底，避免点击即炸。
    directError = error;
    if (isJavdbAuthRequiredError(error)) {
      const upstreamTokenForCache = typeof options.upstreamToken === "string"
        ? options.upstreamToken
        : await apiToken(token, env, fetchImpl);
      const cached = cachedMovieById(id, env, upstreamTokenForCache);
      if (cached?.id || cached?.number) {
        return cached;
      }
      const anonymous = await fallbackJavdbMovie(
        id,
        env,
        fetchImpl,
        deadline,
      ).catch(() => null);
      if (anonymous?.id || anonymous?.number) {
        return anonymous;
      }
    }
  }
  if (
    direct &&
    (direct.id || direct.number) &&
    (!code || movieMatchesExactSearch(direct, code))
  ) {
    return direct;
  }

  // 上游把部分资源编号当成了不存在的 ID（例如 RCTD-740 会返回 502），
  // 但搜索接口能找到真实 ID。这里做精确搜索回退，并把原始编号和真实 ID
  // 都写进缓存，后续详情页、图片、字幕和 PlaybackInfo 就都会命中同一部片。
  try {
    const found = await findMovieByExactSearch(
      id,
      env,
      fetchImpl,
      upstreamToken,
      deadline,
    );
    if (found?.id || found?.number) {
      return found;
    }
  } catch (error) {
    if (!directError) directError = error;
  }
  if (directError) throw directError;
  return direct;
}

// 带缓存的影片元数据：详情页、图片、字幕、播放解析都会取同一部影片，
// 缓存后同一部片在一次浏览里只回源一次。
async function getMovieCached(id, env, fetchImpl, token = "", options = {}) {
  const upstreamToken = typeof options.upstreamToken === "string"
    ? options.upstreamToken
    : await apiToken(token, env, fetchImpl);
  const key = movieCacheKey(id, env, upstreamToken);
  return MOVIE_CACHE.fetch(key, async () => {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_MOVIE, key);
    if (shared !== undefined) {
      return shared;
    }
    const movie = await getMovie(id, env, fetchImpl, token, {
      ...options,
      upstreamToken,
    });
    // 空结果 / 瞬时失败不写共享缓存，避免把“查不到”缓存十分钟。
    if (movie && (movie.id || movie.number)) {
      await edgeCacheWrite(EDGE_NAMESPACE_MOVIE, key, movie, MOVIE_CACHE_TTL_MS / 1000);
      const realKey = movieCacheKey(movie.id || movie.number, env, upstreamToken);
      if (realKey !== key) {
        await edgeCacheWrite(
          EDGE_NAMESPACE_MOVIE,
          realKey,
          movie,
          MOVIE_CACHE_TTL_MS / 1000,
        );
        MOVIE_CACHE.write(realKey, movie);
      }
    }
    return movie;
  });
}
// ---------- 分类列表排序 ----------
// Emby 客户端浏览分类时可选“按年份/名称/添加时间”排序，并带 SortBy/SortOrder。
// 原先这些参数被忽略，返回的一直是上游“最新上架”顺序，所以客户端里选排序没反应。
// 现在由服务器端把抓到的影片按所选条件排序后再分页返回，排序即可生效。
const NATURAL_ORDER_SORT_KEYS = new Set([
  "DateCreated",
  "DateAdded",
  "CreatedDate",
]);
const DATE_SORT_KEYS = new Set([
  "PremiereDate",
  "ProductionYear",
  "ReleaseDate",
  "Year",
  ...NATURAL_ORDER_SORT_KEYS,
]);
const NAME_SORT_KEYS = new Set([
  "SortName",
  "Name",
  "SeriesSortName",
]);

function buildSortComparators(sortByRaw) {
  const comparators = [];
  for (const rawKey of String(sortByRaw || "").split(",")) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    if (NAME_SORT_KEYS.has(key)) {
      comparators.push({
        key,
        kind: "name",
        value: (movie) => String(movieDisplayName(movie)).toLowerCase(),
      });
    } else if (DATE_SORT_KEYS.has(key)) {
      comparators.push({
        key,
        kind: "date",
        value: NATURAL_ORDER_SORT_KEYS.has(key)
          ? (movie) => movie?.created_at || movie?.release_date || movie?.released_at || ""
          : (movie) => movie?.release_date || movie?.released_at || "",
      });
    }
  }
  return comparators;
}

// 判断客户端要求的排序是否等于上游自带的“最新上架”顺序；
// 是的话继续用原来的快速分页，不额外抓全量。
function isNaturalCatalogOrder(comparators, sortOrder) {
  if (comparators.length === 0) return true;
  if (sortOrder === "asc") return false;
  return comparators.every((comparator) => NATURAL_ORDER_SORT_KEYS.has(comparator.key));
}

// 服务器端排序：无日期的条目排到最后，早/晚顺序由 SortOrder 决定。
function sortMoviesForClient(movies, comparators, sortOrder) {
  if (!comparators.length) return movies;
  const direction = sortOrder === "asc" ? 1 : -1;
  const sorted = movies.slice();
  sorted.sort((left, right) => {
    for (const comparator of comparators) {
      const leftValue = comparator.value(left);
      const rightValue = comparator.value(right);
      if (comparator.kind === "date") {
        const leftTime = Date.parse(String(leftValue || ""));
        const rightTime = Date.parse(String(rightValue || ""));
        const leftValid = Number.isFinite(leftTime);
        const rightValid = Number.isFinite(rightTime);
        if (leftValid !== rightValid) return leftValid ? -1 : 1;
        if (!leftValid && !rightValid) continue;
        if (leftTime === rightTime) continue;
        return (leftTime < rightTime ? -1 : 1) * direction;
      }
      const compared = String(leftValue).localeCompare(String(rightValue), "zh-CN");
      if (compared !== 0) return compared * direction;
    }
    return 0;
  });
  return sorted;
}

async function getMoviePage(query, env, fetchImpl, token = "", options = {}) {
  // fastSearch：搜索结果页需要“准确的 TotalRecordCount”（客户端凭它决定还能
  // 往下翻多少），所以要全量扫描后给真实数量；只有搜索联想（SearchHints）
  // 这种“边打字边请求”的场景才保留快速分页，避免每次输入都等全量抓取。
  const fastSearch = Boolean(options.fastSearch);
  const startIndex = Math.max(0, Number(query.get("StartIndex") || 0));
  const limit = Math.min(
    DEFAULT_PAGE_SIZE,
    Math.max(1, Number(query.get("Limit") || DEFAULT_PAGE_SIZE)),
  );
  const searchTerm = query.get("SearchTerm") || query.get("searchTerm") || "";
  const explicitParentId = query.get("ParentId") || "";
  // Emby 的搜索是不带 ParentId 的全局搜索。这里不再默认按“中文字幕”过滤：
  // 否则片库浏览里看得到的作品，一搜索就“消失”（搜索只返回中文可播片）。
  // 全局搜索改成只要求“可播放”，用一次上游查询拿到全部可播放结果，
  // 不做多片库汇总；带 ParentId 的库内搜索语义不变。
  const requestedParentId = explicitParentId ||
    (searchTerm ? PLAYABLE_SEARCH_LIBRARY_ID : CHINESE_PLAYABLE_LIBRARY_ID);
  const library = libraryForRequestedId(requestedParentId);
  const parentId = requestedParentId === ROOT_ID ? ROOT_ID : library.id;
  const requiredCount = startIndex + limit;
  const sortOrder = /^asc/i.test(String(query.get("SortOrder") || "")) ? "asc" : "desc";
  const sortBy = String(query.get("SortBy") || "");
  const sortComparators = buildSortComparators(sortBy);
  // 默认“最新上架”顺序走原有快速路径；
  // 一旦客户端明确要求“按年份/名称”等排序，就抓全量后再排序分页，保证排序真的生效。
  const needsFullCatalog =
    !isNaturalCatalogOrder(sortComparators, sortOrder) ||
    (Boolean(searchTerm) && !fastSearch && !isMovieNumberPrefixSearch(searchTerm));
  const upstreamToken = await apiToken(token, env, fetchImpl);

  // 同一页数据短时间内直接复用：客户端返回再进、翻页回退、重复请求都不再回源。
  const cacheKey = [
    // 版本化列表键，避免旧部署留下的空/缺量快照继续被新客户端命中。
    "movie-page-v7",
    apiOrigin(env),
    upstreamToken ? "u" : "g",
    requestedParentId,
    library.id,
    library.sourceType,
    library.sourceFilter,
    searchTerm,
    startIndex,
    limit,
    sortOrder,
    sortBy,
    needsFullCatalog ? "full" : "fast",
  ].join("|");

  // 本次请求的翻页预算：从收到请求算起，超时就返回“已抓到的部分结果”。
  const scanDeadline = Date.now() + LIST_SCAN_DEADLINE_MS;
  // 本轮请求是否真的回源扫过上游。全量扫描本身就是最重的一条路径，
  // 再叠一层后台预热最容易被 Cloudflare 判成资源超限（1102）；
  // 命中缓存（含扫描窗口）的请求很便宜，才值得顺手预热。
  let upstreamScanRan = false;
  const loadPage = (pageStartIndex, pageRequiredCount) => {
    upstreamScanRan = true;
    return loadMovieCatalogPage({
      library,
      searchTerm,
      startIndex: pageStartIndex,
      requiredCount: pageRequiredCount,
      needsFullCatalog,
      sortComparators,
      sortOrder,
      env,
      fetchImpl,
      upstreamToken,
      deadline: scanDeadline,
    });
  };
  // 全量扫描的结果与 StartIndex 无关：整轮只扫一次，翻页从窗口里切。
  const scanWindowKey = [
    "movie-scan-v6",
    apiOrigin(env),
    upstreamToken ? "u" : "g",
    requestedParentId,
    library.id,
    library.sourceType,
    library.sourceFilter,
    searchTerm,
    sortOrder,
    sortBy,
    needsFullCatalog ? "full" : "fast",
  ].join("|");
  const page = await cachedListPage(cacheKey, LIST_EDGE_CACHE_TTL_MS / 1000, async () => {
    if (needsFullCatalog && startIndex + limit <= LIST_PAGE_WINDOW) {
      const windowed = await windowedListScan(
        scanWindowKey,
        startIndex,
        limit,
        (windowSize) => loadPage(0, windowSize),
      );
      if (windowed) return windowed;
    }
    return loadPage(startIndex, requiredCount);
  });

  const result = {
    Items: page.movies.map((movie) => mapMovie(
      movie,
      query.requestUrl || "https://localhost/",
      env,
      parentId,
    )),
    TotalRecordCount: page.totalRecordCount,
    StartIndex: startIndex,
  };
  return attachListPagePrewarm(result, page.movies, {
    upstreamScanRan,
    searchTerm,
  });
}

// 抓取分类/搜索结果（不依赖具体客户端地址，所以可以整块缓存复用）。
// 过滤、去重、排序都基于原始影片对象，映射成 Emby 条目放到每次请求里做。
async function loadMovieCatalogPage(options) {
  const {
    library,
    searchTerm,
    startIndex,
    requiredCount,
    needsFullCatalog,
    sortComparators,
    sortOrder,
    env,
    fetchImpl,
    upstreamToken,
    deadline = 0,
  } = options;

  const exactCode = exactSearchCode(searchTerm);
  const sourceFilter = sourceFilterForSearch(library, exactCode);
  const matchingMovies = [];
  const seen = new Set();
  let searchSourceFailure = null;
  const collect = (movies) => {
    for (const movie of movies) {
      if (!library.matches(movie) && !movieMatchesExactSearch(movie, exactCode)) {
        continue;
      }
      const key = String(movie.id ?? movie.number ?? "");
      if (key && !seen.has(key)) {
        seen.add(key);
        matchingMovies.push(movie);
      }
    }
  };

  let sourceExhausted = false;
  if (searchTerm) {
    sourceExhausted = await collectSearchRoundMovies({
      movies: matchingMovies,
      seen,
      searchTerm,
      exactCode,
      filterBy: sourceFilter,
      env,
      fetchImpl,
      upstreamToken,
      needsFullCatalog,
      requiredCount,
      deadline,
      acceptMovie: (movie) => library.matches(movie),
      onFailure: (error) => {
        searchSourceFailure ||= error;
      },
    });
    if (
      exactCode &&
      !matchingMovies.some((movie) => movieMatchesExactSearch(movie, exactCode))
    ) {
      sourceExhausted = await collectSearchRoundMovies({
        movies: matchingMovies,
        seen,
        searchTerm,
        exactCode,
        filterBy: "",
        env,
        fetchImpl,
        upstreamToken,
        needsFullCatalog,
        requiredCount,
        deadline,
        acceptMovie: (movie) => library.matches(movie),
        onFailure: (error) => {
          searchSourceFailure ||= error;
        },
      });
    }
    const numberPrefix = movieNumberPrefixForExactCode(exactCode);
    if (
      numberPrefix &&
      !matchingMovies.some((movie) => movieMatchesExactSearch(movie, exactCode))
    ) {
      sourceExhausted = await collectSearchRoundMovies({
        movies: matchingMovies,
        seen,
        searchTerm: numberPrefix,
        exactCode,
        filterBy: "",
        env,
        fetchImpl,
        upstreamToken,
        needsFullCatalog,
        requiredCount,
        deadline,
        acceptMovie: (movie) => library.matches(movie),
        onFailure: (error) => {
          searchSourceFailure ||= error;
        },
      });
    }
    if (!matchingMovies.length && !sourceExhausted) {
      const sourceError = searchSourceFailure instanceof Error
        ? searchSourceFailure.message
        : "";
      throw new Error(
        sourceError
          ? `JavDB search is temporarily unavailable (${sourceError}); retry the request`
          : "JavDB search is temporarily unavailable; retry the request",
      );
    }
  } else {
    sourceExhausted = await fetchPagesInParallel({
      maxPages: HOME_MAX_SOURCE_PAGES,
      pageSize: HOME_SOURCE_PAGE_SIZE,
      needAll: needsFullCatalog,
      deadline,
      enough: () => matchingMovies.length >= requiredCount,
      fetchPage: (page) => javdbRequest("/v1/movies/latest", env, fetchImpl, {
        query: {
          page,
          filter_by: library.sourceFilter,
          type: library.sourceType,
          limit: HOME_SOURCE_PAGE_SIZE,
        },
        token: upstreamToken,
        deadline,
      }).then(moviesFromPayload),
      collect,
    });
  }

  const sortedMovies = needsFullCatalog
    ? sortMoviesForClient(matchingMovies, sortComparators, sortOrder)
    : matchingMovies;
  const orderedMovies = prioritizeExactSearchResults(sortedMovies, exactCode);
  return {
    movies: orderedMovies.slice(startIndex, requiredCount),
    // 精确番号搜索会在本地过滤相近番号，数量必须以过滤后的结果为准。
    // 普通浏览和模糊搜索在未翻到底时略多报，让客户端能继续往下翻页。
    totalRecordCount: exactCode
      ? orderedMovies.length
      : sourceExhausted
        ? matchingMovies.length
        : matchingMovies.length + 1,
    // 只有翻到底的结果才允许写进共享边缘缓存的长 TTL 档位（见 cachedListPage）。
    truncated: !sourceExhausted,
  };
}
// ================= 演员（Person）相关 =================
// 客户端在影片详情里点演员，通常会先请求“演员”条目（Person），再请求
// “该演员出演的作品”列表。这里把 People 的 Id 编成 person:<演员名>，
// 方便按名字回源 JavDB 搜索；列表只保留“可播放”的作品，与分类规则一致。
const PERSON_ID_PREFIX = "person:";

// person:<演员名> -> 演员名；非 person: 前缀返回 null（当作普通影片 id 处理）
function personNameFromItemId(value) {
  const text = String(value || "");
  if (text.startsWith(PERSON_ID_PREFIX)) {
    return text.slice(PERSON_ID_PREFIX.length) || null;
  }
  return null;
}

function personIdForName(name) {
  return PERSON_ID_PREFIX + name;
}

// ================= 类别 / 标签 / 片商 / 系列 =================
// 详情页里这些字段都做成“点得动”的：Id 统一带前缀，
// 客户端点击后会带 GenreIds / TagIds / StudioIds / SeriesId 回来，
// 服务端凭前缀还原出名字，再像演员一样回源搜索“可播放”的作品。
const GENRE_ID_PREFIX = "genre:";
const TAG_ID_PREFIX = "tag:";
const STUDIO_ID_PREFIX = "studio:";
const SERIES_ID_PREFIX = "series:";
// 本服务自己补的两个通用标签：点它们不按关键词搜，直接浏览对应片库。
const CUSTOM_TAG_CHINESE_SUBTITLE = "中文字幕";
const CUSTOM_TAG_PLAYABLE = "可播放";

function genreIdForName(name) {
  return GENRE_ID_PREFIX + name;
}

function tagIdForName(name) {
  return TAG_ID_PREFIX + name;
}

function studioIdForName(name) {
  return STUDIO_ID_PREFIX + name;
}

function seriesIdForName(name) {
  return SERIES_ID_PREFIX + name;
}

// 把带前缀的 Id 还原成名字；没带前缀就原样返回（兼容客户端直接传名称）。
function nameFromPrefixedId(value) {
  const text = String(value || "").trim();
  for (const prefix of [GENRE_ID_PREFIX, TAG_ID_PREFIX, STUDIO_ID_PREFIX, SERIES_ID_PREFIX]) {
    if (text.startsWith(prefix)) {
      return text.slice(prefix.length).trim();
    }
  }
  return text;
}

function safeDecodeComponent(value) {
  const text = String(value || "");
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// /Items 上带这些参数，说明用户点了“类别 / 标签 / 片商 / 系列”。
const COLLECTION_FILTER_PARAMS = [
  "GenreIds",
  "TagIds",
  "StudioIds",
  "SeriesId",
  "Genres",
  "Tags",
  "Studios",
  "Series",
];

function collectionFilterName(query) {
  for (const param of COLLECTION_FILTER_PARAMS) {
    const raw = query.get(param);
    if (!raw) continue;
    const first = String(raw).split(",")[0].trim();
    if (!first) continue;
    const name = nameFromPrefixedId(first);
    if (name) return name;
  }
  return "";
}

// 演员条目（供客户端打开演员详情页 / 展示演员名）
function personItemDto(id, name, env, state = null) {
  // 演员也要带 UserData：客户端收藏演员后，收藏图标 / 收藏页读的就是这里的
  // IsFavorite。旧实现完全不返回 UserData，于是“收藏演员”看起来没有效果。
  const record = state && typeof state === "object" ? state[id] : undefined;
  return {
    Id: id,
    Name: name,
    ServerId: serverId(env),
    Type: "Person",
    IsFolder: false,
    CanDelete: false,
    CanDownload: false,
    PlayAccess: "None",
    ImageTags: {},
    BackdropImageTags: [],
    Overview: "",
    UserData: userDataForRecord(record),
  };
}

// 按关键词回源搜索作品（跨分类汇总、去重后返回）。
// searchTerm 可以是演员名、类别名、标签名、片商名或系列名；
// 传空字符串表示不搜索、直接按“最新上架”浏览（“可播放 / 中文字幕”这类内置标签用）。
async function keywordMoviesPage(query, env, fetchImpl, token, searchTerm, cacheKind, options = {}) {
  const startIndex = Math.max(0, Number(query.get("StartIndex") || 0));
  const limit = Math.min(
    DEFAULT_PAGE_SIZE,
    Math.max(1, Number(query.get("Limit") || DEFAULT_PAGE_SIZE)),
  );
  const requiredCount = startIndex + limit;
  // 若请求指定了某个分类（ParentId），只在该分类里搜；否则跨四个分类汇总，
  // 因为同一位演员 / 同一个标签的作品可能分散在“中文字幕/有码/无码/FC2”里。
  const requestedParentId = query.get("ParentId") || "";
  const singleLibrary = LIBRARIES.find((lib) => lib.id === requestedParentId) || null;
  const libraryList = singleLibrary ? [singleLibrary] : LIBRARIES;

  // 与分类列表一致：客户端点演员后也可能按“年份/名称/添加时间”排序。
  // 需要排序时就把该演员的作品抓全（各分类都翻到底）再排序分页，
  // 否则排序只会作用在某一页的局部数据上，看起来就是“排序不生效”。
  // 默认“最新上架”顺序才走快速分页，边抓边够当前页就提前返回。
  const sortOrder = /^asc/i.test(String(query.get("SortOrder") || "")) ? "asc" : "desc";
  const sortBy = String(query.get("SortBy") || "");
  const sortComparators = buildSortComparators(sortBy);
  // exactTotal：关键词搜索要在“结果条数”上给客户端一个准确数字。
  // 快速分页只抓到“够当前页”就停，未抓完时只能报一个近似值（matches.length+1），
  // 客户端会据此以为总共只有这么多，搜索结果看起来就“变少了”。
  const needsFullCatalog =
    Boolean(options.exactTotal) || !isNaturalCatalogOrder(sortComparators, sortOrder);
  const upstreamToken = await apiToken(token, env, fetchImpl);
  // 本次请求的翻页预算：关键词搜索（含标签 / 演员 / 片商）冷启动要全量扫描，
  // 上游抖动时容易拖过客户端超时，这里统一给一个墙钟上限。
  const scanDeadline = Date.now() + LIST_SCAN_DEADLINE_MS;

  const cacheKey = [
    `${cacheKind}-page-v1`,
    apiOrigin(env),
    upstreamToken ? "u" : "g",
    searchTerm,
    singleLibrary ? singleLibrary.id : "all",
    startIndex,
    limit,
    sortOrder,
    sortBy,
    needsFullCatalog ? "full" : "fast",
  ].join("|");

  // 本轮请求是否真的回源扫过上游（见 getMoviePage 里的同名字段）。
  let upstreamScanRan = false;
  const buildPage = async (pageStartIndex, pageRequiredCount) => {
    upstreamScanRan = true;
    const matches = [];
    const seen = new Set();
    const libraryByKey = new Map();
    let fullyScanned = true;

    const merge = (library, movies) => {
      for (const movie of movies) {
        const key = String(movie.id ?? movie.number ?? "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        matches.push(movie);
        libraryByKey.set(key, library);
      }
    };

    if (needsFullCatalog) {
      // 需要全量排序：各分类同时抓取，缩短“按年份排序”这类请求的等待。
      const scans = await Promise.all(libraryList.map((library) => scanLibraryMovies(library, {
        searchTerm,
        env,
        fetchImpl,
        upstreamToken,
        needAll: true,
        alreadyCount: 0,
        requiredCount: pageRequiredCount,
        deadline: scanDeadline,
      })));
      scans.forEach((scan, index) => {
        merge(libraryList[index], scan.movies);
        if (!scan.exhausted) {
          fullyScanned = false;
        }
      });
    } else {
      for (const library of libraryList) {
        if (matches.length >= pageRequiredCount) break;
        const scan = await scanLibraryMovies(library, {
          searchTerm,
          env,
          fetchImpl,
          upstreamToken,
          needAll: false,
          alreadyCount: matches.length,
          requiredCount: pageRequiredCount,
          deadline: scanDeadline,
        });
        merge(library, scan.movies);
        if (!scan.exhausted) {
          fullyScanned = false;
        }
      }
    }

    const orderedMovies = needsFullCatalog
      ? sortMoviesForClient(matches, sortComparators, sortOrder)
      : matches;
    const pageMovies = orderedMovies.slice(pageStartIndex, pageRequiredCount);
    // 只带上这一页真正用到的“影片 -> 分类”映射：完整映射可能有上万条，
    // 会把这个缓存条目撑大好几倍（边缘缓存与实例内存都吃不消）。
    const pageKeys = new Set(
      pageMovies.map((movie) => String(movie.id ?? movie.number ?? "")),
    );
    return {
      movies: pageMovies,
      // 已把相关分类都翻到底时用真实数量；否则略多报，让客户端能继续往下翻页
      totalRecordCount: fullyScanned ? matches.length : matches.length + 1,
      // 用数组形式保存，方便写进边缘缓存（Map 没法 JSON 序列化）
      libraryEntries: [...libraryByKey].filter(([key]) => pageKeys.has(key)),
      // 同上：没翻到底的结果不进长缓存，避免“少资源”的结果被固化 5 分钟。
      truncated: !fullyScanned,
    };
  };

  // 全量扫描的结果与 StartIndex 无关：整轮只扫一次，翻页从窗口里切。
  const scanWindowKey = [
    `${cacheKind}-scan-v1`,
    apiOrigin(env),
    upstreamToken ? "u" : "g",
    searchTerm,
    singleLibrary ? singleLibrary.id : "all",
    sortOrder,
    sortBy,
    needsFullCatalog ? "full" : "fast",
  ].join("|");

  const page = await cachedListPage(cacheKey, LIST_EDGE_CACHE_TTL_MS / 1000, async () => {
    if (needsFullCatalog && startIndex + limit <= LIST_PAGE_WINDOW) {
      const windowed = await windowedListScan(
        scanWindowKey,
        startIndex,
        limit,
        (windowSize) => buildPage(0, windowSize),
      );
      if (windowed) return windowed;
    }
    return buildPage(startIndex, requiredCount);
  });

  const libraryByKey = page.libraryEntries
    ? new Map(page.libraryEntries)
    : new Map(Object.entries(page.libraryByKey || {}));

  const result = {
    Items: page.movies.map((movie) => mapMovie(
      movie,
      query.requestUrl || "https://localhost/",
      env,
      libraryByKey.get(String(movie.id ?? movie.number ?? ""))?.id ||
        (singleLibrary ? singleLibrary.id : ""),
    )),
    TotalRecordCount: page.totalRecordCount,
    StartIndex: startIndex,
  };
  return attachListPagePrewarm(result, page.movies, {
    upstreamScanRan,
    searchTerm,
  });
}

// 点击“类别 / 标签 / 片商 / 系列”后的作品列表：把 Id 还原出的名字当关键词搜。
async function collectionMoviesPage(query, env, fetchImpl, token, name) {
  // “中文字幕 / 可播放”是本服务自己补的标签：不按关键词搜，直接浏览片库。
  if (name === CUSTOM_TAG_CHINESE_SUBTITLE || name === CUSTOM_TAG_PLAYABLE) {
    const browseQuery = new URLSearchParams(query);
    for (const param of COLLECTION_FILTER_PARAMS) {
      browseQuery.delete(param);
    }
    browseQuery.delete("SearchTerm");
    browseQuery.requestUrl = query.requestUrl || "https://localhost/";
    if (name === CUSTOM_TAG_CHINESE_SUBTITLE) {
      browseQuery.set("ParentId", CHINESE_PLAYABLE_LIBRARY_ID);
      return keywordMoviesPage(browseQuery, env, fetchImpl, token, "", "collection-cn");
    }
    // 四个分类里的影片都是“可播放”，去掉分类限制就等于全库浏览。
    browseQuery.delete("ParentId");
    return keywordMoviesPage(browseQuery, env, fetchImpl, token, "", "collection-all");
  }
  // 点标签/类别/片商/系列后，客户端同样会显示“共 N 条”，所以这里也要真实数量。
  return keywordMoviesPage(query, env, fetchImpl, token, name, "collection", {
    exactTotal: true,
  });
}

// 演员：客户端点演员后带的请求一般是 /Items?PersonIds=person:<名字>&...
async function personMoviesPage(query, env, fetchImpl, token) {
  const personIdValues = [];
  for (const raw of query.getAll("PersonIds")) {
    for (const part of String(raw).split(",")) {
      const trimmed = part.trim();
      if (trimmed) personIdValues.push(trimmed);
    }
  }
  const personNames = personIdValues
    .map((value) => personNameFromItemId(value) || value)
    .filter(Boolean);
  const searchTerm = personNames[0] || "";
  if (!searchTerm) {
    return {
      Items: [],
      TotalRecordCount: 0,
      StartIndex: Math.max(0, Number(query.get("StartIndex") || 0)),
    };
  }
  return keywordMoviesPage(query, env, fetchImpl, token, searchTerm, "person", {
    exactTotal: true,
  });
}

// 在单个分类里抓取作品：给了关键词就回源搜索，没给关键词就按“最新上架”浏览。
async function scanLibraryMovies(library, options) {
  const {
    searchTerm,
    env,
    fetchImpl,
    upstreamToken,
    needAll,
    alreadyCount,
    requiredCount,
    deadline = 0,
  } = options;
  const movies = [];
  const seen = new Set();
  const keyword = String(searchTerm || "").trim();
  const byKeyword = Boolean(keyword);
  const exactCode = exactSearchCode(keyword);
  const sourceFilter = sourceFilterForSearch(library, exactCode);
  let exhausted = false;
  if (byKeyword) {
    exhausted = await collectSearchRoundMovies({
      movies,
      seen,
      searchTerm: keyword,
      exactCode,
      filterBy: sourceFilter,
      env,
      fetchImpl,
      upstreamToken,
      needsFullCatalog: needAll,
      requiredCount: Math.max(0, requiredCount - alreadyCount),
      deadline,
      acceptMovie: (movie) => library.matches(movie),
    });
    if (
      exactCode &&
      !movies.some((movie) => movieMatchesExactSearch(movie, exactCode))
    ) {
      exhausted = await collectSearchRoundMovies({
        movies,
        seen,
        searchTerm: keyword,
        exactCode,
        filterBy: "",
        env,
        fetchImpl,
        upstreamToken,
        needsFullCatalog: needAll,
        requiredCount: Math.max(0, requiredCount - alreadyCount),
        deadline,
        acceptMovie: (movie) => library.matches(movie),
      });
    }
  } else {
    exhausted = await fetchPagesInParallel({
      maxPages: HOME_MAX_SOURCE_PAGES,
      pageSize: HOME_SOURCE_PAGE_SIZE,
      needAll,
      deadline,
      enough: () => alreadyCount + movies.length >= requiredCount,
      fetchPage: (page) => javdbRequest("/v1/movies/latest", env, fetchImpl, {
        query: {
          page,
          filter_by: library.sourceFilter,
          type: library.sourceType,
          limit: HOME_SOURCE_PAGE_SIZE,
        },
        token: upstreamToken,
        deadline,
      }).then(moviesFromPayload),
      collect: (pageMovies) => {
        for (const movie of pageMovies) {
          if (!library.matches(movie) && !movieMatchesExactSearch(movie, exactCode)) {
            continue;
          }
          const key = String(movie.id ?? movie.number ?? "");
          if (key && !seen.has(key)) {
            seen.add(key);
            movies.push(movie);
          }
        }
      },
    });
  }
  return {
    movies: prioritizeExactSearchResults(movies, exactCode),
    exhausted,
  };
}
function videoFromResolverPayloads(payloads, movie, code, env) {
  const variants = mergeResolverVariants(payloads)
    .flatMap((item) => {
      const rawSource = sourceUrlValue(item);
      const sourceUrl = safeMediaUrl(rawSource, env);
      let inlinePlaylist = null;
      if (!sourceUrl) {
        // data URL 里的清单也要走异步验证：AES-128 线路的分片可能是
        // 字体路径，不能再用同步的“看到 woff2 就丢弃”规则硬过滤。
        inlinePlaylist = decodeInlineHls(rawSource);
      }
      if (!sourceUrl && !inlinePlaylist) {
        return [];
      }
      return [{
        sourceUrl: sourceUrl?.toString() || "",
        sourceType: inlinePlaylist
          ? "application/vnd.apple.mpegurl"
          : item.sourceType || item.source_type || item.mimeType ||
            item.mime_type || "video/mp4",
        inlinePlaylist,
        label: providerPrefixedLabel(
          String(item.label || item.displayName || "").trim(),
          item.variant || item.name || item.id,
        ),
        variant: item.variant || item.name || item.id,
        title: movieDisplayName(movie) || code,
        quality: Number(item.quality || item.height || 0),
      }];
    });
  const variant =
    variants.find((item) => item.variant === "original") || variants[0] || null;
  if (!variant) {
    return null;
  }
  const orderedVariants = [variant, ...variants.filter((item) => item !== variant)];
  assignUniqueSourceNames(orderedVariants);

  return {
    ...variant,
    alternates: orderedVariants.slice(1),
  };
}

function videoFromResolverPayload(payload, movie, code, env) {
  return videoFromResolverPayloads([payload], movie, code, env);
}

function normalizedResolvedVideo(variants) {
  if (!Array.isArray(variants) || !variants.length) return null;
  const normalized = variants.map((variant) => ({ ...variant }));
  assignUniqueSourceNames(normalized);
  return {
    ...normalized[0],
    alternates: normalized.slice(1),
  };
}

function mergeResolvedVideoVariants(env, ...videos) {
  const variants = mergeResolverVariants(
    videos
      .filter(Boolean)
      .map((video) => ({ variants: playbackVariants(video) })),
  ).flatMap((variant) => {
    if (variant.inlinePlaylist) {
      return [variant];
    }
    const sourceUrl = safeMediaUrl(variant.sourceUrl, env);
    if (!sourceUrl) {
      return [];
    }
    return [{
      ...variant,
      sourceUrl: sourceUrl.toString(),
    }];
  });
  return normalizedResolvedVideo(dedupeGetavQualityVariants(variants));
}

async function validatedResolvedVideo(video, fetchImpl, env = {}, validationCache = null) {
  if (!isUsableResolvedVideo(video)) return null;
  if (validationCache instanceof Map) {
    const cacheKey = playbackVariants(video)
      .map((variant) => [
        String(variant.sourceUrl || variant.inlinePlaylist || ""),
        String(variant.variant || ""),
        String(variant.sourceType || ""),
      ].join("|"))
      .join("\u0000");
    if (validationCache.has(cacheKey)) {
      return validationCache.get(cacheKey);
    }
    const promise = validateResolvedVideoSnapshot(video, fetchImpl, env);
    validationCache.set(cacheKey, promise);
    // 同一次解析里失败应该留给下一次调用重试；不需要让失败快照固化。
    promise.catch(() => validationCache.delete(cacheKey));
    return promise;
  }
  return validateResolvedVideoSnapshot(video, fetchImpl, env);
}

async function validateResolvedVideoSnapshot(video, fetchImpl, env = {}) {
  const budgetMs = positiveEnvMilliseconds(
    env,
    "REMOTE_HLS_VALIDATION_BUDGET_MS",
    REMOTE_HLS_VALIDATION_BUDGET_MS,
  );
  const variants = await validatedVideoVariants(video, fetchImpl, budgetMs);
  const validated = normalizedResolvedVideo(variants);
  if (
    validated &&
    video?.[RESOLVED_VIDEO_COMPLETE_FLAG] === true &&
    video?.[RESOLVED_VIDEO_CACHE_CAPABILITY_FLAG] ===
      RESOLVED_VIDEO_CACHE_CAPABILITY &&
    getavRawQualitiesPreservedAfterValidation(video, validated)
  ) {
    // 校验只会剔除死线路；原始快照已经完成且来自当前解析能力时，保留
    // 完整性/能力标记，避免每次走校验分支后又把缓存降级成“无标记”。
    markResolvedVideoCacheComplete(validated);
  }
  return validated;
}

function resolverVideoUrls(code, env) {
  const urls = [];
  const primary = new URL(`${resolverOrigin(env)}${resolverResolvePath(env)}`);
  primary.searchParams.set("code", code);
  primary.searchParams.set("lang", "zh");
  urls.push(primary.toString());

  // 线上主解析器可能临时停用账号；公开静态源仍提供完整多线路结果。
  const fallback = new URL(PUBLIC_RESOLVER_RESOLVE_PATH, upstreamOrigin(env));
  fallback.searchParams.set("code", code);
  fallback.searchParams.set("lang", "zh");
  if (!urls.includes(fallback.toString())) {
    urls.push(fallback.toString());
  }
  return urls;
}

function normalizedCodeToken(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function selfHostedSearchCode(value, options = {}) {
  const token = normalizedCodeToken(value);
  if (token.length < 3) return false;
  if (options.allowNumeric === true) return true;
  return !/^\d+$/.test(token);
}

// 纯数字番号（052425-001 / 123456_789 这类）归一化后只剩数字。早期这里一律排除，
// 结果这类资源的自建补源（Javtiful / GetAV）永远不会被查：第一次进详情页只有公共
// 线路，等后台补完再点第二次才看到多条源。判断依据不能只看字符串——真实番号
// （movieNumber(movie)）即使是数字也要查，而内部数字 id（movie.id）必须排除，
// 否则会把内部 id 当番号丢给上游。
function selfHostedSearchableCode(movie, code) {
  return selfHostedSearchCode(code, {
    allowNumeric: Boolean(movieNumber(movie)),
  });
}

async function fetchSelfHostedPageText(
  fetchImpl,
  url,
  headers = {},
  timeoutMs = SELF_HOSTED_PAGE_TIMEOUT_MS,
  options = {},
) {
  // 限流型通道（Jina）最多只打一次：429 是"每来源 IP"的额度，重试只会把
  // 额度烧得更快，还会拖满详情页预算。普通通道保持原来的 4 次重试。
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 4);
  const host = (() => {
    try {
      return new URL(String(url)).host;
    } catch {
      return "";
    }
  })();
  let lastStatus = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let text = "";
    try {
      response = await fetchImpl(String(url), {
        headers: new Headers({
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "user-agent": SELF_HOSTED_PAGE_USER_AGENT,
          ...headers,
        }),
        redirect: "follow",
        signal: controller.signal,
      });
      text = await response.text();
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) {
      dbgResolve("selfhosted-fetch", "", {
        host,
        status: response.status,
        attempt,
        bytes: text.length,
        contentType: response.headers.get("content-type") || "",
      });
      return text;
    }

    lastStatus = response.status;
    const retryAfter = response.headers.get("retry-after") || "";
    dbgResolve("selfhosted-http-error", "", {
      host,
      status: response.status,
      attempt,
      retryAfter,
      bytes: text.length,
      body: text.slice(0, 240),
    });
    if (response.status === 429 && typeof options.onRateLimit === "function") {
      try {
        options.onRateLimit(retryAfter);
      } catch {
        // 回调异常不影响重试逻辑。
      }
    }
    const retryable =
      response.status === 429 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504;
    if (!retryable || attempt === maxAttempts) break;
    const retryAfterSeconds = Number(retryAfter);
    const delayMs = Number.isFinite(retryAfterSeconds)
      ? Math.max(0, Math.min(5000, retryAfterSeconds * 1000 + 250))
      : 500 * attempt;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`Self-hosted resolver HTTP ${lastStatus}`);
}

function parseJavtifulSearchResult(html, code) {
  const normalized = normalizedCodeToken(code);
  if (!normalized) return "";
  const exact = [];
  const partial = [];
  const pattern = /href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of String(html || "").matchAll(pattern)) {
    const rawHref = String(match[1] || match[2] || "")
      .replace(/&amp;/gi, "&")
      .trim();
    let url;
    try {
      url = new URL(rawHref, JAVTIFUL_ORIGIN);
    } catch {
      continue;
    }
    const path = url.pathname.match(/^\/zh\/video\/(\d+)\/([^/]+)\/?$/i);
    if (!path) continue;
    let slug = path[2];
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // Keep the raw slug when an upstream link contains malformed escapes.
    }
    const normalizedSlug = normalizedCodeToken(slug);
    const candidate = url.toString();
    if (normalizedSlug === normalized) {
      if (!exact.includes(candidate)) exact.push(candidate);
    } else if (normalizedSlug.includes(normalized)) {
      if (!partial.includes(candidate)) partial.push(candidate);
    }
  }
  return exact[0] || partial[0] || "";
}

function parseJavtifulWatchConfig(html) {
  const script = String(html || "").match(
    /<script\b[^>]*\bid\s*=\s*(?:"(?:frontWatchConfig|watch-config)"|'(?:frontWatchConfig|watch-config)')[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!script) return [];
  let config;
  try {
    config = JSON.parse(script[1]);
  } catch {
    return [];
  }

  const variants = [];
  for (const [index, source] of (Array.isArray(config?.playerSources)
    ? config.playerSources
    : []).entries()) {
    const rawUrl = String(source?.src || "").trim();
    const sourceUrl = absoluteHttpUrl(rawUrl, JAVTIFUL_ORIGIN);
    if (!sourceUrl) continue;
    const quality = Math.max(0, Number(source?.size) || 0);
    const qualityLabel = quality > 0 ? `${quality}P` : `线路 ${index + 1}`;
    const sourceType = /mpegurl|m3u8/i.test(String(source?.type || ""))
      ? "application/vnd.apple.mpegurl"
      : "video/mp4";
    variants.push({
      sourceUrl,
      sourceType,
      directRedirect: isDirectMediaSourceUrl(sourceUrl, sourceType),
      label: `Javtiful ${qualityLabel}`,
      variant: `javtiful_${quality || index + 1}`,
      title: String(config?.videoTitle || "").trim(),
      quality,
    });
  }
  return variants.sort((left, right) => right.quality - left.quality);
}

function parseJavtifulTicket(html) {
  const script = String(html || "").match(
    /<script\b[^>]*\bid\s*=\s*(?:"(?:frontWatchConfig|watch-config)"|'(?:frontWatchConfig|watch-config)')[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!script) return null;
  let config;
  try {
    config = JSON.parse(script[1]);
  } catch {
    return null;
  }
  const ticket = String(config?.playback?.ticket || "").trim();
  return ticket ? { endpoint: config?.playback?.endpoint || "", ticket } : null;
}

function parseJavtifulCsrfToken(html) {
  const match = String(html || "").match(
    /name\s*=\s*(?:"_token"|'_token')\s+value\s*=\s*(?:"([^"]+)"|'([^']+)')/i,
  );
  return String(match?.[1] || match?.[2] || "").trim();
}

// Javtiful 现在把真实 MP4 藏在“详情页票据 + CSRF + playback 接口”后面。
// 这套握手仍不需要登录：详情页公开票据，/csrf-token 公开临时会话。
// 输入是详情页和票据接口复用的 headers；服务端没有 cookie jar，必须把
// playback 返回的 Set-Cookie 透传给后续票据请求。
async function loadJavtifulTicketVariants(detailUrl, pageHtml, pageHeaders, fetchImpl) {
  const playback = parseJavtifulTicket(pageHtml);
  if (!playback?.ticket) return [];
  const csrfResponse = await fetchImpl(new URL("/csrf-token", JAVTIFUL_ORIGIN), {
    headers: {
      ...pageHeaders,
      accept: "application/json",
      "x-requested-with": "XMLHttpRequest",
    },
    redirect: "follow",
  });
  const csrfPayload = await csrfResponse.json().catch(() => ({}));
  const csrfToken = String(csrfPayload?.token || "").trim();
  const setCookie = csrfResponse.headers.get("set-cookie");
  if (!csrfToken || !setCookie) return [];

  const detailPath = new URL(detailUrl).pathname;
  const videoId = detailPath.match(/\/video\/(\d+)(?:\/|$)/i)?.[1];
  const endpoint = playback.endpoint && playback.endpoint.startsWith("/")
    ? playback.endpoint
    : videoId
      ? `/video/${videoId}/playback`
      : `${detailPath.replace(/\/$/, "")}/playback`;
  const response = await fetchImpl(new URL(endpoint, JAVTIFUL_ORIGIN), {
    method: "POST",
    headers: {
      ...pageHeaders,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      origin: JAVTIFUL_ORIGIN,
      referer: detailUrl,
      "x-requested-with": "XMLHttpRequest",
      "x-csrf-token": csrfToken,
      cookie: setCookie.split(", ").map((part) => part.split(";")[0]).join("; "),
    },
    body: `ticket=${encodeURIComponent(playback.ticket)}`,
    redirect: "follow",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success !== true || !Array.isArray(payload?.sources)) {
    return [];
  }

  const variants = [];
  for (const [index, source] of payload.sources.entries()) {
    const sourceUrl = absoluteHttpUrl(source?.src, JAVTIFUL_ORIGIN);
    if (!sourceUrl) continue;
    const sourceType = String(source?.type || "video/mp4");
    const quality = Math.max(0, Number(source?.size || source?.quality) || 0);
    const qualityLabel = quality > 0 ? `${quality}P` : `线路 ${index + 1}`;
    variants.push({
      sourceUrl,
      sourceType,
      directRedirect: isDirectMediaSourceUrl(sourceUrl, sourceType),
      label: `Javtiful ${qualityLabel}`,
      variant: `javtiful_${quality || index + 1}`,
      title: String(payload?.videoTitle || "").trim(),
      quality,
    });
  }
  return variants.sort((left, right) => right.quality - left.quality);
}
function absoluteHttpUrl(value, baseUrl) {
  try {
    const url = new URL(String(value || "").trim(), baseUrl);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : "";
  } catch {
    return "";
  }
}

async function loadJavtifulVariants(code, fetchImpl) {
  const searchUrl = new URL("/zh/search", JAVTIFUL_ORIGIN);
  searchUrl.searchParams.set("q", code);
  const pageHeaders = { accept: "text/html", "user-agent": "Mozilla/5.0" };
  const searchHtml = await fetchSelfHostedPageText(fetchImpl, searchUrl, pageHeaders);
  const detailUrl = parseJavtifulSearchResult(searchHtml, code);
  if (!detailUrl) return [];
  const detailHtml = await fetchSelfHostedPageText(fetchImpl, detailUrl, pageHeaders);
  const ticketVariants = await loadJavtifulTicketVariants(
    detailUrl,
    detailHtml,
    pageHeaders,
    fetchImpl,
  ).catch(() => []);
  return ticketVariants.length ? ticketVariants : parseJavtifulWatchConfig(detailHtml);
}

function unescapeRscText(input) {
  return String(input || "").replace(/\\(\\|u0026|"|\/)/g, (_match, group) => {
    if (group === "\\") return "\\";
    if (group === "u0026") return "&";
    return group;
  });
}

function extractJsonArrayByKey(text, key) {
  const haystack = String(text || "");
  const marker = `"${key}":[`;
  const at = haystack.indexOf(marker);
  if (at < 0) return null;
  const start = haystack.indexOf("[", at);
  let depth = 0;
  let end = -1;
  let inString = false;
  let escaped = false;
  for (let index = start; index < haystack.length; index += 1) {
    const character = haystack[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    return JSON.parse(haystack.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseGetavType(value) {
  const family = String(value || "").trim().toLowerCase().split("_")[0];
  if (!["raw", "cn", "uc"].includes(family)) return null;
  const type = String(value || "").trim().toLowerCase();
  const match = type.match(/_(\d+)p$/);
  const quality = type.endsWith("_4k")
    ? 2160
    : match
      ? Number(match[1]) || 0
      : null;
  return { family, quality };
}

function parseGetavPage(html) {
  const text = unescapeRscText(html);
  if (!text || /<title>\s*页面未找到/i.test(text)) return null;
  const sources = extractJsonArrayByKey(text, "videoSources");
  if (!Array.isArray(sources) || !sources.length) return null;
  const title = (
    (text.match(/<title>([^<]*)<\/title>/i) || [])[1] || ""
  ).replace(/\s*\|\s*GetAV\s*$/i, "").trim();
  return { title, sources };
}

function getavVariantsFromPage(html, code) {
  const page = parseGetavPage(html);
  if (!page) return [];
  const needle = normalizedCodeToken(code);
  const ownsCode = page.sources.some((source) =>
    normalizedCodeToken(source?.movieId || source?.code) === needle,
  );
  if (!ownsCode && !normalizedCodeToken(page.title).includes(needle)) {
    return [];
  }

  const familyOrder = new Map([["raw", 0], ["cn", 1], ["uc", 2]]);
  const familyLabels = { raw: "原版", cn: "中文字幕", uc: "无码" };
  const qualityLabels = { 480: "480P", 720: "720P", 1080: "1080P", 2160: "4K" };
  const variants = [];
  const seen = new Set();
  for (const source of page.sources) {
    const parsed = parseGetavType(source?.type);
    const sourceUrl = absoluteHttpUrl(source?.url || source?.src, GETAV_ORIGIN);
    if (!parsed || !sourceUrl) continue;
    const key = `${parsed.family}:${parsed.quality || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const qualityLabel = qualityLabels[parsed.quality] || "";
    variants.push({
      sourceUrl,
      sourceType: "application/vnd.apple.mpegurl",
      label:
        `${familyLabels[parsed.family]}${qualityLabel ? ` ${qualityLabel}` : ""}` +
        " (GetAV)",
      variant: `getav_${String(source.type || "").trim().toLowerCase()}`,
      title: page.title,
      quality: parsed.quality || 0,
      family: parsed.family,
    });
  }
  return variants
    .sort((left, right) =>
      (familyOrder.get(left.family) || 0) - (familyOrder.get(right.family) || 0) ||
      right.quality - left.quality)
    .slice(0, SELF_HOSTED_VARIANT_LIMIT);
}

const GETAV_REQUIRED_RAW_QUALITIES = [2160, 1080, 720, 480];
const GETAV_INITIAL_MERGE_TIMEOUT_MS = 5000;
const GETAV_RETRY_TIMEOUT_MS = 7000;

function getavSemanticVariantInfo(variant) {
  const parsed = parseGetavType(
    String(variant?.variant || "").replace(/^getav_/i, ""),
  );
  if (!parsed) return null;
  const quality = Number(parsed.quality) || Number(variant?.quality) || 0;
  if (!quality) return null;
  return {
    family: parsed.family,
    quality,
    key: `${parsed.family}:${quality}`,
  };
}

function getavSemanticVariantKey(variant) {
  return getavSemanticVariantInfo(variant)?.key || "";
}

function getavDedupeVariantKey(variant) {
  const semanticKey = getavSemanticVariantKey(variant);
  if (!semanticKey) return "";
  try {
    const source = new URL(String(variant?.sourceUrl || ""));
    return `${semanticKey}|${source.host}|${source.pathname}`;
  } catch {
    return semanticKey;
  }
}

function getavVariantKey(variant) {
  const semanticKey = getavSemanticVariantKey(variant);
  if (semanticKey) return semanticKey;
  return [
    String(variant?.family || ""),
    Number(variant?.quality) || 0,
    String(variant?.variant || ""),
  ].join(":");
}

function getavRawQualitySet(value) {
  const variants = Array.isArray(value) ? value : playbackVariants(value);
  const qualities = new Set();
  for (const variant of variants) {
    const info = getavSemanticVariantInfo(variant);
    if (info?.family === "raw") qualities.add(info.quality);
  }
  return qualities;
}

function getavRawQualityCount(value) {
  const qualities = getavRawQualitySet(value);
  return GETAV_REQUIRED_RAW_QUALITIES.filter((quality) => qualities.has(quality))
    .length;
}

function getavRawQualitiesComplete(value) {
  const qualities = getavRawQualitySet(value);
  return qualities.size === 0 ||
    GETAV_REQUIRED_RAW_QUALITIES.every((quality) => qualities.has(quality));
}

function getavRawQualitiesPreservedAfterValidation(source, validated) {
  const sourceQualities = getavRawQualitySet(source);
  if (sourceQualities.size === 0) return true;
  const validatedQualities = getavRawQualitySet(validated);
  return validatedQualities.size > 0 &&
    GETAV_REQUIRED_RAW_QUALITIES.every((quality) =>
      validatedQualities.has(quality)
    );
}

function mergeGetavVariantGroups(...groups) {
  const familyOrder = new Map([["raw", 0], ["cn", 1], ["uc", 2]]);
  const merged = new Map();
  for (const group of groups) {
    for (const variant of Array.isArray(group) ? group : []) {
      const key = getavVariantKey(variant);
      // 后抓到的页面通常带新的签名 URL；同语义线路用新值覆盖旧值，
      // 同时保留前面页面独有的清晰度。
      merged.set(key, variant);
    }
  }
  return [...merged.values()]
    .sort((left, right) =>
      (familyOrder.get(left.family) || 0) - (familyOrder.get(right.family) || 0) ||
      (Number(right.quality) || 0) - (Number(left.quality) || 0)
    )
    .slice(0, SELF_HOSTED_VARIANT_LIMIT);
}

// GetAV 页面抓取结果按番号落到 D1：Jina 是 Worker 侧唯一能拿到 getav.net 的
// 通道，但它按来源 IP 限流（Cloudflare 出口 IP 共享，线上频繁 429）。一份
// 成功抓到的页面（4K/1080P/720P/480P 四条带签名的 index.txt）在 7 天内都是
// 有效的，所以抓一次就复用到所有 isolate / 所有用户，后续点击不再依赖 Jina。
const GETAV_VARIANT_CACHE_NAMESPACE = "getav-variants-v1";
const GETAV_VARIANT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function getavVariantSignatureValid(variant) {
  const raw = String(variant?.sourceUrl || "");
  const match = raw.match(/[?&]e=(\d{9,13})/);
  if (!match) return true;
  const value = Number(match[1]);
  const expiresAt = value > 1e12 ? value : value * 1000;
  // 留 6 小时余量：签名快过期时宁可直接重抓，也不要把"马上就不能用"的
  // 线路写进缓存。
  return expiresAt > Date.now() + 6 * 60 * 60 * 1000;
}

async function readCachedGetavVariants(env, code) {
  const db = playbackDb(env);
  const key = String(code || "").trim().toLowerCase();
  if (!db || !key) return null;
  try {
    const row = await durableDbRead(db, GETAV_VARIANT_CACHE_NAMESPACE, key);
    if (!row || !Array.isArray(row.variants) || !row.variants.length) return null;
    const savedAt = Number(row.savedAt) || 0;
    if (Date.now() - savedAt > GETAV_VARIANT_CACHE_TTL_MS) return null;
    if (!getavVariantSignatureValid(row.variants[0])) return null;
    return row.variants;
  } catch {
    return null;
  }
}

async function writeCachedGetavVariants(env, code, variants) {
  const db = playbackDb(env);
  const key = String(code || "").trim().toLowerCase();
  if (!db || !key || !Array.isArray(variants) || !variants.length) return;
  try {
    // 后抓到的页面签名更新；与已有行合并，避免一次只拿到 4K/1080P 的重抓
    // 把之前存下的 720P/480P 覆盖掉。
    const existing = await readCachedGetavVariants(env, key);
    const merged = existing && existing.length
      ? mergeGetavVariantGroups(existing, variants)
      : variants;
    await durableDbWrite(db, GETAV_VARIANT_CACHE_NAMESPACE, key, {
      variants: merged,
      savedAt: Date.now(),
    });
  } catch {
    // 缓存写失败不影响本次解析结果。
  }
}

async function loadGetavVariants(code, fetchImpl, options = {}) {
  const env = options.env || null;
  const noteStatus = (status) => {
    if (typeof options.onStatus !== "function") return;
    try {
      options.onStatus(status);
    } catch {
      // 状态回调异常不影响解析。
    }
  };
  const complete = (value) =>
    getavRawQualityCount(value) >= GETAV_REQUIRED_RAW_QUALITIES.length;
  const cached = await readCachedGetavVariants(env, code);
  if (cached && cached.length) {
    dbgResolve("selfhosted-getav-cached", code, {
      n: cached.length,
      rawQualities: getavRawQualityCount(cached),
      complete: complete(cached),
    });
    if (typeof options.onFirstBatch === "function") {
      try {
        options.onFirstBatch(cached);
      } catch {
        // 提前发布失败不影响返回值。
      }
    }
    // 只有四档齐全的缓存可以直接复用。缺档缓存（Jina 被限流那次只存了
    // 4K/1080P）继续往下去补抓，否则 720P/480P 会被这份不完整的缓存挡住
    // 整整 7 天。
    if (complete(cached)) return cached;
  }
  const cachedPartial = cached && cached.length ? cached : [];
  const slug = String(code || "").trim().toLowerCase();
  const pageUrl = new URL(`/zh/videos/${encodeURIComponent(slug)}`, GETAV_ORIGIN);
  const readerUrl = `${JINA_READER_ORIGIN}/${pageUrl.toString()}`;
  const parsePage = (html, via) => {
    const variants = getavVariantsFromPage(html, code);
    dbgResolve("selfhosted-getav-page", code, {
      via,
      bytes: String(html || "").length,
      escapedSources: String(html || "").includes('\\"videoSources\\"'),
      plainSources: String(html || "").includes('"videoSources":['),
      title: (String(html || "").match(/<title>([^<]*)<\/title>/i) || [])[1] || "",
      n: variants.length,
    });
    return variants;
  };
  // 冷却期内不再请求 Jina：429 是按来源 IP 计额的，重试只会把额度烧光，
  // 还会把详情页预算拖满（用户看到的就是"一直在转圈"）。
  const loadJinaVariants = (via = "jina") => {
    if (jinaRateLimited()) {
      dbgResolve("selfhosted-getav-skip", code, { via, reason: "rate-limit-cooldown" });
      noteStatus({ pageBlocked: true });
      return Promise.resolve([]);
    }
    return fetchSelfHostedPageText(
      fetchImpl,
      readerUrl,
      jinaReaderHeaders(env),
      SELF_HOSTED_PAGE_TIMEOUT_MS,
      {
        // 只多给一次机会：Jina 的 429 是按来源 IP 计额的，4 次重试（旧实现）
        // 会把额度彻底烧光，后面所有请求都拿不到页面。一次快速重试既能在
        // 瞬时抖动时恢复，也不会把整分钟额度打空。
        maxAttempts: 2,
      },
    )
      .then((html) => parsePage(html, via))
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (/\b429\b/.test(message)) noteJinaRateLimit(0);
        dbgResolve("selfhosted-getav-error", code, { via, error: message });
        noteStatus({ pageBlocked: true });
        return [];
      });
  };
  const loadMicrolinkVariants = (via = "microlink") =>
    fetchSelfHostedPageText(
      fetchImpl,
      microlinkReaderUrl(pageUrl, env),
      {},
      MICROLINK_READER_TIMEOUT_MS,
      // 匿名额度有限，失败就交给别的通道，不在同一家连续重试。
      { maxAttempts: 1 },
    )
      .then((body) => {
        const html = microlinkRenderedHtml(body);
        if (!html) {
          dbgResolve("selfhosted-getav-error", code, { via, error: "empty-render" });
          return [];
        }
        return parsePage(html, via);
      })
      .catch((error) => {
        dbgResolve("selfhosted-getav-error", code, {
          via,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      });
  let jinaResult = [];
  const jinaTask = loadJinaVariants().then((value) => {
    jinaResult = Array.isArray(value) ? value : [];
    return jinaResult;
  });
  // 备用渲染延迟启动：Jina 正常拿到四档时不必白烧额度；Jina 被限流、直连
  // 又被 403 时它就是唯一能补出 720P/480P 的通道，所以从解析一开始就在
  // 后台排队，不占首屏发布的等待窗口。
  const microlinkPromise = (async () => {
    await new Promise((resolve) => setTimeout(resolve, MICROLINK_FALLBACK_DELAY_MS));
    if (complete(jinaResult)) return [];
    const rendered = await loadMicrolinkVariants();
    if (Array.isArray(rendered) && rendered.length) {
      // 即使本轮已经过了等待窗口，也把补出来的清晰度写进 D1：下一次解析
      // 直接命中四档缓存，不必再求人。
      await writeCachedGetavVariants(env, code, rendered);
    }
    return rendered;
  })();
  // Jina 偶尔会排队，直连也可能被上游拦截；两条链路同时启动。先到的页面
  // 只能作为第一批候选，不能因为它只有 4K/1080P 就提前结束：另一条链路
  // 或 Jina 的下一次响应经常补出 720P/480P。
  const tasks = [
    {
      name: "jina",
      promise: jinaTask,
    },
    {
      name: "direct",
      promise: fetchSelfHostedPageText(fetchImpl, pageUrl)
        .then((html) => parsePage(html, "direct"))
        .catch((error) => {
          dbgResolve("selfhosted-getav-error", code, {
            via: "direct",
            error: error instanceof Error ? error.message : String(error),
          });
          return [];
        }),
    },
  ];
  const first = await firstNonEmptyVariantTask(tasks);
  const groups = first?.value ? [first.value] : [];
  if (first && !complete(first.value)) {
    for (const task of tasks) {
      if (task === first.task) continue;
      const value = await settledWithin(task.promise, GETAV_INITIAL_MERGE_TIMEOUT_MS);
      if (Array.isArray(value)) groups.push(value);
    }
  }

  let merged = mergeGetavVariantGroups(cachedPartial, ...groups);
  let sawGetavPage = groups.some(
    (group) => Array.isArray(group) && group.length > 0,
  );
  const publishBatch = () => {
    if (!merged.length || typeof options.onFirstBatch !== "function") return;
    try {
      options.onFirstBatch(merged);
    } catch {
      // 提前发布失败不能影响后续补抓。
    }
  };
  // 先把已经拿到的线路发出去（首屏要的是真线路，不能因为备用渲染慢而拖住）。
  publishBatch();
  if (!complete(merged)) {
    const rendered = await settledWithin(
      microlinkPromise,
      MICROLINK_WAIT_MS,
    );
    if (Array.isArray(rendered) && rendered.length) {
      merged = mergeGetavVariantGroups(merged, rendered);
      sawGetavPage = true;
      dbgResolve("selfhosted-getav-microlink", code, {
        n: rendered.length,
        rawQualities: getavRawQualityCount(rendered),
      });
      publishBatch();
    }
  }
  if (sawGetavPage && !complete(merged)) {
    // Jina 的缓存/队列偶尔返回一页缺少 720P/480P 的旧 HTML。首次页面即使
    // HTTP 200 也不能当成完整结果，再给它一次重新抓取的机会。
    const retry = await settledWithin(
      loadJinaVariants("jina-retry"),
      GETAV_RETRY_TIMEOUT_MS,
    );
    if (Array.isArray(retry) && retry.length) {
      merged = mergeGetavVariantGroups(merged, retry);
      publishBatch();
    }
    // 重试页常常补齐 720P/480P。上面已经再发布一次线路更多的快照，
    // 否则详情页首屏拿到公共批次后，就再也看不到这次补抓的结果。
  }

  dbgResolve("selfhosted-getav-merged", code, {
    n: merged.length,
    rawQualities: getavRawQualityCount(merged),
  });
  if (!sawGetavPage) noteStatus({ pageBlocked: true });
  if (
    merged.length &&
    (!cachedPartial.length || complete(merged) || merged.length > cachedPartial.length)
  ) {
    // 抓到的线路（哪怕只有 4K/1080P）也落库：720P/480P 常常是下一次
    // 抓取才补齐的，先存住已有的既有清晰度，后面的重抓会覆盖成更全的版本。
    await writeCachedGetavVariants(env, code, merged);
  }
  return merged;
}

function firstNonEmptyVariantTask(tasks) {
  return new Promise((resolve) => {
    let remaining = tasks.length;
    let finished = false;
    for (const task of tasks) {
      task.promise.then((value) => {
        remaining -= 1;
        if (!finished && Array.isArray(value) && value.length) {
          finished = true;
          resolve({ task, value });
          return;
        }
        if (!finished && remaining === 0) {
          finished = true;
          resolve(null);
        }
      });
    }
  });
}

// 把自建补源抓到的线路整理成一份可发布的播放源快照。
function selfHostedVariantsVideo(movie, code, env, merged) {
  const variants = [];
  const seen = new Set();
  for (const variant of merged) {
    const sourceUrl = safeMediaUrl(variant?.sourceUrl, env);
    if (!sourceUrl) continue;
    const key = sourceUrl.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    variants.push({
      ...variant,
      sourceUrl: key,
      title: movieDisplayName(movie) || code,
    });
  }
  return normalizedResolvedVideo(variants);
}

const SELF_HOSTED_GETAV_QUALITY_COMPLETENESS = new WeakMap();

function markSelfHostedGetavQualityComplete(video, complete) {
  if (video && typeof video === "object") {
    SELF_HOSTED_GETAV_QUALITY_COMPLETENESS.set(video, complete === true);
  }
  return video;
}

function selfHostedGetavQualityComplete(video) {
  return SELF_HOSTED_GETAV_QUALITY_COMPLETENESS.get(video) !== false;
}

async function loadSelfHostedResolvedVideo(movie, code, env, fetchImpl, options = {}) {
  // 数字番号也要查自建源，否则第一次进详情页只有公共线路（见 selfHostedSearchableCode）。
  if (!selfHostedSearchableCode(movie, code)) return null;
  let firstBatchGeneration = 0;
  let firstBatchSourceCount = -1;
  const validationCache = options.validationCache instanceof Map
    ? options.validationCache
    : new Map();
  const publishValidatedFirstBatch = (variants) => {
    if (
      typeof options.onFirstBatch !== "function" ||
      !Array.isArray(variants) ||
      !variants.length
    ) {
      return;
    }
    // GetAV 首批必须先剔除明显伪 HLS。否则“4K 真源 + 伪 1080P”的变体
    // 会在校验前直接进首屏，客户端看到一条不可播的死线路。
    const candidate = withoutDefinitelyFakeVariants(
      selfHostedVariantsVideo(movie, code, env, variants),
    );
    if (!isUsableResolvedVideo(candidate)) {
      return;
    }
    const generation = ++firstBatchGeneration;
    // 首屏预算只有 7.6 秒，而整批校验（抓 HLS 清单 + 探分片）往往要
    // 8 秒以上。实测冷启动时校验结果总是比 frs-timeout 晚 1 秒左右到达，
    // 于是每次“冷”请求都退回“自动线路（解析中）”。
    // 这里先把“静态剔除过的首批”同步发出去（publishPartial 内部还会
    // 再做一次静态剔除），校验结果到达后再按“线路更多”单调覆盖。
    const staticCount = resolvedVideoSourceCount(candidate);
    if (staticCount > firstBatchSourceCount) {
      firstBatchSourceCount = staticCount;
      try {
        options.onFirstBatch(candidate, { provisional: true });
      } catch {
        // 提前发布失败不能影响正常解析。
      }
    }
    // 校验会把 1080P 这类伪 HLS 从同批次中剔掉。尽管我们仍旧允许真源
    // 在后台补齐后进入首屏，但这里不会把“真源 + 伪源”的脏快照直接外发。
    validatedResolvedVideo(candidate, fetchImpl, env, validationCache).then(
      (validated) => {
        const publishable = withoutDefinitelyFakeVariants(validated);
        const count = resolvedVideoSourceCount(publishable);
        if (
          generation !== firstBatchGeneration ||
          !isUsableResolvedVideo(publishable) ||
          count <= 0
        ) {
          return;
        }
        // 校验结果即使更少也要发布：它剔除的是伪 HLS，属于纠正，不是倒退。
        // 但只要这一批里没有真正剔掉任何东西，就不必重复发一次同样的快照。
        if (count === firstBatchSourceCount) return;
        firstBatchSourceCount = count;
        try {
          // 校验后的快照覆盖同一批次的临时快照：伪 HLS 必须能被剔除，
          // 否则它会跟着“越换越多”的合并规则永远留在首屏。
          options.onFirstBatch(publishable, { replacePrevious: true });
        } catch {
          // 提前发布失败不能影响正常解析。
        }
      },
      (error) => {
        dbgResolve("selfhosted-first-validation-error", code, {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };
  const tasks = [
    {
      name: "javtiful",
      promise: loadJavtifulVariants(code, fetchImpl).catch((error) => {
        dbgResolve("selfhosted-error", code, {
          task: "javtiful",
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }),
    },
    {
      name: "getav",
      promise: loadGetavVariants(code, fetchImpl, {
        env,
        onFirstBatch: (variants) => {
          publishValidatedFirstBatch(variants);
        },
        // GetAV 页面被 403/429 挡住时（机房 IP + Jina 按 IP 限流），
        // 上游公共解析器最多只给 4K/1080P。这不是"我们解析没跑完"，而是
        // "上游这一路暂时拿不到"，不能因此把整份结果判成残次品永远不缓存，
        // 否则每点一次详情页都要重新解析（线上 503/1102 的主要来源）。
        onStatus: (status) => {
          if (status?.pageBlocked && typeof options.onGetavStatus === "function") {
            try {
              options.onGetavStatus(status);
            } catch {
              // 状态透传失败不影响解析。
            }
          }
        },
      }).catch((error) => {
        dbgResolve("selfhosted-error", code, {
          task: "getav",
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }),
    },
  ];
  for (const task of tasks) {
    task.promise.then((value) => dbgResolve("selfhosted-task", code, {
      task: task.name,
      n: Array.isArray(value) ? value.length : 0,
    }));
  }
  const firstNonEmptyPromise = firstNonEmptyVariantTask(tasks);
  const first = await Promise.race([
    firstNonEmptyPromise,
    settledWithin(
      firstNonEmptyPromise,
      SELF_HOSTED_FIRST_SOURCE_TIMEOUT_MS,
    ),
  ]);
  if (!first) return null;
  dbgResolve("selfhosted-first", code, {
    task: first.task?.name || null,
    n: Array.isArray(first.value) ? first.value.length : 0,
  });
  // 第一条自建线路一到就先发布一份快照：另一条链路（Jina 代理取 GetAV）
  // 冷启动要 4~5 秒，若等它合并完再发布，详情页 6.5 秒预算往往已经耗尽，
  // 客户端只能看到“自动线路（解析中）”。先发第一批，合并完成后再用更多
  // 线路覆盖（resolveVideo 的 publishPartial 按线路条数单调递增地发布）。
  publishValidatedFirstBatch(first.value);

  const merged = [...first.value];
  let getavSettled = first.task?.name !== "getav";
  let getavSawVariants = false;
  let getavComplete = false;
  const noteGetavResult = (value) => {
    if (!Array.isArray(value)) return;
    getavSettled = true;
    if (!value.length) return;
    getavSawVariants = true;
    getavComplete =
      getavRawQualityCount(value) >= GETAV_REQUIRED_RAW_QUALITIES.length;
  };
  if (first.task?.name === "getav") noteGetavResult(first.value);
  for (const task of tasks) {
    if (task === first.task) continue;
    const value = await settledWithin(task.promise, SELF_HOSTED_SECONDARY_MERGE_MS);
    if (Array.isArray(value)) merged.push(...value);
    if (task.name === "getav") noteGetavResult(value);
  }

  dbgResolve("selfhosted-merged", code, { n: merged.length });
  const video = selfHostedVariantsVideo(movie, code, env, merged);
  // 没抓到 GetAV 页面时不存在“清晰度缺失”；只要抓到页面却少于四条原始
  // 清晰度，或者 GetAV 任务没能及时收尾，就不能把这份结果当完整缓存。
  return markSelfHostedGetavQualityComplete(
    video,
    getavSettled && (!getavSawVariants || getavComplete),
  );
}

async function resolveVideo(movie, env, fetchImpl, options = {}) {
  // onPartial：公共解析器（服务器 GG / tiful 等）的线路一拿到就先回调一次。
  // 自建补源（Javtiful / GetAV）最坏要 9 秒，客户端根本等不到，必须让调用方
  // 先把这部分真实线路发出去，而不是回一条“解析中”的占位源。
  const onPartial = typeof options.onPartial === "function" ? options.onPartial : null;
  // onPublicPhaseSettled：公共解析器那两条链路彻底跑完（合并窗口也过了）时回调一次。
  // 详情页据此判断“后面不可能再出现主批次快照”，不必再空等到首屏上限。
  const onPublicPhaseSettled = typeof options.onPublicPhaseSettled === "function"
    ? options.onPublicPhaseSettled
    : null;
  // onSelfHostedPhaseSettled：自建补源（Javtiful / GetAV）这一批也彻底落定时回调一次。
  // 详情页据此判断“线路只会更多的两条链路是不是都跑完了”：没跑完就不能用短窗口
  // 返回半成品（典型：公共解析器秒挂、自建补源还在合并，首屏只剩 1 条）。
  const onSelfHostedPhaseSettled =
    typeof options.onSelfHostedPhaseSettled === "function"
      ? options.onSelfHostedPhaseSettled
      : null;
  const code = movieNumber(movie) || movie.id || movie.title;
  if (!code) {
    return null;
  }
  // 同一条线路的清单/分片校验只在这一次解析里做一次。首屏、自建收尾和
  // 最终合并都会请求校验，重复探测在云端会直接放大 503/1102 压力。
  // 调用方（详情页 / PlaybackInfo）也会对“中途快照”做单线路校验，
  // 复用同一份结果可以避免同一条线路在一次请求里被探测两次（503/1102 的主要来源）。
  const resolveValidationCache = options.validationCache instanceof Map
    ? options.validationCache
    : new Map();
  const finalizeVideo = async (video) => {
    return validatedResolvedVideo(video, fetchImpl, env, resolveValidationCache);
  };
  const loadResolverVideo = async (resolverUrl) => {
    const resolverStartedAt = Date.now();
    const payload = await resolverJsonUrl(resolverUrl, env, fetchImpl, {
      // 上游 JSON 是流式到达的：解析出一条完整线路就先发布一次快照。
      // 整包要 6.6~8.7 秒才结束，而首屏预算只有 7.4 秒——只等整包的话，
      // 第一条真实线路永远赶不上首屏，“退出详情页再进才变多”就是这么来的。
      // 提前发布还能让详情页按“线路变多了”重新计时（armPartialWindow）。
      onVariants: (partialPayload) => {
        if (!onPartial) return;
        publishPartial(
          videoFromResolverPayload(partialPayload, movie, code, env),
          true,
        );
      },
    });
    const video = videoFromResolverPayload(payload, movie, code, env);
    dbgResolve("resolver-done", code, {
      url: resolverUrl.slice(0, 90),
      ms: Date.now() - resolverStartedAt,
      n: sourceVariants(payload).length,
      usable: Boolean(video),
    });
    return {
      payload,
      video,
      variantCount: video ? 1 + video.alternates.length : 0,
    };
  };
  let selfHostedVideoTask = null;
  let selfHostedResolutionFinished = true;
  let selfHostedQualityComplete = false;
  // GetAV 页面本身拿不到（getav.net 对机房 IP 返回 403；Jina 按来源 IP
  // 限流返回 429）时为 true。此时上游公共解析器只带 4K/1080P，缺的
  // 720P/480P 不是"解析没跑完"，不能据此把结果判成不完整。
  let getavPageBlocked = false;
  // 自建补源这一批的“收尾”只通知一次：真正收尾（拿到它全部能拿的线路，或失败）
  // 时立刻通知详情页首屏，不必再等公共解析器那条慢链路的合并窗口。
  let selfHostedPhaseNotified = false;
  const notifySelfHostedPhaseSettled = (provisional = false) => {
    if (!provisional && selfHostedPhaseNotified) return;
    if (!provisional) selfHostedPhaseNotified = true;
    if (!onSelfHostedPhaseSettled) return;
    try {
      onSelfHostedPhaseSettled({
        started: Boolean(selfHostedVideoTask),
        finished: selfHostedResolutionFinished,
        qualityComplete: selfHostedQualityComplete,
      });
    } catch {
      // 回调异常不能影响正常解析。
    }
  };
  const startSelfHostedVideo = () => {
    if (!selfHostedVideoTask) {
      selfHostedResolutionFinished = false;
      selfHostedVideoTask = loadSelfHostedResolvedVideo(
        movie,
        code,
        env,
        fetchImpl,
        {
          // 自建链路里第一条线路一到就对外发布，不再等另一条链路合并完
          // （Jina 代理取 GetAV 要 4~5 秒，解析预算常常等不到）。
          onFirstBatch: (video, meta) => publishPartial(video, false, meta),
          onGetavStatus: (status) => {
            if (status?.pageBlocked) getavPageBlocked = true;
          },
          validationCache: resolveValidationCache,
        },
      ).then(
        (video) => {
          selfHostedResolutionFinished = true;
          selfHostedQualityComplete = video
            ? selfHostedGetavQualityComplete(video)
            : true;
          return video;
        },
        () => {
          selfHostedResolutionFinished = true;
          selfHostedQualityComplete = true;
          return null;
        },
      );
      // 任务真正收尾的那一刻就发信号。旧实现只在“等满自建合并预算之后”才发，
      // 而那次 await 排在公共解析器的合并窗口之后（线上实测 8 秒开外），首屏
      // 根本用不上这个信号。收尾即发，首屏才能立刻改用它来判断“不会再多了”。
      selfHostedVideoTask.then(
        () => notifySelfHostedPhaseSettled(),
        () => notifySelfHostedPhaseSettled(),
      );
    }
    return selfHostedVideoTask;
  };
  // 中途快照只能“越换越多”。自建补源（Javtiful / GetAV）与公共解析器是两条
  // 并行链路，先后顺序不定、各自线路还可能是互补的（自建 2 条 + 公共 2 条）。
  // 用后到的那份直接覆盖，会让详情页从 4 条退回 1~2 条；所以这里把每次拿到
  // 的快照合并进一份累积结果，只有线路条数真的增加时才对外发布。
  let publishedVideo = null;
  let publishedSourceCount = -1;
  // 自建 GetAV 首批的“临时快照”来源集合。校验完成后会用同批次的校验结果
  // 覆盖它（伪 HLS 必须能被剔除），此时允许线路条数变少；除此之外仍然
  // 只允许“越换越多”，否则详情页会出现 4 条 → 1 条的倒退。
  let provisionalSourceKeys = null;
  const partialSourceKey = (variant) =>
    String(variant?.sourceUrl || variant?.inlinePlaylist || "");
  // 是否至少发布过一次“主批次”（公共解析器）快照。详情页首屏用它判断
  // “上游的全部线路是不是已经到齐”。
  let majorPublished = false;
  // major=true 表示这份快照来自“主批次”（公共解析器）：它基本代表了上游
  // 到底有几条线路，之后通常只会再有零星补充。自建补源的第一批（Javtiful
  // 秒回 1~2 条）不是主批次，详情页不能拿它当“线路齐了”就提前返回。
  const publishPartial = (video, major = false, meta = null) => {
    if (!onPartial) return;
    // 中途快照不会经过 validatedResolvedVideo 的分片探测，这里先剔除“同步即可
    // 判定为图片/字体”的伪 HLS 线路，避免首屏把假线路发给客户端。
    // 同一 GetAV 清晰度的不同签名 URL 也只保留一条，首屏不会出现重复源。
    const publishable = dedupeGetavQualityVariants(
      withoutDefinitelyFakeVariants(video),
    );
    if (!isUsableResolvedVideo(publishable)) return;
    const replacePrevious = meta?.replacePrevious === true;
    let base = publishedVideo;
    if (replacePrevious && provisionalSourceKeys && base) {
      const kept = playbackVariants(base).filter(
        (variant) => !provisionalSourceKeys.has(partialSourceKey(variant)),
      );
      base = kept.length ? normalizedResolvedVideo(kept) : null;
    }
    const merged = base
      ? mergeResolvedVideoVariants(env, base, publishable) || publishable
      : publishable;
    const count = resolvedVideoSourceCount(merged);
    if (replacePrevious) {
      const hadProvisional = provisionalSourceKeys !== null;
      provisionalSourceKeys = null;
      if (count <= 0) return;
      if (!hadProvisional && count <= publishedSourceCount) return;
    } else if (count <= publishedSourceCount) {
      return;
    }
    publishedVideo = merged;
    publishedSourceCount = count;
    if (meta?.provisional === true) {
      provisionalSourceKeys = new Set(
        playbackVariants(publishable).map(partialSourceKey),
      );
    }
    if (major === true) majorPublished = true;
    dbgResolve("partial", code, { n: count, major: major === true });
    try {
      // 未收尾的快照不能进长期持久层，客户端 20 秒后重拉时再换成完整线路。
      markResolvedVideoResolutionComplete(merged, false);
      onPartial(merged, { major: major === true });
    } catch {
      // 回调失败不能影响真正的解析流程。
    }
  };
  const resolverUrls = resolverVideoUrls(code, env);
  // 两个解析端点并发启动，等第一条有效结果，而不是固定先等回退源。
  // 主站挂起时回退源可以立即启动；主站有单条线路时，也保留一个短暂
  // 合并窗口等待回退源补齐其余线路。
  const settledEntries = resolverUrls.map((resolverUrl, index) => ({
    name: index === 0 ? "primary" : `resolver-${index}`,
    promise: loadResolverVideo(resolverUrl)
      .then((value) => ({ value }), (error) => ({ error })),
  }));
  // 自建补源（Javtiful / GetAV）实测 0.3~1.3 秒就能返回真实多线路，而公共
  // 解析器冷启动要 2~13 秒。旧写法把自建补源排在“第一条公共线路到达”之后
  // 才启动（见下面 firstValid 的等待），两条链路的延迟被串成一条：详情页
  // 6.5 秒预算里既等不到公共线路、也等不到自建线路，只能回“自动线路（解析
  // 中）”。现在无条件并行启动，谁先拿到线路谁先发布，详情页首屏就能直接
  // 拿到真实线路和播放按钮。
  if (selfHostedSearchableCode(movie, code)) {
    startSelfHostedVideo().then(
      (video) => {
        if (!video) return;
        validatedResolvedVideo(video, fetchImpl, env, resolveValidationCache).then(
          // 这一份是自建补源的完整校验结果，包含首批那些“临时快照”来源，
          // 允许它把临时快照里的伪 HLS 剔掉（仍保留其它链路已发布的线路）。
          (validated) => publishPartial(validated, false, {
            replacePrevious: true,
          }),
          (error) => {
            dbgResolve("selfhosted-validation-error", code, {
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
      },
      () => {},
    );
  }
  const firstValid = await new Promise((resolve) => {
    let remaining = settledEntries.length;
    let resolved = false;
    settledEntries.forEach((entry) => {
      entry.promise.then((settled) => {
        remaining -= 1;
        if (!resolved && settled.value?.variantCount) {
          resolved = true;
          resolve({ name: entry.name, settled });
          return;
        }
        if (!resolved && remaining === 0) {
          resolved = true;
          resolve(null);
        }
      });
    });
  });
  const firstUsableSourceCount = firstValid?.settled?.value?.payload
    ? resolverPayloadUsableSourceCount(firstValid.settled.value.payload, env)
    : 0;
  const firstHasUsableSource = Boolean(
    firstUsableSourceCount > 0 &&
    firstValid?.settled?.value?.payload &&
    resolverPayloadHasUsableSource(firstValid.settled.value.payload, env),
  );
  // 首条有效结果里已经有真实 http(s) 线路时，立刻先发布一次快照。
  // 另一条解析链路可能还要等 RESOLVER_SECONDARY_MERGE_MS / RESOLVER_THIN_MERGE_MS
  // （5~7 秒）才合并完，而详情页的解析预算只有 3 秒：等到合并完成再发布，预算
  // 早就耗尽，客户端只能看到一条“自动线路（解析中）”的占位源，点播放又因为
  // 取流接口要现场重解析而一直转圈。提前发布后，详情页/PlaybackInfo/取流接口
  // 预算耗尽时都能拿到这批真实线路（标记为“未完成”，不写长期缓存），
  // 补源在后台继续跑，客户端按 20 秒时间桶重拉时再换成完整线路。
  if (onPartial && firstValid && firstHasUsableSource) {
    try {
      publishPartial(videoFromResolverPayload(
        firstValid.settled.value.payload,
        movie,
        code,
        env,
      ), true);
    } catch {
      // 提前发布失败不影响下面的正常流程（后面还会再发布一次完整快照）。
    }
  }
  // 第一条链路如果只拿到少量线路，不能马上用 5 秒的“已有线路”合并窗口：
  // 线上实测另一条链路在 5~7 秒之间到达时会被截断，后续又把单条结果当成
  // 已完成并写缓存。只有首条链路已经达到目标条数时才缩短窗口。
  const mergeBudget = resolverMergeBudget(
    env,
    firstValid &&
      firstHasUsableSource &&
      firstUsableSourceCount >= RESOLVER_SOURCE_TARGET_COUNT
      ? RESOLVER_SECONDARY_MERGE_MS
      : RESOLVER_THIN_MERGE_MS,
  );
  const otherResolvers = await Promise.all(
    settledEntries.map((entry) =>
      firstValid?.name === entry.name
        ? Promise.resolve(firstValid.settled)
        : settledWithin(entry.promise, mergeBudget)
    ),
  );
  const payloads = otherResolvers
    .map((item) => item?.value?.payload)
    .filter(Boolean);
  const publicVideo = payloads.length
    ? videoFromResolverPayloads(payloads, movie, code, env)
    : null;
  // 公共线路先对外发布一次（标记为“未完成”，禁止写入长期缓存）。
  // 详情页/PlaybackInfo 的预算远小于下面的自建补源等待，先把真实线路给出去，
  // 客户端才会出现播放按钮；补源完成后再用完整结果覆盖。
  if (onPartial && isUsableResolvedVideo(publicVideo)) {
    publishPartial(publicVideo, true);
  }
  // 公共解析器两条链路都已经落定：后面只可能再有自建补源（非主批次）的快照。
  // 详情页收到这个信号后就不会再为“等主批次”空等到首屏上限。
  if (onPublicPhaseSettled) {
    try {
      onPublicPhaseSettled({ majorPublished });
    } catch {
      // 回调异常不能影响正常解析。
    }
  }
  const selfHosted = selfHostedVideoTask
    ? await settledWithin(selfHostedVideoTask, selfHostedMergeBudget(env))
    : null;
  // 若任务到这时还没收尾（等满自建合并预算），也通知一次：详情页不该再为它空等。
  // 自建任务若仍在补抓，先发一份 provisional 状态（finished=false）。
  // 后续任务真正收尾时还会再发最终状态，详情页不会把“仍在补抓”误当成“已收尾”。
  notifySelfHostedPhaseSettled(!selfHostedResolutionFinished);
  // 收尾合并必须把“已经通过 publishPartial 发给客户端的中途快照”也算进来：
  // 自建补源（Javtiful / GetAV）的第一批线路会先发布给客户端，但它不一定能在
  // selfHostedMergeBudget（默认 3.5 秒）内等到 selfHostedVideoTask 收尾——超时后
  // selfHosted 为 null，只合并 publicVideo 会比中途快照还少几条（实测 RCTD-740：
  // 首屏快照 8 条，收尾结果反而只有 7 条，于是写进缓存、客户端刷新后源变少）。
  // 并入 publishedVideo 后，收尾结果保证“≥ 已经发给客户端的快照”，不会再倒退。
  // publishedVideo 里的线路仍会经过 finalizeVideo（validatedResolvedVideo）逐条
  // 探测校验，伪 HLS / 死源照样会被剔除，所以这里只是“不丢真线路”。
  const merged = mergeResolvedVideoVariants(
    env,
    publicVideo,
    selfHosted,
    publishedVideo,
  ) || publishedVideo;
  const validated = await finalizeVideo(merged);
  if (validated) {
    // GetAV 页面整条抓取链路被挡（403/429）时，上游只带 4K/1080P 两档；
    // 缺 720P/480P 属于"上游这一路暂时拿不到"，不是本轮解析没跑完。
    // 打上标记后允许进 30 分钟边缘缓存（不写长期 D1），既不让客户端每次
    // 点开都重新解析，也给冷却期过后重新补齐留出机会。
    const getavLimited = getavPageBlocked &&
      !getavRawQualitiesComplete(validated);
    if (getavLimited) {
      try {
        validated[RESOLVED_VIDEO_GETAV_LIMITED_FLAG] = true;
      } catch {
        // 冻结对象等异常场景退化为只按 incomplete 处理。
      }
    }
    // “本次解析已经收尾”才算完成：
    // - 没启动自建补源（公共线路本来就够了），或
    // - 自建补源任务真的跑完了（拿到了它全部能拿到的东西）
    // 补源只是没在预算内等到（selfHostedResolutionFinished 仍为 false）时不算完，
    // 交给后台继续跑。旧规则“必须凑到 4 条”会把“上游本来就只有 2 条”的片子
    // 永远判为未完成，于是永远不写缓存 → 每次点开都在现场重解析 → 客户端永远
    // 停在“自动线路（解析中）”。
    markResolvedVideoResolutionComplete(
      validated,
      !selfHostedVideoTask ||
        (selfHostedResolutionFinished && selfHostedQualityComplete) ||
        getavLimited,
    );
    return validated;
  }
  const failure = otherResolvers
    .map((item) => item?.error)
    .find(Boolean);
  if (failure) {
    throw failure;
  }
  return null;
}

function subtitleCodec(subtitle) {
  const value = String(subtitle?.ext || "srt").toLowerCase();
  return /^[a-z0-9]+$/.test(value) ? value : "srt";
}

function cleanSubtitleTitle(value) {
  return String(value || "")
    .replace(/\bdownload\b/gi, " ")
    .replace(/\.(?:srt|ass|ssa|vtt)\s*$/i, "")
    .replace(/[（(]\s*(?:网友上传|上传|未知)\s*[）)]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function subtitleSourceLabel(source) {
  if (source === "xunlei") return "迅雷";
  if (source === "subtitlecat") return "SubtitleCat";
  return "";
}

function subtitleDisplayTitle(subtitle, ordinal) {
  const source = String(subtitle?.source || "upstream");
  if (source === "upstream") {
    return `字幕 ${ordinal}`;
  }

  const sourceLabel = subtitleSourceLabel(source);
  const name = cleanSubtitleTitle(subtitle?.name || subtitle?.extraName);
  const meaningfulName = name && !/^[a-f0-9]{24,}$/i.test(name);

  if (meaningfulName) {
    return sourceLabel ? `${sourceLabel} · ${name}` : name;
  }
  return sourceLabel
    ? `${sourceLabel} 字幕 ${ordinal}`
    : `字幕 ${ordinal}`;
}

const SUBTITLE_AGGREGATOR_FETCH_TIMEOUT_MS = 5000;
const SUBTITLE_MAX_TRACKS = 8;
const SUBTITLE_CAT_ORIGIN = "https://subtitlecat.com";
const XUNLEI_SUBTITLE_ENDPOINT =
  "https://api-shoulei-ssl.xunlei.com/oracle/subtitle";

function subtitleAggregatorEnabled(env) {
  const value = env?.SUBTITLE_AGGREGATOR;
  if (value === true || value === 1) return true;
  return /^(?:1|true|yes|on)$/i.test(String(value || "").trim());
}

function subtitleCodeVariants(code) {
  const normalized = normalizeNumberText(code).trim().toUpperCase();
  if (!normalized) return [];
  const values = new Set([normalized]);
  const compact = normalized.replace(/[^A-Z0-9]/g, "");
  const compactPair = compact.match(/^([A-Z]{2,8})(\d{2,6})$/);
  if (compactPair) {
    values.add(`${compactPair[1]}-${compactPair[2]}`);
  }
  // 上游常把 FC2 写成 FC2-PPV-4989990，而项目内部番号通常是 FC2-4989990。
  const fc2 = normalized.match(/^FC2(?:[-_\s]?PPV)?[-_\s]?(\d{4,8})$/);
  if (fc2) {
    values.add(`FC2-${fc2[1]}`);
    values.add(`FC2-PPV-${fc2[1]}`);
  }
  return [...values];
}

function subtitleTextContainsCode(text, code) {
  const haystack = normalizeNumberText(text).toUpperCase();
  if (!haystack) return false;
  return subtitleCodeVariants(code).some((variant) => {
    const matcher = movieNumberMatcher(variant);
    if (!matcher) return false;
    const match = matcher.exec(haystack);
    if (!match) return false;
    const before = match.index > 0 ? haystack[match.index - 1] : "";
    const afterIndex = match.index + match[0].length;
    const after = afterIndex < haystack.length ? haystack[afterIndex] : "";
    return !/[A-Z0-9]/.test(before) && !/[A-Z0-9]/.test(after);
  });
}

function subtitleCandidateFromRow(row, source, extra = {}) {
  const value = String(row?.url || row?.downloadUrl || extra.url || "");
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    return null;
  }
  const normalizedUrl = url.toString();
  const name = String(row?.name || extra.name || "");
  const extraName = String(row?.extra_name || row?.extraName || "");
  return {
    id: String(row?.cid || row?.gcid || normalizedUrl),
    url: normalizedUrl,
    codec: subtitleCodec(row),
    name,
    extraName,
    source,
  };
}

function subtitleCandidateScore(candidate, code) {
  const haystack = `${candidate.name} ${candidate.extraName} ${candidate.url}`;
  let score = 0;
  if (candidate.source === "xunlei") score += 400;
  else if (candidate.source === "upstream") score += 300;
  else if (candidate.source === "subtitlecat") score += 200;
  if (/zh[-_]?cn|zhcn|simplified|简体/i.test(haystack)) score += 120;
  else if (/zh|cn|chinese|中文|中字/i.test(haystack)) score += 80;
  if (/\.srt(?:\?|$)/i.test(candidate.url)) score += 40;
  for (const variant of subtitleCodeVariants(code)) {
    const matcher = movieNumberMatcher(variant);
    if (matcher && new RegExp(`${matcher.source}\\.srt`, "i").test(candidate.url)) {
      score += 60;
      break;
    }
  }
  if (/(?:微修|修改|机翻|翻译版|繁中|繁体|uncensored|leak)/i.test(haystack)) {
    score -= 30;
  }
  return score;
}

function exactSubtitleCandidates(candidates, code) {
  const seen = new Set();
  return candidates
    .filter((candidate) => {
      const haystack = `${candidate.name} ${candidate.extraName} ${candidate.url}`;
      return subtitleTextContainsCode(haystack, code);
    })
    .sort((left, right) =>
      subtitleCandidateScore(right, code) - subtitleCandidateScore(left, code)
    )
    .filter((candidate) => {
      const key = candidate.url || candidate.id;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, SUBTITLE_MAX_TRACKS);
}

async function fetchSubtitleAggregatorText(url, fetchImpl, accept) {
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        headers: {
          accept,
          "user-agent": "Mozilla/5.0",
        },
        redirect: "follow",
      },
      SUBTITLE_AGGREGATOR_FETCH_TIMEOUT_MS,
    );
    if (!response?.ok || response.status === 204) {
      return "";
    }
    return await response.text();
  } catch {
    return "";
  }
}

async function fetchXunleiSubtitleCandidates(code, fetchImpl) {
  const target = new URL(XUNLEI_SUBTITLE_ENDPOINT);
  target.searchParams.set("name", code);
  const text = await fetchSubtitleAggregatorText(
    target.toString(),
    fetchImpl,
    "application/json,text/plain,*/*;q=0.8",
  );
  if (!text) return [];
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return [];
  }
  if (payload?.code !== undefined && Number(payload.code) !== 0) {
    return [];
  }
  return (Array.isArray(payload?.data) ? payload.data : [])
    .map((row) => subtitleCandidateFromRow(row, "xunlei"))
    .filter(Boolean);
}

function decodeSubtitleHtml(value) {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function stripSubtitleHtml(value) {
  return decodeSubtitleHtml(
    String(value || "")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

function extractSubtitleHtmlLinks(html) {
  const links = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(String(html || "")))) {
    const attributes = match[1] || "";
    const hrefMatch = attributes.match(
      /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
    );
    const href = decodeSubtitleHtml(
      hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || "",
    ).trim();
    if (!href) continue;
    links.push({
      href,
      text: stripSubtitleHtml(match[2]),
    });
  }
  return links;
}

async function fetchSubtitleCatCandidates(code, fetchImpl) {
  const searchUrl = new URL("/index.php", SUBTITLE_CAT_ORIGIN);
  searchUrl.searchParams.set("search", code);
  const searchHtml = await fetchSubtitleAggregatorText(
    searchUrl.toString(),
    fetchImpl,
    "text/html,application/xhtml+xml",
  );
  if (!searchHtml) return [];

  const detailUrls = [];
  const seenDetails = new Set();
  for (const link of extractSubtitleHtmlLinks(searchHtml)) {
    let detailUrl;
    try {
      detailUrl = new URL(link.href, SUBTITLE_CAT_ORIGIN);
    } catch {
      continue;
    }
    if (!detailUrl.pathname.startsWith("/subs/")) continue;
    const absolute = detailUrl.toString();
    if (seenDetails.has(absolute)) continue;
    if (!subtitleTextContainsCode(`${link.text} ${absolute}`, code)) continue;
    seenDetails.add(absolute);
    detailUrls.push({ url: absolute, title: link.text });
    if (detailUrls.length >= 3) break;
  }

  const details = await Promise.all(detailUrls.map(async (detail) => {
    const html = await fetchSubtitleAggregatorText(
      detail.url,
      fetchImpl,
      "text/html,application/xhtml+xml",
    );
    if (!html) return null;
    const links = extractSubtitleHtmlLinks(html)
      .filter((link) =>
        /\.srt(?:\?|$)/i.test(link.href) || /download\.php/i.test(link.href)
      );
    const preferred = links.find((link) =>
      /zh-CN|zh_CN|simplified|简体/i.test(`${link.href} ${link.text}`)
    ) || links.find((link) =>
      /zh|cn|chinese|中文/i.test(`${link.href} ${link.text}`)
    );
    if (!preferred) return null;
    let subtitleUrl;
    try {
      subtitleUrl = new URL(preferred.href, detail.url).toString();
    } catch {
      return null;
    }
    return subtitleCandidateFromRow({
      url: subtitleUrl,
      name: `${detail.title} ${preferred.text}`,
      ext: "srt",
    }, "subtitlecat");
  }));
  return details.filter(Boolean);
}

async function resolveLegacySubtitles(code, env, fetchImpl) {
  const payload = await upstreamJson(
    `/api/subtitle?name=${encodeURIComponent(code)}`,
    env,
    fetchImpl,
  );
  if (payload?.code !== undefined && Number(payload.code) !== 0) {
    return [];
  }

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const subtitles = [];
  const seen = new Set();
  for (const subtitle of rows) {
    if (subtitles.length >= SUBTITLE_MAX_TRACKS) {
      break;
    }
    const value = String(subtitle?.url || "");
    let url;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      continue;
    }

    const id = String(subtitle.cid || subtitle.gcid || value);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    subtitles.push({
      id,
      url: url.toString(),
      codec: subtitleCodec(subtitle),
    });
  }
  return subtitles;
}

async function resolveSubtitles(movie, env, fetchImpl) {
  const code = movieNumber(movie) || movie.id || movie.title;
  if (!code) {
    return [];
  }

  if (!subtitleAggregatorEnabled(env)) {
    const legacy = await resolveLegacySubtitles(code, env, fetchImpl);
    return legacy.map((subtitle, index) => ({
      ...subtitle,
      title: `字幕 ${index + 1}`,
    }));
  }

  const [upstreamResult, xunleiResult] = await Promise.allSettled([
    upstreamJson(
      `/api/subtitle?name=${encodeURIComponent(code)}`,
      env,
      fetchImpl,
    ),
    fetchXunleiSubtitleCandidates(code, fetchImpl),
  ]);

  const upstreamRows = upstreamResult.status === "fulfilled" &&
    (upstreamResult.value?.code === undefined ||
      Number(upstreamResult.value.code) === 0) &&
    Array.isArray(upstreamResult.value?.data)
    ? upstreamResult.value.data
    : [];
  const upstreamCandidates = upstreamRows
    .map((row) => subtitleCandidateFromRow(row, "upstream"))
    .filter(Boolean);
  const xunleiCandidates = xunleiResult.status === "fulfilled"
    ? xunleiResult.value
    : [];

  let subtitles = exactSubtitleCandidates(
    [...xunleiCandidates, ...upstreamCandidates],
    code,
  );
  if (!subtitles.length) {
    const subtitleCatCandidates = await fetchSubtitleCatCandidates(code, fetchImpl);
    subtitles = exactSubtitleCandidates(subtitleCatCandidates, code);
  }

  // 原站字幕保持“字幕 N”；迅雷 / SubtitleCat 显示来源和原始名称，避免混淆。
  const sourceCounts = new Map();
  return subtitles.map((subtitle) => {
    const source = String(subtitle.source || "upstream");
    const ordinal = (sourceCounts.get(source) || 0) + 1;
    sourceCounts.set(source, ordinal);
    return {
      ...subtitle,
      title: subtitleDisplayTitle(subtitle, ordinal),
    };
  });
}

// 播放源 / 字幕解析结果缓存：解析服务冷启动很慢，缓存后再次点开、详情页预解析、
// 正式起播之间可以互相复用同一份结果，起播会明显更快。
function movieResolveCode(movie) {
  return String(movieNumber(movie) || movie?.id || movie?.title || "");
}

function resolvedVideoCacheKey(movie, env) {
  const code = movieResolveCode(movie);
  // Worker 与 Pages 绑定同一个 D1。播放记录已经按部署分桶，播放源也必须
  // 使用同一个隔离维度；否则 Pages 可能读到 Worker 留下的旧单 MP4 快照，
  // 客户端再带着另一条 mediaSourceId 请求时就会一直加载或播错线路。
  const deployTag = playbackDeployTag(env) || "shared";
  return code
    ? `${resolverOrigin(env)}${resolverResolvePath(env)}|${RESOLVE_VIDEO_CACHE_VERSION}|${deployTag}|${code}`
    : "";
}

function isUsableResolvedVideo(video) {
  return Boolean(
    video &&
    typeof video === "object" &&
    (String(video.sourceUrl || "").trim() || String(video.inlinePlaylist || "").trim()),
  );
}

const RESOLVED_VIDEO_COMPLETENESS = new WeakMap();

function resolvedVideoSourceCount(video) {
  return playbackVariants(video).length;
}

// 解析链真正收尾时写到结果对象上的“已完成”标记。缓存里只有一条线路时，
// 这个标记是区分“上游本来就只有一条”与“上次解析中途 / 校验降级留下的残次品”
// 的唯一依据：前者可以放心复用，后者必须丢弃重新解析，否则客户端会永远只
// 显示一个播放源（退出详情页再进才变多）。标记挂在结果对象自身，因为
// RESOLVED_VIDEO_COMPLETENESS 是 WeakMap，只在当前 isolate 内有效，而结果
// 要经过边缘缓存 / D1 的 JSON 序列化后跨实例复用。
const RESOLVED_VIDEO_COMPLETE_FLAG = "resolveComplete";
const RESOLVED_VIDEO_CACHE_CAPABILITY_FLAG = "resolveCapability";
// GetAV 抓取链路被上游挡住（403/429）时打的标记：这类结果的上游只有
// 4K/1080P，可以进 30 分钟边缘缓存，但不能写长期 D1（等抓取恢复后要能
// 立刻换成含 720P/480P 的完整版本）。
const RESOLVED_VIDEO_GETAV_LIMITED_FLAG = "resolveGetavLimited";

function markResolvedVideoCacheComplete(video) {
  const getavLimited = Boolean(video?.[RESOLVED_VIDEO_GETAV_LIMITED_FLAG]);
  if (!getavLimited && !getavRawQualitiesComplete(video)) {
    markResolvedVideoResolutionComplete(video, false);
    return false;
  }
  if (video && typeof video === "object") {
    try {
      video[RESOLVED_VIDEO_COMPLETE_FLAG] = true;
      video[RESOLVED_VIDEO_CACHE_CAPABILITY_FLAG] =
        RESOLVED_VIDEO_CACHE_CAPABILITY;
      if (getavLimited) video[RESOLVED_VIDEO_GETAV_LIMITED_FLAG] = true;
    } catch {
      // 冻结对象等异常场景退化为仅 WeakMap 标记。
    }
  }
  markResolvedVideoResolutionComplete(video, true);
  return true;
}

// 缓存（内存 / 边缘 / D1）里的播放源能不能直接复用：
// 只有解析链真正收尾时打过标记的结果才可信。线路数量不能作为完整性依据：
// 公共解析器与自建补源并行时，两条线路的首屏快照也很常见，但它仍可能在
// 后续补出更多线路；若把这种快照当完整缓存，客户端会长期少源。
function resolvedVideoCacheIsTrustworthy(video) {
  if (!isUsableResolvedVideo(video)) return false;
  if (
    video[RESOLVED_VIDEO_CACHE_CAPABILITY_FLAG] !==
    RESOLVED_VIDEO_CACHE_CAPABILITY
  ) {
    return false;
  }
  if (
    !getavRawQualitiesComplete(video) &&
    video[RESOLVED_VIDEO_GETAV_LIMITED_FLAG] !== true
  ) {
    return false;
  }
  return video[RESOLVED_VIDEO_COMPLETE_FLAG] === true ||
    RESOLVED_VIDEO_COMPLETENESS.get(video) === true;
}

function markResolvedVideoResolutionComplete(video, complete) {
  if (!video || typeof video !== "object") return;
  RESOLVED_VIDEO_COMPLETENESS.set(video, complete === true);
}

function resolvedVideoResolutionComplete(video) {
  return RESOLVED_VIDEO_COMPLETENESS.get(video) !== false;
}

// 解析接口的账号可能临时被停用。仅靠短时边缘缓存会在缓存过期后突然把
// 详情页变成“没有播放按钮”。这里把最后一次成功结果写到持久层，解析失败时
// 继续下发旧源，同时后台尝试更新。
const EDGE_NAMESPACE_VIDEO_PERSIST = "video-persist-v1";
const EDGE_NAMESPACE_VIDEO_PERSIST_MIRROR = "video-persist-mirror-v1";
const RESOLVED_VIDEO_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 上游解析器会把每条线路的 HLS 清单内联进 JSON，单个番号的完整播放源经常
// 有 1~1.8MB。旧上限 900KB 恰好把“线路最多的那些结果”全部挡在长期持久层
// 之外：它们只能活 30 分钟的边缘缓存，过期后又要重新经历一次 10~20 秒的
// 冷启动解析（用户看到的就是“放过的片子过一阵再点开又变成解析中”）。
// D1 单行/单字符串上限是 2,000,000 字节，这里放到 1.9MB，留出转义余量。
const RESOLVED_VIDEO_PERSIST_MAX_CHARS = 1_900_000;
const RESOLVED_VIDEO_KV_PREFIX = "resolved-video:v1:";
const RESOLVE_VIDEO_STALE_PEEK_MS = 1200;
// 详情页首屏的等待策略：优先等“整条解析链”给出的**已校验**完整结果，只有
// 完整结果来不及（或上游确实没线路）时才退回“中途快照”。
//
// 为什么会“只有一个播放源”：自建补源（Javtiful / GetAV）常常先给出第一批
// 1 条线路，公共解析器（服务器GG / tiful）要 2~4 秒才把其余 4~5 条补齐，而
// 校验（伪 HLS 剔除）又要再花 1~2 秒。旧实现“第一条线路出现就只宽限 1500
// 毫秒”，于是线上冷启动（edge→上游延迟比本地高）在 2.4 秒就用 1 条线路的
// 半成品答复了客户端，用户看到的就是“客户端只显示一个播放源”；20 秒后重拉
// 才拿到全部线路。
//
// 现在的规则：
//   1. 每发布一份“线路更多”的快照就重新计时（静默窗口）；
//   2. 还没见过“主批次”（公共解析器）时，一律用 FIRST_SCREEN_MAX_WAIT_MS：
//      公共解析器实测要 1.9~4.3 秒才返回（单个响应 1.1~1.8MB），而自建补源
//      （Javtiful）0.3 秒就先回 1~2 条。旧实现给自建快照武装 3000ms 的静默
//      窗口，于是 3.0 秒就把“1 条自建线路”答复出去，公共批次 3.4 秒才到、
//      永远赶不上——用户看到的就是“只显示一个播放源 / 自动线路”，点播放又
//      因为取流接口要现场解析而一直加载。现在把“公共批次是否收尾”作为信号：
//      只要公共批次还没收尾就一直等（上限 FIRST_SCREEN_MAX_WAIT_MS），
//      公共批次一收尾（见 onPublicPhaseSettled）立刻改用短静默期返回；
//   3. “主批次”且线路数 ≥ TARGET_COUNT 时用较短的 FIRST_SCREEN_SETTLE_MS：
//      主批次基本代表上游的全部线路；
//   4. 主批次已到但只有 1 条时继续等 FIRST_SCREEN_MAX_WAIT_MS：现场常见
//      “主解析器先回 1 条、另一条解析链路 3~5 秒后补齐”，短宽限仍会误答单源；
//   5. 无论哪条，整条解析链一旦收尾就立刻返回它（优先完整、已校验的结果）；
//   6. 最坏也在 FIRST_SCREEN_MAX_WAIT_MS 内答复，剩余线路由后台继续跑并写
//      缓存，客户端跨 20 秒时间桶重拉详情时补齐。
// 目标线路数：低于这个数量时，首屏宁可多等并行链路，也不要用单线路半成品答复。
const RESOLVE_VIDEO_FIRST_SCREEN_TARGET_COUNT = 2;
// 仅作历史阈值保留：即使已有 3 条，也不能在自建补源仍可能合并更多线路时提前
// 答复。首屏是否结束只看两条解析链是否真正收尾。
const RESOLVE_VIDEO_FIRST_SCREEN_EARLY_EXIT_COUNT = 3;
// 详情页首屏等待上限。线上冷缓存实测元数据先占约 2.3 秒，公共解析器随后
// 7.0~7.5 秒才补完；若首屏仍等到 9 秒，整个 HTTP 请求会贴近客户端 10 秒
// 超时线。这里不再追求“一次请求内等完所有后台补源”，而是先尽快返回已有
// 真实线路，未完成批次继续在后台写缓存。
const RESOLVE_VIDEO_FIRST_SCREEN_MAX_WAIT_MS = 7600;
// “主批次且已有多个线路”的快照到达后的静默窗口：只要这个窗口内不再出现
// 线路更多的快照，就返回当前快照；期间整条解析链若收尾则优先返回完整结果。
const RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS = 400;
// 已经拿到多条真实线路后，最多再为慢批次等这么久。这个窗口从“上一份
// 线路更多的快照”开始计算：正常 1.5~2.0 秒内到达的补充仍能合并；超过窗口
// 就返回当前快照，避免公共链路卡住时把整个请求拖到客户端超时。
const RESOLVE_VIDEO_FIRST_SCREEN_PUBLIC_STALL_MS = 2400;
// 任一批次尚未收尾、但手上已经有多条线路时，同样只保留这个有界补时。
// 两个常量分开是为了以后能按线上遥测单独调节，不改变控制流。
const RESOLVE_VIDEO_FIRST_SCREEN_GRACE_MS = 2400;
// 公共解析器尚未收尾时的首屏主批次窗口。自建补源经常先回 1~3 条，公共
// 主批次却在 3.5~6.8 秒才补齐；不能按“上一份快照后 2.4 秒”提前结束。
// 这个窗口从请求开始计时，并仍受 7.6 秒首屏硬上限约束。
const RESOLVE_VIDEO_FIRST_SCREEN_MAJOR_WAIT_MS = 7000;
// 只有 0~1 条线路时不能立刻返回单源半成品，但也不能无限等。超过这个窗口
// 就先返回已有真实线路；后台解析完成后写入缓存，后续请求会得到完整列表。
const RESOLVE_VIDEO_FIRST_SCREEN_THIN_WAIT_MS = 5200;

function normalizedPersistedResolvedVideo(value) {
  if (!value || typeof value !== "object") return null;
  const video = value.video || value.value || value;
  const savedAt = Math.max(0, Number(value.savedAt) || 0);
  if (!savedAt || !isUsableResolvedVideo(video)) return null;
  return { video, savedAt };
}

async function readPersistedResolvedVideo(env, key) {
  const db = playbackDb(env);
  if (db) {
    try {
      const value = await durableDbRead(db, EDGE_NAMESPACE_VIDEO_PERSIST, key);
      const record = normalizedPersistedResolvedVideo(value);
      if (record) return record;
    } catch {
      // D1 暂时不可用时继续查 KV / Cache API。
    }
  }
  const kv = playbackKv(env);
  if (kv) {
    const mirror = normalizedPersistedResolvedVideo(
      await edgeCacheRead(EDGE_NAMESPACE_VIDEO_PERSIST_MIRROR, key),
    );
    if (mirror) return mirror;
    try {
      const value = await kv.get(`${RESOLVED_VIDEO_KV_PREFIX}${md5(key)}`, "json", {
        cacheTtl: 30,
      });
      const record = normalizedPersistedResolvedVideo(value);
      if (record) return record;
    } catch {
      // KV 读失败时继续查长期边缘缓存。
    }
  }
  return normalizedPersistedResolvedVideo(
    await edgeCacheRead(EDGE_NAMESPACE_VIDEO_PERSIST, key),
  );
}

async function writePersistedResolvedVideo(env, key, video) {
  if (
    !isUsableResolvedVideo(video) ||
    !resolvedVideoResolutionComplete(video)
  ) {
    return;
  }
  const record = { video, savedAt: Date.now() };
  let serialized;
  try {
    serialized = JSON.stringify(record);
  } catch {
    return;
  }
  if (serialized.length > RESOLVED_VIDEO_PERSIST_MAX_CHARS) {
    // 超大内嵌 HLS 清单不适合写 D1 行；边缘缓存仍保留 30 分钟副本。
    return;
  }

  let durableWrite = false;
  const db = playbackDb(env);
  if (db) {
    try {
      await durableDbWrite(db, EDGE_NAMESPACE_VIDEO_PERSIST, key, record);
      durableWrite = true;
    } catch {
      // 继续尝试 KV。
    }
  }
  const kv = playbackKv(env);
  if (kv) {
    try {
      await kv.put(`${RESOLVED_VIDEO_KV_PREFIX}${md5(key)}`, serialized);
      durableWrite = true;
    } catch {
      // 继续使用 Cache API 兜底。
    }
  }
  if (durableWrite) {
    await edgeCacheWrite(
      EDGE_NAMESPACE_VIDEO_PERSIST_MIRROR,
      key,
      record,
      30,
    );
    return;
  }
  await edgeCacheWrite(
    EDGE_NAMESPACE_VIDEO_PERSIST,
    key,
    record,
    RESOLVED_VIDEO_PERSIST_TTL_MS / 1000,
  );
}

async function forgetPersistedResolvedVideo(env, key) {
  const db = playbackDb(env);
  if (db) {
    try {
      await db
        .prepare("DELETE FROM playback_json WHERE namespace = ? AND key = ?")
        .bind(EDGE_NAMESPACE_VIDEO_PERSIST, key)
        .run();
    } catch {
      // 删除失败时仍清理下面的短期缓存。
    }
  }
  const kv = playbackKv(env);
  if (kv) {
    try {
      await kv.delete(`${RESOLVED_VIDEO_KV_PREFIX}${md5(key)}`);
    } catch {
      // 忽略：下一次成功解析仍会覆盖该键。
    }
  }
  forgetEdgeCache(EDGE_NAMESPACE_VIDEO_PERSIST, key);
  forgetEdgeCache(EDGE_NAMESPACE_VIDEO_PERSIST_MIRROR, key);
}

async function invalidateCachedResolvedVideoLayer(env, key, layer) {
  if (layer === "memory") {
    RESOLVE_VIDEO_CACHE.forget(key);
    return;
  }
  if (layer === "edge") {
    forgetEdgeCache(EDGE_NAMESPACE_VIDEO, key);
    return;
  }
  if (layer === "persisted") {
    await forgetPersistedResolvedVideo(env, key);
  }
}

async function validateCachedResolvedVideo(
  candidate,
  env,
  key,
  fetchImpl,
  layer,
) {
  let video = null;
  try {
    video = await validatedResolvedVideo(candidate, fetchImpl, env);
  } catch {
    // A failed validation path is treated as unusable so a dead cached URL
    // cannot keep every client stuck on the same source.
    video = null;
  }
  if (
    video &&
    !resolvedVideoCacheIsTrustworthy(video) &&
    resolvedVideoSourceCount(candidate) >= RESOLVE_VIDEO_FIRST_SCREEN_TARGET_COUNT
  ) {
    // 多线路缓存被校验降级成单线路：几乎总是探测抖动（CDN 瞬时限流后返回
    // 明确失败）而不是上游真的只剩一条。照原样写回会让客户端长期只看到一个
    // 播放源，所以直接丢弃这层缓存，交给解析链重新给出完整线路。
    video = null;
  }
  if (!video) {
    await invalidateCachedResolvedVideoLayer(env, key, layer);
  }
  return video;
}

// 缓存写入（尤其是数 MB 内联 HLS 的序列化 + Cache API/D1 落盘）会明显拉长
// PlaybackInfo 的响应时间，冷启动时甚至把 Worker 推到 Cloudflare 1102。
// 有 ExecutionContext 时把写入登记到 waitUntil 后台执行，先把播放源返回给
// 客户端；没有 ctx（单测 / 非 Worker 运行）时仍然同步等待，保证结果可预测。
async function settleCacheWrite(task, ctx) {
  const guarded = Promise.resolve(task).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    try {
      ctx.waitUntil(guarded);
      return;
    } catch {
      // 登记失败时退回同步等待。
    }
  }
  await guarded;
}

// 只读“解析中途的公共线路快照”，不做任何网络校验：预算耗尽时必须立刻返回，
// 不能反过来被校验拖住。TTL 只有 20 秒，过期就当没有。
//
// 先读本实例内存，再读边缘缓存：内存快照只活在当前 isolate，用户“退出详情页
// 再重新点开”很容易落到另一个 isolate（或另一个 PoP），只读内存就会又退回
// “自动线路（解析中）”。边缘缓存那份由 persistPartialVideo 写入。
async function peekPartialResolvedVideo(movie, env) {
  const key = resolvedVideoCacheKey(movie, env);
  if (!key) return null;
  const memory = PARTIAL_RESOLVE_CACHE.read(key);
  if (isUsableResolvedVideo(memory)) return memory;
  try {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_VIDEO_PARTIAL, key);
    if (isUsableResolvedVideo(shared)) {
      // 命中边缘后回填内存，同一实例的后续请求不必再查一次缓存。
      PARTIAL_RESOLVE_CACHE.write(key, shared);
      return shared;
    }
  } catch {
    // 边缘缓存读失败就按“暂时没有快照”处理，不能拖住响应。
  }
  return null;
}

// 首屏“只出现一条视频源”的根因是解析预算刚耗尽时，快照里往往只有第一条
// 真实线路，其余清晰度/来源还在后台补齐。这里在预算之后做一次很短的有界
// 轮询（默认 1.2 秒），拿到 ≥2 条就立刻返回；到点仍只有一条也返回那一条，
// 绝不让调用方退回占位源。轮询期间解析链本身仍在跑，属于纯等待，不产生
// 新的上游请求。
const LATE_SNAPSHOT_WAIT_MS = 1200;
const LATE_SNAPSHOT_POLL_MS = 180;

async function awaitLateResolvedVideo(
  movie,
  env,
  waitMs = LATE_SNAPSHOT_WAIT_MS,
) {
  let best = await peekPartialResolvedVideo(movie, env).catch(() => null);
  const budget = Math.max(0, Number(waitMs) || 0);
  // 按次数而不是按 Date.now 计时：测试会把 Date.now 冻结成常量，
  // 用时间差做循环条件会变成死循环。
  const attempts = Math.floor(budget / LATE_SNAPSHOT_POLL_MS);
  for (let i = 0; i < attempts; i += 1) {
    if (isUsableResolvedVideo(best) && resolvedVideoSourceCount(best) >= 2) {
      return best;
    }
    await new Promise((resolve) => setTimeout(resolve, LATE_SNAPSHOT_POLL_MS));
    const next = await peekPartialResolvedVideo(movie, env).catch(() => null);
    if (
      isUsableResolvedVideo(next) &&
      (!isUsableResolvedVideo(best) ||
        resolvedVideoSourceCount(next) > resolvedVideoSourceCount(best))
    ) {
      best = next;
    }
  }
  return best;
}
// 中途快照只有一条线路时，详情页/PlaybackInfo 过去会直接丢弃它退回
// “自动线路”占位源——上游本来就只有一条线（如 fcjav 单片）的番号因此永远
// 只显示一个假名称。这里对单线路快照做一次快速校验：通过就用真实名称，
// 校验失败（伪 m3u8 / 过期签名）才退回占位源。
const THIN_SNAPSHOT_VALIDATION_MS = 900;

async function acceptThinResolvedVideo(
  video,
  fetchImpl,
  env,
  validationCache = null,
) {
  if (!isUsableResolvedVideo(video)) return null;
  if (resolvedVideoSourceCount(video) >= 2) return video;
  if (resolvedVideoCacheIsTrustworthy(video)) return video;
  // 只做静态剔除（.image 伪 m3u8 / 字体段），这是同步、零成本的。
  const staticallyPlayable = withoutDefinitelyFakeVariants(
    dedupeGetavQualityVariants(video),
  );
  if (!isUsableResolvedVideo(staticallyPlayable)) return null;
  try {
    const validated = await withTimeout(
      validatedResolvedVideo(staticallyPlayable, fetchImpl, env, validationCache),
      THIN_SNAPSHOT_VALIDATION_MS,
    );
    // 校验跑完且明确把所有线路都剔掉了：这条源确实放不了，继续用占位源。
    return isUsableResolvedVideo(validated) ? validated : null;
  } catch {
    // 校验超时 / 探测异常（不是“源无效”的证据）：静态检查已通过，
    // 继续用这条真实线路，别让详情页退回“自动线路”；真播不了时
    // 取流接口会现场重解析。
    return staticallyPlayable;
  }
}
// 把“解析到一半”的公共线路快照写到边缘缓存，让跨 isolate / 跨 PoP 的后续
// 请求也能立刻看到真实线路。
// 刻意只写边缘、不写 D1：长期持久层（video-persist-v1）的键里不含
// Worker/Pages 标记，两端共用同一个 D1 时会互相覆盖。
async function persistPartialVideo(env, key, video) {
  if (!key || !isUsableResolvedVideo(video)) return;
  await edgeCacheWrite(
    EDGE_NAMESPACE_VIDEO_PARTIAL,
    key,
    video,
    PARTIAL_RESOLVE_TTL_MS / 1000,
  );
}

// 完整结果落地后丢弃半成品快照（内存 + 边缘），避免后续请求预算耗尽时
// 用线路更少的旧快照覆盖已经拿到的完整线路。
function forgetPartialResolvedVideo(key) {
  if (!key) return;
  PARTIAL_RESOLVE_CACHE.forget(key);
  forgetEdgeCache(EDGE_NAMESPACE_VIDEO_PARTIAL, key);
}

async function peekCachedResolvedVideo(
  movie,
  env,
  fetchImpl,
  ctx = null,
  options = {},
) {
  const key = resolvedVideoCacheKey(movie, env);
  if (!key) return null;
  // validate === false：可信缓存（多线路，或解析链收尾时写过标记的单线路）
  // 直接复用，不再回源重抓 HLS 清单 + 探测分片。
  //
  // 每次命中缓存都同步跑一遍 validatedResolvedVideo 是 PlaybackInfo 把 isolate
  // 顶爆（Cloudflare exceededCpu → 503 / 1102）的主要来源：一次校验要给 5~8 条
  // 线路各抓一份清单、再各取一个分片，CPU 与上游压力都远大于“读缓存 + 生成
  // DTO”。死源改由 30 分钟缓存 TTL、播放失败时的定向失效
  // （forgetResolveVideoCache）以及后台刷新兜底。
  const fastReuse = options.validate === false;
  const memory = RESOLVE_VIDEO_CACHE.read(key);
  if (isUsableResolvedVideo(memory)) {
    if (fastReuse && resolvedVideoCacheIsTrustworthy(memory)) {
      return memory;
    }
    if (!fastReuse) {
      const validated = await validateCachedResolvedVideo(
        memory,
        env,
        key,
        fetchImpl,
        "memory",
      );
      if (validated) {
        RESOLVE_VIDEO_CACHE.write(key, validated);
        return validated;
      }
    }
  }
  try {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_VIDEO, key);
    if (isUsableResolvedVideo(shared)) {
      if (fastReuse && resolvedVideoCacheIsTrustworthy(shared)) {
        RESOLVE_VIDEO_CACHE.write(key, shared);
        return shared;
      }
      if (!fastReuse) {
        const validated = await validateCachedResolvedVideo(
          shared,
          env,
          key,
          fetchImpl,
          "edge",
        );
        if (validated) {
          await settleCacheWrite(
            edgeCacheWrite(
              EDGE_NAMESPACE_VIDEO,
              key,
              validated,
              RESOLVE_CACHE_TTL_MS / 1000,
            ),
            ctx,
          );
          RESOLVE_VIDEO_CACHE.write(key, validated);
          return validated;
        }
      }
    }
  } catch {
    // 继续读持久层。
  }
  try {
    const persisted = await readPersistedResolvedVideo(env, key);
    if (
      persisted &&
      Date.now() - persisted.savedAt <= RESOLVED_VIDEO_PERSIST_TTL_MS
    ) {
      if (fastReuse && resolvedVideoCacheIsTrustworthy(persisted.video)) {
        RESOLVE_VIDEO_CACHE.write(key, persisted.video);
        return persisted.video;
      }
      if (!fastReuse) {
        const validated = await validateCachedResolvedVideo(
          persisted.video,
          env,
          key,
          fetchImpl,
          "persisted",
        );
        if (validated) {
          RESOLVE_VIDEO_CACHE.write(key, validated);
          return validated;
        }
      }
    }
  } catch {
    // 没有可用旧缓存时由调用方按超时/空结果处理。
  }
  return null;
}

// 同一部影片的解析每次只跑一条链（RESOLVE_VIDEO_CACHE.coalesce 去重），但并发的
// 第二个请求（典型：列表页 waitUntil 预热 + 用户马上点开详情）不会拿到第一个请求
// 注册的 onPartial / onPublicPhaseSettled 回调——回调闭包属于第一次调用，后来者
// 只能 await 最终结果。于是后来者既看不到中途快照、也收不到“两条链路都收尾”的
// 信号，只能死等到首屏上限（7.4 秒）再回占位源：这正是“点开只有一个播放源、
// 退出再进或后台解析完成后再点才变多”。这里给每个 cache key 建一份广播会话，
// 所有并发调用都订阅同一份事件，并在订阅时补发已经发生过的事件。
const RESOLVE_VIDEO_SESSIONS = new Map();

function acquireResolveVideoSession(key) {
  let session = RESOLVE_VIDEO_SESSIONS.get(key);
  if (session && session.settled) session = null;
  if (!session) {
    session = {
      key,
      subscribers: new Set(),
      latest: null,
      publicSettled: false,
      selfHostedSettled: false,
      selfHostedInfo: null,
      settled: false,
    };
    RESOLVE_VIDEO_SESSIONS.set(key, session);
  }
  return session;
}

function subscribeResolveVideoSession(session, handlers = {}) {
  if (!session) return () => {};
  const subscriber = {
    onPartial: typeof handlers.onPartial === "function" ? handlers.onPartial : null,
    onPublicPhaseSettled: typeof handlers.onPublicPhaseSettled === "function"
      ? handlers.onPublicPhaseSettled
      : null,
    onSelfHostedPhaseSettled:
      typeof handlers.onSelfHostedPhaseSettled === "function"
        ? handlers.onSelfHostedPhaseSettled
        : null,
  };
  session.subscribers.add(subscriber);
  try {
    // 补发订阅之前已经发生的事件：后来者才能正确武装首屏静默窗口，而不是
    // 因为错过回调而空等到上限。
    if (session.latest && subscriber.onPartial) {
      subscriber.onPartial(session.latest.video, {
        major: session.latest.major === true,
      });
    }
    if (session.publicSettled && subscriber.onPublicPhaseSettled) {
      subscriber.onPublicPhaseSettled({
        majorPublished: session.latest?.major === true,
      });
    }
    if (session.selfHostedSettled && subscriber.onSelfHostedPhaseSettled) {
      subscriber.onSelfHostedPhaseSettled(session.selfHostedInfo || {
        started: true,
        finished: true,
        qualityComplete: true,
      });
    }
  } catch {
    // 补发失败不影响解析。
  }
  return () => {
    session.subscribers.delete(subscriber);
  };
}

function emitResolveVideoEvent(session, name, ...args) {
  if (!session) return;
  for (const subscriber of Array.from(session.subscribers)) {
    const handler = subscriber[name];
    if (!handler) continue;
    try {
      handler(...args);
    } catch {
      // 单个订阅者异常不能影响解析或其它订阅者。
    }
  }
}

function releaseResolveVideoSession(session) {
  if (!session) return;
  session.settled = true;
  if (RESOLVE_VIDEO_SESSIONS.get(session.key) === session) {
    RESOLVE_VIDEO_SESSIONS.delete(session.key);
  }
}

// ---------- 每实例解析并发闸门 ----------
// Cloudflare 的 CPU 上限按 isolate（实例）计，不是按单个请求计。wrangler tail 实测：
// 一个自身只花了 20ms CPU 的详情请求也会被判 exceededCpu / 503，因为同一实例里还有
// 好几个冷解析请求（每个 CPU 200ms~1.3s、墙钟 3~12s）在并发跑，叠加后顶爆实例上限。
// RESOLVE_VIDEO_CACHE.coalesce 只能按 key 去重，挡不住“N 个不同番号同时冷解析”。
// 这里给真正的现场解析（resolveVideo）加一个每实例信号量：
//   1. 最多 MAX 条链同时跑，从源头上避免 CPU 叠加；
//   2. 超额的请求进“有界等待队列”，等到空位再跑——解析结果照常写缓存，客户端下次
//      重拉或后台预热都能命中，而不是让这次请求彻底落空；
//   3. 队列满或等待超时则抛错，由 resolveVideoForResponse 回退到中途快照 / 边缘缓存 /
//      占位源。宁可个别请求先显示较少线路，也不能让整个 isolate 被判 exceededCpu 而把
//      邻近请求全部打成 503 / 1102。
const RESOLVE_VIDEO_GATE_MAX = 2;
const RESOLVE_VIDEO_GATE_QUEUE_LIMIT = 16;
// 等待预算必须小于调用方的解析预算（详情 / PlaybackInfo / stream 都是 9s），
// 否则排队请求会一直占着 isolate 的空闲墙钟：CPU 没花，但实例迟迟不释放，
// 同 colo 的邻近请求照样被判 503 / 1102。8s 让“排不到的请求”在客户端 HTTP
// 超时之前就快速失败，回退到中途快照 / 缓存 / 占位源，而不是把实例吊住 15 秒。
const RESOLVE_VIDEO_GATE_WAIT_MS = 8000;
const RESOLVE_VIDEO_GATE_OVERLOAD = "resolve video gate overloaded";
const RESOLVE_VIDEO_GATE_WAIT_TIMEOUT = "resolve video gate wait timed out";

// 通用“有界并发闸门”：run(fn) 拿到一个空位才执行 fn，执行完自动释放。等待队列
// 有上限、等待有时间上限，超限一律快速失败，避免无界排队把实例挂死。
function createConcurrencyGate({
  max,
  queueLimit,
  waitMs,
  overloadMessage = RESOLVE_VIDEO_GATE_OVERLOAD,
  waitTimeoutMessage = RESOLVE_VIDEO_GATE_WAIT_TIMEOUT,
}) {
  const limit = Math.max(1, Math.floor(Number(max) || 1));
  const maxWaiters = Math.max(0, Math.floor(Number(queueLimit) || 0));
  const waitBudgetMs = Math.max(0, Number(waitMs) || 0);
  let active = 0;
  const waiters = new Set();

  const pump = () => {
    for (const waiter of Array.from(waiters)) {
      if (active >= limit) break;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      active += 1;
      waiter.granted = true;
      waiter.resolve(() => {
        active = Math.max(0, active - 1);
        pump();
      });
    }
  };

  const acquireSlot = (waitOverrideMs = waitBudgetMs) => new Promise((resolve) => {
    if (active < limit) {
      active += 1;
      resolve(() => {
        active = Math.max(0, active - 1);
        pump();
      });
      return;
    }
    const waiter = {
      granted: false,
      timer: null,
      resolve: (release) => {
        waiter.granted = true;
        resolve(release);
      },
    };
    const budget = Math.max(
      0,
      Number.isFinite(Number(waitOverrideMs))
        ? Number(waitOverrideMs)
        : waitBudgetMs,
    );
    waiter.timer = setTimeout(() => {
      if (waiter.granted) return;
      waiters.delete(waiter);
      waiter.granted = true;
      resolve(null);
    }, budget);
    waiters.add(waiter);
  });
  const acquire = async (waitOverrideMs) => {
    if (active >= limit && waiters.size >= maxWaiters) {
      throw new Error(overloadMessage);
    }
    const release = await acquireSlot(waitOverrideMs);
    if (typeof release !== "function") {
      throw new Error(waitTimeoutMessage);
    }
    return release;
  };

  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiters.size;
    },
    isOverloaded: () => active >= limit && waiters.size >= maxWaiters,
    acquire,
    async run(fn) {
      const release = await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    reset() {
      for (const waiter of Array.from(waiters)) {
        clearTimeout(waiter.timer);
        waiter.granted = true;
        waiter.resolve(null);
      }
      waiters.clear();
      active = 0;
    },
  };
}

const RESOLVE_VIDEO_GATE = createConcurrencyGate({
  max: RESOLVE_VIDEO_GATE_MAX,
  queueLimit: RESOLVE_VIDEO_GATE_QUEUE_LIMIT,
  waitMs: RESOLVE_VIDEO_GATE_WAIT_MS,
});

async function resolveVideoCached(movie, env, fetchImpl, ctx = null, options = {}) {
  const key = resolvedVideoCacheKey(movie, env);
  if (!key) {
    return RESOLVE_VIDEO_GATE.run(() => resolveVideo(movie, env, fetchImpl, options));
  }
  // 命中完整缓存时不会再跑解析链，也就不会发布任何事件：这时不建会话，
  // 否则会话表会按“每个点开过的番号”无界增长。
  // 内存缓存里如果只剩“单线路且未标记收尾”的残次品，就不能当命中：直接
  // 复用会让“点开详情页只出现一个播放源、退出再进才变多”变成长期状态
  // （内存 / 边缘缓存 30 分钟）。丢掉这层缓存值让下面的 coalesce 重新跑解析链，但保留
  // 同一 key 正在进行的解析，不影响并发去重。
  //
  // 可信的完整缓存（多线路，或解析链收尾时写过标记的单线路）则直接返回：
  // 命中后不再跑任何 HLS 校验，避免把 PlaybackInfo 的前台预算烧在“给缓存的
  // 每条线路重抓一遍清单 + 分片”上——那是 exceededCpu / 503 / 1102 的主因。
  const memoryCached = RESOLVE_VIDEO_CACHE.read(key);
  if (memoryCached !== undefined) {
    if (resolvedVideoCacheIsTrustworthy(memoryCached)) {
      return memoryCached;
    }
    RESOLVE_VIDEO_CACHE.forgetEntry(key);
  }
  const session = RESOLVE_VIDEO_CACHE.read(key) === undefined
    ? acquireResolveVideoSession(key)
    : null;
  const unsubscribe = subscribeResolveVideoSession(session, options);
  // 解析中途的公共线路快照：写进短 TTL 的 PARTIAL_RESOLVE_CACHE（见其注释），
  // 让“本次请求预算用完”和“紧接着的第二次点开”都能立刻看到真实线路。
  const onPartial = (video, meta) => {
    if (!isUsableResolvedVideo(video)) return;
    PARTIAL_RESOLVE_CACHE.write(key, video);
    // 同时写一份到边缘缓存：内存那份只活在当前 isolate，用户重进详情页
    // 往往落到别的实例，只靠内存就会又退回占位源。
    settleCacheWrite(persistPartialVideo(env, key, video), ctx);
    session.latest = { video, major: meta?.major === true };
    emitResolveVideoEvent(session, "onPartial", video, meta);
  };
  // 两个“批次收尾”信号也必须广播给所有并发订阅者，否则后来者仍然收不到
  // “不会再多了”的判断依据。
  const onPublicPhaseSettled = (info) => {
    session.publicSettled = true;
    emitResolveVideoEvent(session, "onPublicPhaseSettled", info);
  };
  const onSelfHostedPhaseSettled = (info) => {
    session.selfHostedSettled = true;
    session.selfHostedInfo = info && typeof info === "object" ? info : {
      started: true,
      finished: true,
      qualityComplete: true,
    };
    emitResolveVideoEvent(session, "onSelfHostedPhaseSettled", session.selfHostedInfo);
  };
  // 不用 fetch() 的自动写缓存：如果 GetAV 补源仍在后台且当前只有公开薄
  // 线路，结果只能服务本次请求，不能进入 30 分钟内存缓存或长期 D1。
  return RESOLVE_VIDEO_CACHE.coalesce(key, async () => {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_VIDEO, key);
    if (isUsableResolvedVideo(shared)) {
      if (resolvedVideoCacheIsTrustworthy(shared)) {
        // 可信完整缓存：直接复用，不再重抓 HLS 做校验（CPU 大头就在这里）。
        RESOLVE_VIDEO_CACHE.write(key, shared);
        return shared;
      }
      // 边缘缓存里只剩单线路残次品（没有“解析收尾”标记）：不为此花 HLS
      // 校验预算去探测，直接丢弃这层缓存，让下面的解析链重新给出完整线路。
      forgetEdgeCache(EDGE_NAMESPACE_VIDEO, key);
    }
    let persisted = await readPersistedResolvedVideo(env, key);
    if (
      persisted &&
      Date.now() - persisted.savedAt <= RESOLVE_CACHE_TTL_MS
    ) {
      if (resolvedVideoCacheIsTrustworthy(persisted.video)) {
        // 持久层里的完整结果同样直接复用：先把它回填到边缘 + 内存，
        // 后续请求连 D1 都不必再读。30 分钟新鲜度窗口由上面的
        // RESOLVE_CACHE_TTL_MS 判定，死源由播放失败时的定向失效兜底。
        await settleCacheWrite(
          edgeCacheWrite(
            EDGE_NAMESPACE_VIDEO,
            key,
            persisted.video,
            RESOLVE_CACHE_TTL_MS / 1000,
          ),
          ctx,
        );
        RESOLVE_VIDEO_CACHE.write(key, persisted.video);
        return persisted.video;
      }
      // 这层旧结果只剩单线路残次品：既不能当命中，也不能在后面解析失败时
      // 当作兜底返回，否则客户端会长期拿到同一条（可能已死的）线路。
      persisted = null;
    }

    try {
      // 现场解析走每实例闸门：并发叠加是 1102/exceededCpu 的直接来源，见
      // RESOLVE_VIDEO_GATE 的注释。闸门只包住“真正花 CPU 的这一段”，缓存读写
      // 不受影响；被挡下的请求抛错后由 resolveVideoForResponse 回退到快照/缓存。
      const video = await RESOLVE_VIDEO_GATE.run(() => resolveVideo(
        movie,
        env,
        fetchImpl,
        {
          ...options,
          onPartial,
          onPublicPhaseSettled,
          onSelfHostedPhaseSettled,
        },
      ));
      if (isUsableResolvedVideo(video)) {
        if (resolvedVideoResolutionComplete(video)) {
          // 打上“解析已收尾”标记再落缓存：下一次请求命中这份缓存时，即使只有
          // 一条线路也能判定为“上游本来就只有一条”，不必重新现场解析。
          if (!markResolvedVideoCacheComplete(video)) {
            return video;
          }
          // 只有凑齐目标线路数的结果才写长期 D1（30 天）；线路偏少的“已收尾”
          // 结果仍然进内存 + 边缘缓存（30 分钟），避免上游本来就只有两条时
          // 每次点开都重新现场解析。
          // GetAV 被限流时上游只有 4K/1080P，这类结果不进长期层：抓取恢复后
          // 必须能立刻换成含 720P/480P 的完整版本。
          const durable =
            video[RESOLVED_VIDEO_GETAV_LIMITED_FLAG] !== true &&
            resolvedVideoSourceCount(video) >= RESOLVER_SOURCE_TARGET_COUNT;
          await settleCacheWrite(
            Promise.all([
              edgeCacheWrite(
                EDGE_NAMESPACE_VIDEO,
                key,
                video,
                RESOLVE_CACHE_TTL_MS / 1000,
              ),
              durable
                ? writePersistedResolvedVideo(env, key, video)
                : Promise.resolve(),
            ]),
            ctx,
          );
          RESOLVE_VIDEO_CACHE.write(key, video);
          // 完整结果已经落地：把“解析中途快照”清掉，避免后续请求预算耗尽时
          // 又拿这批线路更少的半成品覆盖完整结果。
          forgetPartialResolvedVideo(key);
        }
        return video;
      }
      if (persisted) {
        // 解析接口返回了空结果也可能只是上游临时异常，旧的成功结果仍比
        // 直接返回空列表更有用。
        await settleCacheWrite(
          edgeCacheWrite(
            EDGE_NAMESPACE_VIDEO,
            key,
            persisted.video,
            RESOLVE_CACHE_TTL_MS / 1000,
          ),
          ctx,
        );
        RESOLVE_VIDEO_CACHE.write(key, persisted.video);
        return persisted.video;
      }
      return video;
    } catch (error) {
      if (persisted) {
        await settleCacheWrite(
          edgeCacheWrite(
            EDGE_NAMESPACE_VIDEO,
            key,
            persisted.video,
            RESOLVE_CACHE_TTL_MS / 1000,
          ),
          ctx,
        );
        RESOLVE_VIDEO_CACHE.write(key, persisted.video);
        return persisted.video;
      }
      throw error;
    }
  }).finally(() => {
    // 解析链（或缓存命中）已经结束：注销本次订阅并释放广播会话，让下一个
    // 请求重新建一份会话，而不是继续挂在已经收尾的旧会话上。
    unsubscribe();
    releaseResolveVideoSession(session);
  });
}

// 有旧成功源时立即返回，并在后台刷新；冷缓存时等待本次真实解析完成。
// 只有解析失败或返回空结果后，才回退到最多 30 天内的旧成功源。
async function resolveVideoForResponse(
  movie,
  env,
  fetchImpl,
  ctx,
  budgetMs,
  probeState = null,
) {
  const totalBudgetMs = Math.max(0, Number(budgetMs) || 0);
  const startedAt = Date.now();
  // 本次请求共用的线路校验结果：resolveVideo 的正式校验与后面的
  // “单线路中途快照”兜底校验共享，避免同一条线路被探测两次。
  const requestValidationCache = new Map();
  if (probeState && typeof probeState === "object") {
    probeState.validationCache = requestValidationCache;
  }
  const remainingBudgetMs = () => Math.max(
    0,
    totalBudgetMs - (Date.now() - startedAt),
  );
  const debugCode = movieNumber(movie) || movie.id || movie.title || "";
  dbgResolve("frs-start", debugCode, { budget: totalBudgetMs });
  // 解析中途发布的“公共线路快照”（resolveVideo 在拿到首条真实线路时就会
  // 先发一次，不等回退端合并、更不等自建补源）。详情页/PlaybackInfo 的预算
  // 通常用不到补源结束，预算耗尽时直接把它发出去：客户端至少能看到真实线路
  // 和播放按钮，而不是一条“自动线路（解析中）”的占位源。
  // 本实例的内存快照优先，其次读边缘缓存那份——用户“退出详情页再重进”
  // 很可能落在另一个 isolate 上。
  const partial = { video: null };
  // 必须早于 resolveVideoCached() 声明：并发订阅的“补发事件”是同步回调，
  // 会在下面注册订阅时立刻调用 onPublicPhaseSettled/onSelfHostedPhaseSettled，
  // 而它们要用到 partialVideo()。声明在调用点之后会踩 const 的暂时性死区。
  const partialVideo = () =>
    isUsableResolvedVideo(partial.video) ? partial.video : null;
  // 首屏等待必须用“可重复触发的静默窗口”，不能再用一次性 Promise：
  // 自建链路与公共解析器是两条并行链路，快照会分多次、由少到多到达
  // （典型：0.3s 自建 1 条 → 1.4s 公共 5 条 → 2s 自建合并 4 条）。
  // 一次性 Promise 只能在“第一份快照”时定一个延迟，之后新到的快照无法
  // 推迟返回，于是 1 条线路的半成品经常先被答复出去（用户看到“只有一个
  // 播放源”）。这里改成 debounce：
  //   1. 每收到一份“线路更多”的快照就 clearTimeout + 重新计时；
  //   2. 在“主批次”（公共解析器，meta.major）到达之前，一直等到“公共批次
  //      收尾”或 FIRST_SCREEN_MAX_WAIT_MS：公共解析器实测 1.9~4.3 秒才返回，
  //      自建补源 0.3 秒就先回 1~2 条。旧实现给这份自建快照武装
  //      FIRST_SCREEN_GRACE_MS(3000ms)，于是 3.0 秒就把 1 条线路答复出去，
  //      公共批次 3.4 秒才到、永远赶不上——这是“只显示一个播放源”的根因。
  //      主批次到达后（majorSeen）且线路数 ≥ 目标条数时改用
  //      FIRST_SCREEN_PUBLIC_STALL_MS；主批次只有 1 条时用
  //      FIRST_SCREEN_THIN_WAIT_MS 再给自建补源一点补齐时间。
  //      为什么不能只看条数：自建补源常常 0.3 秒就回 2 条，公共解析器 1.4~1.8
  //      秒才回 5 条。若“≥2 条就 400 毫秒返回”，首屏只会是那 2 条（用户
  //      “只显示两个播放源”）。
  //      为什么主批次之后还要 SETTLE 而不是立刻返回：主批次之后自建链路还会
  //      补一批互补线路（合并测试覆盖了这个场景），给 400 毫秒静默期把它们
  //      一起收进来，既不会漏线路，也不会把首屏拖到 4 秒。
  //   3. 整条解析链收尾（resolveTask）优先返回完整、已校验结果；
  //   4. 最坏由 FIRST_SCREEN_MAX_WAIT_MS 兜底；慢批次在后台继续补齐。
  let partialTimer = null;
  let partialResolve = null;
  // 最近一次“线路更多”的快照到达时间。公共批次常常是流式挤牙膏（实测
  // RCTD-740：自建 GetAV 约 3.5 秒给 4 条，公共批次 5.0~6.8 秒才把第 5~8 条
  // 挤完）。判断“公共链路是不是卡住了”必须按“距离上一份快照多久”，按
  // “距离请求开始多久”会把正常挤牙膏的公共批次误判成卡住。
  let lastSnapshotAt = startedAt;
  // 当前已发布快照的线路条数（每次 arm 更新）。
  let currentCount = 0;
  // 公共解析器两条链路是否已经彻底落定（resolveVideo 的 onPublicPhaseSettled）。
  let publicPhaseSettled = false;
  // 至少见过一份公共解析器快照。保留这个状态，后续自建链路或收尾信号
  // 重新武装窗口时不能把它覆盖回 false。
  let majorSeen = false;
  // 自建补源这一批是否已经落定（resolveVideo 的 onSelfHostedPhaseSettled）。
  let selfHostedPhaseSettled = false;
  // 自建链路已经启动，但 GetAV 的清晰度补抓还没收齐。公共批次先收尾时，
  // 不能因为线路数已经达到 2 条就走短静默期；否则 4K/1080P 先到、720P/480P
  // 后补的常见批次会被截断。
  let selfHostedQualityComplete = false;
  let selfHostedExpected = false;
  const partialSettled = new Promise((resolve) => {
    partialResolve = resolve;
  });
  const clearPartialWindow = () => {
    if (partialTimer) {
      clearTimeout(partialTimer);
      partialTimer = null;
    }
    partialResolve = null;
  };
  // 返回首屏的时机（可重复评估）：
  //   { exit: true }  → 已经可以答复，只等一个短静默期；
  //   { delay: <ms> } → 还不能答复，最多再等这么久后重新评估。
  const partialWindowDecision = (count) => {
    // 首屏不再等“所有批次绝对收尾”。客户端点击详情页时需要先看到真实线路
    // 和播放按钮；慢批次可以继续在后台解析，但不能占住 HTTP 响应。
    //
    // - 两条链路都收尾：进入短静默期后返回完整快照。
    // - 已有多条线路：只给慢链路 PUBLIC_STALL/GRACE 的有界补时。
    // - 只有 0~1 条线路：最多等 THIN_WAIT，避免首屏永久只有单源。
    // - 首屏上限仍作为最后保险，所有未完成任务由 keepAliveBounded() 继续跑。
    const enough = count >= RESOLVE_VIDEO_FIRST_SCREEN_TARGET_COUNT;
    const bothSettled = publicPhaseSettled &&
      selfHostedPhaseSettled &&
      selfHostedQualityComplete;
    const elapsed = Date.now() - startedAt;
    if (bothSettled) return { exit: true };

    const capLeftMs = RESOLVE_VIDEO_FIRST_SCREEN_MAX_WAIT_MS - elapsed;
    if (capLeftMs <= 0) return { exit: true };
    if (!enough) {
      // 已经见过公共快照但只有 1 条时，说明另一条公共解析端仍可能补齐
      // 一批线路（现场常见 0.2 秒 1 条、6.8 秒再补 5 条）。此时不能套用
      // 自建补源的 5.2 秒薄线路窗口，否则会稳定截断后到的主批次。
      // 自建链路已经收尾但只有一条、公共链路仍在解析时，自建侧已经不可能
      // 再补出线路；这时 5.2 秒薄源窗口会把仍在途的公共 fcjav 批次截断。
      // 至少等到 7 秒主批次窗口，仍由上面 7.6 秒硬上限兜底。
      const waitTargetMs = majorSeen ||
          (selfHostedPhaseSettled && !publicPhaseSettled)
        ? RESOLVE_VIDEO_FIRST_SCREEN_MAJOR_WAIT_MS
        : RESOLVE_VIDEO_FIRST_SCREEN_THIN_WAIT_MS;
      const waitLeftMs = waitTargetMs - elapsed;
      if (waitLeftMs <= 0) return { exit: true };
      return {
        delay: Math.max(
          RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS,
          Math.min(capLeftMs, waitLeftMs),
        ),
      };
    }

    const idleMs = Date.now() - lastSnapshotAt;
    if (publicPhaseSettled) {
      if (!selfHostedPhaseSettled || !selfHostedQualityComplete) {
        // 公共解析器已经收尾，但 GetAV 仍在补抓清晰度。此时线路数达标并不
        // 代表已经齐全，继续等到自建批次收尾；始终由首屏硬上限兜底。
        const waitLeftMs = RESOLVE_VIDEO_FIRST_SCREEN_MAX_WAIT_MS - elapsed;
        if (waitLeftMs <= 0) return { exit: true };
        return {
          delay: Math.max(
            RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS,
            Math.min(capLeftMs, waitLeftMs),
          ),
        };
      }
      const graceLeftMs = RESOLVE_VIDEO_FIRST_SCREEN_GRACE_MS - idleMs;
      if (graceLeftMs <= 0) return { exit: true };
      return {
        delay: Math.max(
          RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS,
          Math.min(capLeftMs, graceLeftMs),
        ),
      };
    }

    // 还没见过主批次时，自建源的快照再多也不能证明公共线路已经到齐。
    // 给公共主批次一个从请求开始计算的固定窗口，覆盖正常 3.5~6.8 秒的
    // 冷启动；真正挂死时到点仍会释放已有自建线路。
    const waitLeftMs = majorSeen
      ? RESOLVE_VIDEO_FIRST_SCREEN_PUBLIC_STALL_MS - idleMs
      : RESOLVE_VIDEO_FIRST_SCREEN_MAJOR_WAIT_MS - elapsed;
    if (waitLeftMs <= 0) return { exit: true };
    return {
      delay: Math.max(
        RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS,
        Math.min(capLeftMs, waitLeftMs),
      ),
    };
  };
  const finishPartialWindow = () => {
    const resolve = partialResolve;
    partialResolve = null;
    if (!resolve) return;
    try {
      resolve({ kind: "partial" });
    } catch {
      // 唤醒失败不影响解析。
    }
  };
  const armPartialTimer = () => {
    // 已经结束（或已被其它分支收尾）就不再重新计时。
    if (!partialResolve) return;
    if (partialTimer) {
      clearTimeout(partialTimer);
      partialTimer = null;
    }
    const decision = partialWindowDecision(currentCount);
    const onFire = () => {
      partialTimer = null;
      // 条件可能刚好成立，也可能又来了新线路需要重新计时：重新评估一次。
      armPartialTimer();
    };
    if (decision.exit) {
      // 已经可以答复：再等一个静默期，把最后几毫秒内到达的快照一起收进来。
      const settleLeftMs = RESOLVE_VIDEO_FIRST_SCREEN_SETTLE_MS -
        (Date.now() - lastSnapshotAt);
      if (settleLeftMs <= 0) {
        finishPartialWindow();
        return;
      }
      partialTimer = setTimeout(onFire, settleLeftMs);
      return;
    }
    partialTimer = setTimeout(onFire, decision.delay);
  };
  const armPartialWindow = (count, major) => {
    if (!partialResolve) return;
    if (major === true) majorSeen = true;
    if (
      partial.video &&
      getavRawQualityCount(partial.video) >= GETAV_REQUIRED_RAW_QUALITIES.length
    ) {
      // 增量快照本身就证明四档已经到齐；无需等待可能已超时的批次状态回调。
      selfHostedQualityComplete = true;
    }
    currentCount = count;
    lastSnapshotAt = Date.now();
    dbgResolve("partial-window", debugCode, {
      n: count,
      major: major === true,
      elapsed: Date.now() - startedAt,
      publicSettled: publicPhaseSettled,
      selfHostedSettled: selfHostedPhaseSettled,
    });
    armPartialTimer();
  };
  const resolveTask = resolveVideoCached(movie, env, fetchImpl, ctx, {
    validationCache: requestValidationCache,
    onPartial: (video, meta) => {
      partial.video = video;
      armPartialWindow(resolvedVideoSourceCount(video), meta?.major === true);
    },
    onPublicPhaseSettled: () => {
      publicPhaseSettled = true;
      // 公共批次收尾后重新计时：若自建补源也收尾了，窗口会切成短静默期。
      if (partialResolve && partialVideo()) {
        armPartialWindow(resolvedVideoSourceCount(partial.video), false);
      }
    },
    onSelfHostedPhaseSettled: (info) => {
      selfHostedExpected = info?.started !== false;
      selfHostedPhaseSettled = !selfHostedExpected || info?.finished === true;
      selfHostedQualityComplete = !selfHostedExpected ||
        info?.qualityComplete === true;
      // 自建补源的合并完成时再重新计时：此时两条链路都落定才会改用短窗口。
      if (partialResolve && partialVideo()) {
        armPartialWindow(resolvedVideoSourceCount(partial.video), false);
      }
    },
  });
  const latePartialVideo = async () =>
    partialVideo() || (await peekPartialResolvedVideo(movie, env));
  const firstPeekBudgetMs = Math.min(
    RESOLVE_VIDEO_STALE_PEEK_MS,
    remainingBudgetMs(),
  );
  const stale = firstPeekBudgetMs > 0
    ? await withTimeout(
      // 首屏只看缓存、不做 HLS 校验：校验会同步抓 5~8 份清单 + 分片，
      // 正是把 isolate 顶爆的 CPU 大头。可信缓存直接复用，死源交给
      // 播放失败时的定向失效与 30 分钟 TTL。
      peekCachedResolvedVideo(movie, env, fetchImpl, ctx, { validate: false }),
      firstPeekBudgetMs,
    ).catch(() => null)
    : null;
  if (isUsableResolvedVideo(stale)) {
    // 已有一个可用结果时先响应，真实解析继续刷新缓存。
    //
    // 但“只有一条线路”的缓存结果不能直接响应：它几乎总是上次解析中途发布
    // 的半成品（或校验抖动把多线路降级后的残次品），据此提前返回会让客户端
    // 一直只看到一个播放源，要退出详情页再进才变多。只有多线路、或解析链
    // 收尾时明确写下的单条结果，才值得直接复用；否则继续跑解析链，让真实
    // 结果覆盖缓存（解析链若也拿不到更多线路，末尾仍会兜底返回这份缓存）。
    if (resolvedVideoCacheIsTrustworthy(stale)) {
      dbgResolve("frs-exit", debugCode, { via: "stale", n: resolvedVideoSourceCount(stale) });
      keepAliveBounded(resolveTask, ctx);
      return {
        video: stale,
        resolutionFinished: true,
        stale: false,
        error: null,
      };
    }
    dbgResolve("frs-stale-thin", debugCode, { n: resolvedVideoSourceCount(stale) });
  }
  if (remainingBudgetMs() <= 0) {
    keepAliveBounded(resolveTask, ctx);
    return {
      video: await latePartialVideo(),
      resolutionFinished: false,
      stale: false,
      error: null,
    };
  }

  try {
    // 首屏能不能出现真实线路，取决于这里等的是“整条解析链”还是“第一条可用
    // 线路”。整条链要等公共解析器合并（5~7 秒）+ 自建补源（3.5 秒）+ 校验，
    // 实测 7 秒以上，必然超过详情页 6.5 秒预算，客户端只能看到占位线路。
    //
    // 但只等“第一条线路”又会踩另一个坑：自建链路的第一批常常只有 1 条，比
    // 完整的自建合并（通常 4~5 条，0.5~1.3 秒）早几百毫秒到达；实测正是
    // 这 400 毫秒的宽限让详情页停在“只有一个播放源”。所以：
    //   1. 两条链路都收尾后才在一个短静默期返回完整结果；
    //   2. 任意一条链路尚未收尾时，每来一份“线路更多”的快照都重新计时
    //      （见 armPartialWindow），并继续等另一条链路；
    //   3. 最坏也在 FIRST_SCREEN_MAX_WAIT_MS 内给客户端答复。
    // 其余线路由客户端 20 秒后重拉详情时补齐（发布按线路条数单调递增，不倒退）。
    let early;
    try {
      early = await withTimeout(
        Promise.race([
          resolveTask.then(
            (video) => ({ kind: "full", video }),
            (error) => ({ kind: "error", error }),
          ),
          partialSettled,
        ]),
        Math.min(remainingBudgetMs(), RESOLVE_VIDEO_FIRST_SCREEN_MAX_WAIT_MS),
      );
    } finally {
      const keepWaitingForIncompleteFull =
        early?.kind === "full" &&
        isUsableResolvedVideo(early.video) &&
        !resolvedVideoResolutionComplete(early.video);
      // 临时完整快照之后还可能有 GetAV 增量批次。保留 partialResolve，
      // 让下面的补等逻辑能继续被后续快照唤醒；其余路径仍立即清理定时器。
      if (!keepWaitingForIncompleteFull) clearPartialWindow();
    }
    if (early.kind === "full" && isUsableResolvedVideo(early.video)) {
      if (
        !resolvedVideoResolutionComplete(early.video) &&
        partialResolve
      ) {
        // resolveVideo 在自建补源仍于后台补抓 GetAV 时，会先用当前快照
        // 收尾 resolveTask。这个结果不是首屏最终结果；若在这里直接返回，
        // 4K/1080P 先到、720P/480P 后补的批次仍会在 ~100ms 被截断。
        // 把它并入最近快照，再继续走可重复触发的首屏静默窗口。
        if (
          resolvedVideoSourceCount(early.video) >
            resolvedVideoSourceCount(partialVideo())
        ) {
          partial.video = early.video;
        }
        armPartialWindow(
          resolvedVideoSourceCount(partialVideo() || early.video),
          false,
        );
        const followUpBudgetMs = Math.min(
          remainingBudgetMs(),
          Math.max(
            0,
            RESOLVE_VIDEO_FIRST_SCREEN_MAX_WAIT_MS -
              (Date.now() - startedAt),
          ),
        );
        early = await withTimeout(partialSettled, followUpBudgetMs).catch(
          () => ({ kind: "partial" }),
        );
        dbgResolve("frs-wait-incomplete-full", debugCode, {
          n: resolvedVideoSourceCount(partialVideo() || early.video),
          next: early.kind,
        });
      } else {
        dbgResolve("frs-exit", debugCode, {
          via: "full",
          n: resolvedVideoSourceCount(early.video),
        });
        return {
          video: early.video,
          resolutionFinished: true,
          stale: false,
          error: null,
        };
      }
    }
    if (early.kind === "error") {
      throw early.error || new Error("playback resolution failed");
    }
    if (early.kind === "partial") {
      const snapshot = await latePartialVideo();
      if (snapshot) {
        dbgResolve("frs-exit", debugCode, {
          via: "partial",
          n: resolvedVideoSourceCount(snapshot),
          ms: Date.now() - startedAt,
        });
        // 解析链还在后台跑：让它继续把剩余线路补全并写进缓存。
        keepAliveBounded(resolveTask, ctx);
        return {
          video: snapshot,
          resolutionFinished: false,
          stale: false,
          error: null,
        };
      }
    }
    if (isUsableResolvedVideo(early.video)) {
      dbgResolve("frs-exit", debugCode, { via: "early-video", n: resolvedVideoSourceCount(early.video) });
      return {
        video: early.video,
        resolutionFinished: true,
        stale: false,
        error: null,
      };
    }
  } catch (error) {
    dbgResolve("frs-timeout", debugCode, {
      ms: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      hasPartial: Boolean(partialVideo()),
    });
    // 响应预算用完不代表解析失败:后台继续跑完并写入缓存,
    // 下一次请求(客户端重试/刷新)就能直接命中结果。
    keepAliveBounded(resolveTask, ctx);
    // 已经解析出的公共线路优先于“占位源”：这就是“点开资源一直显示
    // 自动线路（解析中）”的直接修复点。
    const partialNow = await latePartialVideo();
    if (partialNow) {
      return {
        video: partialNow,
        resolutionFinished: false,
        stale: false,
        error: null,
      };
    }
    const fallbackBudgetMs = Math.min(
      RESOLVE_VIDEO_STALE_PEEK_MS,
      remainingBudgetMs(),
    );
    const fallback = fallbackBudgetMs > 0
      ? await withTimeout(
        peekCachedResolvedVideo(movie, env, fetchImpl, ctx, { validate: false }),
        fallbackBudgetMs,
      ).catch(() => null)
      : null;
    if (isUsableResolvedVideo(fallback)) {
      return {
        video: fallback,
        resolutionFinished: false,
        stale: true,
        error: null,
      };
    }
    return {
      video: null,
      resolutionFinished: true,
      stale: false,
      error,
    };
  }

  const fallbackBudgetMs = Math.min(
    RESOLVE_VIDEO_STALE_PEEK_MS,
    remainingBudgetMs(),
  );
  const fallback = fallbackBudgetMs > 0
    ? await withTimeout(
      peekCachedResolvedVideo(movie, env, fetchImpl, ctx, { validate: false }),
      fallbackBudgetMs,
    ).catch(() => null)
    : null;
  if (isUsableResolvedVideo(fallback)) {
    return {
      video: fallback,
      resolutionFinished: false,
      stale: true,
      error: null,
    };
  }
  return {
    video: null,
    resolutionFinished: true,
    stale: false,
    error: null,
  };
}

async function resolveSubtitlesCached(movie, env, fetchImpl) {
  const code = movieResolveCode(movie);
  if (!code) {
    return resolveSubtitles(movie, env, fetchImpl);
  }
  // Include the deployment build in the cache key so a subtitle-quality fix
  // takes effect immediately instead of serving the previous cached tracks.
  const key = `${SERVER_BUILD_ID}|${upstreamOrigin(env)}|${code}`;
  return RESOLVE_SUBTITLE_CACHE.fetch(key, async () => {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_SUBTITLE, key);
    if (shared !== undefined) {
      return shared;
    }
    const subtitles = await resolveSubtitles(movie, env, fetchImpl);
    // 空结果同样缓存:能确定“这部片没有字幕”,下次不用再等一次冷启动回源。
    if (Array.isArray(subtitles)) {
      await edgeCacheWrite(EDGE_NAMESPACE_SUBTITLE, key, subtitles, RESOLVE_CACHE_TTL_MS / 1000);
    }
    return subtitles;
  });
}
// 丢掉一部影片的“播放源解析”缓存（内存 + 边缘 + 持久层），下次点开会重新解析。
async function forgetResolveVideoCache(movie, env) {
  const key = resolvedVideoCacheKey(movie, env);
  if (!key) {
    return;
  }
  RESOLVE_VIDEO_CACHE.forget(key);
  forgetEdgeCache(EDGE_NAMESPACE_VIDEO, key);
  forgetPartialResolvedVideo(key);
  await forgetPersistedResolvedVideo(env, key);
}

// ---------- 字幕加速 ----------
// 1) 字幕流令牌:mediaSource 生成字幕流时把真实字幕地址登记下来,DeliveryUrl 上带一个 sid。
//    客户端取字幕时凭 sid 直接命中,不用再回源解析一遍字幕列表(字幕列表冷启动约 1.5s)。
// 2) 字幕文件优先直连字幕 CDN(实测 150-400ms),直连失败才回退上游代下接口(冷启动约 2.5s)。
// 3) 取回的字幕字节按地址缓存,二次起播 / 拖动进度条直接命中,不再等第二次回源。
const SUBTITLE_STREAM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SUBTITLE_STREAM_TOKENS = 4000;
const MAX_SUBTITLE_BODY_CACHE_ENTRIES = 200;
const SUBTITLE_FETCH_TIMEOUT_MS = 8000;

function createTtlMap(ttlMs, maxEntries) {
  const entries = new Map();
  const read = (key) => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.value;
  };
  // ttlOverrideMs：个别结果需要比全局 TTL 更短的存活时间（例如“没翻到底”的
  // 列表：只用来吸收同一瞬间的并发请求，不能像完整结果那样长时间复用）。
  const write = (key, value, ttlOverrideMs = 0) => {
    const lifetime = Number.isFinite(ttlOverrideMs) && ttlOverrideMs > 0
      ? ttlOverrideMs
      : ttlMs;
    entries.set(key, { value, expires: Date.now() + lifetime });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
  };
  return {
    read,
    write,
    forget: (key) => entries.delete(key),
    clear: () => entries.clear(),
  };
}

const SUBTITLE_STREAM_TOKENS = createTtlMap(SUBTITLE_STREAM_TTL_MS, MAX_SUBTITLE_STREAM_TOKENS);
const SUBTITLE_BODY_CACHE = createTtlMap(SUBTITLE_STREAM_TTL_MS, MAX_SUBTITLE_BODY_CACHE_ENTRIES);

function subtitleStreamCodec(subtitle) {
  return subtitle?.codec || subtitleCodec(subtitle);
}

// 登记一条件字幕并返回 sid:内容为 { itemId, url, codec, title }
function subtitleStreamToken(itemId, subtitle, index) {
  const token = md5(`${itemId}|${index}|${subtitle.url}|${subtitle.codec}`);
  SUBTITLE_STREAM_TOKENS.write(token, {
    itemId: String(itemId),
    url: subtitle.url,
    codec: subtitle.codec,
    title: subtitle.title,
  });
  return token;
}

// 凭 sid 取回登记过的字幕;令牌过期或换实例时返回 null,调用方按序号重新解析。
function subtitleFromToken(sid, itemId) {
  const entry = SUBTITLE_STREAM_TOKENS.read(String(sid || ""));
  if (!entry) return null;
  if (itemId && String(entry.itemId) !== String(itemId)) return null;
  return entry;
}

// 先直连字幕 CDN,失败再回退上游代下接口。
async function fetchSubtitleBody(subtitle, env, fetchImpl) {
  const direct = await fetchSubtitleBytes(subtitle.url, fetchImpl);
  if (direct) return direct;
  const target = new URL("/api/subtitle/file", upstreamOrigin(env));
  target.searchParams.set("url", subtitle.url);
  return fetchSubtitleBytes(target.toString(), fetchImpl);
}

// 判断一段文本是否像字幕(SRT / VTT / ASS),避免把上游的 JSON 错误体当成字幕。
function looksLikeSubtitleText(text) {
  const head = String(text || "").slice(0, 4096);
  return head.includes("-->") || /^\uFEFF?WEBVTT/i.test(head) ||
    head.includes("[Script Info]") || head.includes("[Events]");
}

async function fetchSubtitleBytes(url, fetchImpl) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), SUBTITLE_FETCH_TIMEOUT_MS);
  });
  const task = (async () => {
    try {
      const response = await fetchImpl(url, {
        headers: {
          accept: "text/vtt,application/x-subrip,text/plain,*/*;q=0.8",
          referer: "https://www.javdb.com/",
          "user-agent": "Mozilla/5.0",
        },
        redirect: "follow",
      });
      if (!response || !response.ok || response.status === 204) {
        return null;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length) {
        return null;
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      if (!looksLikeSubtitleText(text)) {
        return null;
      }
      return { bytes, contentType: response.headers.get("content-type") || "" };
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 字幕字节的内存缓存:字幕文件很小,缓存后同一条字幕不再回源。
async function cachedSubtitleBody(subtitle, env, fetchImpl) {
  const key = md5(`${upstreamOrigin(env)}|${subtitle.url}|${subtitleStreamCodec(subtitle)}`);
  const cached = SUBTITLE_BODY_CACHE.read(key);
  if (cached) return cached;
  const result = await fetchSubtitleBody(subtitle, env, fetchImpl);
  if (result && result.bytes) {
    SUBTITLE_BODY_CACHE.write(key, result);
  }
  return result;
}

// Emby 客户端（尤其 Android 端）在 MediaSource 缺少 Size/Bitrate 时会显示
// “SD · 0.00 MB”，并在正式取流前做一次体积/能力探测，探测失败就直接弹
// “Playback failed: Could not fetch …”。上游并不返回真实体积，这里按清晰度
// 估一个码率，再乘时长得到体积；只要能给出一个合理的非零值即可。
function estimatedMediaBitrate(isHls, height) {
  const h = Math.max(0, Number(height) || 0);
  if (h >= 2160) return 24_000_000;
  if (h >= 1440) return 12_000_000;
  if (h >= 1080) return 6_000_000;
  if (h >= 720) return 3_500_000;
  if (h > 0) return 1_800_000;
  return isHls ? 4_000_000 : 3_000_000;
}

// 统一“提供方 + 清晰度/版本”的显示顺序。上游把提供方写在括号里
// （如 “原版 4K (GetAV)”“去码版 (服务器GG)”），在客户端列表里顺序不统一、
// 长短也不一致；这里统一改成提供方在前的形式：
//   “原版 4K (GetAV)”      → “GetAV 原版 4K”
//   “去码版 (服务器GG)”    → “服务器GG 去码版”
// 已经是提供方在前的名称（MemoJav 1080P / Javtiful 720P）原样保留。
function providerFirstSourceName(value) {
  const name = String(value || "").trim();
  if (!name) return "";
  // assignUniqueSourceNames 会给重名线路追加 “ · 1” 序号；先剥掉序号再匹配
  // 括号，否则 “原版 (服务器GG) · 1” 匹配不到，详情页和 PlaybackInfo 就会
  // 一直显示成 “原版 (服务器GG) · 1” 这种提供方在后的旧格式。
  const ordinalSuffix = /\s*·\s*(\d+)\s*$/.exec(name);
  const core = ordinalSuffix ? name.slice(0, ordinalSuffix.index).trim() : name;
  const match = core.match(/^(.*?)\s*[（(]\s*([^（()）]+?)\s*[）)]\s*$/);
  if (!match) return name;
  const descriptor = match[1].trim();
  const provider = match[2].trim();
  if (!descriptor || !provider) return name;
  const suffix = ordinalSuffix ? ` · ${ordinalSuffix[1]}` : "";
  return `${provider} ${descriptor}${suffix}`;
}

// “解析中”是过渡状态，不应作为媒体信息显示。无论名称来自实时解析、旧缓存
// 还是上游异常数据，都在 DTO 出口统一移除，保证客户端不会首屏看到该字样。
//
// 只有真正的 302 零流量线路（options.memoDirect）才重排成「MemoJav 清晰度 来源」；
// 走本服务代理的线路（服务器GG / fcjav / javto 等，以及 MemoJav 代理兜底源）
// 必须原样保留上游来源名，不能因为显示层改动而变成 MemoJav 命名。
function mediaSourceDisplayName(value, fallback, options = {}) {
  const clean = (input) => providerFirstSourceName(
    String(input || "")
      .replace(/[（(]\s*解析中\s*[）)]/g, "")
      .replace(/解析中/g, "")
      .replace(/\s{2,}/g, " ")
      .trim(),
  );
  const name = clean(value) || clean(fallback) || "线路";
  if (!options.memoDirect) return name;
  // MemoJav 前缀是“取流方式”（302/代理），后面的 GetAV / 服务器GG 才是真实来源。
  // 显示顺序统一成「MemoJav 清晰度」在前、「来源」在后：
  //   MemoJav GetAV 原版 1080P → MemoJav 1080P GetAV 原版
  // 带“代理”的条目保留在清晰度后面，避免把代理和上游来源混成一个名字。
  //
  // 注意“代理”必须先剥离再用正则匹配清晰度：否则 `. +?` 会把“代理”当成来源，
  // 生成 “MemoJav 1080P 代理” 这种顺序错误的名字。
  const memoRest = /^MemoJav\s+(.+)$/i.exec(name);
  if (!memoRest) return name;
  let rest = memoRest[1].trim();
  let proxy = "";
  if (/^代理(?:\s+|$)/i.test(rest)) {
    proxy = "代理 ";
    rest = rest.replace(/^代理\s*/i, "").trim();
  }
  // 已经是「清晰度在前」的格式（MemoJav 1080P / MemoJav 代理 4K）直接返回，
  // 避免二次处理变成 “MemoJav HLS 1080P”。
  if (/^(?:4K|2K|\d{3,4}P)(?:\s|$)/i.test(rest)) {
    return `MemoJav ${proxy}${rest}`.replace(/\s{2,}/g, " ").trim();
  }
  const memoMatch = /^(.+?)\s+((?:4K|2K|\d{3,4}P))(\s+.*)?$/i.exec(rest);
  if (memoMatch) {
    const provider = memoMatch[1].trim();
    const quality = memoMatch[2].toUpperCase();
    const tail = String(memoMatch[3] || "").trim();
    const details = tail
      ? tail.replace(/\b(?:4K|2K|\d{3,4}P)\b/gi, "").replace(/\s{2,}/g, " ").trim()
      : "";
    return `MemoJav ${proxy}${quality} ${provider}${details ? ` ${details}` : ""}`
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  // 少数 GetAV 线路的上游元数据没有高度。仍然保留“MemoJav + 清晰度字段”
  // 的固定顺序，用 HLS 表示自适应清晰度，避免退化成 “MemoJav GetAV 原版”
  // 或用户明确否掉的 “MemoJav 原画”。
  if (!rest || /^HLS(?:\s|$)/i.test(rest)) {
    return `MemoJav ${proxy}${rest}`.replace(/\s{2,}/g, " ").trim();
  }
  rest = rest.replace(/^原画(?:\s*·\s*\d+)?$/i, "").trim();
  return `MemoJav ${proxy}HLS${rest ? ` ${rest}` : ""}`
    .replace(/\s{2,}/g, " ")
    .trim();
}

function mediaSource(
  item,
  requestUrl,
  token,
  video,
  subtitles = [],
  sourceId = item.Id,
  clientUserAgent = "",
) {
  const isHls = Boolean(
    video.inlinePlaylist ||
      /mpegurl|m3u8/i.test(video.sourceType || video.sourceUrl),
  );
  // Emby 的 DirectPlay 与设备兼容判断会读取 Container 和 Path。
  // 普通视频不能伪装成 .strm，否则部分客户端会判为不兼容或只保留第一个源。
  const container = isHls ? "m3u8" : "mp4";
  const streamExtension = isHls ? "m3u8" : "mp4";
  const mediaSourceId = String(sourceId || item.Id);
  const height = Number(video.quality || 0);
  const width = height > 0 ? Math.round((height * 16) / 9 / 2) * 2 : undefined;
  const explicitBitrate = Number(video.bitrate || video.Bitrate || 0);
  const bitrate = Number.isFinite(explicitBitrate) && explicitBitrate > 0
    ? Math.round(explicitBitrate)
    : estimatedMediaBitrate(isHls, height);
  const runtimeTicks = Math.max(
    0,
    Number(video.RunTimeTicks) || Number(item?.RunTimeTicks) || 0,
  );
  const runtimeSeconds = runtimeTicks / 10_000_000;
  const explicitSize = Number(video.size || video.Size || 0);
  // 上游多数线路没有 RunTimeTicks，旧代码此时 Size 为 undefined，客户端会
  // 显示 “SD · 0.00 MB” 并在取流前做体积探测（代理网址上常失败，弹
  // “Playback failed: Could not fetch”）。无时长时按名义时长估一个非零体积，
  // 让客户端跳过探测即可。
  const sizeSeconds = runtimeSeconds > 0 ? runtimeSeconds : 3600;
  const size = Number.isFinite(explicitSize) && explicitSize > 0
    ? Math.round(explicitSize)
    : Math.max(1, Math.round((sizeSeconds * bitrate) / 8));
  const buildProxyStreamUrl = (extension) => {
    const url = new URL(
      publicRoutePath(
        requestUrl,
        `/Videos/${encodeURIComponent(item.Id)}/stream.${extension}`,
      ),
      requestUrl,
    );
    url.searchParams.set("api_key", token);
    url.searchParams.set("static", "true");
    url.searchParams.set("mediaSourceId", mediaSourceId);
    if (video.sourceUrl) {
      url.searchParams.set("source", video.sourceUrl);
      url.searchParams.set("sourceType", video.sourceType || "video/mp4");
    }
    return url;
  };
  // GetAV 的 CDN 在兼容 UA 下可以直接 302 到真实地址，媒体流量不经过
  // Worker；不兼容的 UA 继续使用 /Videos/{id}/stream 代理路径，由代理侧
  // 统一改写请求头。同一条清晰度只会生成一个 MediaSource，避免重复源。
  const buildGetavRedirectUrl = () => {
    const url = new URL(
      publicRoutePath(
        requestUrl,
        `${GETAV_REDIRECT_ROUTE}/${encodeURIComponent(item.Id)}`,
      ),
      requestUrl,
    );
    url.searchParams.set("source", video.sourceUrl);
    url.searchParams.set("sourceType", video.sourceType || "video/mp4");
    url.searchParams.set("mediaSourceId", mediaSourceId);
    url.searchParams.set("api_key", token);
    return url;
  };
  const buildDirectRedirectUrl = () => {
    const url = new URL(
      publicRoutePath(
        requestUrl,
        `${DIRECT_MEDIA_REDIRECT_ROUTE}/${encodeURIComponent(item.Id)}`,
      ),
      requestUrl,
    );
    url.searchParams.set("source", video.sourceUrl);
    url.searchParams.set("sourceType", video.sourceType || "video/mp4");
    url.searchParams.set("mediaSourceId", mediaSourceId);
    url.searchParams.set("api_key", token);
    return url;
  };
  const useDirectRedirect =
    video.directRedirect === true &&
    Boolean(video.sourceUrl) &&
    isDirectMediaSourceUrl(video.sourceUrl, video.sourceType);
  const useGetavRedirect =
    Boolean(video.sourceUrl) &&
    isGetavMediaSourceUrl(video.sourceUrl) &&
    getavClientAllowsDirectRedirect(clientUserAgent);
  const streamUrl = useDirectRedirect
    ? buildDirectRedirectUrl()
    : useGetavRedirect
      ? buildGetavRedirectUrl()
      : buildProxyStreamUrl(streamExtension);
  // "MemoJav" 代表媒体流量不经过 Worker 的 302 短链（GetAV / Javtiful 直链）。
  // 只有真正走 302 的线路才加这个前缀；走 /Videos/{id}/stream 代理的线路
  // （data: 内联 HLS、服务器GG / fcjav / javgg 等）仍显示原本的来源名，
  // 否则用户会以为这些源也是零流量短链。
  const isZeroTransferSource = useDirectRedirect || useGetavRedirect;
  const subtitleStreams = subtitles.map((subtitle, index) => {
    const streamIndex = index + 2;
    const deliveryUrl = new URL(
      publicRoutePath(
        requestUrl,
        `/Videos/${encodeURIComponent(item.Id)}/${encodeURIComponent(item.Id)}/Subtitles/${streamIndex}/Stream.${subtitle.codec}`,
      ),
      requestUrl,
    );
    deliveryUrl.searchParams.set("api_key", token);
    // 带上字幕令牌:客户端取字幕时凭它直接拿到真实地址,不用再解析一次字幕列表。
    deliveryUrl.searchParams.set("sid", subtitleStreamToken(item.Id, subtitle, index));
    return {
      Type: "Subtitle",
      Codec: subtitle.codec,
      Language: "chi",
      DisplayLanguage: "中文",
      Title: subtitle.title,
      DisplayTitle: subtitle.title,
      Index: streamIndex,
      IsDefault: index === 0,
      IsForced: false,
      IsExternal: true,
      IsExternalUrl: false,
      IsTextSubtitleStream: true,
      SupportsExternalStream: true,
      DeliveryMethod: "External",
      DeliveryUrl: `${deliveryUrl.pathname}${deliveryUrl.search}`,
    };
  });
  return {
    Id: mediaSourceId,
    MediaSourceId: mediaSourceId,
    Name: mediaSourceDisplayName(
      isZeroTransferSource
        ? `MemoJav ${
          providerFirstSourceName(
            providerPrefixedLabel(video.sourceName || video.title, video.variant),
          ) || "线路"
        }`
        : providerPrefixedLabel(video.sourceName || video.title, video.variant),
      item.Name,
      { memoDirect: isZeroTransferSource },
    ),
    Path: streamUrl.toString(),
    DirectStreamUrl: `${streamUrl.pathname}${streamUrl.search}`,
    Protocol: "Http",
    Type: "Default",
    Container: container,
    VideoType: "VideoFile",
    IsRemote: true,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: false,
    SupportsProbing: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiredHttpHeaders: {},
    RunTimeTicks: item.RunTimeTicks,
    // 非零的 Size/Bitrate 让客户端不再显示 “0.00 MB”，也跳过取流前的
    // 体积探测（该探测在代理网址上常常失败并弹 “Playback failed”）。
    Bitrate: bitrate,
    Size: size,
    DefaultAudioStreamIndex: 1,
    DefaultSubtitleStreamIndex: subtitleStreams[0]?.Index,
    MediaStreams: [
      {
        Type: "Video",
        Codec: "h264",
        CodecTag: isHls ? undefined : "avc1",
        DisplayTitle: height > 0 ? `${height}p H264 SDR` : "H264 SDR",
        IsDefault: true,
        IsForced: false,
        IsExternal: false,
        Index: 0,
        Width: width,
        Height: height || undefined,
        BitRate: bitrate,
        AspectRatio: "16:9",
        VideoRange: "SDR",
        VideoRangeType: "SDR",
        IsInterlaced: false,
        IsAVC: true,
        IsAnamorphic: false,
        TimeBase: "1/10000000",
      },
      {
        Type: "Audio",
        Codec: "aac",
        CodecTag: "mp4a",
        Language: "und",
        DisplayLanguage: "Undetermined",
        DisplayTitle: "AAC stereo",
        IsDefault: true,
        IsForced: false,
        IsExternal: false,
        Index: 1,
        Channels: 2,
        ChannelLayout: "stereo",
        SampleRate: 48000,
      },
      ...subtitleStreams,
    ],
  };
}

function playbackVariants(video) {
  const list = [];
  if (video && typeof video === "object") {
    list.push(video);
  }
  if (Array.isArray(video?.alternates)) {
    list.push(...video.alternates);
  }
  const seen = new Set();
  return list.filter((variant) => {
    if (!variant || typeof variant !== "object") return false;
    const sourceKey = String(variant.sourceUrl || variant.inlinePlaylist || "");
    const key = [sourceKey, variant.variant || "", variant.sourceType || ""].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mediaSourceIdForIndex(itemId, index) {
  const base = String(itemId || "");
  const digest = md5(`${base}|emby-media-source-v1|${Math.max(0, Number(index) || 0)}`);
  return mediaSourceIdFromDigest(digest);
}

function mediaSourceIdFromDigest(digest) {
  const variant = ((Number.parseInt(digest[16], 16) & 0x3) | 0x8).toString(16);
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `4${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join("-");
}

function mediaSourceIdsForVariants(itemId, variants) {
  const base = String(itemId || "");
  return stableMediaSourceVariantEntries(variants).map((entry) =>
    mediaSourceIdFromDigest(
      md5(`${base}|emby-media-source-v2|${entry.identityKey}`),
    )
  );
}

// MemoJav 直连源：Path/DirectStreamUrl 直接指向 /memo/<番号>。
// 播放器请求这个短链时服务端只回 302，清单和分片都直达上游，
// 不经过 /Videos/{id}/stream，也不产生 /emby-media/ 反代流量。
//
// 上游能给出多少条真实播放源，这里就生成多少条 MediaSource：
//   - mp4 资源：1080P / 720P / 360P 三条真实清晰度；
//   - hls 资源：上游只有一条 master.m3u8，另外补一条明确标注的
//     “MemoJav 代理”兜底源（走本服务反代），不伪造清晰度。
// 解析失败或超时时不再补“MemoJav 302”这种占位死源（上游返回 404 时
// 客户端点开会一直转圈），直接不产出 MemoJav 线路；详情页仍由公共解析器
// 和 GetAV 线路兜底，全部拿不到时再走“自动线路”占位。

function memoJavSubtitleStreams(item, requestUrl, token, subtitles) {
  return subtitles.map((subtitle, index) => {
    const streamIndex = index + 2;
    const deliveryUrl = new URL(
      publicRoutePath(
        requestUrl,
        `/Videos/${encodeURIComponent(item.Id)}/${encodeURIComponent(item.Id)}/Subtitles/${streamIndex}/Stream.${subtitle.codec}`,
      ),
      requestUrl,
    );
    deliveryUrl.searchParams.set("api_key", token);
    deliveryUrl.searchParams.set("sid", subtitleStreamToken(item.Id, subtitle, index));
    return {
      Type: "Subtitle",
      Codec: subtitle.codec,
      Language: "chi",
      DisplayLanguage: "中文",
      Title: subtitle.title,
      DisplayTitle: subtitle.title,
      Index: streamIndex,
      IsDefault: index === 0,
      IsForced: false,
      IsExternal: true,
      IsExternalUrl: false,
      IsTextSubtitleStream: true,
      SupportsExternalStream: true,
      DeliveryMethod: "External",
      DeliveryUrl: `${deliveryUrl.pathname}${deliveryUrl.search}`,
    };
  });
}

function memoJavMediaSources(
  item,
  requestUrl,
  token,
  video,
  subtitles = [],
  movie = null,
  info = null,
) {
  const code = movieResolveCode(movie || item.movie || item);
  const normalizedCode = String(code || "").trim().toUpperCase();
  const validCode = Boolean(normalizedCode) &&
    /^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(normalizedCode);
  // 解析失败 / 超时 / 上游 404 时不再插入占位死源：没有真实线路就不产出
  // MemoJav 条目，避免客户端点开一条永远转圈的“MemoJav 302”。
  const resolved = validCode && Array.isArray(info?.sources) ? info.sources : [];
  const subtitleStreams = memoJavSubtitleStreams(item, requestUrl, token, subtitles);
  const sources = resolved.map((entry) => {
    const memoUrl = new URL(
      publicRoutePath(requestUrl, `/memo/${encodeURIComponent(normalizedCode)}`),
      requestUrl,
    );
    memoUrl.searchParams.set("api_key", token);
    if (entry.id) memoUrl.searchParams.set("source", entry.id);
    if (entry.proxy) memoUrl.searchParams.set("proxy", "1");
    const directUrl = `${memoUrl.pathname}${memoUrl.search}`;
    const height = Number(entry.height || 0);
    const bitrate = estimatedMediaBitrate(true, height);
    const runtimeTicks = Math.max(
      0,
      Number(video?.RunTimeTicks) || Number(item?.RunTimeTicks) || 0,
    );
    const sizeSeconds = runtimeTicks > 0 ? runtimeTicks / 10_000_000 : 3600;
    const size = Math.max(1, Math.round((sizeSeconds * bitrate) / 8));
    const width = height > 0 ? Math.round((height * 16) / 9 / 2) * 2 : undefined;
    const sourceKey = String(entry.id || "line").replace(/[^a-z0-9-]/gi, "");
    const mediaSourceId = `${item.Id}-memojav-${sourceKey || "line"}`;
    const isMp4 = entry.kind === "mp4" || entry.container === "mp4";
    return {
      Id: mediaSourceId,
      MediaSourceId: mediaSourceId,
      // 302 短链（/memo/<番号>）统一成「MemoJav 清晰度」；代理兜底源
      // （?proxy=1，媒体经本服务中转）保持原样 “MemoJav 代理”，不做重排。
      Name: entry.proxy
        ? providerFirstSourceName(entry.name) || "MemoJav 代理"
        : mediaSourceDisplayName(
          providerFirstSourceName(entry.name) || "MemoJav",
          "MemoJav",
          { memoDirect: true },
        ),
      Path: memoUrl.toString(),
      DirectStreamUrl: directUrl,
      Protocol: "Http",
      Type: "Default",
      Container: entry.container || (isMp4 ? "mp4" : "m3u8"),
      VideoType: "VideoFile",
      IsRemote: true,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: false,
      SupportsProbing: false,
      RequiresOpening: false,
      RequiresClosing: false,
      RequiredHttpHeaders: {},
      RunTimeTicks: item.RunTimeTicks,
      Bitrate: bitrate,
      Size: size,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: subtitleStreams[0]?.Index,
      MediaStreams: [
        {
          Type: "Video",
          Codec: "h264",
          DisplayTitle: height > 0 ? `${height}p H264 SDR` : "H264 SDR",
          IsDefault: true,
          IsForced: false,
          IsExternal: false,
          Index: 0,
          Width: width,
          Height: height || undefined,
          BitRate: bitrate,
          AspectRatio: "16:9",
          VideoRange: "SDR",
          VideoRangeType: "SDR",
          IsInterlaced: false,
          IsAVC: true,
          IsAnamorphic: false,
          TimeBase: "1/10000000",
        },
        {
          Type: "Audio",
          Codec: "aac",
          CodecTag: "mp4a",
          Language: "und",
          DisplayLanguage: "Undetermined",
          DisplayTitle: "AAC stereo",
          IsDefault: true,
          IsForced: false,
          IsExternal: false,
          Index: 1,
          Channels: 2,
          ChannelLayout: "stereo",
          SampleRate: 48000,
        },
        ...subtitleStreams,
      ],
    };
  });
  return sources;
}

function mediaSourceVariantIndex(itemId, mediaSourceId, variants = []) {
  const base = String(itemId || "");
  const value = String(mediaSourceId || "").trim();
  if (!value || value === base) return 0;
  const prefix = base + "-";
  if (value.startsWith(prefix)) {
    const number = Number(value.slice(prefix.length));
    if (Number.isInteger(number) && number > 1) return number - 1;
  }
  const normalized = value.toLowerCase();
  const stableIds = mediaSourceIdsForVariants(base, variants);
  const stableIndex = stableIds.findIndex((id) => id === normalized);
  if (stableIndex >= 0) return stableIndex;
  // 兼容升级前已经下发、客户端本地仍保存着的索引式 ID。
  const count = Array.isArray(variants) ? variants.length : 0;
  for (let index = 0; index < count; index += 1) {
    if (mediaSourceIdForIndex(base, index) === normalized) {
      return index;
    }
  }
  return -1;
}

function selectedPlaybackVideo(video, itemId, requestUrl) {
  const variants = playbackVariants(video);
  const requestedMediaSourceId = requestUrl.searchParams.get("mediaSourceId");
  if (!requestedMediaSourceId) return video;
  if (!variants.length) return null;
  const requestedIndex = mediaSourceVariantIndex(
    itemId,
    requestedMediaSourceId,
    variants,
  );
  // 显式指定的线路不存在时不能静默回退到第一条。旧行为会在 Pages 命中
  // 单源旧缓存时把“去码版”请求变成默认 MP4，客户端表现为一直加载。
  // 返回 null 让调用方清缓存并重新解析；仍找不到时返回明确错误。
  if (requestedIndex < 0 || requestedIndex >= variants.length) return null;
  if (requestedIndex === 0) return video;
  const selected = variants[requestedIndex];
  return {
    ...selected,
    alternates: variants.filter((item, index) => index !== requestedIndex),
  };
}

// MemoJav 只是附加线路，不能阻塞已经解析成功的 GetAV / fcjav 多源首屏。
// 缓存命中时通常几毫秒返回；冷缓存只给一个很短的同步窗口，超时后交给
// ctx.waitUntil 在后台补缓存，下一次详情页 / PlaybackInfo（以及客户端 20 秒
// 刷新）就能拿到完整线路。旧值 2500ms 会把 PlaybackInfo 推过客户端 10 秒超时。
const MEMOJAV_EMBY_RESOLVE_BUDGET_MS = 200;
const MEMOJAV_EMBY_BACKGROUND_GRACE_MS = 4000;
// 公共解析器这一轮一条线路都没有时的 MemoJav 兜底预算。
// 实测新片/冷门片经常只有 MemoJav 有源（例如 MIDA-797、SONE-638：
// 上游解析器返回空，/memo/<番号> 却能给出真实 HLS）。旧逻辑在这种情况下
// 直接返回“自动线路”占位源，客户端详情页就只剩一个播放源（用户反馈
// “客户端只显示一个播放源 / MemoJav 只有一个源”）。冷缓存解析约 1~2 秒，
// 这里给一份独立预算；超时就仍旧退回占位线路，不影响首屏速度。
// 实测冷缓存一次完整 MemoJav 解析（get_video_info + 清单 + init 段探测清晰度）
// 约 1.0~2.7 秒，主要是 memojav.org 自身 1.2 秒左右的响应时间，
// 因此预算给到 4 秒：既不会拖过客户端 10 秒超时，也不会在冷缓存时丢线路。
const MEMOJAV_ONLY_FALLBACK_BUDGET_MS = 4000;

// 公共解析器这一轮只给出一条线路时，200ms 的 MemoJav 同步窗口几乎必然
// 拿不到冷缓存结果，详情页就只剩一条源（用户反馈“有些资源没有加载出多
// 视频源”）。这种情况下放宽到和“零线路兜底”同一份预算：多等一次冷解析，
// 换来 MemoJav 的 2~3 条真实线路。已经有多条线路时仍走 200ms，不拖慢首屏。
function memoResolveBudgetMs(video, requestDeadline) {
  const variantCount = playbackVariants(video).length;
  const budget = variantCount >= 2
    ? MEMOJAV_EMBY_RESOLVE_BUDGET_MS
    : MEMOJAV_ONLY_FALLBACK_BUDGET_MS;
  return Math.min(budget, remainingRequestMs(requestDeadline, budget));
}

function memoLookupCode(movie) {
  const code = movieResolveCode(movie);
  const normalizedCode = String(code || "").trim().toUpperCase();
  if (!normalizedCode || !/^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(normalizedCode)) {
    return "";
  }
  return normalizedCode;
}

/**
 * 与播放源解析同时启动 MemoJav 查询。
 * 旧写法是“等公共解析器跑完再查 MemoJav，且只给 200ms”，冷缓存时上游
 * 查询约 1~2 秒，几乎必然超时，于是详情页/PlaybackInfo 里根本看不到
 * MemoJav 线路（用户反馈“MemoJav 只有一个源/没有多源”）。现在改成并行，
 * 公共解析器跑完时 MemoJav 结果通常已经就绪，等于零额外延迟。
 */
function startMemoResolution(movie, env, fetchImpl, ctx) {
  const normalizedCode = memoLookupCode(movie);
  if (!normalizedCode) return null;
  return trackResolution(
    Promise.resolve(
      resolveMemoSourceCached(normalizedCode, env, ctx, fetchImpl),
    ).catch(() => null),
  );
}

async function resolveMemoSourcesForMovie(
  movie,
  env,
  fetchImpl,
  budgetMs,
  ctx,
  tracked = null,
) {
  if (tracked) {
    const budget = Math.max(0, Number(budgetMs) || 0);
    if (tracked.record.done) return tracked.record.value ?? null;
    const info = budget > 0 ? await settledWithin(tracked.tracked, budget) : null;
    if (info !== null && info !== undefined) return info;
    keepAliveBounded(tracked.tracked, ctx, MEMOJAV_EMBY_BACKGROUND_GRACE_MS);
    return null;
  }
  const code = movieResolveCode(movie);
  const normalizedCode = String(code || "").trim().toUpperCase();
  if (!normalizedCode || !/^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(normalizedCode)) {
    return null;
  }
  const task = Promise.resolve(
    resolveMemoSourceCached(normalizedCode, env, ctx, fetchImpl),
  ).catch(() => null);
  const budget = Math.max(0, Number(budgetMs) || 0);
  const info = budget > 0 ? await settledWithin(task, budget) : null;
  if (info !== null && info !== undefined) return info;
  // 预算耗尽不能继续 await 同一个任务，否则“短预算”仍会被冷解析拖成长等待。
  // 把它登记到响应生命周期后立即返回已有真实线路，后台完成后写共享缓存。
  keepAliveBounded(task, ctx, MEMOJAV_EMBY_BACKGROUND_GRACE_MS);
  return null;
}

async function mediaSourcesForVideo(
  item,
  requestUrl,
  token,
  video,
  subtitles = [],
  memo = {},
  clientUserAgent = "",
) {
  return mediaSourcesForMovie(
    item,
    requestUrl,
    token,
    video,
    subtitles,
    null,
    memo,
    clientUserAgent,
  );
}

async function mediaSourcesForMovie(
  item,
  requestUrl,
  token,
  video,
  subtitles = [],
  movie = null,
  memo = {},
  clientUserAgent = "",
) {
  // 首屏只解析出一条线路时，后台往往已经把更多线路写进了中途快照。
  // 这里纯读缓存（不等待、不重试）：快照线路更多就直接用快照，
  // 避免出现“第一次进详情页一条、退出再进才多条”。
  let sourceVideo = video;
  if (memo && memo.env) {
    const currentCount = playbackVariants(sourceVideo).length;
    if (currentCount < 2) {
      const snapshot = await peekPartialResolvedVideo(
        movie || item.movie || item,
        memo.env,
      ).catch(() => null);
      if (
        isUsableResolvedVideo(snapshot) &&
        resolvedVideoSourceCount(snapshot) >= 2 &&
        resolvedVideoSourceCount(snapshot) > currentCount
      ) {
        sourceVideo = snapshot;
      }
    }
  }
  const variants = playbackVariants(sourceVideo);
  const mediaSourceIds = mediaSourceIdsForVariants(item.Id, variants);
  const sources = variants.map((variant, index) =>
    mediaSource(
      item,
      requestUrl,
      token,
      {
        ...variant,
        // 单线路时上游不给 sourceName，旧代码会退回影片标题（客户端显示成
        // “fcjav JUX-990 地方在住人妻…”）。有线路标签、或 variant 属于
        // 已知提供方（fcjav）时用线路自己的名称；GetAV 这类没有标签的
        // 内部变体仍退回标题，避免客户端出现 “getav_raw_4k” 这种原始串。
        sourceName: variant.sourceName ||
          (String(variant.label || "").trim() ||
              providerNameFromVariant(variant.variant)
            ? videoVariantLabel(variant, index, variants.length)
            : ""),
      },
      subtitles,
      mediaSourceIds[index],
      clientUserAgent,
    ));
  let memoInfo = null;
  if (memo && memo.env) {
    memoInfo = await resolveMemoSourcesForMovie(
      movie || item.movie || item,
      memo.env,
      memo.fetchImpl,
      memo.budgetMs,
      memo.ctx,
      memo.resolution || null,
    );
  }
  const memoSources = memoJavMediaSources(
    item,
    requestUrl,
    token,
    sourceVideo,
    subtitles,
    movie,
    memoInfo,
  );
  for (const memoSource of memoSources) {
    sources.push(memoSource);
  }
  return sources;
}

// 播放源还在后台解析时用的“按需线路”。
// Emby 客户端在 MediaSources 为空时会把播放按钮整个藏掉（用户看到的
// “详情页没有按钮”），所以这里给一条真实可用的线路兜底：
// Path 指向本服务自己的取流接口，且不带 source 参数——真正播放时
// /Videos/{id}/stream 会现场解析真实地址再转发，不会播到假地址。
// 解析完成后客户端重新进入详情页就会拿到全部真实线路。
// 名称不再带“（解析中）”：这一屏只有在所有解析链路都没有给出线路时才出现，
// 用户看到“解析中”会以为后台还在跑并一直等。这里直接说明当前没有可用线路，
// 播放按钮仍然保留（走取流接口现场解析），播放记录和进度条也不会被清空。
const PENDING_MEDIA_SOURCE_NAME = "暂无可用线路";

function pendingMediaSources(
  item,
  requestUrl,
  token,
  subtitles = [],
  clientUserAgent = "",
) {
  return [
    mediaSource(
      item,
      requestUrl,
      token,
      { sourceName: PENDING_MEDIA_SOURCE_NAME },
      subtitles,
      item.Id,
      clientUserAgent,
    ),
  ];
}

function authenticationResponse(request, env, user, token) {
  const sessionId = crypto.randomUUID();
  return jsonResponse({
    User: user,
    SessionInfo: {
      Id: sessionId,
      UserId: USER_ID,
      UserName: user.Name,
      ServerId: serverId(env),
      Client: "Emby Compatible",
      DeviceName: "Emby Client",
      DeviceId: "bbjavdb-emby",
      ApplicationVersion: serverVersion(env),
      RemoteEndPoint: new URL(request.url).hostname,
      PlayState: {},
      AdditionalUsers: [],
    },
    AccessToken: token,
    ServerId: serverId(env),
  });
}

async function authenticate(request, env, fetchImpl) {
  let input = {};
  try {
    input = await request.clone().json();
  } catch {
    try {
      const form = await request.clone().formData();
      input = Object.fromEntries(form.entries());
    } catch {
      input = {};
    }
  }

  const url = new URL(request.url);
  const username = String(input.Username || input.username || url.searchParams.get("username") || "").trim();
  const password = String(input.Pw || input.Password || input.password || url.searchParams.get("password") || "");

  // 没填用户名：只有显式开启“访客/免登录”（EMBY_GUEST_ACCESS=true）才放行，
  // 否则必须输入账号密码登录
  if (!username) {
    if (guestAccessEnabled(env)) {
      return authenticationResponse(
        request,
        env,
        virtualUser(env),
        guestToken(env),
      );
    }
    return errorResponse(401, "请输入用户名和密码");
  }

  // 必须输入密码才能登录
  if (!password) {
    return errorResponse(401, "请输入密码");
  }

  // 默认“本地信任登录”：不向 JavDB 验证账号密码，用户名可任意填写。
  // 密码校验：
  // 1) 若配置了固定密码 EMBY_LOGIN_PASSWORD，则登录必须使用该密码；
  // 2) 未配置时记住每个用户名“首次登录”使用的密码，之后同一用户名
  //    必须用相同密码登录，否则提示“密码不正确”。
  // 客户端显示的名称就是登录时输入的用户名，播放记录按用户名独立分桶。
  if (!realJavdbLoginEnabled(env)) {
    const expectedPassword = loginPassword(env);
    if (expectedPassword) {
      if (password !== expectedPassword) {
        return errorResponse(401, "密码不正确");
      }
    } else {
      // 没有固定密码时，记住该用户名首次登录使用的密码。
      const storedPassword = await readStoredLoginPassword(env, username);
      if (storedPassword) {
        if (password !== storedPassword) {
          return errorResponse(401, "密码不正确");
        }
      } else {
        await storeStoredLoginPassword(env, username, password);
      }
    }
    const token = crypto.randomUUID();
    await storeSessionUser(env, token, username, requestDeviceId(request), { trusted: true });
    return authenticationResponse(request, env, virtualUser(env, username, true), token);
  }

  // 可选：EMBY_REAL_JAVDB_LOGIN=true 时，仍按真实 JavDB 账号验证（原逻辑）
  const form = new FormData();
  form.set("username", username);
  form.set("password", password);
  form.set("device_uuid", "emby");
  form.set("device_name", "Emby Client");
  form.set("device_model", "Emby Compatible");
  form.set("platform", "android");
  form.set("system_version", "Emby Compatible");
  form.set("app_channel", "official");
  form.set("app_version", "emby-bridge");
  form.set("app_version_number", "1.0.0");

  try {
    const data = await javdbRequest("/v1/sessions", env, fetchImpl, {
      method: "POST",
      body: form,
    });
    const token = String(data?.token || "");
    if (!token) {
      return errorResponse(401, "JavDB authentication failed");
    }

    const accountName = String(data?.user?.username || username || "").trim();
    await storeSessionUser(env, token, accountName, requestDeviceId(request));

    return authenticationResponse(request, env, virtualUser(env, accountName, true), token);
  } catch (error) {
    return errorResponse(401, error instanceof Error ? error.message : "JavDB authentication failed");
  }
}

function systemInfo(requestUrl, env) {
  return {
    LocalAddress: new URL(requestUrl).origin,
    ServerName: PRODUCT_NAME,
    Version: serverVersion(env),
    BuildId: SERVER_BUILD_ID,
    ProductName: "Emby Compatible Server",
    Id: serverId(env),
    OperatingSystem: "Cloudflare Workers",
    StartupWizardCompleted: true,
    SupportsLibraryMonitor: false,
  };
}

function rootItem(env) {
  return {
    Name: PRODUCT_NAME,
    SortName: PRODUCT_NAME,
    ServerId: serverId(env),
    Id: ROOT_ID,
    Guid: ROOT_ID,
    Type: "Folder",
    ChildCount: LIBRARIES.length,
    DisplayPreferencesId: "usersettings",
    IsFolder: true,
    LocationType: "Virtual",
    ImageTags: {},
    UserData: {
      Played: false,
      PlayCount: 0,
      IsFavorite: false,
      PlaybackPositionTicks: 0,
    },
  };
}

function libraryView(library, env) {
  return {
    Name: library.name,
    SortName: library.name,
    ServerId: serverId(env),
    ParentId: ROOT_ID,
    Id: library.id,
    Guid: library.id,
    Type: "CollectionFolder",
    CollectionType: "movies",
    ChildCount: 1000,
    DisplayPreferencesId: `usersettings-${library.id}`,
    IsFolder: true,
    LocationType: "Virtual",
    ImageTags: {},
    UserData: {
      Played: false,
      PlayCount: 0,
      IsFavorite: false,
      PlaybackPositionTicks: 0,
    },
  };
}

function virtualFolder(library) {
  return {
    Name: library.name,
    Locations: [],
    CollectionType: "movies",
    ItemId: library.id,
    Id: library.id,
    Guid: library.id,
  };
}

// 详情页预算必须远小于客户端自带的 HTTP 超时（Emby 客户端常见 8~10 秒），
// 否则冷启动解析还没结束，客户端已经弹“Connection timeout”，并把本次
// 详情请求当成失败，连带清掉播放记录、进度条和播放按钮。
// 因此详情页只等一个很短的窗口：命中内存/边缘/持久层旧源时能立刻返回完整
// 线路；冷缓存则先返回元数据（PlayAccess 仍为 Full，保留进度条与播放按钮），
// 真正的解析交给后台继续跑完并写进缓存，用户在 PlaybackInfo 阶段拿到线路。
// 冷启动时公共线路约 1~3 秒才发布，回退解析端冷启动实测 6~21 秒，旧值
// 3000/4500 常常“刚超一点点”，结果只能回一条占位源。7.4 秒对 9 秒的请求
// 截止时间（扣除元数据预算）仍有安全余量；超时也会优先返回 onPartial 已经
// 发布的公共线路快照，最坏才是占位源。
// 首屏预算与 9.2 秒的总请求截止线配合：元数据之后尽快返回已有真实线路，
// 剩余补源由后台完成。继续追求在首个请求内等完最慢公共批次，会直接撞上
// Emby 客户端自己的 HTTP 超时。
const ITEM_DETAIL_RESOLVE_BUDGET_MS = 8000;
// /Videos/{id}/stream 现场解析播放源的硬预算。客户端点播放后如果长时间收不到
// 任何字节，就会弹 “Connection timeout, try again later”。旧实现无预算地
// await 整条解析链（最坏 10 秒以上），还会在第一次失败后再清缓存重解析一次
// （耗时直接翻倍）。这里给它一个有界预算，超时就立刻回错误，同时后台把结果
// 写进缓存——客户端重试的那一次就能直接命中。
const STREAM_RESOLVE_BUDGET_MS = 8000;
// 重试一轮（清掉可能失效的直链后重新解析）时额外允许的时间上限。
const STREAM_RESOLVE_RETRY_BUDGET_MS = 6000;
// PlaybackInfo 是用户“点了播放”之后的请求，客户端对它的容忍度比详情页更高。
// 旧值 12 秒是在“等自建补源收尾”（实测 12~16 秒），结果客户端先超时弹
// “Connection timeout”，详情页又退回占位源。现在公共线路一发布（onPartial）
// 就提前返回，这里只是兜底上限，给回退端冷启动留出更多时间。
const PLAYBACK_INFO_RESOLVE_BUDGET_MS = 8000;
// PlaybackInfo 与详情页使用同一档总截止时间。9.2 秒低于客户端约 10 秒
// 的超时线，同时给冷启动元数据之后的真实线路多留 0.8 秒，避免首条线路
// 刚过旧 8.4 秒截止线就触发“后端返回占位源、客户端随后超时”的假失败。
const PLAYBACK_INFO_REQUEST_DEADLINE_MS = 9200;
// 详情页也只等一个很小的字幕窗口：播放源就绪后立刻返回会让首次打开详情
// 缺省字幕轨；冷启动字幕仍由后台任务继续完成。
const ITEM_DETAIL_SUBTITLE_WAIT_MS = 1500;
// 播放记录与播放源并行读取。正常 D1 读取远快于解析，只有存储异常时才会等到
// 这里；设置短上限可以保留进度条，同时避免拖过客户端 10 秒超时。
const ITEM_PLAYBACK_STATE_WAIT_MS = 800;
// PlaybackInfo 首次请求如果播放源已经先返回、字幕仍在解析，短暂等待，
// 避免客户端第一次点击播放拿到没有字幕轨的 MediaSource。
const PLAYBACK_INFO_SUBTITLE_WAIT_MS = 1500;

// 后台预热（prewarm）的规模与预算。
// 每次“列表 / 搜索”响应返回后都会用 ctx.waitUntil 在后台解析播放源 + 字幕，
// 但解析本身最坏要 8-16 秒（解析器合并预算 + 自建补源 + 校验）。wrangler tail
// 实测：客户端 400-600 毫秒就拿到响应，同一个 invocation 的 wallTime 却是
// 9.6s / 11.7s / 15.5s，甚至顶到 Cloudflare 的 30 秒 waitUntil 上限
// （30258 / 30366 毫秒）。这些被挂住的实例会占满整个 colo，邻近请求就直接
// 503 / 1102（Worker exceeded resource limits）。
// 因此：每次只预热 1 部（原来 3 部），并给普通预热一个 6 秒墙钟预算，
// 超时就让 waitUntil 提前结束。精确番号搜索是唯一例外：它只有一个明确目标，
// 且线上公共解析器实测可能 14 秒后才补齐线路；给单条精确目标 18 秒仍低于
// Cloudflare 的 30 秒 waitUntil 上限，并由解析闸门保证不同时叠加。
const SEARCH_PREWARM_LIMIT = 1;
const SEARCH_PREWARM_BUDGET_MS = 6000;
const EXACT_SEARCH_PREWARM_BUDGET_MS = 18000;

// 把原始影片对象挂在结果上但保持不可枚举，JSON 响应不会泄漏内部字段。
// 搜索后续可以用真实番号预热，而不是拿 Emby Item ID 去解析。
function attachPrewarmMovies(result, movies, options = {}) {
  if (!result || !Array.isArray(movies)) return result;
  const exactOnly = options.exactOnly === true;
  const exactCode = exactOnly
    ? exactSearchCode(options.exactSearchTerm)
    : "";
  if (exactOnly && !exactCode) movies = [];
  const seen = new Set();
  const candidates = [];
  for (const movie of movies) {
    if (exactOnly && !movieMatchesExactSearch(movie, exactCode)) continue;
    const code = movieResolveCode(movie);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    candidates.push(movie);
    if (candidates.length >= SEARCH_PREWARM_LIMIT) break;
  }
  Object.defineProperty(result, "prewarmMovies", {
    value: candidates,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(result, "prewarmBudgetMs", {
    value: exactOnly
      ? EXACT_SEARCH_PREWARM_BUDGET_MS
      : SEARCH_PREWARM_BUDGET_MS,
    enumerable: false,
    configurable: true,
  });
  return result;
}

function prewarmSearchResults(result, env, fetchImpl, ctx) {
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  const movies = result?.prewarmMovies;
  if (!Array.isArray(movies) || !movies.length) return;
  const budgetMs = Number(result?.prewarmBudgetMs) || SEARCH_PREWARM_BUDGET_MS;
  for (const movie of movies.slice(0, SEARCH_PREWARM_LIMIT)) {
    prewarmResolve(movie, env, fetchImpl, ctx, { budgetMs });
  }
}

// 后台预热:不阻塞当前响应,把播放源与字幕列表解析完写进缓存,
// 下次(真正点播放时)直接命中,起播和字幕出现都更快。
function prewarmResolve(movie, env, fetchImpl, ctx = null, options = {}) {
  if (!movie?.id && !movie?.number) return;
  // 预热只是“下次点播放快一点”的优化，绝不能和真实请求抢解析槽位：
  // 一旦实例里已经有请求在解析（在跑或在排队），就跳过这次预热。
  // 否则“列表 / 搜索”触发的后台预热会把闸门占满，真正点开资源的用户反而
  // 排在后面等满 8 秒预算，最后只能拿到占位源（用户看到的“解析中”）。
  if (RESOLVE_VIDEO_GATE.active > 0 || RESOLVE_VIDEO_GATE.waiting > 0) {
    return;
  }
  // 播放源与字幕并行解析,不要在后台排队等两次冷启动。
  const task = Promise.all([
    resolveVideoCached(movie, env, fetchImpl, ctx).catch(() => {}),
    resolveSubtitlesCached(movie, env, fetchImpl).catch(() => {}),
  ]);
  // Worker 响应返回后后台任务可能被直接杀掉:有 ctx.waitUntil 就登记上,
  // 让预解析真正跑完,下次点播放时字幕能直接命中缓存。
  // 这里登记的是“带预算的包装”：超过对应预算就结束
  // waitUntil，避免上游抖动时把实例挂到 Cloudflare 的 30 秒上限。
  const budgetMs = Math.max(
    1,
    Number(options.budgetMs) || SEARCH_PREWARM_BUDGET_MS,
  );
  keepAlive(withTimeout(task, budgetMs).catch(() => {}), ctx);
}

// 冷扫描本身不预热，避免“全量抓取 + 解析”叠加触发 Worker 1102。
// 唯一例外是精确番号：只预热本地确认完全同号的那一部，模糊搜索仍保持零预热。
function attachListPagePrewarm(result, movies, options = {}) {
  const exactCode = exactSearchCode(options.searchTerm);
  if (options.upstreamScanRan && !exactCode) {
    return attachPrewarmMovies(result, []);
  }
  return attachPrewarmMovies(
    result,
    movies,
    exactCode
      ? {
          exactOnly: true,
          exactSearchTerm: options.searchTerm,
        }
      : {},
  );
}

// 把后台任务登记到响应生命周期上:Worker 返回响应后可能被立刻回收,
// 只有 ctx.waitUntil 才能真正跑完并写进缓存。
function keepAlive(task, ctx) {
  try {
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    }
  } catch {
    // 忽略:登记失败不影响本次响应。
  }
}

// 后台续跑的解析链必须带墙钟预算再登记：无界登记时，上游卡住的解析链会把实例
// 一直挂到 Cloudflare 的 waitUntil 上限（30 秒），同 colo 的邻近请求就被判
// exceededCpu / waitUntil 超时，客户端看到的就是 503 / 1102。
// 预算内没跑完就让 waitUntil 提前结束——解析链本身照常继续，能写多少缓存写多少，
// 下一次请求（客户端 20 秒后重拉）还能命中中途快照或解析器 JSON 缓存。
// 12 秒会让单个 isolate 在“客户端早就拿到响应”之后还继续挂 12 秒，同一 colo
// 上几个这样的实例叠在一起就顶满资源，邻近请求直接 503 / 1102。解析链最慢的
// 一步（上游 JSON 读取）上限 15 秒、实测 8.7 秒吐完，加上自建补源窗口后 9 秒
// 已经足够覆盖绝大多数收尾；剩下的部分靠 RESOLVER_JSON_MEMORY 与下次重拉补齐。
const BACKGROUND_RESOLVE_GRACE_MS = 9000;

function keepAliveBounded(task, ctx, budgetMs = BACKGROUND_RESOLVE_GRACE_MS) {
  keepAlive(
    withTimeout(Promise.resolve(task), budgetMs).catch(() => null),
    ctx,
  );
}

// 字幕后台解析同样必须带上墙钟预算：详情页 / PlaybackInfo 已经拿到播放源后，
// 字幕链路（上游聚合 8s + 回源）以前是无界登记的。上游一抖动，这个 waitUntil
// 就把 isolate 一直挂到 Cloudflare 的 30 秒上限，邻近请求被判 503 / 1102。
// 预算内没跑完就结束 waitUntil；字幕本身仍会由下一次请求重新解析（有缓存）。
const BACKGROUND_SUBTITLE_GRACE_MS = 8000;

// 只查缓存、不触发回源:起播解析超时时,如果字幕之前已经预解析过,
// 仍然把字幕流一起下发,避免“视频已经播了字幕还没出来”。
function subtitleCacheKey(movie, env) {
  const code = movieResolveCode(movie);
  return code ? upstreamOrigin(env) + "|" + code : "";
}

async function peekCachedSubtitles(movie, env) {
  const key = subtitleCacheKey(movie, env);
  if (!key) return [];
  const memory = RESOLVE_SUBTITLE_CACHE.read(key);
  if (Array.isArray(memory)) return memory;
  try {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_SUBTITLE, key);
    if (Array.isArray(shared)) return shared;
  } catch {
    // 边缘缓存读失败就按“暂时没有字幕”处理,不能拖慢响应。
  }
  return [];
}

function withTimeout(promise, ms) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("resolve timed out")), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function settledWithin(promise, ms) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

// 带“已完成状态”的包装:整体超时时可以取回已经解析完的那部分结果,
// 而不是把已经拿到的播放源一起丢掉。
function trackResolution(promise) {
  const record = { done: false, value: undefined };
  const tracked = promise.then(
    (value) => {
      record.done = true;
      record.value = value;
      return value;
    },
    () => {
      record.done = true;
      record.value = undefined;
      return undefined;
    },
  );
  return { tracked, record };
}

// 播放源 DTO 生成时要看客户端 UA：只有上游 GetAV CDN 接受的 UA 才给 302
// 短链，其余 UA 继续走代理，避免播放器拿到 403 的直链。
function clientUserAgent(request) {
  try {
    return String(request?.headers?.get?.("user-agent") || "");
  } catch {
    return "";
  }
}

async function itemResponse(id, request, env, fetchImpl, token, ctx = null) {
  // 演员条目：Id 为 person:<演员名> 时直接返回 Person 对象，不当作影片回源。
  const personNameFromId = personNameFromItemId(id);
  if (personNameFromId) {
    return jsonResponse(personItemDto(
      id,
      personNameFromId,
      env,
      await readPlaybackState(env, token),
    ));
  }
  const requestStartedAt = Date.now();
  const requestDeadline = requestStartedAt + ITEM_REQUEST_DEADLINE_MS;
  const timing = {};
  const markTiming = (name) => {
    timing[name] = Date.now() - requestStartedAt;
  };
  // 播放记录、元数据、字幕和播放源互不依赖：从请求一开始全部并行。旧顺序在
  // 取到元数据后先 await D1，再启动播放源解析，慢几十到几百毫秒就会把公共
  // 解析器冷启动窗口挤到截止线外，首次详情只剩一条占位源。
  const playbackStateResolution = trackResolution(
    readPlaybackState(env, token),
  );
  const metadataBudgetMs = remainingRequestMs(
    requestDeadline,
    ITEM_METADATA_BUDGET_MS,
  );
  const metadataDeadline = Date.now() + metadataBudgetMs;
  const movie = await withTimeout(
    getMovieCached(id, env, fetchImpl, token, {
      deadline: metadataDeadline,
    }),
    metadataBudgetMs,
  );
  if (!movie?.id && !movie?.number) {
    return errorResponse(404, "Movie not found");
  }

  markTiming("meta");
  const item = mapMovie(movie, request.url, env);

  // 详情页不应被“解析播放源/字幕”这类慢请求拖住：解析服务首次冷启动时
  // 会明显变慢（第二次通常命中缓存才快），旧逻辑在返回详情前一直等它，
  // 导致第一次点开影片详情时客户端长时间转圈。
  // 现在给播放源一份单独预算（超时先返回元数据，等点播放时由 /PlaybackInfo
  // 完整解析），字幕完全不参与这份预算。
  let video = null;
  let subtitles = [];
  // 播放源与字幕彻底分开：
  // 旧写法把两者塞进同一个 Promise.all 再整体超时，字幕稍慢（冷启动约 1.5s）
  // 就会连已经解析好的播放源一起丢掉，只回退成 1 条占位源，
  // 客户端详情页因此只显示一个播放源。
  // 现在播放源单独用一份预算（能拿全所有播放源）；字幕并行启动，
  // 只在播放源就绪后短暂等待，避免首次详情响应缺少字幕轨。
  const subtitleResolution = trackResolution(
    resolveSubtitlesCached(movie, env, fetchImpl).catch(() => []),
  );
  // MemoJav 查询与播放源解析并行启动（结果在下方按预算取用）。
  const memoResolution = startMemoResolution(movie, env, fetchImpl, ctx);
  const detailProbeState = {};
  const videoResolution = await resolveVideoForResponse(
    movie,
    env,
    fetchImpl,
    ctx,
    remainingRequestMs(
      requestDeadline,
      positiveEnvMilliseconds(
        env,
        "ITEM_DETAIL_RESOLVE_BUDGET_MS",
        ITEM_DETAIL_RESOLVE_BUDGET_MS,
      ),
    ),
    detailProbeState,
  );
  video = videoResolution.video;
  markTiming("video");
  const subtitleWaitMs = Math.min(
    ITEM_DETAIL_SUBTITLE_WAIT_MS,
    remainingRequestMs(requestDeadline, ITEM_DETAIL_SUBTITLE_WAIT_MS),
  );
  subtitles = subtitleResolution.record.done
    ? subtitleResolution.record.value || []
    : await settledWithin(subtitleResolution.tracked, subtitleWaitMs);
  if (!Array.isArray(subtitles)) {
    subtitles = await peekCachedSubtitles(movie, env);
  }
  markTiming("subs");
  if (!subtitleResolution.record.done) {
    // 有界登记：字幕链路最坏要等上游聚合，不能让它把实例挂到 waitUntil 上限。
    keepAliveBounded(subtitleResolution.tracked, ctx, BACKGROUND_SUBTITLE_GRACE_MS);
  }
  const playbackStateWaitMs = Math.min(
    ITEM_PLAYBACK_STATE_WAIT_MS,
    remainingRequestMs(requestDeadline, ITEM_PLAYBACK_STATE_WAIT_MS),
  );
  const playbackState = playbackStateResolution.record.done
    ? playbackStateResolution.record.value
    : await settledWithin(playbackStateResolution.tracked, playbackStateWaitMs);
  attachPlaybackUserData(
    item,
    playbackState && typeof playbackState === "object" ? playbackState : {},
  );
  markTiming("state");

  const playbackToken = token || (guestAccessEnabled(env) ? guestToken(env) : "");
  const requestUserAgent = clientUserAgent(request);

  if (!video) {
    // 不论是「解析还在后台继续」「上游临时失败」还是「解析已经跑完但这一轮
    // 确实没有拿到可用线路」，这里都绝不能返回 503 / PlayAccess=None /
    // 空 MediaSources：
    //   - PlayAccess=None + 空 MediaSources 会被 Emby 客户端判为“该条目不可
    //     用”，于是把本地已经缓存的播放记录、进度条和播放按钮一起清掉
    //     （用户反复反馈的“部署后播放记录丢失 / 详情页没有播放按钮”）。
    //   - MediaSources 为空时客户端会把播放按钮整个藏掉（“详情页有时没有
    //     按钮”）。
    // 统一改回与“解析中”完全一致的按需线路：Path 指向本服务自己的取流接口
    // 且不带 source 参数，真正播放时 /Videos/{id}/stream 会现场解析真实地址
    // 再转发；PlayAccess 保持 Full；ETag 带 20 秒时间桶（pendingSources），
    // 客户端最迟 20 秒后重进详情页就会重新拉取，上游恢复或新片源上线时能自动
    // 变成真实线路，也不会再清空本地播放记录。
    // 但公共解析器整轮为空、而 MemoJav 已经解析出真实线路时（新片很常见），
    // 直接用这些真实线路，不再返回占位源——否则客户端只剩一个播放源。
    const memoFallbackInfo = await resolveMemoSourcesForMovie(
      movie,
      env,
      fetchImpl,
      Math.min(
        MEMOJAV_ONLY_FALLBACK_BUDGET_MS,
        remainingRequestMs(requestDeadline, MEMOJAV_ONLY_FALLBACK_BUDGET_MS),
      ),
      ctx,
      memoResolution,
    );
    markTiming("memo");
    // 上面的 MemoJav 兜底（最多几秒）正好给后台解析链留出了补齐时间：
    // resolveVideoForResponse 的预算耗尽时只代表“这一次没等到”，解析链仍在
    // keepAliveBounded 里继续跑，此刻往往已经把公共批次的多条真实线路写进
    // 中途快照。这里再读一次快照（纯缓存读，不做 HLS 校验），能拿到就直接走
    // 下面的真实多线路分支——否则首屏会退回一条「自动线路」，用户要退出详情页
    // 再点一次才看到多视频源。
    // MemoJav 已经有真实线路时不做额外轮询（这一屏本来就有源），
    // 只有“什么源都没有”的冷门番号才多等一会儿，尽量凑出第二条。
    const preMemoSources = memoJavMediaSources(
      item,
      request.url,
      playbackToken,
      null,
      subtitles,
      movie,
      memoFallbackInfo,
    );
    const lateSnapshot = await awaitLateResolvedVideo(
      movie,
      env,
      preMemoSources.length ? 0 : LATE_SNAPSHOT_WAIT_MS,
    );
    // 单线路快照也要收下：它和 MemoJav 的 302 线路是互补的，丢掉会让
    // 详情页只剩一个播放源。校验失败才退回 MemoJav / 占位源。
    const thinVideo = await acceptThinResolvedVideo(
      lateSnapshot,
      fetchImpl,
      env,
      detailProbeState.validationCache,
    );
    if (thinVideo) {
      video = thinVideo;
    } else {
      const memoFallbackSources = preMemoSources;
      if (memoFallbackSources.length) {
        const memoSource = memoFallbackSources[0];
        item.MediaSources = memoFallbackSources;
        item.MediaStreams = memoSource.MediaStreams;
        item.MediaSourceCount = memoFallbackSources.length;
        item.Container = memoSource.Container;
        item.Path = memoSource.Path;
        item.HasSubtitles = subtitles.length > 0;
        refreshDetailBackdropTags(item, movie);
        return itemJsonResponse(item, request, { refreshSources: true, timing });
      }
      const sources = pendingMediaSources(
        item,
        request.url,
        playbackToken,
        subtitles,
        requestUserAgent,
      );
      item.MediaSources = sources;
      item.MediaStreams = sources[0].MediaStreams;
      item.MediaSourceCount = sources.length;
      item.Container = sources[0].Container;
      item.Path = sources[0].Path;
      item.HasSubtitles = subtitles.length > 0;
      // 艺术图同样按 20 秒时间桶换 tag，客户端重进详情页时会重新取图。
      refreshDetailBackdropTags(item, movie);
      return itemJsonResponse(item, request, { pendingSources: true, timing });
    }
  }
  const mediaSources = await mediaSourcesForMovie(
    item,
    request.url,
    playbackToken,
    video,
    subtitles,
    movie,
    {
      env,
      fetchImpl,
      ctx,
      budgetMs: memoResolveBudgetMs(video, requestDeadline),
      resolution: memoResolution,
    },
    requestUserAgent,
  );
  const source = mediaSources[0];
  item.Path = source.Path;
  item.MediaSources = mediaSources;
  item.MediaStreams = source.MediaStreams;
  item.MediaSourceCount = mediaSources.length;
  item.Container = source.Container;
  item.HasSubtitles = subtitles.length > 0;
  // 详情页每 20 秒允许客户端刷新一次：解析完成后重新进入能拿到最新线路、
  // 字幕轨和艺术图，而不是客户端本地库里那份上一次部署时的旧 DTO。
  refreshDetailBackdropTags(item, movie);
  return itemJsonResponse(item, request, { refreshSources: true, timing });
}

function itemQuery(items, startIndex = 0) {
  return {
    Items: items,
    TotalRecordCount: items.length,
    StartIndex: startIndex,
  };
}

function emptyItemQuery() {
  return itemQuery([]);
}

function displayPreferences(url) {
  return {
    Id: "usersettings",
    UserId: url.searchParams.get("UserId") || USER_ID,
    Client: url.searchParams.get("Client") || "emby",
    Configuration: {
      homesection0: "latestmedia",
      homesection1: "resume",
      homesection2: "none",
      homesection3: "none",
      homesection4: "none",
      homesection5: "none",
    },
    CustomPrefs: {},
  };
}

function noContentResponse() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}
const PLAYBACK_STATE_KEY = "playback-state-v1";

// Worker 与 Pages 是两个独立部署，却绑定同一个 D1/KV。用户要求“两边观看记录
// 不要互通”，所以每个部署在自己的配置里给一个 PLAYBACK_DEPLOY_TAG，
// 由它拼进播放记录的存储 key（进度状态、删除墓碑、播放会话都跟着走）。
// 带标记的分桶互不读写；token -> 用户名 的映射仍然共用，那只是身份信息，
// 不是观看记录本身。
function playbackDeployTag(env) {
  const raw = String((env && env.PLAYBACK_DEPLOY_TAG) || "").trim().toLowerCase();
  return /^[a-z0-9_-]{1,16}$/.test(raw) ? raw : "";
}

function playbackKeyPrefix(env) {
  const tag = playbackDeployTag(env);
  return tag ? `${PLAYBACK_STATE_KEY}:${tag}` : PLAYBACK_STATE_KEY;
}

const PLAYBACK_MAX_RESUME_ITEMS = 30;
// 进度距片尾不足 2 分钟也视为“已看完”：部分客户端在结尾前几秒/一两分钟退出时
// 不会上报 PlayedToCompletion，若仍按“没看完”处理会残留进度条并出现在“继续播放”里。
const PLAYBACK_FINISH_TAIL_TICKS = 120 * 10_000_000;
// 移除播放记录后的“抑制期”：客户端常在移除后不久又补发一次旧的进度/停止
// 上报，把刚删掉的条目又写回“继续观看”。这段时间内忽略该条目的残留上报。
// 抑制信息放在独立的“墓碑”key 里（见下），所以迟到的整份覆盖也冲不掉它。
// 抑制期要够长：客户端补发残留上报的时间点很不固定（重开 App、切后台回来…）。
// 真的重播另有出口（开始播放事件 / 进度明显往前播），不会因为抑制期长就记不上。
const PLAYBACK_DELETE_SUPPRESS_MS = 2 * 60 * 60 * 1000;
// 墓碑保留 30 天：脏写回把老记录带回来时，读取阶段也能按时间戳剪掉。
const PLAYBACK_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PLAYBACK_MAX_TOMBSTONES = 300;
// 同一实例内墓碑的短时缓存：进度上报很频繁，避免每次都多读一次 KV。
const PLAYBACK_TOMBSTONE_CACHE_MS = 5 * 1000;

// 播放记录的后备存储：
// - 优先用 KV 命名空间（PLAYBACK_KV）跨请求长期保存；
// - 即使没配置 KV，也会在内存里记一份，保证同一实例内“进度/已播”立刻生效。
const MAX_MEMORY_PLAYBACK_STATES = 500;

function playbackKv(env) {
  const kv = env && env.PLAYBACK_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" ? kv : null;
}

function playbackDb(env) {
  const db = env && env.PLAYBACK_DB;
  return db && typeof db.prepare === "function" ? db : null;
}

function playbackDbBytes(value) {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => Number.isInteger(entry) && entry >= 0 && entry <= 255)
  ) {
    return Uint8Array.from(value);
  }
  return null;
}

function parsePlaybackDbValue(value) {
  const bytes = playbackDbBytes(value);
  if (bytes) {
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  if (typeof value === "string") {
    const parsed = JSON.parse(value);
    const legacyBytes = playbackDbBytes(parsed);
    return legacyBytes ? JSON.parse(new TextDecoder().decode(legacyBytes)) : parsed;
  }
  return value;
}

async function durableDbRead(db, namespace, key) {
  const row = await db
    .prepare("SELECT value FROM playback_json WHERE namespace = ? AND key = ?")
    .bind(namespace, key)
    .first();
  if (!row || row.value === null || row.value === undefined) {
    return undefined;
  }
  try {
    return parsePlaybackDbValue(row.value);
  } catch (error) {
    throw new Error(`Invalid JSON in playback store: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function durableDbWrite(db, namespace, key, value) {
  const statement = db.prepare(
    "INSERT INTO playback_json (namespace, key, value, updated_at) " +
    "VALUES (?, ?, CAST(? AS TEXT), ?) " +
    "ON CONFLICT(namespace, key) DO UPDATE SET " +
    "value = excluded.value, updated_at = excluded.updated_at",
  );
  const payload = JSON.stringify(value);
  // D1 在并发写同一行 / 短暂限流时会抛瞬时错误（客户端表现为“退出播放就 503”
  // 或“移除记录没生效”）。这里对“写失败”做一次短重试：绝大多数抖动是毫秒级
  // 的，重试一次就能把权威写入（删除墓碑、播放进度）落盘，避免把瞬时故障
  // 直接放大成用户可见的错误。
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await statement.bind(namespace, key, payload, Date.now()).run();
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("D1 write failed");
}

// —— 零配置持久化兜底 ——
// 不少部署是把这份代码直接粘进 Cloudflare，并没有在设置里绑定 PLAYBACK_KV。
// 那种情况下播放记录只能留在某个 Worker 实例的内存里：实例一被回收，
// “移除播放记录”就等于没做——刷新后条目又被迟到的旧上报带回来。
// Workers 自带的 Cache API（caches.default）不需要任何绑定，同一机房里的实例共享，
// 所以拿它当 KV 缺席时的备用存储，删除才真的留得住。
// 存进边缘缓存的两类数据：
//   playback  —— 播放进度 / 已播 / 收藏等播放状态；
//   tombstone —— “已移除”墓碑（比状态更关键：它负责挡住迟到的脏写回）。
const EDGE_NAMESPACE_PLAYBACK = "playback";
const EDGE_NAMESPACE_TOMBSTONE = "tombstone";
// token -> 用户名 的映射。必须和播放记录一样走持久化存储：只写 KV 时，
// 一旦部署改成只绑定 D1（本项目的部署方式），映射就会丢，token 找不到用户名
// 会退回一个全新的 token 分桶，表现就是“部署新代码后播放记录/进度条全没了”。
const EDGE_NAMESPACE_SESSION = "session-user";
const EDGE_NAMESPACE_PLAYBACK_MIRROR = "playback-mirror-v1";
const EDGE_NAMESPACE_TOMBSTONE_MIRROR = "tombstone-mirror-v1";
const PLAYBACK_CACHE_TTL_S = 30 * 24 * 60 * 60;
// KV 读取本身可能缓存约 60 秒。把刚写入的结果短时镜像到同一机房的 Cache API，
// 可以保证“移除记录 -> 客户端立刻刷新”不会再次读到删除前的快照。
const PLAYBACK_MIRROR_CACHE_TTL_S = 30;
const PLAYBACK_LOCAL_WRITE_AUTHORITY_MS = 60 * 1000;

function durableMirrorNamespace(namespace) {
  return namespace === EDGE_NAMESPACE_TOMBSTONE
    ? EDGE_NAMESPACE_TOMBSTONE_MIRROR
    : EDGE_NAMESPACE_PLAYBACK_MIRROR;
}

// 统一入口：优先 KV（绑定了就跨机房长期保存），没绑定时退到边缘缓存。
async function durableJsonRead(env, namespace, key) {
  const db = playbackDb(env);
  if (db) {
    try {
      const value = await durableDbRead(db, namespace, key);
      if (value !== undefined) {
        return value;
      }
      // D1 是后来才启用的：旧部署里可能已经有 KV 数据，首次读取时迁移。
      const kv = playbackKv(env);
      if (kv) {
        const legacy = await kv.get(key, "json");
        if (legacy !== null && legacy !== undefined) {
          await durableDbWrite(db, namespace, key, legacy);
          return legacy;
        }
      }
      return null;
    } catch (error) {
      console.error(JSON.stringify({
        message: "Playback D1 read failed",
        error: error instanceof Error ? error.message : String(error),
      }));
      // 读取失败时继续走 KV / Edge Cache，避免数据库故障让播放记录完全不可用。
    }
  }
  const kv = playbackKv(env);
  if (kv) {
    // 新写入的短时镜像只在当前机房有效，但能绕开 KV 的读取缓存，
    // 避免删除或真正重播后，紧接着刷新又读到旧快照。
    const mirrored = await edgeCacheRead(durableMirrorNamespace(namespace), key);
    if (mirrored !== undefined) {
      return mirrored;
    }
    try {
      const value = await kv.get(key, "json", { cacheTtl: 30 });
      if (value !== null && value !== undefined) {
        return value;
      }
      return null;
    } catch (error) {
      console.error(JSON.stringify({
        message: "Playback store read failed",
        error: error instanceof Error ? error.message : String(error),
      }));
      // 读失败：调用方保留内存里的旧副本。
      return undefined;
    }
  }
  // 没有 KV 绑定：退到 Workers 自带的 Cache API（同样不需要任何配置）。
  const store = edgeCacheStore();
  const cacheKey = store ? edgeCacheRequest(namespace, key) : null;
  if (!store || !cacheKey) {
    // 连 Cache API 都没有（例如本机 Node 环境）：交回调用方走内存兜底。
    return undefined;
  }
  try {
    const hit = await store.match(cacheKey);
    if (!hit) {
      return null;
    }
    const value = await hit.json();
    return value === undefined ? null : value;
  } catch {
    return undefined;
  }
}

async function durableJsonWrite(env, namespace, key, value) {
  const db = playbackDb(env);
  if (db) {
    try {
      await durableDbWrite(db, namespace, key, value);
    } catch (error) {
      console.error(JSON.stringify({
        message: "Playback D1 write failed",
        namespace,
        error: error instanceof Error ? error.message : String(error),
      }));
      // D1 一旦绑定就是权威存储。这里绝不能悄悄退回 KV/Cache 后仍告诉客户端
      // 写入成功，否则删除墓碑可能落在一台边缘实例而其他实例继续读到旧进度。
      throw new Error("Playback state persistence failed");
    }
    await edgeCacheWrite(
      durableMirrorNamespace(namespace),
      key,
      value,
      PLAYBACK_MIRROR_CACHE_TTL_S,
    );
    return;
  }
  const kv = playbackKv(env);
  let kvWriteSucceeded = false;
  if (kv) {
    try {
      await kv.put(key, JSON.stringify(value));
      kvWriteSucceeded = true;
    } catch (error) {
      console.error(JSON.stringify({
        message: "Playback store write failed",
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }
  if (kvWriteSucceeded) {
    await edgeCacheWrite(
      durableMirrorNamespace(namespace),
      key,
      value,
      PLAYBACK_MIRROR_CACHE_TTL_S,
    );
    return;
  }
  // 没有 KV 或 KV 写入失败时，仍然使用原有长期边缘缓存作为持久化兜底。
  await edgeCacheWrite(namespace, key, value, PLAYBACK_CACHE_TTL_S);
}

const MEMORY_PLAYBACK_STATES = new Map();
const MEMORY_PLAYBACK_STATE_WRITES = new Map();

function rememberPlaybackState(key, state, opts = {}) {
  try {
    MEMORY_PLAYBACK_STATES.set(key, state || {});
    if (opts.localWrite === true) {
      MEMORY_PLAYBACK_STATE_WRITES.set(key, Date.now());
    } else {
      MEMORY_PLAYBACK_STATE_WRITES.delete(key);
    }
    if (MEMORY_PLAYBACK_STATES.size > MAX_MEMORY_PLAYBACK_STATES) {
      const oldestKey = MEMORY_PLAYBACK_STATES.keys().next().value;
      if (oldestKey !== undefined) {
        MEMORY_PLAYBACK_STATES.delete(oldestKey);
        MEMORY_PLAYBACK_STATE_WRITES.delete(oldestKey);
      }
    }
  } catch {
    // 内存兜底失败不能影响主流程
  }
}

function playbackTokenPart(token) {
  return md5(String(token || "").trim());
}

const SESSION_USER_KEY_PREFIX = "session-user:v1:";

function sessionUserKey(token) {
  return `${SESSION_USER_KEY_PREFIX}${playbackTokenPart(token)}`;
}

async function storeSessionUser(env, token, username, deviceId = "", extra = {}) {
  const hasStateKey = Boolean(
    extra && typeof extra.stateKey === "string" && extra.stateKey,
  );
  if (!token || (!username && !hasStateKey)) return;
  try {
    const record = { at: Date.now() };
    if (username) {
      record.username = String(username);
    }
    if (deviceId) {
      record.deviceId = String(deviceId);
    }
    if (extra && extra.trusted) {
      record.trusted = true;
    }
    if (extra && typeof extra.stateKey === "string" && extra.stateKey) {
      record.stateKey = extra.stateKey;
    }
    // 走统一持久化入口：D1 绑定存在时写 D1，只有 KV 时写 KV，都没有时退到
    // 边缘缓存。这样无论部署形态怎么变，token -> 用户名 的映射都不会丢。
    await durableJsonWrite(env, EDGE_NAMESPACE_SESSION, sessionUserKey(token), record);
  } catch (error) {
    console.error(JSON.stringify({
      message: "Session user mapping write failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function lookupSessionRecord(env, token) {
  if (!token) return null;
  try {
    const value = await durableJsonRead(env, EDGE_NAMESPACE_SESSION, sessionUserKey(token));
    return value && typeof value === "object" ? value : null;
  } catch (error) {
    return null;
  }
}

async function lookupSessionUsername(env, token) {
  const record = await lookupSessionRecord(env, token);
  return record && record.username ? String(record.username) : "";
}

// “记住首次登录密码”：同一用户名第二次登录时，密码必须与首次一致。
// 登录密码必须和播放状态走同一套持久化：只放进程内存时，请求换个实例
// 就查不到已存密码，表现成“随便什么密码都能登录”。
//   login-password —— 用户名 → 首次登录密码（首次记住，之后必须一致）
const EDGE_NAMESPACE_LOGIN_PASSWORD = "login-password";
const LOGIN_PASSWORD_KEY_PREFIX = "login-password:v1:";
const MEMORY_LOGIN_PASSWORDS = new Map();

function normalizedLoginName(username) {
  return String(username || "").trim().toLowerCase();
}

function loginPasswordRecordKey(username) {
  return `${LOGIN_PASSWORD_KEY_PREFIX}u:${md5(normalizedLoginName(username))}`;
}

async function readStoredLoginPassword(env, username) {
  const name = normalizedLoginName(username);
  if (!name) return "";
  const memoryValue = MEMORY_LOGIN_PASSWORDS.get(name);
  try {
    const record = await durableJsonRead(
      env,
      EDGE_NAMESPACE_LOGIN_PASSWORD,
      loginPasswordRecordKey(username),
    );
    if (record && typeof record.password === "string" && record.password) {
      MEMORY_LOGIN_PASSWORDS.set(name, record.password);
      return record.password;
    }
    if (record !== undefined && record !== null) {
      // 持久化存储明确回答“这个用户名没存过密码”，以它为准，
      // 不能沿用本实例内存里可能残留的旧值。
      return "";
    }
  } catch (error) {
    console.error(JSON.stringify({
      message: "Stored login password read failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  // record === undefined：当前部署没有任何持久化存储（例如本机 Node 环境），
  // 退回进程内存兜底。
  return typeof memoryValue === "string" ? memoryValue : "";
}

async function storeStoredLoginPassword(env, username, password) {
  const name = normalizedLoginName(username);
  const pw = String(password || "");
  if (!name || !pw) return;
  try {
    MEMORY_LOGIN_PASSWORDS.set(name, pw);
  } catch {
    // 内存兜底失败不影响主流程
  }
  // 关键：不能只写进程内存。请求可能落到别的实例（或实例刚重启），只有
  // 持久化存储才能保证“同一用户名第二次登录密码必须一致”。
  try {
    await durableJsonWrite(
      env,
      EDGE_NAMESPACE_LOGIN_PASSWORD,
      loginPasswordRecordKey(username),
      { password: pw, updatedAt: Date.now() },
    );
  } catch (error) {
    console.error(JSON.stringify({
      message: "Stored login password write failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

// token -> 存储 key 的解析结果缓存：同一条请求链里会反复解析（读状态、写状态、
// 立墓碑），命中缓存可以少几次 KV 读取。用户名还没落到 KV 时不缓存，避免把
// 播放记录归错账号。
const MEMORY_PLAYBACK_KEYS = new Map();
const PLAYBACK_KEY_CACHE_MS = 5 * 60 * 1000;

// 旧部署只绑定了 KV 时，token -> 用户名 的映射会随 KV 缺失而丢失，
// 老 token 只能落到一个全新的、空的 token 分桶，表现为“记录/进度条全消失”。
// 这里做一次一次性恢复：D1 里如果只存在唯一一个“用户名分桶”，就把该分桶
// 认作当前账号并写回映射。多用户部署不会满足“唯一”条件，会安全地保持原行为。
async function soleUsernamePlaybackKey(env) {
  const db = playbackDb(env);
  if (!db) return "";
  try {
    const rows = await db
      .prepare(
        "SELECT key FROM playback_json WHERE namespace = ? AND key LIKE ? LIMIT 2",
      )
      .bind(EDGE_NAMESPACE_PLAYBACK, `${playbackKeyPrefix(env)}:u:%`)
      .all();
    const list = Array.isArray(rows?.results) ? rows.results : [];
    if (list.length === 1 && list[0] && typeof list[0].key === "string") {
      return list[0].key;
    }
  } catch (error) {
    console.error(JSON.stringify({
      message: "Playback username bucket lookup failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  return "";
}

// —— 旧 token 分桶 → 用户名分桶 一次性迁移 ——
// 历史版本把进度存在 token 分桶里。token -> 用户名 的映射一旦丢失（例如从 KV
// 切换到 D1、或换了部署方式），新代码会去读一个空的“用户名分桶”，表现就是
// “部署新代码后播放记录、进度条全消失”。这里在用户名分桶为空时，把同一用户
// 的历史 token 分桶（连同删除墓碑）合并进用户名分桶，之后只写用户名分桶。
//
// 安全前提：只有能确定这些旧分桶属于当前用户时才合并——
//   1. 当前 token 自己的分桶（映射关系是确定的）；
//   2. session-user 表里登记为同一用户名的 token 分桶；
//   3. 整个部署只出现过“唯一一个用户名”时，才把没有登记归属的孤儿 token
//      分桶视为该用户的历史数据（单用户部署的恢复路径）。多用户名部署不会
//      满足这个条件，会安全地放弃合并，绝不抢占别人的记录。
const MEMORY_PLAYBACK_MIGRATION_GUARDS = new Set();
const PLAYBACK_MIGRATION_MARKER_PREFIX = "migrate-v1:";
const PLAYBACK_MIGRATION_MAX_SESSION_ROWS = 500;
const PLAYBACK_MIGRATION_MAX_BUCKET_ROWS = 500;
const TOKEN_BUCKET_SUFFIX_RE = /^:[0-9a-f]{32}$/i;

function playbackMigrationMarkerKey(username) {
  return `${SESSION_USER_KEY_PREFIX}${PLAYBACK_MIGRATION_MARKER_PREFIX}${
    md5(normalizedLoginName(username))
  }`;
}

function sessionTokenHash(key) {
  const suffix = String(key || "").slice(SESSION_USER_KEY_PREFIX.length);
  return /^[0-9a-f]{32}$/i.test(suffix) ? suffix.toLowerCase() : "";
}

// 扫描 token -> 用户名 映射表，解析出每个 token 对应的用户名。
async function scanSessionUserRecords(env) {
  const db = playbackDb(env);
  if (!db) return [];
  const rows = await db
    .prepare(
      "SELECT key, value FROM playback_json WHERE namespace = ? AND key LIKE ? LIMIT ?",
    )
    .bind(EDGE_NAMESPACE_SESSION, `${SESSION_USER_KEY_PREFIX}%`, PLAYBACK_MIGRATION_MAX_SESSION_ROWS)
    .all();
  const list = Array.isArray(rows?.results) ? rows.results : [];
  const records = [];
  for (const row of list) {
    const hash = sessionTokenHash(row && row.key);
    if (!hash) continue;
    let value;
    try {
      value = parsePlaybackDbValue(row.value);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object") continue;
    records.push({
      hash,
      username: String(value.username || ""),
      stateKey: String(value.stateKey || ""),
    });
  }
  return records;
}

// 读出所有“播放状态”分桶（含旧的 token 分桶和用户名分桶），用于合并。
async function scanPlaybackBuckets(env) {
  const db = playbackDb(env);
  if (!db) return new Map();
  const rows = await db
    .prepare(
      "SELECT key, value FROM playback_json WHERE namespace = ? AND key LIKE ? LIMIT ?",
    )
    .bind(
      EDGE_NAMESPACE_PLAYBACK,
      `${playbackKeyPrefix(env)}%`,
      PLAYBACK_MIGRATION_MAX_BUCKET_ROWS,
    )
    .all();
  const list = Array.isArray(rows?.results) ? rows.results : [];
  const buckets = new Map();
  for (const row of list) {
    const key = row && typeof row.key === "string" ? row.key : "";
    if (!key) continue;
    let value;
    try {
      value = parsePlaybackDbValue(row.value);
    } catch {
      continue;
    }
    buckets.set(key, value && typeof value === "object" && !Array.isArray(value) ? value : {});
  }
  return buckets;
}

// 一次读出所有墓碑分桶：迁移时逐个 readTombstones 会多打几倍的 D1 查询，
// 冷启动那一次请求本来就很敏感，这里合并成单条查询。
async function scanTombstoneStores(env) {
  const db = playbackDb(env);
  if (!db) return new Map();
  const rows = await db
    .prepare(
      "SELECT key, value FROM playback_json WHERE namespace = ? AND key LIKE ? LIMIT ?",
    )
    .bind(EDGE_NAMESPACE_TOMBSTONE, `%${PLAYBACK_TOMBSTONE_SUFFIX}`, PLAYBACK_MIGRATION_MAX_BUCKET_ROWS)
    .all();
  const list = Array.isArray(rows?.results) ? rows.results : [];
  const stores = new Map();
  for (const row of list) {
    const key = row && typeof row.key === "string" ? row.key : "";
    if (!key.endsWith(PLAYBACK_TOMBSTONE_SUFFIX)) continue;
    let value;
    try {
      value = parsePlaybackDbValue(row.value);
    } catch {
      continue;
    }
    const stateKey = key.slice(0, -PLAYBACK_TOMBSTONE_SUFFIX.length);
    stores.set(stateKey, tombstoneStore(value));
  }
  return stores;
}

// 同一部片在多个分桶里各有一条记录时，保留“最近看过”的那条；时间相同再比较
// 播放进度与已播标记，避免恢复出来的进度条停在更早的位置。
function mergePlaybackRecord(left, right) {
  if (!left) return right;
  if (!right) return left;
  const leftMs = recordTimestampMs(left);
  const rightMs = recordTimestampMs(right);
  if (rightMs !== leftMs) return rightMs > leftMs ? right : left;
  const leftTicks = Math.max(0, Number(left.positionTicks) || 0);
  const rightTicks = Math.max(0, Number(right.positionTicks) || 0);
  if (rightTicks !== leftTicks) return rightTicks > leftTicks ? right : left;
  if (Boolean(right.played) !== Boolean(left.played)) {
    return right.played ? right : left;
  }
  return left;
}

async function migrateLegacyPlaybackBuckets(env, username, token, destinationKey) {
  const name = normalizedLoginName(username);
  if (!name || !destinationKey) return false;
  const sessions = await scanSessionUserRecords(env);
  const usernames = new Set(
    sessions.map((record) => normalizedLoginName(record.username)).filter(Boolean),
  );
  // 只有“当前部署只出现过这一个用户名”时，才敢认领没有归属登记的孤儿分桶。
  const soleUser = usernames.size === 1 && usernames.has(name);
  const ownedHashes = new Set();
  const ownHash = playbackTokenPart(token);
  if (ownHash) ownedHashes.add(ownHash);
  for (const record of sessions) {
    if (normalizedLoginName(record.username) === name) ownedHashes.add(record.hash);
    // 已经被迁移过的 token 会直接登记目标分桶 key，跟着一起认领。
    if (record.stateKey === destinationKey) ownedHashes.add(record.hash);
  }
  const buckets = await scanPlaybackBuckets(env);
  const sourceKeys = [];
  const keyPrefix = playbackKeyPrefix(env);
  for (const key of buckets.keys()) {
    if (key === destinationKey) continue;
    const suffix = key.slice(keyPrefix.length);
    // 别的账号的用户名分桶绝不合并。
    if (suffix.startsWith(":u:")) continue;
    if (TOKEN_BUCKET_SUFFIX_RE.test(suffix)) {
      const hash = suffix.slice(1).toLowerCase();
      if (!soleUser && !ownedHashes.has(hash)) continue;
      sourceKeys.push(key);
      continue;
    }
    // 无账号的旧部署会把进度写进基础分桶；仍按“唯一用户”条件决定是否认领。
    if (suffix === "" && soleUser) sourceKeys.push(key);
  }
  if (sourceKeys.length === 0) return false;

  const tombstoneStores = await scanTombstoneStores(env);
  const mergedTombstones = {};
  for (const key of sourceKeys) {
    const store = tombstoneStores.get(key) || {};
    for (const itemId of Object.keys(store || {})) {
      const marker = normalizeTombstone(store[itemId]);
      if (!marker) continue;
      const existing = normalizeTombstone(mergedTombstones[itemId]);
      if (!existing || marker.at > existing.at) mergedTombstones[itemId] = marker;
    }
  }

  const merged = {};
  for (const key of sourceKeys) {
    const bucket = buckets.get(key) || {};
    for (const itemId of Object.keys(bucket)) {
      if (itemId === "__removedAt") continue;
      const record = bucket[itemId];
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      merged[itemId] = mergePlaybackRecord(merged[itemId], record);
    }
  }

  // 先把合并后的墓碑落盘，再按墓碑剪掉被删过的条目，避免旧分桶把“已移除”
  // 的记录又带回来（这正是用户反馈的“删除记录后又出现”）。
  const destinationTombstones = await readTombstones(env, destinationKey, { fresh: true })
    .catch(() => ({}));
  for (const itemId of Object.keys(mergedTombstones)) {
    const existing = normalizeTombstone(destinationTombstones[itemId]);
    const incoming = mergedTombstones[itemId];
    if (!existing || incoming.at >= existing.at) destinationTombstones[itemId] = incoming;
  }
  await writeTombstones(env, destinationKey, destinationTombstones);
  filterStateByTombstones(merged, destinationTombstones);
  await writePlaybackStateByKey(env, destinationKey, merged);
  await durableJsonWrite(env, EDGE_NAMESPACE_SESSION, playbackMigrationMarkerKey(name), {
    at: Date.now(),
    username: name,
    sources: sourceKeys,
  });
  console.log(JSON.stringify({
    message: "Migrated legacy playback buckets",
    username: name,
    destination: destinationKey,
    sources: sourceKeys,
    items: Object.keys(merged).length,
  }));
  return true;
}

// 每次实例冷启动最多检查一次：用户名分桶已经有数据（或已经迁移过）就直接跳过，
// 不给每个请求都加一次全表扫描。
async function ensureLegacyPlaybackMigration(env, token, username, key) {
  if (!username || !token || !key) return;
  if (!key.startsWith(`${playbackKeyPrefix(env)}:u:`)) return;
  if (!playbackDb(env)) return;
  const guard = `${key}|${playbackTokenPart(token)}`;
  if (MEMORY_PLAYBACK_MIGRATION_GUARDS.has(guard)) return;
  try {
    const marker = await durableJsonRead(
      env,
      EDGE_NAMESPACE_SESSION,
      playbackMigrationMarkerKey(username),
    );
    if (marker && typeof marker === "object") {
      MEMORY_PLAYBACK_MIGRATION_GUARDS.add(guard);
      return;
    }
    const existing = await durableJsonRead(env, EDGE_NAMESPACE_PLAYBACK, key);
    if (existing && typeof existing === "object" && Object.keys(existing).length > 0) {
      MEMORY_PLAYBACK_MIGRATION_GUARDS.add(guard);
      return;
    }
    await migrateLegacyPlaybackBuckets(env, username, token, key);
    MEMORY_PLAYBACK_MIGRATION_GUARDS.add(guard);
  } catch (error) {
    console.error(JSON.stringify({
      message: "Legacy playback migration failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

// —— 升级前“共享分桶”的一次性收养 ——
// 旧版本的 key 里没有部署标记，Worker 与 Pages 因此共用同一份播放记录。
// 现在两边各用带标记的分桶后，旧分桶在新分桶里是看不到的。用户对“记录消失”
// 非常敏感，所以每个部署在首次为某个账号建桶时，把旧的无标记分桶整份复制
// 一次（连同删除墓碑），之后各写各的、互不影响。
// 用 SESSION 表里的标记保证“只收养一次”：否则用户把记录删空后（分桶变空），
// 旧分桶的数据会被重新灌回来——正是“删除记录后又出现”的老问题。
const MEMORY_LEGACY_ADOPT_GUARDS = new Set();

function legacyAdoptMarkerKey(env, key) {
  const tag = playbackDeployTag(env) || "shared";
  return `${SESSION_USER_KEY_PREFIX}${PLAYBACK_MIGRATION_MARKER_PREFIX}adopt:${
    md5(`${tag}|${key}`)
  }`;
}

// 去掉部署标记后得到的旧 key（两者指向同一批历史数据）。
function legacyUntaggedPlaybackKey(env, key) {
  const prefix = playbackKeyPrefix(env);
  if (!key.startsWith(prefix)) return "";
  const legacy = PLAYBACK_STATE_KEY + key.slice(prefix.length);
  return legacy === key ? "" : legacy;
}

async function adoptLegacyPlaybackBucket(env, key) {
  const legacyKey = legacyUntaggedPlaybackKey(env, key);
  if (!legacyKey) return;
  const marker = legacyAdoptMarkerKey(env, key);
  if (MEMORY_LEGACY_ADOPT_GUARDS.has(marker)) return;
  try {
    if (await durableJsonRead(env, EDGE_NAMESPACE_SESSION, marker)) {
      MEMORY_LEGACY_ADOPT_GUARDS.add(marker);
      return;
    }
    const existing = await durableJsonRead(env, EDGE_NAMESPACE_PLAYBACK, key);
    const hasOwn = existing && typeof existing === "object" &&
      Object.keys(existing).length > 0;
    const legacy = hasOwn
      ? undefined
      : await durableJsonRead(env, EDGE_NAMESPACE_PLAYBACK, legacyKey);
    const hasLegacy = legacy && typeof legacy === "object" &&
      Object.keys(legacy).length > 0;
    if (hasLegacy) {
      // 先搬墓碑再灌进度：删除过的条目必须先立好墓碑，否则会被历史数据带回来。
      const legacyTombstones = await durableJsonRead(
        env,
        EDGE_NAMESPACE_TOMBSTONE,
        legacyKey + PLAYBACK_TOMBSTONE_SUFFIX,
      ).catch(() => null);
      if (legacyTombstones && typeof legacyTombstones === "object") {
        const own = await readTombstones(env, key, { fresh: true }).catch(() => ({}));
        await writeTombstones(env, key, { ...legacyTombstones, ...own });
      }
      await writePlaybackStateByKey(env, key, legacy);
      console.log(JSON.stringify({
        message: "Adopted legacy playback bucket",
        tag: playbackDeployTag(env),
        key,
      }));
    }
    await durableJsonWrite(env, EDGE_NAMESPACE_SESSION, marker, {
      at: Date.now(),
      adopted: Boolean(hasLegacy),
    });
    MEMORY_LEGACY_ADOPT_GUARDS.add(marker);
  } catch (error) {
    console.error(JSON.stringify({
      message: "Legacy playback bucket adoption failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function playbackStateKey(env, token) {
  const scope = String(token || "").trim();
  const keyPrefix = playbackKeyPrefix(env);
  if (!scope || scope === guestToken(env)) {
    // 访客分桶也要收养：旧版本 Worker 与 Pages 共用的就是这个无标记分桶。
    await adoptLegacyPlaybackBucket(env, keyPrefix);
    return keyPrefix;
  }
  const cached = MEMORY_PLAYBACK_KEYS.get(scope);
  if (cached && Date.now() - cached.at < PLAYBACK_KEY_CACHE_MS) {
    return cached.key;
  }
  const record = await lookupSessionRecord(env, scope);
  const username = record && record.username ? String(record.username) : "";
  let key = "";
  if (record && typeof record.stateKey === "string" && record.stateKey) {
    // 恢复出来的映射直接记的是分桶 key（原始用户名已不可考）。
    key = record.stateKey;
  } else if (username) {
    key = `${keyPrefix}:u:${md5(username)}`;
  }
  if (!key) {
    // 先看这个 token 自己有没有历史分桶；有就照旧用，绝不抢占别的账号。
    const tokenScopedKey = `${keyPrefix}:${playbackTokenPart(scope)}`;
    const ownValue = await durableJsonRead(env, EDGE_NAMESPACE_PLAYBACK, tokenScopedKey)
      .catch(() => undefined);
    if (ownValue && typeof ownValue === "object" && Object.keys(ownValue).length > 0) {
      key = tokenScopedKey;
    } else {
      const adopted = await soleUsernamePlaybackKey(env);
      if (adopted) {
        key = adopted;
        await storeSessionUser(env, scope, "", "", {
          trusted: true,
          stateKey: adopted,
        });
      }
    }
  }
  if (!key) {
    key = `${keyPrefix}:${playbackTokenPart(scope)}`;
  }
  // SESSION 里可能存着升级前写的“无部署标记”key。把它映射到本部署的同名
  // 分桶（随后由收养逻辑把旧数据整份复制过来）；绝不能直接换成 token 分桶，
  // 那等于把用户已有的观看记录丢掉。
  //
  // ⚠️ 这里的判定顺序曾经写反了：先判断“key 是否以 PLAYBACK_STATE_KEY 开头”，
  // 而 `playback-state-v1:pages:u:<hash>` 也满足这个条件，于是又被拼了一次
  // 部署标记，得到 `playback-state-v1:pages:pages:u:<hash>`。
  // 客户端此后读写的永远是一个空分桶，用户看到的就是“部署新代码后播放记录
  // 全部消失”。必须先收敛“重复拼出来的标记”，再给“确实没有标记的旧 key”补标记。
  const tag = playbackDeployTag(env);
  if (tag) {
    // playback-state-v1:pages:pages:u:<hash> → playback-state-v1:pages:u:<hash>
    const doubled = `${keyPrefix}:${tag}`;
    while (key.startsWith(`${doubled}:`) || key === doubled) {
      key = keyPrefix + key.slice(doubled.length);
    }
  }
  if (key.startsWith(`${keyPrefix}:`) || key === keyPrefix) {
    // 已经是本部署的分桶，原样保留。
  } else if (key === PLAYBACK_STATE_KEY || key.startsWith(`${PLAYBACK_STATE_KEY}:`)) {
    key = `${keyPrefix}${key.slice(PLAYBACK_STATE_KEY.length)}`;
  }
  if (!key.startsWith(`${keyPrefix}:`) && key !== keyPrefix) {
    key = `${keyPrefix}:${playbackTokenPart(scope)}`;
  }
  await adoptLegacyPlaybackBucket(env, key);
  if (username || key.startsWith(`${keyPrefix}:u:`)) {
    await ensureLegacyPlaybackMigration(env, scope, username, key);
    MEMORY_PLAYBACK_KEYS.set(scope, { key, at: Date.now() });
    if (MEMORY_PLAYBACK_KEYS.size > MAX_MEMORY_PLAYBACK_STATES) {
      const oldestKey = MEMORY_PLAYBACK_KEYS.keys().next().value;
      if (oldestKey !== undefined) {
        MEMORY_PLAYBACK_KEYS.delete(oldestKey);
      }
    }
  }
  return key;
}

async function loadPlaybackStateByKey(env, key) {
  const memoryState = MEMORY_PLAYBACK_STATES.get(key);
  const writeAt = Number(MEMORY_PLAYBACK_STATE_WRITES.get(key) || 0);
  const dbBacked = playbackDb(env) !== null;
  // D1 模式下不能信任某实例的短时本地写缓存：同一账号的删除/重播请求可能落到
  // 不同实例，旧实例若在 60 秒内直接返回自己的快照，会让新写入在部分域名不可见。
  if (
    !dbBacked &&
    memoryState && typeof memoryState === "object" &&
    writeAt > 0 &&
    Date.now() - writeAt <= PLAYBACK_LOCAL_WRITE_AUTHORITY_MS
  ) {
    return memoryState;
  }
  const value = await durableJsonRead(env, EDGE_NAMESPACE_PLAYBACK, key);
  if (value && typeof value === "object") {
    rememberPlaybackState(key, value);
    return value;
  }
  if (dbBacked && value !== undefined) {
    // D1 明确没有这行时，空状态就是权威结果；不能退回可能已过期的实例内存快照。
    return {};
  }
  return memoryState && typeof memoryState === "object" ? memoryState : {};
}

async function readPlaybackState(env, token) {
  const key = await playbackStateKey(env, token);
  const state = await loadPlaybackStateByKey(env, key);
  return pruneStalePlaybackRecords(env, key, state);
}

async function writePlaybackStateByKey(env, key, state) {
  const next = state && typeof state === "object" ? state : {};
  // 写入前的第二道闸门：即使读阶段因为内存缓存或并发没看到墓碑，也不允许已移除的
  // 条目被旧快照写回存储（这是“移除后过一会又出现”的最后一道防线，也是跨实例
  // 并发时唯一能兜住的检查）。这里强制读最新的墓碑表，不做缓存复用。
  const store = await readTombstones(env, key, { fresh: true });
  filterStateByTombstones(next, store);
  rememberPlaybackState(key, next, { localWrite: true });
  await durableJsonWrite(env, EDGE_NAMESPACE_PLAYBACK, key, next);
}

async function writePlaybackState(env, state, token) {
  await writePlaybackStateByKey(env, await playbackStateKey(env, token), state);
}

// —— 移除播放记录用的“墓碑” ——
// 墓碑和进度记录分成两个 key 存。旧做法是把“刚移除过”的时间戳塞在同一份
// 进度数据里：客户端往往几个请求同时在跑（进度上报、刷新列表、收藏…），
// 每个都是“整份读出 → 改一条 → 整份写回”，于是一份删除前的旧快照被迟到的
// 写回盖回存储，刚移除的记录就又冒出来了（就是“移除后过一会又出现”的主因）。
// 拆开后：覆盖只可能发生在进度记录上，墓碑始终还在，读取时能把脏数据剪掉。
const PLAYBACK_TOMBSTONE_SUFFIX = ":removed-v2";
const MAX_MEMORY_TOMBSTONE_STORES = 200;
const MEMORY_PLAYBACK_TOMBSTONES = new Map();

// 记住“这部片当前正在用哪个播放会话”:移除记录时把它写进墓碑,
// 之后同一会话补发的进度就不会再把条目带回来。
const MEMORY_PLAY_SESSIONS = new Map();
const MAX_MEMORY_PLAY_SESSIONS = 500;

function playSessionKey(stateKey, itemId) {
  return String(stateKey || "") + "|" + String(itemId || "");
}

function rememberPlaySession(stateKey, itemId, playSessionId) {
  const sid = String(playSessionId || "");
  if (!stateKey || !itemId || !sid) return;
  try {
    const key = playSessionKey(stateKey, itemId);
    MEMORY_PLAY_SESSIONS.delete(key);
    MEMORY_PLAY_SESSIONS.set(key, { sid, at: Date.now() });
    while (MEMORY_PLAY_SESSIONS.size > MAX_MEMORY_PLAY_SESSIONS) {
      const oldest = MEMORY_PLAY_SESSIONS.keys().next().value;
      if (oldest === undefined) break;
      MEMORY_PLAY_SESSIONS.delete(oldest);
    }
  } catch {
    // 内存兜底失败不能影响主流程
  }
}

function lastPlaySession(stateKey, itemId) {
  try {
    const entry = MEMORY_PLAY_SESSIONS.get(playSessionKey(stateKey, itemId));
    return entry ? String(entry.sid || "") : "";
  } catch {
    return "";
  }
}

function playbackTombstoneKey(stateKey) {
  return `${stateKey}${PLAYBACK_TOMBSTONE_SUFFIX}`;
}

function tombstoneStore(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeTombstone(raw) {
  if (!raw) return null;
  if (typeof raw === "number") {
    return raw > 0 ? { at: raw, positionTicks: 0, played: false } : null;
  }
  if (typeof raw !== "object") return null;
  const at = Number(raw.at) || 0;
  if (!at) return null;
  return {
    at,
    positionTicks: Math.max(0, Number(raw.positionTicks) || 0),
    played: raw.played === true,
    playSessionId: String(raw.playSessionId || ""),
    pendingPlaySessionId: String(raw.pendingPlaySessionId || ""),
    pendingAt: Math.max(0, Number(raw.pendingAt) || 0),
  };
}

function pruneTombstoneStore(store) {
  const now = Date.now();
  let changed = false;
  for (const id of Object.keys(store || {})) {
    const marker = normalizeTombstone(store[id]);
    if (!marker || now - marker.at > PLAYBACK_TOMBSTONE_RETENTION_MS) {
      delete store[id];
      changed = true;
      continue;
    }
    store[id] = marker;
  }
  const ids = Object.keys(store || {});
  if (ids.length > PLAYBACK_MAX_TOMBSTONES) {
    const byAge = ids.sort((a, b) => store[a].at - store[b].at);
    for (const id of byAge.slice(0, byAge.length - PLAYBACK_MAX_TOMBSTONES)) {
      delete store[id];
    }
    changed = true;
  }
  return changed;
}

function rememberTombstones(key, store, opts = {}) {
  try {
    const now = Date.now();
    MEMORY_PLAYBACK_TOMBSTONES.set(key, {
      store: tombstoneStore(store),
      at: now,
      writtenAt: opts.localWrite === true ? now : 0,
    });
    if (MEMORY_PLAYBACK_TOMBSTONES.size > MAX_MEMORY_TOMBSTONE_STORES) {
      const oldestKey = MEMORY_PLAYBACK_TOMBSTONES.keys().next().value;
      if (oldestKey !== undefined) {
        MEMORY_PLAYBACK_TOMBSTONES.delete(oldestKey);
      }
    }
  } catch {
    // 内存兜底失败不能影响主流程
  }
}

async function readTombstones(env, stateKey, opts = {}) {
  const key = playbackTombstoneKey(stateKey);
  const cached = MEMORY_PLAYBACK_TOMBSTONES.get(key);
  const fallback = tombstoneStore(cached && cached.store);
  const dbBacked = playbackDb(env) !== null;
  // 短时缓存：进度上报很频繁，不能每次都多读一次持久化存储。
  // 即使因此晚几秒才拿到别的实例刚写的墓碑也没关系：脏记录的时间戳早于移除
  // 时间，缓存过期后下一次读取仍会被剪掉。
  // D1 是强一致源。若仍复用实例内存缓存，真正重播已清墓碑后，其他实例可能继续
  // 用旧墓碑过滤新进度，表现为同一用户在不同域名刷新时记录时有时无。因此 D1
  // 模式下跳过墓碑短缓存，始终读取数据库最新值。
  if (
    !opts.fresh &&
    !dbBacked &&
    cached &&
    Date.now() - cached.at < PLAYBACK_TOMBSTONE_CACHE_MS
  ) {
    return tombstoneStore(cached.store);
  }
  const value = await durableJsonRead(env, EDGE_NAMESPACE_TOMBSTONE, key);
  if (value === undefined) {
    // 读取失败：沿用上一次的表，绝不把它当成“墓碑全没了”。
    return fallback;
  }
  // 旧版本曾把该行写成 JSON 数组。数组上的命名属性无法被 JSON.stringify
  // 持久化，必须丢弃并重建为普通对象，否则新立的墓碑仍会静默丢失。
  const store = tombstoneStore(value);
  pruneTombstoneStore(store);
  // 即使读到的是空表也要记进内存缓存（短时），保持原有的“同实例 5 秒”语义。
  rememberTombstones(key, store);
  return store;
}

async function writeTombstones(env, stateKey, store) {
  const key = playbackTombstoneKey(stateKey);
  const next = tombstoneStore(store);
  pruneTombstoneStore(next);
  rememberTombstones(key, next, { localWrite: true });
  await durableJsonWrite(env, EDGE_NAMESPACE_TOMBSTONE, key, next);
}

function recordTimestampMs(record) {
  if (!record) return 0;
  const raw = record.lastPlayedDate || record.lastActivityDate || "";
  const value = Date.parse(String(raw));
  return Number.isNaN(value) ? 0 : value;
}

// 脏写回把“已移除”的旧记录带回来时，在读取阶段按墓碑剪掉。
// 判据是时间戳而不是“抑制期是否结束”：早于移除时刻的数据永远是旧数据。
function suppressPlaybackRecord(state, itemId, record) {
  if (record && record.favorite === true) {
    // 收藏过：保留收藏状态，只清掉被带回来的进度与已播标记
    record.positionTicks = 0;
    record.played = false;
    return;
  }
  delete state[itemId];
}

// 按墓碑过滤一份播放记录。纯内存操作：不读写 KV，也不调用 writePlaybackStateByKey，
// 所以“读阶段”和“写阶段”可以共用同一套判据而不会互相递归。
// 返回 changed=记录是否被改动。墓碑只能由 playbackWriteSuppressed 明确放行，
// 读取阶段绝不能因为 startedAt 或新会话号自行作废墓碑。
function filterStateByTombstones(state, store) {
  const result = { changed: false };
  if (!state || typeof state !== "object" || !store || typeof store !== "object") {
    return result;
  }
  for (const itemId of Object.keys(store)) {
    const marker = normalizeTombstone(store[itemId]);
    if (!marker) continue;
    const record = state[itemId];
    if (!record || typeof record !== "object") continue;
    if (!(Number(record.positionTicks) > 0 || Boolean(record.played))) {
      // 只剩收藏等状态，跟“继续观看”无关，不动它
      continue;
    }
    suppressPlaybackRecord(state, itemId, record);
    result.changed = true;
  }
  return result;
}

// 脏写回把“已移除”的旧记录带回来时，在读取阶段按墓碑剪掉。
// 判据是“重新开始”而不是“抑制期是否结束”：残留上报永远不该复活。
async function pruneStalePlaybackRecords(env, stateKey, state) {
  if (!state || typeof state !== "object") return {};
  let stateChanged = Boolean(state.__removedAt);
  if (stateChanged) {
    // 旧版本把抑制标记塞在同一份数据里，已废弃：顺手清掉（无需迁移）
    delete state.__removedAt;
  }
  const store = await readTombstones(env, stateKey);
  const filtered = filterStateByTombstones(state, store);
  stateChanged = stateChanged || filtered.changed;
  if (stateChanged) await writePlaybackStateByKey(env, stateKey, state);
  return state;
}

// 从记录里删掉某条目（收藏状态单独保留：移除播放记录不该把收藏一起删掉）
function dropPlaybackRecord(state, itemId) {
  const old = state && state[itemId];
  if (!old) return null;
  delete state[itemId];
  if (old.favorite === true) {
    state[itemId] = {
      itemId,
      positionTicks: 0,
      played: false,
      playCount: Math.max(0, Math.floor(Number(old.playCount) || 0)),
      lastPlayedDate: old.lastPlayedDate || "",
      favorite: true,
    };
  }
  return old;
}

// 移除一条播放记录：删条目 + 立墓碑（两者分开存，互相盖不掉）
async function removePlaybackRecord(env, token, state, itemId, aliases = []) {
  if (!state || !itemId) return false;
  // 同一部影片在客户端眼里有两种 Id 写法（上游数字 Id 与番号，见
  // playbackItemIdAliases）。记录可能落在其中任一种写法下，两种都要清掉。
  const targets = [...new Set(
    [itemId, ...(Array.isArray(aliases) ? aliases : [])]
      .map((value) => String(value === undefined || value === null ? "" : value).trim())
      .filter(Boolean),
  )];
  const key = await playbackStateKey(env, token);
  // 写入前强制读一次最新的墓碑表，避免把别的实例刚立的墓碑覆盖掉
  const store = await readTombstones(env, key, { fresh: true });
  let removed = false;
  for (const target of targets) {
    const old = dropPlaybackRecord(state, target);
    removed = removed || Boolean(old);
    store[target] = {
      at: Date.now(),
      positionTicks: Math.max(0, Number(old && old.positionTicks) || 0),
      played: Boolean(old && old.played),
      // 记下移除时正在使用的播放会话:同一会话之后的进度上报都属于残留。
      playSessionId: String((old && old.playSessionId) || lastPlaySession(key, target) || ""),
      pendingPlaySessionId: "",
      pendingAt: 0,
    };
  }
  // 即使当时手上没有这条记录也要立墓碑：并发的旧快照可能正把它写回来。
  await writeTombstones(env, key, store);
  return removed;
}

// 同一部影片在客户端眼里有两种 Id 写法：上游自己的数字 Id（movie.id）和番号
// （movie.number）。mapMovie 优先用前者、缺字段时退回后者，所以同一部片在不同
// 请求里可能拿到不同写法；播放记录因此可能落在任一种写法下，而客户端“移除记录”
// 时传的又可能是另一种。这里把两种写法都算出来，保证删除一定命中。
// getMovieCached 有进程内 + 边缘缓存，正常删除只会多一次可忽略的查表开销。
async function playbackItemIdAliases(itemId, env, fetchImpl, token) {
  const aliases = new Set();
  const raw = String(itemId === undefined || itemId === null ? "" : itemId).trim();
  if (!raw) return [];
  aliases.add(raw);
  try {
    const movie = await getMovieCached(raw, env, fetchImpl, token);
    if (movie) {
      for (const candidate of [movie.id, movie.number]) {
        const value = String(candidate === undefined || candidate === null ? "" : candidate).trim();
        if (value) aliases.add(value);
      }
    }
  } catch {
    // 回源失败不影响删除：至少按客户端传来的 Id 处理。
  }
  return [...aliases];
}

// 删除入口统一走这里：先把“番号 / 数字 Id”两种写法都解析出来再删。
async function removePlaybackRecordById(env, fetchImpl, token, state, itemId) {
  const aliases = await playbackItemIdAliases(itemId, env, fetchImpl, token);
  return removePlaybackRecord(env, token, state, itemId, aliases);
}

const PLAYBACK_REPLAY_CONFIRM_TICKS = 5 * 60 * 10_000_000;

// 墓碑只挡“被移除的那一次播放”补发的残留上报，绝不能永久封锁条目：
// 用户移除记录之后重新点播（客户端常常直接从中途续播）必须能重新生成记录。
// 判据用播放会话号，而不是“抑制期是否结束”：
//   - 会话号与移除时相同 → 就是那次播放的残留（客户端刷新后补发的高进度同样带着它）；
//   - 明确发出“开始播放”且会话号与移除时不同（或客户端根本不带会话号）→ 新的一次播放；
//   - 会话号不同 → 新的播放。
// 关键点：只要有“开始播放”这个明确信号就放行。旧实现只认“同一会话 + 进度回到 5 分钟内”，
// 于是不带会话号、或者直接从中途续播的客户端永远解不开墓碑（“删了记录再也记不上”）。
const TOMBSTONE_CLEAR = "clear";
const TOMBSTONE_PENDING = "pending";
const TOMBSTONE_BLOCK = "block";

function decideTombstoneWrite(marker, opts = {}) {
  const removedSession = String((marker && marker.playSessionId) || "");
  const session = String(opts.playSessionId || "");
  const positionTicks = Math.max(0, Number(opts.positionTicks) || 0);
  const removedPosition = Math.max(0, Number(marker && marker.positionTicks) || 0);
  const startedPlayback = opts.restarted === true;
  const pendingSession = String((marker && marker.pendingPlaySessionId) || "");
  // 之前登记过“待确认重播会话”：同一会话随后上报合理低进度，就是用户从头重播。
  if (pendingSession && session && pendingSession === session && positionTicks > 0) {
    if (removedPosition > 0 && positionTicks >= removedPosition) return TOMBSTONE_BLOCK;
    if (positionTicks <= PLAYBACK_REPLAY_CONFIRM_TICKS) return TOMBSTONE_CLEAR;
  }
  if (startedPlayback) {
    // 同一个会话号又报“开始播放”：多半是同一会话的重复通告，只有在片头附近
    // 才先记成待确认，等它真的播起来（低进度）再撤墓碑；进度不为 0 时按残留处理。
    if (!session || session !== removedSession) return TOMBSTONE_CLEAR;
    return positionTicks === 0 ? TOMBSTONE_PENDING : TOMBSTONE_BLOCK;
  }
  // 进度 / 暂停 / 停止等上报：只有会话号明确不同才算新播放，否则按残留忽略。
  if (removedSession && session && session !== removedSession) return TOMBSTONE_CLEAR;
  return TOMBSTONE_BLOCK;
}

async function clearPlaybackTombstone(env, key, itemId) {
  const latest = await readTombstones(env, key, { fresh: true });
  if (latest[itemId]) {
    delete latest[itemId];
    await writeTombstones(env, key, latest);
  }
}

// 统一的闸门：返回 true 表示这次写入属于“移除之后补发的残留”，应当忽略。
async function playbackWriteSuppressed(env, token, itemId, opts = {}) {
  if (!itemId) return false;
  const key = await playbackStateKey(env, token);
  // 播放器会并发发出开始播放和进度上报，它们可能落到不同实例。
  // 必须读取 D1 中最新墓碑，才能看到另一个实例刚写入的“待确认重播会话”。
  const store = await readTombstones(env, key, { fresh: true });
  const marker = normalizeTombstone(store[itemId]);
  if (!marker) return false;
  const explicitAction = opts.explicit === true;
  if (explicitAction) {
    await clearPlaybackTombstone(env, key, itemId);
    return false;
  }

  const decision = decideTombstoneWrite(marker, opts);
  if (decision === TOMBSTONE_CLEAR) {
    await clearPlaybackTombstone(env, key, itemId);
    return false;
  }

  if (decision === TOMBSTONE_PENDING) {
    const playSessionId = String(opts.playSessionId || "");
    if (playSessionId) {
      const latest = await readTombstones(env, key, { fresh: true });
      const latestMarker = normalizeTombstone(latest[itemId]);
      if (latestMarker) {
        latest[itemId] = {
          ...latestMarker,
          pendingPlaySessionId: playSessionId,
          pendingAt: Date.now(),
        };
        await writeTombstones(env, key, latest);
      }
    }
  }
  return true;
}

// 客户端写用户数据时，参数可能在 body，也可能拼在 query string 上
// （?Played=true 或 ?UserData.Played=true 这类写法），这里统一取值。
function pickUserDataValue(body, params, names) {
  const source = body && typeof body === "object" ? body : {};
  const fromObject = (obj) => {
    if (!obj || typeof obj !== "object") return undefined;
    for (const name of names) {
      if (obj[name] !== undefined) return obj[name];
    }
    return undefined;
  };
  const direct = fromObject(source);
  if (direct !== undefined) return direct;
  for (const wrapper of ["UserData", "UserItemDataDto", "userItemDataDto"]) {
    const inner = fromObject(source[wrapper]);
    if (inner !== undefined) return inner;
  }
  if (params && typeof params.get === "function") {
    for (const name of names) {
      const plain = params.get(name);
      if (plain !== null && plain !== "") return plain;
      for (const prefix of ["UserData.", "UserItemDataDto.", "userData."]) {
        const prefixed = params.get(prefix + name);
        if (prefixed !== null && prefixed !== "") return prefixed;
      }
    }
  }
  return undefined;
}

function isTruthyUserDataFlag(value) {
  if (typeof value === "string") {
    return /^(?:1|true|yes|on)$/i.test(value.trim());
  }
  return Boolean(value);
}

// 各接口上报的播放会话号（body / query 上的写法不一），用于判断“新播放 / 旧残留”。
function pickPlaySessionId(body, params) {
  const value = pickUserDataValue(body, params, ["PlaySessionId", "playSessionId"]);
  return String(value === undefined || value === null ? "" : value).trim();
}

// 是否算“已看完”：显式已播，或进度已到总时长 90% 以上，
// 或距片尾不足 PLAYBACK_FINISH_TAIL_TICKS（2 分钟）。
function isPlaybackFinished(record, runtimeTicks) {
  if (!record) return false;
  if (record.played) return true;
  const positionTicks = Math.max(0, Number(record.positionTicks) || 0);
  const runtime = Math.max(0, Number(runtimeTicks) || 0);
  if (runtime <= 0 || positionTicks <= 0) return false;
  if (positionTicks >= runtime * 0.9) return true;
  return runtime - positionTicks <= PLAYBACK_FINISH_TAIL_TICKS;
}

function userDataForRecord(record) {
  const positionTicks = Math.max(0, Math.floor(Number(record && record.positionTicks) || 0));
  const played = Boolean(record && record.played);
  return {
    Played: played,
    PlayCount: Math.max(0, Math.floor(Number(record && record.playCount) || (played ? 1 : 0))),
    IsFavorite: Boolean(record && record.favorite),
    PlaybackPositionTicks: positionTicks,
    LastPlayedDate: record && record.lastPlayedDate ? record.lastPlayedDate : null,
  };
}

// 把已存的播放进度挂到条目上：客户端详情页的“继续播放”进度条、
// 卡片上的已播放角标都读这里的 UserData。
function attachPlaybackUserData(item, state) {
  if (!item || !state) return item;
  const record = state[item.Id];
  if (record) {
    const data = userDataForRecord(record);
    const runtimeTicks =
      Math.max(0, Number(item.RunTimeTicks) || 0) ||
      Math.max(0, Number(record.runTimeTicks) || 0);
    if (isPlaybackFinished(record, runtimeTicks)) {
      // 已看完（含进度贴近片尾）：详情页/卡片上不再出现“继续播放”进度条，
      // 直接呈现“已播放”。
      data.Played = true;
      data.PlayCount = Math.max(1, Math.floor(Number(data.PlayCount) || 0));
      data.PlaybackPositionTicks = 0;
      data.PlayedPercentage = 100;
    } else {
      const positionTicks = Math.max(0, Number(data.PlaybackPositionTicks) || 0);
      if (runtimeTicks > 0 && positionTicks > 0) {
        data.PlayedPercentage = Math.min(99, Math.round((positionTicks / runtimeTicks) * 100));
      }
    }
    item.UserData = data;
  }
  return item;
}

// 收藏页：客户端会带 Filters=IsFavorite（或 IsFavorite=true）来取“我的收藏”。
// 之前完全没实现，所以收藏页把整个中文字幕片库都列了出来。
function wantsFavoriteOnly(query) {
  if (/^(?:1|true|yes)$/i.test(String(query.get("IsFavorite") || "").trim())) {
    return true;
  }
  const filters = String(query.get("Filters") || "").trim();
  return /(?:^|[,\s|])isfavorite(?:$|[,\s|])/i.test(filters);
}

function favoriteIncludeKinds(query) {
  const raw = String(query.get("IncludeItemTypes") || "").toLowerCase();
  if (!raw) {
    return { videos: true, persons: true };
  }
  return {
    videos: /movie|video|series|episode|boxset|trailer/.test(raw),
    persons: /person|people/.test(raw),
  };
}

// 把收藏状态（影片 + 演员）整理成客户端要的 QueryResult。
async function favoriteItemsPage(query, env, fetchImpl, token) {
  const state = await readPlaybackState(env, token);
  const kinds = favoriteIncludeKinds(query);
  const startIndex = Math.max(0, Number(query.get("StartIndex") || 0));
  const limit = Math.min(
    DEFAULT_PAGE_SIZE,
    Math.max(1, Number(query.get("Limit") || DEFAULT_PAGE_SIZE)),
  );
  const items = [];
  for (const record of Object.values(state)) {
    if (!record || !record.itemId || !record.favorite) {
      continue;
    }
    const personName = personNameFromItemId(record.itemId);
    if (personName) {
      if (kinds.persons) {
        items.push(personItemDto(record.itemId, personName, env, state));
      }
      continue;
    }
    if (!kinds.videos) {
      continue;
    }
    try {
      const movie = await getMovieCached(record.itemId, env, fetchImpl, token);
      if (!movie || (!movie.id && !movie.number)) continue;
      items.push(attachPlaybackUserData(
        mapMovie(movie, query.requestUrl || "https://localhost/", env),
        state,
      ));
    } catch {
      // 单条回源失败就跳过，不影响整个收藏页
    }
  }
  return {
    Items: items.slice(startIndex, startIndex + limit),
    TotalRecordCount: items.length,
    StartIndex: startIndex,
  };
}

// ================= 分类 / 片商 列表（客户端分类页用） =================
// 客户端进入“分类”页会请求 /Genres，“片商”页会请求 /Studios。
// 上游 /v1/tags、/v1/makers 本身就能给出清单，取一次缓存很久即可，
// 不必为了汇总标签把整个片库都爬一遍。
const FACET_CACHE_TTL_SECONDS = 6 * 60 * 60;
// 年份 / 时长属于“筛选条件”，放进分类页里点开没有意义，这里过滤掉。
const FACET_EXCLUDED_TAG_CATEGORIES = new Set(["year", "duration"]);

async function upstreamFacetNames(kind, env, fetchImpl, token) {
  const upstreamToken = await apiToken(token, env, fetchImpl);
  const cacheKey = ["facets-v1", kind, apiOrigin(env), upstreamToken ? "u" : "g"].join("|");
  return LIST_CACHE.fetch(cacheKey, async () => {
    const shared = await edgeCacheRead(EDGE_NAMESPACE_LIST, cacheKey);
    if (Array.isArray(shared)) {
      return shared;
    }
    const names = new Set();
    const facetPath = kind === "studio" ? "/v1/makers" : "/v1/tags";
    for (const type of ["0", "1", "2"]) {
      try {
        const payload = await javdbRequest(facetPath, env, fetchImpl, {
          query: { type },
          token: upstreamToken,
        });
        if (kind === "studio") {
          for (const maker of payload?.makers || []) {
            const name = String(maker?.name || "").trim();
            if (name) names.add(name);
          }
        } else {
          for (const group of payload?.tags || []) {
            if (FACET_EXCLUDED_TAG_CATEGORIES.has(String(group?.category_id || ""))) {
              continue;
            }
            for (const tag of group?.tags || []) {
              const name = String(tag?.name || "").trim();
              if (name) names.add(name);
            }
          }
        }
      } catch {
        // 单个分类抓取失败不影响整体：能拿到多少算多少。
      }
    }
    const list = [...names].sort((left, right) => left.localeCompare(right, "zh-Hans-CN"));
    if (list.length) {
      await edgeCacheWrite(EDGE_NAMESPACE_LIST, cacheKey, list, FACET_CACHE_TTL_SECONDS);
    }
    return list;
  });
}

async function genreFacetNames(env, fetchImpl, token) {
  try {
    return await upstreamFacetNames("tag", env, fetchImpl, token);
  } catch {
    return [];
  }
}

async function genreFacetItems(env, fetchImpl, token) {
  const names = await genreFacetNames(env, fetchImpl, token);
  return names.map((name) => ({
    Name: name,
    Id: genreIdForName(name),
    ServerId: serverId(env),
    Type: "Genre",
    IsFolder: false,
    ImageTags: {},
    BackdropImageTags: [],
  }));
}

async function studioFacetItems(env, fetchImpl, token) {
  let names = [];
  try {
    names = await upstreamFacetNames("studio", env, fetchImpl, token);
  } catch {
    names = [];
  }
  return names.map((name) => ({
    Name: name,
    Id: studioIdForName(name),
    ServerId: serverId(env),
    Type: "Studio",
    IsFolder: false,
    ImageTags: {},
    BackdropImageTags: [],
  }));
}

// 单条影片元数据（不解析播放源）：批量取条目时用，保证标签/演员等字段齐全。
async function movieItemById(id, requestUrl, env, fetchImpl, token, state = null) {
  const personName = personNameFromItemId(id);
  if (personName) {
    return personItemDto(id, personName, env, state);
  }
  const movie = await getMovieCached(id, env, fetchImpl, token);
  if (!movie || (!movie.id && !movie.number)) {
    return null;
  }
  return mapMovie(movie, requestUrl, env);
}

function parseJsonBodyText(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function recordPlaybackEvent(path, request, env) {
  const token = getToken(request, new URL(request.url));
  let body = {};
  try {
    body = parseJsonBodyText(await request.clone().text());
  } catch {
    body = {};
  }
  const nowPlayingItem = body.NowPlayingItem || body.nowPlayingItem || {};
  const itemId = String(
    body.ItemId || body.itemId || nowPlayingItem.Id || nowPlayingItem.id || "",
  ).trim();
  if (!itemId) return;
  const playSessionId = String(
    body.PlaySessionId || body.playSessionId ||
    (body.PlaybackInfo && (body.PlaybackInfo.PlaySessionId || body.PlaybackInfo.playSessionId)) || "",
  ).trim();
  const positionTicks = Math.max(0, Number(body.PositionTicks ?? body.positionTicks ?? 0) || 0);
  const runTimeTicks = Math.max(0, Number(
    body.RunTimeTicks ?? body.runTimeTicks ?? nowPlayingItem.RunTimeTicks ?? 0,
  ) || 0);
  // 播完判断：客户端明确上报 PlayedToCompletion，或进度已到总时长 90% 以上，
  // 或进度距片尾已不足 2 分钟（部分客户端在结尾前退出时不带 PlayedToCompletion，
  // 用这些兜底也能标已播，避免“差一点没看完”还留在继续播放里）。
  const playedToCompletion =
    body.PlayedToCompletion === true ||
    body.playedToCompletion === true ||
    (runTimeTicks > 0 &&
      positionTicks > 0 &&
      (positionTicks >= runTimeTicks * 0.9 ||
        runTimeTicks - positionTicks <= PLAYBACK_FINISH_TAIL_TICKS));

  // 区分“刚移除后补发的旧进度”和“用户真的重新播放了”：
  // 不带 EventName 的 /Sessions/Playing 才是“开始播放”，暂停 / 继续 / 拖动进度
  // 条都会带 EventName，旧逻辑把这些也当成重新播放，播放器还开着就会解除抑制。
  const sessionEvent = String(body.EventName || body.eventName || "").trim();
  const restarted = path === "/Sessions/Playing" && !sessionEvent;
  if (await playbackWriteSuppressed(env, token, itemId, {
    positionTicks,
    playedToCompletion,
    restarted,
    playSessionId,
  })) {
    return;
  }
  const state = await readPlaybackState(env, token);
  const existing = state[itemId];
  const record = existing || {
    itemId,
    positionTicks: 0,
    played: false,
    playCount: 0,
    lastPlayedDate: "",
  };
  record.itemId = itemId;
  record.lastPlayedDate = new Date().toISOString();
  if (playSessionId) {
    record.playSessionId = playSessionId;
  }
  if (restarted) {
    // 只有明确“重新开始播放”才写这个标记,读取阶段的剪枝只认它。
    record.startedAt = new Date().toISOString();
  }
  if (runTimeTicks > 0) {
    // 记下客户端上报的总时长，之后判断“是否接近片尾/已看完”不需要再回源。
    record.runTimeTicks = runTimeTicks;
  }

  let touched = false;
  if (path === "/Sessions/Playing/Stopped") {
    if (playedToCompletion) {
      // 整部看完：标已播放、进度清零、播放次数 +1
      record.played = true;
      record.positionTicks = 0;
      record.playCount = Math.max(0, Math.floor(Number(record.playCount) || 0)) + 1;
      touched = true;
    } else if (positionTicks > 0) {
      // 中途退出：保留进度（未看完就不算已播）
      record.played = false;
      record.positionTicks = positionTicks;
      touched = true;
    } else if (!existing) {
      // 刚点开就退出（0 进度）：不生成无效记录
      return;
    } else {
      // 已有记录但这次 0 进度退出：清掉续播进度，保留“是否已播”的状态
      record.positionTicks = 0;
      touched = true;
    }
  } else if (positionTicks > 0) {
    // Playing / Progress：持续上报当前位置，用来画进度条和续播
    record.positionTicks = positionTicks;
    touched = true;
  }
  if (!touched) return;
  state[itemId] = record;
  await writePlaybackState(env, state, token);
}

function isEmbyClientRequest(request) {
  const url = new URL(request.url);
  const authorization = request.headers.get("authorization") || "";
  return (
    url.pathname === "/emby" ||
    url.pathname.startsWith("/emby/") ||
    url.searchParams.has("api_key") ||
    url.searchParams.has("ApiKey") ||
    request.headers.has("x-emby-authorization") ||
    request.headers.has("x-emby-token") ||
    request.headers.has("x-mediabrowser-token") ||
    /^(?:MediaBrowser\b|Bearer\s+|Token\s*[=:])/i.test(authorization)
  );
}

// imageType: Primary（封面）/ Backdrop（艺术图）。Backdrop 取上游预览剧照；
// 指定下标越界或没有剧照时退回封面，保证客户端不会拿到 404 空白图。
async function imageResponse(id, request, env, fetchImpl, token, options = {}) {
  const imageType = String(options.imageType || "Primary").toLowerCase();
  const imageIndex = Math.max(0, Number(options.imageIndex) || 0);
  // 图片是列表滚动时最密集的请求：先看 Cloudflare 边缘缓存能不能直接命中。
  const edgeCache = typeof caches !== "undefined" && caches && caches.default
    ? caches.default
    : null;
  const cacheKeyRequest = edgeCache && request.method === "GET"
    ? edgeImageCacheKey(new URL(request.url))
    : null;
  if (edgeCache && cacheKeyRequest) {
    try {
      const hit = await edgeCache.match(cacheKeyRequest);
      if (hit) {
        return hit;
      }
    } catch {}
  }
  const movie = await getMovieCached(id, env, fetchImpl, token);
  const cover = movie?.cover_url || movie?.thumb_url || "";
  const backdrops = movieBackdropImages(movie);
  const picked = imageType === "backdrop" ? backdrops[imageIndex] || "" : "";
  const imageUrl = safeMediaUrl(picked || cover, env);
  if (!imageUrl) {
    return errorResponse(404, "Movie image not found");
  }

  const upstream = await fetchImpl(imageUrl.toString(), {
    headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
    redirect: "follow",
  });
  if (!upstream.ok) {
    return errorResponse(404, "Movie image not found");
  }
  const decoded = await decodeImageBody(upstream.body);
  const headers = new Headers({
    // 图片内容基本不变：长缓存 + 过期后仍可先用旧图，滚动列表时不再反复等待。
    "cache-control": "public, max-age=604800, stale-while-revalidate=86400",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
  });
  headers.set(
    "content-type",
    imageContentType(
      imageUrl,
      upstream.headers.get("content-type"),
      decoded.contentType,
    ),
  );
  for (const name of ["etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  const response = new Response(request.method === "HEAD" ? null : decoded.body, {
    status: upstream.status,
    headers,
  });
  if (edgeCache && cacheKeyRequest && response.ok) {
    // 写入边缘缓存放在响应之后，不额外拖慢这一次请求。
    try {
      edgeCache.put(cacheKeyRequest, response.clone()).catch(() => {});
    } catch {}
  }
  return response;
}

async function subtitleResponse(id, index, request, env, fetchImpl, token) {
  try {
    // 首选:详情/起播信息里登记过的 sid -> 直接用真实地址,省掉一次字幕列表解析。
    const requestUrl = new URL(request.url);
    let subtitle = subtitleFromToken(requestUrl.searchParams.get("sid"), id);
    if (!subtitle) {
      // 兜底(令牌过期 / 换了 Worker 实例):按序号重新解析字幕列表。
      const movie = await getMovieCached(id, env, fetchImpl, token);
      const subtitles = await resolveSubtitlesCached(movie, env, fetchImpl);
      const resolved = subtitles[index - 2] || subtitles[index - 1];
      if (!resolved) {
        return errorResponse(404, "Movie subtitle not found");
      }
      subtitle = {
        itemId: String(id),
        url: resolved.url,
        codec: resolved.codec,
        title: resolved.title,
      };
    }

    // 直连字幕 CDN 优先(实测 0.2s 左右),拿到就先返回;
    // 直连不通才回退上游代下接口,不会因为直连失败影响播放。
    const fetched = await cachedSubtitleBody(subtitle, env, fetchImpl);
    if (!fetched) {
      return errorResponse(404, "Movie subtitle not found");
    }

    const codec = subtitleStreamCodec(subtitle);
    const contentType = codec === "vtt"
      ? "text/vtt; charset=utf-8"
      : "application/x-subrip; charset=utf-8";
    return new Response(request.method === "HEAD" ? null : fetched.bytes, {
      status: 200,
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=3600",
        "content-disposition": 'inline; filename="subtitle.' + codec + '"',
        "content-type": contentType,
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return errorResponse(502, error instanceof Error ? error.message : "Movie subtitle unavailable");
  }
}

async function streamResponse(id, request, env, fetchImpl, token, ctx = null) {
  if (!token && !guestAccessEnabled(env)) {
    return errorResponse(401, "Emby token is required for playback");
  }

  try {
    const requestUrl = new URL(request.url);
    const suppliedSourceValue = ["source", "sourceUrl", "source_url", "url"]
      .map((name) => requestUrl.searchParams.get(name))
      .find(Boolean);
    const suppliedSource = safeMediaUrl(suppliedSourceValue, env);

    const triedSources = new Set();
    let lastStatus = 404;
    // “拿到上游响应头”的总预算：多线路逐条换线时共用，避免所有线路都挂起时
    // 请求无限延长。重试一轮前会重置。
    let streamHeadersDeadline = Date.now() +
      positiveEnvMilliseconds(
        env,
        "STREAM_HEADERS_BUDGET_MS",
        STREAM_HEADERS_BUDGET_MS,
      );
    const tryVideo = async (video) => {
      const candidates = [video, ...(video?.alternates || [])].filter(Boolean);
      for (const candidate of candidates) {
        if (candidate.inlinePlaylist) {
          const inlineUrl = `${upstreamOrigin(env)}/${encodeURIComponent(id)}.m3u8`;
          const playlist = rewriteHlsManifestCached(
            candidate.inlinePlaylist,
            inlineUrl,
            request.url,
            0,
          );
          return new Response(
            request.method === "HEAD" ? null : playlist,
            {
              status: 200,
              headers: {
                "access-control-allow-origin": "*",
                "access-control-expose-headers":
                  "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
                "cache-control": "no-store",
                "content-disposition": `inline; filename="${encodeURIComponent(id)}.m3u8"`,
                "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
                "x-content-type-options": "nosniff",
              },
            },
          );
        }

        const sourceUrl = safeMediaUrl(candidate.sourceUrl, env);
        if (!sourceUrl || triedSources.has(sourceUrl.toString())) {
          continue;
        }
        triedSources.add(sourceUrl.toString());
        const hlsManifest = isHlsManifestSource(
          sourceUrl.toString(),
          candidate.sourceType || "",
        );
        const upstream = await fetchMediaUpstreamResponse(
          request,
          sourceUrl.toString(),
          env,
          fetchImpl,
          { hlsManifest, headersDeadline: streamHeadersDeadline },
        );
        if (
          !upstream.ok &&
          (upstream.status === 403 ||
            upstream.status === 404 ||
            upstream.status === 410 ||
            upstream.status === 429 ||
            upstream.status >= 500)
        ) {
          lastStatus = upstream.status;
          await upstream.body?.cancel().catch(() => {});
          continue;
        }

        const response = await proxyMediaResponse(
          upstream,
          sourceUrl.toString(),
          request,
          env,
          0,
          { fetchImpl, ctx },
        );
        response.headers.set(
          "content-disposition",
          `inline; filename="${encodeURIComponent(id)}.${/mpegurl|m3u8/i.test(candidate.sourceType || candidate.sourceUrl) || isHlsResponse(upstream, sourceUrl) ? "m3u8" : "mp4"}"`,
        );
        if (!response.headers.has("content-type")) {
          response.headers.set("content-type", candidate.sourceType || "video/mp4");
        }
        return response;
      }
      return null;
    };

    if (suppliedSource) {
      const response = await tryVideo({
        sourceUrl: suppliedSource.toString(),
        sourceType: safeMediaContentType(requestUrl.searchParams.get("sourceType")),
      });
      if (response) {
        return response;
      }
    }

    const movieForStream = await getMovieCached(id, env, fetchImpl, token);
    const streamPartial = { video: null };
    let streamPartialSignal = null;
    const streamPartialReady = new Promise((resolve) => {
      streamPartialSignal = resolve;
    });
    const streamResolveTask = resolveVideoCached(
      movieForStream,
      env,
      fetchImpl,
      ctx,
      {
        onPartial: (video) => {
          streamPartial.video = video;
          if (streamPartialSignal) {
            try {
              streamPartialSignal();
            } catch {
              // 唤醒失败不影响解析。
            }
          }
        },
      },
    );
    let resolvedVideo = null;
    // 与 resolveVideoForResponse 同样“不等自建补源收尾”：公共线路一到就用它
    // 起播，避免客户端点播放后长时间收不到任何字节而弹
    // “Connection timeout, try again later”。补源在后台继续跑并写缓存。
    const streamEarly = await withTimeout(
      Promise.race([
        streamResolveTask.then(
          (video) => ({ kind: "done", video }),
          () => ({ kind: "unfinished" }),
        ),
        streamPartialReady.then(
          () => new Promise((resolve) => {
            setTimeout(() => resolve({ kind: "partial" }), 300);
          }),
        ),
      ]),
      positiveEnvMilliseconds(
        env,
        "STREAM_RESOLVE_BUDGET_MS",
        STREAM_RESOLVE_BUDGET_MS,
      ),
    ).catch(() => null);
    if (streamEarly && streamEarly.kind === "done") {
      resolvedVideo = streamEarly.video;
    } else {
      // 快照已到但补源没收尾，或预算彻底用尽：后台继续跑完并写缓存。
      // 本次先用已经解析出的线路试播（有就立即播放），客户端重试时命中缓存。
      // 必须“有界登记”：解析链（解析器合并 + 自建补源 + 校验，最坏 15s）无界
      // 挂在 waitUntil 上时会把 isolate 吊到 Cloudflare 的 30 秒上限，同 colo
      // 的邻近请求随即被判 503 / 1102。预算内没跑完就放掉 waitUntil。
      keepAliveBounded(streamResolveTask, ctx);
      resolvedVideo = isUsableResolvedVideo(streamPartial.video)
        ? streamPartial.video
        : await peekPartialResolvedVideo(movieForStream, env);
    }
    const response = await tryVideo(selectedPlaybackVideo(resolvedVideo, id, requestUrl));
    if (response) {
      return response;
    }
    // 缓存里那份直链已经失效（媒体源拒绝）：清掉缓存重新解析一次再试，
    // 避免“一个人遇到过期的地址，之后所有人都用不了”。
    if (resolvedVideo) {
      await forgetResolveVideoCache(movieForStream, env);
      triedSources.clear();
      // 这是“上一次拿到的直链已经失效/上游不回响应头”的补救机会：
      // 重新给一份换线预算，让重新解析出来的线路有机会真的连上。
      streamHeadersDeadline = Date.now() +
        positiveEnvMilliseconds(
          env,
          "STREAM_HEADERS_BUDGET_MS",
          STREAM_HEADERS_BUDGET_MS,
        );
      let retriedVideo = null;
      try {
        retriedVideo = await withTimeout(
          resolveVideoCached(movieForStream, env, fetchImpl, ctx),
          positiveEnvMilliseconds(
            env,
            "STREAM_RESOLVE_RETRY_BUDGET_MS",
            STREAM_RESOLVE_RETRY_BUDGET_MS,
          ),
        );
      } catch {
        retriedVideo = null;
      }
      const retriedResponse = await tryVideo(selectedPlaybackVideo(retriedVideo, id, requestUrl));
      if (retriedResponse) {
        return retriedResponse;
      }
    }
    return errorResponse(
      lastStatus === 404 ? 404 : 502,
      "No playable video source was found",
    );
  } catch (error) {
    return errorResponse(502, error instanceof Error ? error.message : "Video source unavailable");
  }
}

// /getav/<id>?source=<真实地址> 是 GetAV 的“MemoJav 式”短链：
//   - 兼容 UA（浏览器/VLC/Emby/Infuse/ExoPlayer/Lavf）直接 302 到上游，
//     HLS 清单和分片都不经过 Worker，实现零媒体流量；
//   - 不兼容 UA（okhttp/curl/未知客户端）302 回同源 /emby-media/ 代理，
//     由代理统一改写 User-Agent/Referer，避免上游 403。
// 路由本身不做解析，真实地址由 MediaSource 构造时带过来，因此没有额外回源。
function getavRedirectResponse(request, env, requestUrl) {
  const sourceValue = requestUrl.searchParams.get("source") ||
    requestUrl.searchParams.get("sourceUrl") ||
    "";
  const sourceUrl = safeMediaUrl(sourceValue, env);
  if (!sourceUrl || !isGetavMediaSourceUrl(sourceUrl.toString())) {
    return errorResponse(400, "GetAV source URL is required");
  }

  const userAgent = clientUserAgent(request);
  if (getavClientAllowsDirectRedirect(userAgent)) {
    return new Response(null, {
      status: 302,
      headers: {
        location: sourceUrl.toString(),
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    });
  }

  // 代理兜底：保持和 /Videos/{id}/stream 完全相同的上游请求头与 HLS 重写逻辑，
  // 只把入口换成 /emby-media/。
  const proxyUrl = new URL(
    publicRoutePath(requestUrl, "/emby-media/"),
    requestUrl,
  );
  proxyUrl.searchParams.set("url", sourceUrl.toString());
  proxyUrl.searchParams.set("depth", "0");
  proxyUrl.searchParams.set("hls", "1");
  const sourceType = String(requestUrl.searchParams.get("sourceType") || "");
  if (sourceType) {
    proxyUrl.searchParams.set("sourceType", sourceType);
  }
  if (isHlsManifestSource(sourceUrl.toString(), sourceType)) {
    proxyUrl.searchParams.set("kind", "manifest");
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: proxyUrl.toString(),
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

// /direct/<id>?source=<MP4> 只用于已经确认允许跨域直连的上游。路由本身
// 不发起上游请求，也不会把任意 URL 变成开放重定向：主机、协议和媒体类型
// 都必须通过 directMediaRedirectProfile 的白名单校验。
function directMediaRedirectResponse(request, env, requestUrl) {
  const sourceValue = requestUrl.searchParams.get("source") ||
    requestUrl.searchParams.get("sourceUrl") ||
    "";
  const sourceType = String(requestUrl.searchParams.get("sourceType") || "");
  const sourceUrl = safeMediaUrl(sourceValue, env);
  if (
    !sourceUrl ||
    !directMediaRedirectProfile(sourceUrl.toString(), sourceType)
  ) {
    return errorResponse(400, "Direct MP4 source URL is required");
  }

  return new Response(null, {
    status: 302,
    headers: {
      location: sourceUrl.toString(),
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

function isHandledPath(path) {
  return (
    path === GETAV_REDIRECT_ROUTE ||
    path.startsWith(`${GETAV_REDIRECT_ROUTE}/`) ||
    path === DIRECT_MEDIA_REDIRECT_ROUTE ||
    path.startsWith(`${DIRECT_MEDIA_REDIRECT_ROUTE}/`) ||
    path === "/System/Info/Public" ||
    path === "/System/Info" ||
    path === "/System/Endpoint" ||
    path === "/System/Configuration" ||
    path === "/Users/Public" ||
    path === "/Users/AuthenticateByName" ||
    path === "/Users" ||
    path === "/Users/Me" ||
    path === "/Users/bbjavdb-user" ||
    path === "/Users/bbjavdb-user/Views" ||
    path === "/Library/VirtualFolders" ||
    path === "/Library/VirtualFolders/Query" ||
    path === "/Library/MediaFolders" ||
    path === "/Items" ||
    path === "/Items/Root" ||
    path === "/Items/Latest" ||
    path === "/Items/Resume" ||
    path === "/Items/Filters" ||
    path === "/Items/Filters2" ||
    path === "/UserViews" ||
    path === "/Shows/NextUp" ||
    path === "/Shows/Upcoming" ||
    path === "/Movies/Recommendations" ||
    path === "/Genres" ||
    path === "/Studios" ||
    path === "/Persons" ||
    /^\/Persons\/[^/]+$/i.test(path) ||
    path === "/SearchHints" ||
    path === "/Search/Hints" ||
    path === "/Sessions" ||
    path === "/Sessions/Capabilities" ||
    path === "/Sessions/Capabilities/Full" ||
    path === "/Sessions/Viewing" ||
    path === "/Sessions/Playing" ||
    path === "/Sessions/Playing/Progress" ||
    path === "/Sessions/Playing/Stopped" ||
    path === "/DisplayPreferences/usersettings" ||
    path === "/Branding/Configuration" ||
    path === "/Startup/Configuration" ||
    path === "/Items/Counts" ||
    path === "/Suggestions" ||
    path === "/LiveTv/Programs/Recommended" ||
    path === "/Channels" ||
    path === "/Trailers" ||
    path === "/Artists/AlbumArtists" ||
    /^\/Users\/[^/]+$/i.test(path) ||
    /^\/Users\/[^/]+\/GroupingOptions$/i.test(path) ||
    /^\/Users\/[^/]+\/Views$/i.test(path) ||
    /^\/Users\/[^/]+\/Suggestions$/i.test(path) ||
    /^\/Users\/[^/]+\/Items(?:\/|$)/i.test(path) ||
    /^\/Users\/[^/]+\/(?:PlayedItems|UnplayedItems|PlayingItems|FavoriteItems)(?:\/[^/]+(?:\/Delete)?)?$/i.test(path) ||
    /^\/Users\/[^/]+\/Resume(?:\/[^/]+)?$/i.test(path) ||
    /^\/User(?:Played|Favorite)Items\/[^/]+$/i.test(path) ||
    path.toLowerCase().startsWith("/items/") ||
    path.toLowerCase().startsWith("/videos/") ||
    isLocalMediaPath(path)
  );
}

async function userForRequest(request, url, env) {
  const token = getToken(request, url);
  if (token && token !== guestToken(env)) {
    const username = await lookupSessionUsername(env, token);
    if (username) {
      return virtualUser(env, username, true);
    }
  }
  return virtualUser(env, undefined, guestAccessEnabled(env) ? false : true);
}

function notFoundPage() {
  return new Response(
    "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>404 Not Found</title>" +
      "<body style=\"font-family:system-ui,-apple-system,sans-serif;text-align:center;padding-top:14vh;color:#444\">" +
      "<h1 style=\"font-size:64px;margin:0\">404</h1><p>Not Found</p></body></html>",
    {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

// 识别“浏览器直接打开网页”的请求：限制浏览器访问，直接返回 404。
// EMBY 客户端（APP/TV/第三方）走的接口请求不会被拦截。
function browserPageBlocked(request) {
  const mode = String(request.headers.get("sec-fetch-mode") || "");
  if (mode === "navigate" || mode === "nested-navigate") {
    return true;
  }
  const accept = String(request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

// 媒体投递类请求（播放/字幕/图片/下载）：URL 自带 api_key，播放器不带设备头，跳过设备校验
function isMediaDeliveryPath(path) {
  return (
    path.startsWith("/Videos/") ||
    /^\/Items\/[^/]+\/Images\//i.test(path) ||
    /^\/Items\/[^/]+\/Download$/i.test(path) ||
    isLocalMediaPath(path)
  );
}

// token 绑定登录设备：非媒体接口从别的设备使用同一 token 一律 401
async function deviceBindingFailure(request, url, env, path) {
  // 登录 / 切换账号的请求不应被旧 token 的设备绑定拦住
  if (path === "/Users/AuthenticateByName") {
    return null;
  }
  const token = getToken(request, url);
  if (!token || token === guestToken(env)) {
    return null;
  }
  if (isMediaDeliveryPath(path)) {
    return null;
  }
  // 播放进度上报/已播标记来自播放器，放行并允许带 token 上报，不做设备绑定拦截
  if (/^\/(?:Sessions\/Playing(?:\/Progress|\/Stopped)?|Items\/[^/]+\/UserData|Items\/[^/]+\/HideFromResume|Users\/[^/]+\/(?:PlayedItems|UnplayedItems|PlayingItems|FavoriteItems)\/[^/]+(?:\/Delete)?)$/i.test(path)) {
    return null;
  }
  const record = await lookupSessionRecord(env, token);
  if (!record || !record.deviceId) {
    return null; // 旧版未绑定/无法识别的 token：放行，重新登录后即绑定
  }
  const deviceId = requestDeviceId(request);
  if (!deviceId) {
    return errorResponse(401, "无法验证设备，请重新登录后再试");
  }
  if (deviceId !== record.deviceId) {
    return errorResponse(401, "Token 与登录设备不匹配（禁止跨设备使用），请重新登录");
  }
  return null;
}

// 从删除类请求的路径里猜出条目 Id。不同客户端写法差异很大：
//   /Users/{uid}/PlayedItems/{id}
//   /Users/{uid}/Items/{id}/UserData
//   /Items/{id}/UserData
//   /Users/{uid}/Items/Resume/{id}
const DELETE_PATH_KEYWORDS = new Set([
  "users",
  "items",
  "useritems",
  "videos",
  "emby",
  "me",
  "userdata",
  "playeditems",
  "unplayeditems",
  "playingitems",
  "favoriteitems",
  "hidefromresume",
  "resume",
  "sessions",
  "playing",
  "stopped",
  "progress",
  "viewing",
  "download",
  "delete",
  "remove",
  "stop",
  "start",
  "stream",
  "streaming",
  "original",
  "playback",
]);

function deleteTargetIdFromPath(path) {
  const segments = String(path || "")
    .split("?")[0]
    .split("/")
    .filter(Boolean);
  const candidates = [];
  for (const segment of segments) {
    let value = segment;
    try {
      value = decodeURIComponent(segment);
    } catch {
      value = segment;
    }
    if (value && !DELETE_PATH_KEYWORDS.has(value.toLowerCase())) {
      candidates.push(value);
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : "";
}

// 各客户端“标记已播/未播 / 移除播放记录 / 从继续观看中移除 / 取消收藏”的写法五花八门
// （/PlayedItems、/UnplayedItems、/UserData、/UserPlayedItems …），这里统一成一套
// “条目级用户数据”处理，避免客户端拿到 404。
async function applyItemUserDataAction(itemId, action, request, env, token, fetchImpl = fetch) {
  const method = request.method;
  const state = await readPlaybackState(env, token);
  const existing = state[itemId];
  const isMarkAction =
    action === "playeditems" || action === "unplayeditems" || action === "favoriteitems";
  if (method === "DELETE" && (action === "playingitems" || action === "userdata")) {
    // 结束播放 / 移除续播记录：整条删掉，条目立刻从“继续观看”消失；
    // 同时立墓碑（单独存储），抑制客户端随后补发的残留上报。
    await removePlaybackRecordById(env, fetchImpl, token, state, itemId);
    await writePlaybackState(env, state, token);
    return userDataForRecord(undefined);
  }
  if (action === "playeditems" && method === "DELETE") {
    // “标记未播放 / 删除观看记录”也必须走墓碑，否则客户端刷新后迟到的
    // 进度上报会立刻把记录重新创建出来。
    await removePlaybackRecordById(env, fetchImpl, token, state, itemId);
    await writePlaybackState(env, state, token);
    return userDataForRecord(undefined);
  }
  if (action === "unplayeditems") {
    // “标记未播放”等于把条目移出继续观看，按移除处理（同样立墓碑）。
    await removePlaybackRecordById(env, fetchImpl, token, state, itemId);
    await writePlaybackState(env, state, token);
    return userDataForRecord(state[itemId]);
  }
  if (action === "userdata" && (method === "POST" || method === "PUT")) {
    // 部分客户端不用 DELETE，而是向 UserData 回写 PlaybackPositionTicks=0
    // 来清掉续播；这也必须立墓碑，否则紧接着补发的旧进度会再次把它带回列表。
    await removePlaybackRecordById(env, fetchImpl, token, state, itemId);
    await writePlaybackState(env, state, token);
    return userDataForRecord(state[itemId]);
  }
  if (!existing && !isMarkAction) {
    // 本来就没有这条记录，就别凭空写一条（例如重复“结束播放”）。
    return userDataForRecord(existing);
  }
  if (action !== "favoriteitems" && await playbackWriteSuppressed(env, token, itemId, {
    explicit: action === "playeditems" && method !== "DELETE",
    playedToCompletion: action === "playeditems" && method !== "DELETE",
  })) {
    return userDataForRecord(state[itemId]);
  }
  const record = existing || {
    itemId,
    positionTicks: 0,
    played: false,
    playCount: 0,
    lastPlayedDate: "",
  };
  record.itemId = itemId;
  if (action === "playeditems") {
    if (method === "DELETE") {
      record.played = false;
      record.positionTicks = 0;
    } else {
      record.played = true;
      record.positionTicks = 0;
      record.playCount = Math.max(0, Math.floor(Number(record.playCount) || 0)) + 1;
      record.lastPlayedDate = new Date().toISOString();
    }
  } else if (action === "favoriteitems") {
    record.favorite = method !== "DELETE";
  } else {
    // UserData / Resume / Progress：按“清掉续播进度”处理。
    record.positionTicks = 0;
  }
  state[itemId] = record;
  await writePlaybackState(env, state, token);
  return userDataForRecord(record);
}

// 路径里能看出客户端想做哪种操作时就照做，看不出就当成“移除续播记录”。
function fallbackItemAction(path) {
  const lower = String(path || "").toLowerCase();
  if (lower.includes("unplayed")) return "unplayeditems";
  if (lower.includes("played")) return "playeditems";
  if (lower.includes("favorite")) return "favoriteitems";
  if (lower.includes("playing") || lower.includes("progress") || lower.includes("stopped")) return "playingitems";
  return "userdata";
}

// 从路径里取条目 Id：跳过用户 Id（/Users/{uid}/… 里的那一段），
// 免得把用户名当成影片 Id 去改记录。
function fallbackTargetId(path) {
  const segments = String(path || "").split("?")[0].split("/").filter(Boolean);
  const candidates = [];
  for (let i = 0; i < segments.length; i += 1) {
    const previous = (segments[i - 1] || "").toLowerCase();
    let value = segments[i];
    try {
      value = decodeURIComponent(value);
    } catch {
      value = segments[i];
    }
    if (!value) continue;
    if (DELETE_PATH_KEYWORDS.has(value.toLowerCase())) continue;
    if (previous === "users" || previous === "me") continue;
    candidates.push(value);
  }
  return candidates.length ? candidates[candidates.length - 1] : "";
}

function batchDeleteItemIds(url) {
  const ids = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!/^(?:ids|itemids|itemid)$/i.test(key)) {
      continue;
    }
    const decoded = safeDecodeComponent(value);
    for (const part of decoded.split(/[,\s]+/)) {
      const itemId = part.trim();
      if (itemId) {
        ids.push(itemId);
      }
    }
  }
  return [...new Set(ids)];
}

// Emby 部分客户端不是按单条路径删除，而是批量请求：
// DELETE /Users/{uid}/Items/Resume?Ids=xxx 或 DELETE /Items?Ids=xxx。
// 这些路径平时会被列表读取分支接住，所以必须在读取前处理。
async function handleBatchPlaybackDelete(path, request, env, url, fetchImpl = fetch) {
  const method = request.method;
  const isBatchPath = /^\/Items(?:\/(?:Resume|Delete|Remove))?$/i.test(path);
  const canDelete = method === "DELETE" || method === "POST" || method === "PUT";
  if (!isBatchPath || !canDelete) {
    return null;
  }
  const itemIds = batchDeleteItemIds(url);
  if (!itemIds.length) {
    return null;
  }

  const token = getToken(request, url);
  const state = await readPlaybackState(env, token);
  for (const itemId of itemIds.slice(0, 200)) {
    await removePlaybackRecordById(env, fetchImpl, token, state, itemId);
  }
  await writePlaybackState(env, state, token);
  return noContentResponse();
}

// 兜底：只要是针对某一个条目的增删改，就当作成功处理，
// 避免客户端在“移除播放记录 / 继续观看”时报 404。
async function handleFallbackDelete(path, request, env, url, fetchImpl = fetch) {
  const method = request.method;
  if (method !== "DELETE" && method !== "POST" && method !== "PUT") {
    return null;
  }
  const requestPath = String(path || "");
  const looksLikeItemDelete = /^\/(?:Users|UserItems|Items|Videos|Sessions|emby-media)\//i.test(requestPath);
  if (method === "DELETE") {
    const targetId = deleteTargetIdFromPath(requestPath);
    if (!looksLikeItemDelete && !targetId) {
      return null;
    }
    if (targetId) {
      const token = getToken(request, url);
      await applyItemUserDataAction(targetId, fallbackItemAction(requestPath), request, env, token, fetchImpl);
    }
    return noContentResponse();
  }
  // POST/PUT 只在“看得出是在改某条目的用户数据”时兜底，
  // 免得把 PlaybackInfo 之类的正常接口也吞掉。
  const hasDataHint = /(userdata|played|unplayed|playing|progress|favorite|resume|stop|delete|remove)/i.test(requestPath);
  const targetId = fallbackTargetId(requestPath);
  if (!hasDataHint || (!targetId && !looksLikeItemDelete)) {
    return null;
  }
  if (targetId) {
    const token = getToken(request, url);
    await applyItemUserDataAction(targetId, fallbackItemAction(requestPath), request, env, token, fetchImpl);
  }
  return noContentResponse();
}

async function handleEmbyInternal(request, env = {}, fetchImpl = fetch, ctx = null) {
  // 有的入口会把 ExecutionContext 当第三个参数传进来(这样才有 waitUntil 可用),
  // 这里做个兼容:识别到就把它当成 ctx。
  if (ctx === null && fetchImpl && typeof fetchImpl.waitUntil === "function") {
    ctx = fetchImpl;
    fetchImpl = fetch;
  }
  const url = new URL(request.url);
  // 记下客户端访问用的域名：边缘缓存的键必须落在当前站点上。
  edgeCacheOrigin = url.origin;
  applyResolveDebugEnv(env);
  applyMediaStreamEnv(env);
  applyHlsVirtualSplitEnv(env);
  if (browserPageBlocked(request)) {
    return notFoundPage();
  }
  const requestPath = routePath(request.url);
  if (requestPath === "/" && /^\/emby\/?$/i.test(url.pathname)) {
    return jsonResponse(systemInfo(request.url, env));
  }
  if (!isHandledPath(requestPath)) {
    // 删除类请求（移除播放记录/收藏）先按“删除即成功”兜底，避免客户端 404。
    const earlyFallbackDelete = await handleFallbackDelete(requestPath, request, env, url, fetchImpl);
    if (earlyFallbackDelete) {
      return earlyFallbackDelete;
    }
    if (isEmbyClientRequest(request)) {
      console.error(JSON.stringify({
        message: "Unhandled Emby endpoint",
        method: request.method,
        path: requestPath,
      }));
      return errorResponse(404, `Emby endpoint not found: ${request.method} ${requestPath}`);
    }
    return null;
  }
  const path = normalizeClientPath(requestPath);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
        "access-control-allow-headers": "*",
      },
    });
  }

  if (path === GETAV_REDIRECT_ROUTE || path.startsWith(`${GETAV_REDIRECT_ROUTE}/`)) {
    return getavRedirectResponse(request, env, url);
  }
  if (
    path === DIRECT_MEDIA_REDIRECT_ROUTE ||
    path.startsWith(`${DIRECT_MEDIA_REDIRECT_ROUTE}/`)
  ) {
    return directMediaRedirectResponse(request, env, url);
  }

  const deviceFailure = await deviceBindingFailure(request, url, env, path);
  if (deviceFailure) {
    return deviceFailure;
  }

  if (path === "/System/Info/Public" || path === "/System/Info") {
    return jsonResponse(systemInfo(request.url, env), 200, {
      "x-emby-build": SERVER_BUILD_ID,
      "x-bbjavdb-build": SERVER_BUILD_ID,
    });
  }
  if (path === "/System/Endpoint") {
    return jsonResponse({ IsLocal: false, IsInNetwork: false });
  }
  if (path === "/System/Configuration") {
    return jsonResponse({ EnableFolderView: true });
  }
  if (path === "/Branding/Configuration" || path === "/Startup/Configuration") {
    return jsonResponse({});
  }
  if (path === "/Users/Public") {
    // 访客模式默认开启时返回这个无密码账号，客户端可自动登录；
    // 显式关闭访客模式时不泄露任何用户，必须手动输入账号密码。
    return jsonResponse(guestAccessEnabled(env) ? [virtualUser(env)] : []);
  }
  if (path === "/Users") {
    const currentUser = await userForRequest(request, url, env);
    const hasToken = Boolean(getToken(request, url));
    return jsonResponse(hasToken ? [currentUser] : []);
  }
  if (path === "/Users/AuthenticateByName") {
    return authenticate(request, env, fetchImpl);
  }
  if (path === "/Users/Me" || /^\/Users\/[^/]+$/i.test(path)) {
    return jsonResponse(await userForRequest(request, url, env));
  }
  if (/^\/Users\/[^/]+\/GroupingOptions$/i.test(path)) {
    return jsonResponse([]);
  }
  if (/^\/Users\/[^/]+\/Views$/i.test(path) || path === "/UserViews") {
    return jsonResponse(itemQuery(
      LIBRARIES.map((library) => libraryView(library, env)),
    ));
  }
  if (path === "/Library/MediaFolders") {
    return jsonResponse(itemQuery(
      LIBRARIES.map((library) => libraryView(library, env)),
    ));
  }
  if (path === "/Library/VirtualFolders") {
    return jsonResponse(LIBRARIES.map(virtualFolder));
  }
  if (path === "/Library/VirtualFolders/Query") {
    return jsonResponse(itemQuery(LIBRARIES.map(virtualFolder)));
  }
  if (path === "/Sessions") {
    return jsonResponse([]);
  }
  if (path === "/DisplayPreferences/usersettings") {
    return jsonResponse(displayPreferences(url));
  }
  if (
    path === "/Sessions/Capabilities" ||
    path === "/Sessions/Capabilities/Full" ||
    path === "/Sessions/Viewing"
  ) {
    return noContentResponse();
  }
  if (
    path === "/Sessions/Playing" ||
    path === "/Sessions/Playing/Progress" ||
    path === "/Sessions/Playing/Stopped"
  ) {
    // 播放进度 / 停止上报属于“尽力而为”的旁路上报：真正的状态在写入内存后
    // 已经可用，持久化（D1）偶发失败不应该让客户端收到 503——用户看到的就是
    // “退出播放就报错”。这里把异常降级为日志，仍然返回 204 让客户端正常退出，
    // 墓碑 + 内存态仍能挡住迟到脏写，保证删除记录不会被旧上报带回来。
    try {
      await recordPlaybackEvent(path, request, env);
    } catch (error) {
      console.error(JSON.stringify({
        message: "Playback event persistence failed",
        path,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    return noContentResponse();
  }

  const token = getToken(request, url);
  const batchPlaybackDelete = await handleBatchPlaybackDelete(path, request, env, url, fetchImpl);
  if (batchPlaybackDelete) {
    return batchPlaybackDelete;
  }
  if (path === "/Items/Root") {
    return jsonResponse(rootItem(env));
  }
  if (path === "/Items") {
    try {
      const query = new URLSearchParams(url.search);
      query.requestUrl = request.url;
      // 收藏页（Filters=IsFavorite / IsFavorite=true）：只回收藏过的影片和演员。
      if (wantsFavoriteOnly(query)) {
        return jsonResponse(await favoriteItemsPage(query, env, fetchImpl, token));
      }
      const bridgeOrigin = String(env.JAVDB_SEARCH_BRIDGE_ORIGIN || "").trim();
      if (bridgeOrigin && (query.get("SearchTerm") || query.get("searchTerm"))) {
        try {
          const bridgeUrl = new URL("/emby/Items", bridgeOrigin);
          bridgeUrl.search = url.search;
          const bridgeResponse = await fetchImpl(bridgeUrl.toString(), {
            headers: { accept: "application/json" },
          });
          if (bridgeResponse.ok) {
            const bridged = await bridgeResponse.json();
            if (Array.isArray(bridged?.Items)) {
              const workerState = await readPlaybackState(env, token);
              bridged.Items = bridged.Items.map((item) => {
                const workerItem = {
                  ...item,
                  UserData: userDataForRecord(workerState[item.Id]),
                };
                return attachPlaybackUserData(workerItem, workerState);
              });
              return jsonResponse(bridged);
            }
            console.warn(JSON.stringify({
              message: "Pages search bridge returned an invalid payload",
              status: bridgeResponse.status,
            }));
          } else {
            const bridgeErrorBody = await bridgeResponse.text();
            console.warn(JSON.stringify({
              message: "Pages search bridge returned an error",
              status: bridgeResponse.status,
              body: bridgeErrorBody.slice(0, 240),
            }));
          }
        } catch (error) {
          console.warn(JSON.stringify({
            message: "Pages search bridge request failed",
            error: error instanceof Error ? error.message : String(error),
          }));
          // Fall back to the local resolver if the optional Pages search bridge is down.
        }
      }
      // 点击演员后的“该演员出演作品”列表：客户端会带 PersonIds=person:<演员名>。
      // 走专门的演员检索，只返回可播放作品；没有 PersonIds 才是普通浏览/搜索。
      if (query.has("PersonIds") && !query.get("SearchTerm")) {
        const personResult = await personMoviesPage(query, env, fetchImpl, token);
        const personState = await readPlaybackState(env, token);
        personResult.Items = personResult.Items.map((item) =>
          attachPlaybackUserData({ ...item, Path: item.Path }, personState),
        );
        prewarmSearchResults(personResult, env, fetchImpl, ctx);
        return jsonResponse(personResult);
      }
      // 点击“类别 / 标签 / 片商 / 系列”后的列表：客户端会带
      // GenreIds / TagIds / StudioIds / SeriesId（或名称形式的 Genres / Tags / Studios）回来。
      // 这里统一还原成名字，再走和演员一样的回源搜索，同样只返回可播放作品。
      if (!query.get("SearchTerm") && !query.has("PersonIds")) {
        const collectionName = collectionFilterName(query);
        if (collectionName) {
          const collectionResult = await collectionMoviesPage(
            query,
            env,
            fetchImpl,
            token,
            collectionName,
          );
          const collectionState = await readPlaybackState(env, token);
          collectionResult.Items = collectionResult.Items.map((item) =>
            attachPlaybackUserData({ ...item, Path: item.Path }, collectionState),
          );
          prewarmSearchResults(collectionResult, env, fetchImpl, ctx);
          return jsonResponse(collectionResult);
        }
      }
      // 有些客户端用“批量取条目”的方式打开详情（/Items?Ids=xxx）。
      // 这里也要带上标签 / 演员 / 片商 / 系列，否则详情页看起来就是“什么都没有”。
      const batchIdsParam = query.get("Ids");
      if (batchIdsParam && !query.get("SearchTerm")) {
        const wantedIds = String(batchIdsParam)
          .split(",")
          .map((value) => safeDecodeComponent(value.trim()))
          .filter(Boolean);
        if (wantedIds.length) {
          const batchState = await readPlaybackState(env, token);
          const batchItems = [];
          for (const wantedId of wantedIds.slice(0, 100)) {
            const batchItem = await movieItemById(
              wantedId,
              request.url,
              env,
              fetchImpl,
              token,
              batchState,
            );
            if (batchItem) {
              batchItems.push(attachPlaybackUserData(batchItem, batchState));
            }
          }
          return jsonResponse(itemQuery(batchItems));
        }
      }
      const result = await getMoviePage(query, env, fetchImpl, token);
      const userDataState = await readPlaybackState(env, token);
      result.Items = result.Items.map((item) => attachPlaybackUserData({ ...item, Path: item.Path }, userDataState));
      if (query.get("SearchTerm") || query.get("searchTerm")) {
        prewarmSearchResults(result, env, fetchImpl, ctx);
      }
      return jsonResponse(result);
    } catch (error) {
      return errorResponse(502, error instanceof Error ? error.message : "Movie catalog unavailable");
    }
  }
  if (path === "/Items/Latest") {
    try {
      const query = new URLSearchParams(url.search);
      query.set("StartIndex", "0");
      query.requestUrl = request.url;
      const result = await getMoviePage(query, env, fetchImpl, token);
      const userDataState = await readPlaybackState(env, token);
      return jsonResponse(result.Items.map((item) => attachPlaybackUserData(item, userDataState)));
    } catch (error) {
      return errorResponse(502, error instanceof Error ? error.message : "Latest movies unavailable");
    }
  }
  if (path === "/Items/Resume") {
    try {
      const resumeState = await readPlaybackState(env, token);
      const resumeLimit = Math.min(
        PLAYBACK_MAX_RESUME_ITEMS,
        Math.max(1, Number(url.searchParams.get("Limit")) || PLAYBACK_MAX_RESUME_ITEMS),
      );
      const candidates = Object.values(resumeState)
        .filter((record) => record && record.itemId && !record.played && Number(record.positionTicks) > 0)
        .sort((a, b) => String(b.lastPlayedDate || "").localeCompare(String(a.lastPlayedDate || "")));
      const resumeItems = [];
      let stateChanged = false;
      for (const record of candidates) {
        if (resumeItems.length >= resumeLimit) break;
        // 优先用播放时上报过的总时长判断是否已基本看完；没有才回源影片数据。
        const recordRuntime = Math.max(0, Number(record.runTimeTicks) || 0);
        if (recordRuntime > 0 && isPlaybackFinished(record, recordRuntime)) {
          record.played = true;
          record.positionTicks = 0;
          record.playCount = Math.max(1, Math.floor(Number(record.playCount) || 0));
          stateChanged = true;
          continue;
        }
        try {
          const movie = await getMovieCached(record.itemId, env, fetchImpl, token);
          if (!movie || (!movie.id && !movie.number)) continue;
          const item = mapMovie(movie, request.url, env);
          const runtimeTicks = recordRuntime || Math.max(0, Number(item.RunTimeTicks) || 0);
          if (isPlaybackFinished(record, runtimeTicks)) {
            // 已看完但只差片尾几秒/一两分钟：从“继续播放”里清掉，并补上“已播放”标记。
            record.played = true;
            record.positionTicks = 0;
            record.playCount = Math.max(1, Math.floor(Number(record.playCount) || 0));
            stateChanged = true;
            continue;
          }
          resumeItems.push(attachPlaybackUserData(item, resumeState));
        } catch {
          // Item may no longer be resolvable upstream; skip silently.
        }
      }
      if (stateChanged) await writePlaybackState(env, resumeState, token);
      return jsonResponse(itemQuery(resumeItems));
    } catch (error) {
      console.error(JSON.stringify({
        message: "Resume list failed",
        error: error instanceof Error ? error.message : String(error),
      }));
      return jsonResponse(emptyItemQuery());
    }
  }
  // 演员单条详情：/Persons/<演员名>（部分客户端点演员后先请求这个接口）
  const personSingleMatch = path.match(/^\/Persons\/([^/]+)$/i);
  if (personSingleMatch) {
    const personName = decodeURIComponent(personSingleMatch[1]);
    return jsonResponse(personItemDto(
      personIdForName(personName),
      personName,
      env,
      await readPlaybackState(env, token),
    ));
  }
  // 分类页 / 片商页：给客户端的列表填上真实条目。
  // 点进去以后客户端会带 GenreIds / StudioIds 回来，再转成上游搜索。
  if (path === "/Genres") {
    return jsonResponse(itemQuery(await genreFacetItems(env, fetchImpl, token)));
  }
  if (path === "/Studios") {
    return jsonResponse(itemQuery(await studioFacetItems(env, fetchImpl, token)));
  }
  if (
    path === "/Shows/NextUp" ||
    path === "/Shows/Upcoming" ||
    path === "/Persons"
  ) {
    return jsonResponse(emptyItemQuery());
  }
  // 收藏列表：/Users/{uid}/FavoriteItems（部分客户端直接打这个地址）
  if (/^\/Users\/[^/]+\/FavoriteItems$/i.test(path) && request.method === "GET") {
    const favoriteQuery = new URLSearchParams(url.search);
    favoriteQuery.requestUrl = request.url;
    return jsonResponse(await favoriteItemsPage(favoriteQuery, env, fetchImpl, token));
  }
  const hideFromResumeMatch = path.match(/^\/Items\/([^/]+)\/HideFromResume$/i);
  if (hideFromResumeMatch) {
    const hideItemId = decodeURIComponent(hideFromResumeMatch[1]);
    // Emby 客户端“从继续观看中移除”有几种写法：
    //   POST /Items/{id}/HideFromResume   body {"Hide": true}
    //   POST /Items/{id}/HideFromResume?Hide=true
    //   DELETE /Items/{id}/HideFromResume     （DELETE 只有“移除”一种语义）
    // 早期实现只读查询串，于是带 body 的 POST 和 DELETE 都被当成 Hide=false，
    // 走“清除墓碑”分支，播放记录原地不动——用户反馈的“删除记录没有生效”就是这个。
    let hideBody = {};
    if (request.method !== "GET" && request.method !== "HEAD") {
      try {
        hideBody = parseJsonBodyText(await request.clone().text());
      } catch {
        hideBody = {};
      }
    }
    const hideParam = pickUserDataValue(hideBody, url.searchParams, ["Hide", "hide"]);
    // 没带任何参数时：DELETE 一律按“移除续播记录”处理（客户端常用这种写法）。
    // 显式传 Hide=false 才表示“取消隐藏”（清墓碑）。
    const hide = hideParam === undefined && request.method === "DELETE"
      ? true
      : isTruthyUserDataFlag(hideParam);
    const hiddenState = await readPlaybackState(env, token);
    if (hide) {
      await removePlaybackRecordById(env, fetchImpl, token, hiddenState, hideItemId);
      await writePlaybackState(env, hiddenState, token);
    } else {
      await clearPlaybackTombstone(
        env,
        await playbackStateKey(env, token),
        hideItemId,
      );
    }
    return jsonResponse(userDataForRecord(hiddenState[hideItemId]));
  }
  const userDataMatch = path.match(/^\/Items\/([^/]+)\/UserData$/i);
  if (userDataMatch) {
    const userDataItemId = decodeURIComponent(userDataMatch[1]);
    const userDataState = await readPlaybackState(env, token);
    if (request.method === "DELETE") {
      await removePlaybackRecordById(env, fetchImpl, token, userDataState, userDataItemId);
      await writePlaybackState(env, userDataState, token);
      return jsonResponse(userDataForRecord(userDataState[userDataItemId]));
    }
    if (request.method === "POST" || request.method === "PUT") {
      let body = {};
      try {
        body = parseJsonBodyText(await request.clone().text());
      } catch {
        body = {};
      }
      // 有的客户端把这些参数拼在 query string 上而不是放 body
      const playedParam = pickUserDataValue(body, url.searchParams, ["Played", "played"]);
      const positionParam = pickUserDataValue(body, url.searchParams, [
        "PlaybackPositionTicks",
        "playbackPositionTicks",
        "PositionTicks",
        "positionTicks",
      ]);
      const playCountParam = pickUserDataValue(body, url.searchParams, ["PlayCount", "playCount"]);
      const favoriteParam = pickUserDataValue(body, url.searchParams, [
        "IsFavorite",
        "isFavorite",
        "Favorite",
      ]);
      const incomingPosition = Math.max(0, Number(positionParam) || 0);
      const incomingPlayed = playedParam === undefined
        ? undefined
        : isTruthyUserDataFlag(playedParam);
      const favoriteOnly = favoriteParam !== undefined &&
        playedParam === undefined &&
        positionParam === undefined &&
        playCountParam === undefined;
      const explicitProgressClear =
        !favoriteOnly &&
        ((positionParam !== undefined && incomingPosition === 0) ||
          (playedParam !== undefined && incomingPlayed === false));
      if (explicitProgressClear) {
        // UserData 回写 0 进度（或未播状态）也是客户端的“移除续播”操作，
        // 按删除处理并立墓碑；收藏字段若同请求带回，仍按原值保留。
        await removePlaybackRecordById(env, fetchImpl, token, userDataState, userDataItemId);
        if (favoriteParam !== undefined) {
          const favoriteRecord = userDataState[userDataItemId] || {
            itemId: userDataItemId,
            positionTicks: 0,
            played: false,
            playCount: 0,
            lastPlayedDate: "",
          };
          favoriteRecord.itemId = userDataItemId;
          favoriteRecord.favorite = isTruthyUserDataFlag(favoriteParam);
          userDataState[userDataItemId] = favoriteRecord;
        }
        await writePlaybackState(env, userDataState, token);
        return noContentResponse();
      }
      if (incomingPosition > 0 || incomingPlayed === true) {
        // 客户端退出后常会补发一次“最后的进度”，刚移除过的条目不能被它复活
        if (await playbackWriteSuppressed(env, token, userDataItemId, {
          positionTicks: incomingPosition,
          playedToCompletion: incomingPlayed === true,
          playSessionId: pickPlaySessionId(body, url.searchParams),
        })) {
          return noContentResponse();
        }
      }
      const record = userDataState[userDataItemId] || {
        itemId: userDataItemId,
        positionTicks: 0,
        played: false,
        playCount: 0,
        lastPlayedDate: "",
      };
      record.itemId = userDataItemId;
      if (incomingPlayed !== undefined) {
        record.played = incomingPlayed;
        if (record.played) {
          record.positionTicks = 0;
          if (record.playCount <= 0) {
            record.playCount = 1;
          }
          record.lastPlayedDate = new Date().toISOString();
        }
      }
      if (positionParam !== undefined) {
        record.positionTicks = incomingPosition;
        if (incomingPosition > 0) {
          record.lastPlayedDate = new Date().toISOString();
        }
      }
      if (playCountParam !== undefined) {
        record.playCount = Math.max(0, Math.floor(Number(playCountParam) || 0));
      }
      if (favoriteParam !== undefined) {
        record.favorite = isTruthyUserDataFlag(favoriteParam);
      }
      record.lastPlayedDate = record.lastPlayedDate || new Date().toISOString();
      userDataState[userDataItemId] = record;
      await writePlaybackState(env, userDataState, token);
      return noContentResponse();
    }
    const userDataRecord = userDataState[userDataItemId];
    if (userDataRecord && !userDataRecord.played && Number(userDataRecord.positionTicks) > 0) {
      const recordRuntime = Math.max(0, Number(userDataRecord.runTimeTicks) || 0);
      let runtimeTicks = recordRuntime;
      if (runtimeTicks <= 0) {
        try {
          const userDataMovie = await getMovieCached(userDataItemId, env, fetchImpl, token);
          if (userDataMovie && (userDataMovie.id || userDataMovie.number)) {
            runtimeTicks = Math.max(0, Number(mapMovie(userDataMovie, request.url, env).RunTimeTicks) || 0);
          }
        } catch {
          // 回源失败不阻断，保持原样返回
        }
      }
      if (runtimeTicks > 0 && isPlaybackFinished(userDataRecord, runtimeTicks)) {
        // 进度贴近片尾：补上“已播放”标记并清掉进度，避免详情/继续播放残留进度条。
        userDataRecord.played = true;
        userDataRecord.positionTicks = 0;
        userDataRecord.playCount = Math.max(1, Math.floor(Number(userDataRecord.playCount) || 0));
        userDataState[userDataItemId] = userDataRecord;
        await writePlaybackState(env, userDataState, token);
      }
    }
    return jsonResponse(userDataForRecord(userDataState[userDataItemId]));
  }
  // 兼容旧版客户端的“标记已播/取消已播/上报进度”接口
  const playbackItemDeleteMatch = path.match(
    /^\/Users\/[^/]+\/(PlayedItems|FavoriteItems)\/([^/]+)\/Delete$/i,
  );
  if (playbackItemDeleteMatch && request.method === "POST") {
    const deleteAction = playbackItemDeleteMatch[1].toLowerCase();
    const deleteItemId = decodeURIComponent(playbackItemDeleteMatch[2]);
    const deleteState = await readPlaybackState(env, token);
    if (deleteAction === "playeditems") {
      await removePlaybackRecordById(env, fetchImpl, token, deleteState, deleteItemId);
      await writePlaybackState(env, deleteState, token);
      return jsonResponse(userDataForRecord(deleteState[deleteItemId]));
    }
    const favoriteRecord = deleteState[deleteItemId] || {
      itemId: deleteItemId,
      positionTicks: 0,
      played: false,
      playCount: 0,
      lastPlayedDate: "",
    };
    favoriteRecord.itemId = deleteItemId;
    favoriteRecord.favorite = false;
    deleteState[deleteItemId] = favoriteRecord;
    await writePlaybackState(env, deleteState, token);
    return jsonResponse(userDataForRecord(favoriteRecord));
  }
  const playedItemsMatch = path.match(/^\/Users\/[^/]+\/PlayedItems\/([^/]+)$/i);
  if (playedItemsMatch && (request.method === "POST" || request.method === "PUT")) {
    const playedItemId = decodeURIComponent(playedItemsMatch[1]);
    const playedState = await readPlaybackState(env, token);
    // 手动点“标记已播”是用户的明确操作,即使刚移除过记录也要生效
    // (标记为已播不会回到“继续观看”,不会造成记录复活)。
    if (await playbackWriteSuppressed(env, token, playedItemId, {
      playedToCompletion: true,
      explicit: true,
    })) {
      // 刚移除过：客户端补发的“已播放”不写回，直接回当前状态
      return jsonResponse(userDataForRecord(playedState[playedItemId]));
    }
    const playedRecord = playedState[playedItemId] || {
      itemId: playedItemId,
      positionTicks: 0,
      played: false,
      playCount: 0,
      lastPlayedDate: "",
    };
    playedRecord.itemId = playedItemId;
    playedRecord.played = true;
    playedRecord.positionTicks = 0;
    playedRecord.playCount = Math.max(0, Math.floor(Number(playedRecord.playCount) || 0)) + 1;
    playedRecord.lastPlayedDate = new Date().toISOString();
    playedState[playedItemId] = playedRecord;
    await writePlaybackState(env, playedState, token);
    // Emby 这两个接口会回传更新后的 UserData，客户端按对象解析。
    return jsonResponse(userDataForRecord(playedRecord));
  }
  // “移除播放记录 / 标记未播放”：Emby 官方接口就是
  // DELETE /Users/{uid}/PlayedItems/{id}。旧代码只处理了 POST/PUT，
  // 所以客户端一点“移除播放记录”就会拿到 404。
  if (playedItemsMatch && request.method === "DELETE") {
    const removedPlayedId = decodeURIComponent(playedItemsMatch[1]);
    const removedPlayedState = await readPlaybackState(env, token);
    await removePlaybackRecordById(env, fetchImpl, token, removedPlayedState, removedPlayedId);
    await writePlaybackState(env, removedPlayedState, token);
    return jsonResponse(userDataForRecord(removedPlayedState[removedPlayedId]));
  }
  const unplayedItemsMatch = path.match(/^\/Users\/[^/]+\/UnplayedItems\/([^/]+)$/i);
  if (unplayedItemsMatch && (request.method === "POST" || request.method === "DELETE")) {
    const unplayedItemId = decodeURIComponent(unplayedItemsMatch[1]);
    const unplayedState = await readPlaybackState(env, token);
    // “标记未播放”就是把条目移出继续观看：删记录 + 立墓碑，
    // 否则客户端紧接着补发的旧进度会把它又写回来。
    await removePlaybackRecordById(env, fetchImpl, token, unplayedState, unplayedItemId);
    await writePlaybackState(env, unplayedState, token);
    return jsonResponse(userDataForRecord(unplayedState[unplayedItemId]));
  }
  const playingItemsMatch = path.match(/^\/Users\/[^/]+\/PlayingItems\/([^/]+)$/i);
  if (playingItemsMatch && (request.method === "POST" || request.method === "PUT")) {
    let playingBody = {};
    try {
      playingBody = parseJsonBodyText(await request.clone().text());
    } catch {
      playingBody = {};
    }
    const playingItemId = decodeURIComponent(playingItemsMatch[1]);
    const playingPosition = Math.max(0, Number(
      pickUserDataValue(playingBody, url.searchParams, [
        "PositionTicks",
        "positionTicks",
        "PlaybackPositionTicks",
        "playbackPositionTicks",
      ]) ?? 0,
    ) || 0);
    if (playingPosition > 0) {
      // 这条接口就是“上报续播位置”，是记录复活最常见的来源之一
      if (await playbackWriteSuppressed(env, token, playingItemId, {
        positionTicks: playingPosition,
        playSessionId: pickPlaySessionId(playingBody, url.searchParams),
      })) {
        return noContentResponse();
      }
      const playingState = await readPlaybackState(env, token);
      const playingRecord = playingState[playingItemId] || {
        itemId: playingItemId,
        positionTicks: 0,
        played: false,
        playCount: 0,
        lastPlayedDate: "",
      };
      playingRecord.itemId = playingItemId;
      playingRecord.positionTicks = playingPosition;
      playingRecord.lastPlayedDate = new Date().toISOString();
      playingState[playingItemId] = playingRecord;
      await writePlaybackState(env, playingState, token);
    }
    return noContentResponse();
  }
  // 结束播放：DELETE /Users/{uid}/PlayingItems/{id}
  if (playingItemsMatch && request.method === "DELETE") {
    const stoppedItemId = decodeURIComponent(playingItemsMatch[1]);
    const stoppedState = await readPlaybackState(env, token);
    await removePlaybackRecord(env, token, stoppedState, stoppedItemId);
    await writePlaybackState(env, stoppedState, token);
    return noContentResponse();
  }
  // 收藏 / 取消收藏：POST 与 DELETE /Users/{uid}/FavoriteItems/{id}
  const favoriteItemsMatch = path.match(/^\/Users\/[^/]+\/FavoriteItems\/([^/]+)$/i);
  if (favoriteItemsMatch && ["POST", "PUT", "DELETE"].includes(request.method)) {
    const favoriteItemId = decodeURIComponent(favoriteItemsMatch[1]);
    const favoriteState = await readPlaybackState(env, token);
    const favoriteRecord = favoriteState[favoriteItemId] || {
      itemId: favoriteItemId,
      positionTicks: 0,
      played: false,
      playCount: 0,
      lastPlayedDate: "",
    };
    favoriteRecord.itemId = favoriteItemId;
    favoriteRecord.favorite = request.method !== "DELETE";
    favoriteState[favoriteItemId] = favoriteRecord;
    await writePlaybackState(env, favoriteState, token);
    // 关键修复：Emby 的收藏/取消收藏会回传更新后的 UserData，客户端按对象解析；
    // 旧实现返回 204 空响应，于是点“收藏演员 / 收藏影片”时报
    // SerializationException: Expected start of the object '{', but had 'EOF'。
    return jsonResponse(userDataForRecord(favoriteRecord));
  }
  if (favoriteItemsMatch && request.method === "GET") {
    const favoriteItemId = decodeURIComponent(favoriteItemsMatch[1]);
    return jsonResponse(userDataForRecord((await readPlaybackState(env, token))[favoriteItemId]));
  }
  if (path === "/Movies/Recommendations") {
    return jsonResponse([]);
  }
  if (path === "/Items/Filters" || path === "/Items/Filters2") {
    // 筛选面板里的“类型”也填上真实条目（同样来自上游标签清单，长缓存）。
    return jsonResponse({
      Genres: await genreFacetNames(env, fetchImpl, token),
      Tags: [],
      OfficialRatings: [],
      Years: [],
    });
  }
  if (path === "/Items/Counts") {
    return jsonResponse({
      MovieCount: 1000,
      SeriesCount: 0,
      EpisodeCount: 0,
      ArtistCount: 0,
      ProgramCount: 0,
      TrailerCount: 0,
      SongCount: 0,
      AlbumCount: 0,
      MusicVideoCount: 0,
      BoxSetCount: 0,
      BookCount: 0,
      ItemCount: 1000,
    });
  }
  if (
    path === "/Suggestions" ||
    path === "/LiveTv/Programs/Recommended" ||
    path === "/Channels" ||
    path === "/Trailers" ||
    path === "/Artists/AlbumArtists"
  ) {
    return jsonResponse(emptyItemQuery());
  }
  if (path === "/SearchHints" || path === "/Search/Hints") {
    try {
      const hintQuery = new URLSearchParams();
      hintQuery.set("SearchTerm", url.searchParams.get("SearchTerm") || "");
      const hintStart = Number(url.searchParams.get("StartIndex") || 0);
      const hintLimit = Number(url.searchParams.get("Limit") || 100);
      if (Number.isFinite(hintStart) && hintStart > 0) hintQuery.set("StartIndex", String(hintStart));
      if (Number.isFinite(hintLimit) && hintLimit > 0) hintQuery.set("Limit", String(hintLimit));
      // 搜索联想是“边打字边发”的，保留快速分页；它不需要准确的 TotalRecordCount。
      const result = await getMoviePage(hintQuery, env, fetchImpl, token, { fastSearch: true });
      prewarmSearchResults(result, env, fetchImpl, ctx);
      return jsonResponse({
        SearchHints: result.Items.map((item) => ({
          ItemId: item.Id,
          Id: item.Id,
          Name: item.Name,
          Type: "Movie",
          MediaType: "Video",
          ProductionYear: item.ProductionYear,
          PrimaryImageTag: item.ImageTags?.Primary,
        })),
      });
    } catch (error) {
      return errorResponse(502, error instanceof Error ? error.message : "Search unavailable");
    }
  }

  // 多种客户端把“标记已播/未播、收藏、结束播放、移除续播”写成
  // /Items/{id}/PlayedItems 这类路径（带 /Users/{uid} 前缀的写法已在
  // normalizeClientPath 里统一掉）。这里显式接住，免得落到 404。
  const itemActionMatch = path.match(
    /^\/Items\/([^/]+)\/(PlayedItems|UnplayedItems|PlayingItems|FavoriteItems)$/i,
  );
  if (itemActionMatch && ["POST", "PUT", "DELETE"].includes(request.method)) {
    return jsonResponse(await applyItemUserDataAction(
      decodeURIComponent(itemActionMatch[1]),
      itemActionMatch[2].toLowerCase(),
      request,
      env,
      token,
      fetchImpl,
    ));
  }
  // 旧版 / 第三方客户端的写法：/UserPlayedItems/{id}、/UserFavoriteItems/{id}
  const legacyUserItemMatch = path.match(/^\/User(Played|Favorite)Items\/([^/]+)$/i);
  if (legacyUserItemMatch) {
    const legacyItemId = decodeURIComponent(legacyUserItemMatch[2]);
    const legacyAction =
      legacyUserItemMatch[1].toLowerCase() === "played" ? "playeditems" : "favoriteitems";
    if (["POST", "PUT", "DELETE"].includes(request.method)) {
      return jsonResponse(await applyItemUserDataAction(legacyItemId, legacyAction, request, env, token, fetchImpl));
    }
    if (request.method === "GET") {
      const legacyState = await readPlaybackState(env, token);
      return jsonResponse(userDataForRecord(legacyState[legacyItemId]));
    }
  }

  // 统一兜底：走到这里说明前面所有具体删除处理都没匹配上。
  // 退一步按“删除/标记 = 清掉该条目的播放记录”处理，避免客户端报 404。
  const genericFallbackDelete = await handleFallbackDelete(path, request, env, url, fetchImpl);
  if (genericFallbackDelete) {
    return genericFallbackDelete;
  }

  // Emby 标准图片地址：/Items/{id}/Images/{ImageType}[/{index}]
  // 客户端详情页的“艺术图”就用 /Images/Backdrop/{index} 取图。
  const imageMatch = path.match(
    /^\/Items\/([^/]+)\/Images\/([A-Za-z]+)(?:\/(\d+))?$/i,
  );
  if (imageMatch) {
    try {
      return await imageResponse(
        decodeURIComponent(imageMatch[1]),
        request,
        env,
        fetchImpl,
        token,
        {
          imageType: imageMatch[2],
          imageIndex: imageMatch[3] ? Number(imageMatch[3]) : 0,
        },
      );
    } catch (error) {
      return errorResponse(502, error instanceof Error ? error.message : "Movie image unavailable");
    }
  }

  const playbackMatch = path.match(/^\/Items\/([^/]+)\/PlaybackInfo$/i);
  if (playbackMatch) {
    try {
      const requestDeadline = Date.now() + PLAYBACK_INFO_REQUEST_DEADLINE_MS;
      const metadataBudgetMs = remainingRequestMs(
        requestDeadline,
        ITEM_METADATA_BUDGET_MS,
      );
      const movie = await withTimeout(
        getMovieCached(
          decodeURIComponent(playbackMatch[1]),
          env,
          fetchImpl,
          token,
          { deadline: Date.now() + metadataBudgetMs },
        ),
        metadataBudgetMs,
      );
      const item = mapMovie(movie, request.url, env);
      const playbackToken = token || (guestAccessEnabled(env) ? guestToken(env) : "");
      const requestUserAgent = clientUserAgent(request);
      const subtitleResolution = trackResolution(
        resolveSubtitlesCached(movie, env, fetchImpl).catch(() => []),
      );
      const memoResolution = startMemoResolution(movie, env, fetchImpl, ctx);
      // 与详情页一致：给真实解析留出足够预算，超时则返回空列表并继续后台解析，
      // 不再返回无地址的假线路。
      // 命中旧成功源时立即返回，同时后台继续刷新；上游解析账号临时停用时
      // 仍能保留多线路，不会把客户端变成“没有播放按钮”。
      const playbackProbeState = {};
      const videoResolution = await resolveVideoForResponse(
        movie,
        env,
        fetchImpl,
        ctx,
        remainingRequestMs(
          requestDeadline,
          positiveEnvMilliseconds(
            env,
            "PLAYBACK_INFO_RESOLVE_BUDGET_MS",
            PLAYBACK_INFO_RESOLVE_BUDGET_MS,
          ),
        ),
        playbackProbeState,
      );
      let video = videoResolution.video;
      const subtitleWaitMs = Math.min(
        PLAYBACK_INFO_SUBTITLE_WAIT_MS,
        remainingRequestMs(requestDeadline, PLAYBACK_INFO_SUBTITLE_WAIT_MS),
      );
      let subtitles = subtitleResolution.record.done
        ? subtitleResolution.record.value || []
        : await settledWithin(
          subtitleResolution.tracked,
          subtitleWaitMs,
        );
      if (!Array.isArray(subtitles)) {
        subtitles = await peekCachedSubtitles(movie, env);
      }
      if (!subtitleResolution.record.done) {
        // 播放源已经拿到:让字幕在后台继续解析完并写进缓存。
        // 同样有界：避免上游抖动时把这个实例挂到 waitUntil 上限而拖累邻近请求。
        keepAliveBounded(subtitleResolution.tracked, ctx, BACKGROUND_SUBTITLE_GRACE_MS);
      }

      if (!video) {
        // 与详情页保持一致：无论是「还在后台解析」「刚才是超时/上游失败」还是
        // 「解析已经跑完但这一轮没有可用线路」，都返回同一条按需占位线路 +
        // 播放会话。绝不能回空 MediaSources：Emby 客户端会把它判为播放失败，
        // 弹 “Connection timeout, try again later”，并把本地播放记录/进度条
        // 一起清掉。占位线路的 Path 不带 source 参数，播放时由 /Videos/{id}/stream
        // 现场解析真实地址并转发，所以生成播放会话是安全的。
        // 与详情页一致：公共解析器为空但 MemoJav 有真实线路时优先给真实线路。
        const memoFallbackInfo = await resolveMemoSourcesForMovie(
          movie,
          env,
          fetchImpl,
          Math.min(
            MEMOJAV_ONLY_FALLBACK_BUDGET_MS,
            remainingRequestMs(requestDeadline, MEMOJAV_ONLY_FALLBACK_BUDGET_MS),
          ),
          ctx,
          memoResolution,
        );
        // 与详情页一致：等待 MemoJav 兜底期间，后台解析链通常已经补出公共线路。
        // 再读一次中途快照（纯缓存读），有真实线路就走下面的多线路分支，
        // 不再退化成一条占位线路。
        const preMemoSources = memoJavMediaSources(
          item,
          request.url,
          playbackToken,
          null,
          subtitles,
          movie,
          memoFallbackInfo,
        );
        const lateSnapshot = await awaitLateResolvedVideo(
          movie,
          env,
          preMemoSources.length ? 0 : LATE_SNAPSHOT_WAIT_MS,
        );
        const lateAccepted = isUsableResolvedVideo(lateSnapshot) &&
            resolvedVideoSourceCount(lateSnapshot) >= 2
          ? lateSnapshot
          : await acceptThinResolvedVideo(
            lateSnapshot,
            fetchImpl,
            env,
            playbackProbeState.validationCache,
          );
        if (lateAccepted) {
          video = lateAccepted;
          // 继续走公共路径（下方 mediaSourcesForMovie 会合并 MemoJav），
          // 用 IIFE 之外的普通流程无法直接跳出 if，这里单独返回。
          const lateSources = await mediaSourcesForMovie(
            item,
            request.url,
            playbackToken,
            video,
            subtitles,
            movie,
            {
              env,
              fetchImpl,
              ctx,
              budgetMs: memoResolveBudgetMs(video, requestDeadline),
              resolution: memoResolution,
            },
            requestUserAgent,
          );
          const lateSessionId = crypto.randomUUID();
          rememberPlaySession(
            await playbackStateKey(env, playbackToken),
            item.Id,
            lateSessionId,
          );
          if (lateSources.length) {
            return jsonResponse({
              PlaySessionId: lateSessionId,
              ItemId: item.Id,
              MediaSources: lateSources,
              MediaSourceCount: lateSources.length,
            });
          }
        }
        {
          const memoFallbackSources = preMemoSources;
          if (memoFallbackSources.length) {
            const playSessionId = crypto.randomUUID();
            rememberPlaySession(
              await playbackStateKey(env, playbackToken),
              item.Id,
              playSessionId,
            );
            return jsonResponse({
              PlaySessionId: playSessionId,
              ItemId: item.Id,
              MediaSources: memoFallbackSources,
              MediaSourceCount: memoFallbackSources.length,
            });
          }
          const sources = pendingMediaSources(
            item,
            request.url,
            playbackToken,
            subtitles,
            requestUserAgent,
          );
          const playSessionId = crypto.randomUUID();
          rememberPlaySession(
            await playbackStateKey(env, playbackToken),
            item.Id,
            playSessionId,
          );
          return jsonResponse({
            PlaySessionId: playSessionId,
            ItemId: item.Id,
            MediaSources: sources,
            MediaSourceCount: sources.length,
          });
        }
      }
      const mediaSources = await mediaSourcesForMovie(
        item,
        request.url,
        playbackToken,
        video,
        subtitles,
        movie,
        {
          env,
          fetchImpl,
          ctx,
          budgetMs: memoResolveBudgetMs(video, requestDeadline),
          resolution: memoResolution,
        },
        requestUserAgent,
      );
      if (!mediaSources.length) {
        const sources = pendingMediaSources(
          item,
          request.url,
          playbackToken,
          subtitles,
          requestUserAgent,
        );
        const playSessionId = crypto.randomUUID();
        rememberPlaySession(
          await playbackStateKey(env, playbackToken),
          item.Id,
          playSessionId,
        );
        return jsonResponse({
          PlaySessionId: playSessionId,
          ItemId: item.Id,
          MediaSources: sources,
          MediaSourceCount: sources.length,
        });
      }
      const playSessionId = crypto.randomUUID();
      // 记住这次播放用的会话号:之后“移除播放记录”才能认出哪些上报是残留。
      rememberPlaySession(await playbackStateKey(env, playbackToken), item.Id, playSessionId);
      return jsonResponse({
        PlaySessionId: playSessionId,
        ItemId: item.Id,
        MediaSources: mediaSources,
      });
    } catch (error) {
      return errorResponse(502, error instanceof Error ? error.message : "Playback metadata unavailable");
    }
  }
  const downloadMatch = path.match(/^\/Items\/([^/]+)\/Download$/i);
  if (downloadMatch) {
    return streamResponse(
      decodeURIComponent(downloadMatch[1]),
      request,
      env,
      fetchImpl,
      token,
      ctx,
    );
  }

  const itemMatch = path.match(/^\/Items\/([^/]+)$/i);
  if (itemMatch) {
    try {
      return await itemResponse(decodeURIComponent(itemMatch[1]), request, env, fetchImpl, token, ctx);
    } catch (error) {
      return errorResponse(
        isJavdbAuthRequiredError(error) ? 401 : 502,
        error instanceof Error ? error.message : "Movie metadata unavailable",
      );
    }
  }

  const subtitleMatch = path.match(
    /^\/Videos\/([^/]+)\/[^/]+\/Subtitles\/(\d+)\/Stream\.[a-z0-9]+$/i,
  );
  if (subtitleMatch) {
    return subtitleResponse(
      decodeURIComponent(subtitleMatch[1]),
      Number(subtitleMatch[2]),
      request,
      env,
      fetchImpl,
      token,
    );
  }

  const streamMatch = path.match(
    // 有些客户端（ExoPlayer / 部分 Android TV 外壳）拿到 HLS 媒体源后不请求
    // stream.m3u8，而是按 Emby 原生习惯先请求 master.m3u8 / main.m3u8。
    // 旧代码只认 stream/original/download/playback，这两个路径直接 404，
    // 客户端表现为 “Playback failed: Could not fetch …”。这里把它们并入
    // 同一条取流分支：单条媒体源直接回放，重写后的清单里已经是可直接播放的
    // 分片地址，不需要再生成多码率 master。
    /^\/Videos\/([^/]+)(?:\/[^/]+)?\/(?:stream(?:ing)?|original|download|playback|master|main)(?:[._-][^/]*)?$/i,
  );
  if (streamMatch) {
    return streamResponse(
      decodeURIComponent(streamMatch[1]),
      request,
      env,
      fetchImpl,
      token,
      ctx,
    );
  }

  if (isLocalMediaPath(path)) {
    // 只有“本服务改写清单后产生的子资源请求”才放宽主机白名单：
    // 必须带 hls=1、明确的 kind 和 >=1 的 depth（见 hlsChildHostAllowed）。
    const childKind = String(url.searchParams.get("kind") || "").toLowerCase();
    const hlsChild =
      url.searchParams.get("hls") === "1" &&
      (childKind === "segment" || childKind === "key" ||
        childKind === "map" || childKind === "manifest") &&
      hlsRewriteDepth(url.searchParams.get("depth")) >= 1;
    const mediaUrl = safeMediaUrl(url.searchParams.get("url"), env, { hlsChild });
    if (!mediaUrl) {
      return errorResponse(403, "Media URL is not allowed");
    }
    const hlsManifest = requestTargetsHlsManifest(request, mediaUrl.toString());
    const upstream = await fetchMediaUpstreamResponse(
      request,
      mediaUrl.toString(),
      env,
      fetchImpl,
      { hlsManifest, ctx },
    );
    return proxyMediaResponse(
      upstream,
      mediaUrl.toString(),
      request,
      env,
      hlsRewriteDepth(url.searchParams.get("depth")),
      { fetchImpl, ctx },
    );
  }

  const lateFallbackDelete = await handleFallbackDelete(path, request, env, url, fetchImpl);
  if (lateFallbackDelete) {
    return lateFallbackDelete;
  }

  return errorResponse(404, `Emby endpoint not found: ${request.method} ${path}`);
}

export async function handleEmby(request, env = {}, fetchImpl = fetch, ctx = null) {
  try {
    return await handleEmbyInternal(request, env, fetchImpl, ctx);
  } catch (error) {
    console.error(JSON.stringify({
      message: "Emby request failed",
      method: request.method,
      path: new URL(request.url).pathname,
      error: error instanceof Error ? error.message : String(error),
    }));
    return errorResponse(
      503,
      "Emby state service is temporarily unavailable; retry the request",
    );
  }
}

// 集成测试会复用同一个模块实例；清空所有进程内状态，避免不同上游响应
// 被前一个用例的影片、播放源或播放记录缓存串用。
// 另导出并发闸门工厂，便于单测直接构造隔离实例验证“有界并发 / 有界等待 / 快速失败”。
export function createEmbyConcurrencyGateForTests(options) {
  return createConcurrencyGate(options);
}

export function createMediaUpstreamSchedulerForTests(options) {
  return createMediaUpstreamScheduler(options);
}

export function createMediaParallelRangeCoordinatorForTests(options) {
  return createMediaParallelRangeCoordinator(options);
}

export function mediaParallelRangeCoordinatorStatsForTests() {
  return {
    active: MEDIA_PARALLEL_RANGE_COORDINATOR.active,
  };
}

export function mediaSegmentCacheKeyForTests(sourceUrl) {
  return mediaSegmentCacheKey(sourceUrl);
}

// 只给单测用：直接驱动“清单改写缓存”，验证同一份清单只改写一次、
// 而清单内容变化时不会被旧结果顶掉。
export function rewriteHlsManifestCachedForTests(
  playlist,
  manifestUrl,
  requestUrl,
  depth,
) {
  return rewriteHlsManifestCached(playlist, manifestUrl, requestUrl, depth);
}

export function rewrittenHlsCacheStatsForTests() {
  return { hits: rewrittenHlsCacheHits, misses: rewrittenHlsCacheMisses };
}

export function rewrittenHlsEntryBytesForTests(entry) {
  return rewrittenHlsEntryBytes(entry);
}

export function resolvedVideoCacheKeyForTests(movie, env) {
  return resolvedVideoCacheKey(movie, env);
}

export function dedupeSameStreamVariantsForTests(variants) {
  return dedupeSameStreamVariants(variants);
}

export function dedupeGetavQualityVariantsForTests(variants) {
  return dedupeGetavQualityVariants(variants);
}

export function resolvedVideoCacheIsTrustworthyForTests(video) {
  return resolvedVideoCacheIsTrustworthy(video);
}

export function validatedVideoVariantsForTests(video, fetchImpl, budgetMs) {
  return validatedVideoVariants(video, fetchImpl, budgetMs);
}

export function resolverVariantDroppedSyncForTests(variant, nowMs = Date.now()) {
  if (!variant || typeof variant !== "object") return false;
  if (variant.inlinePlaylist) {
    return hlsPlaylistLooksDefinitelyFake(variant.inlinePlaylist) ||
      hlsPlaylistLooksExpired(variant.inlinePlaylist, nowMs);
  }
  return resolverVariantLooksDefinitelyFake(variant);
}

export function mediaSourceIdForIndexForTests(itemId, index) {
  return mediaSourceIdForIndex(itemId, index);
}

export function mediaSourceIdsForVariantsForTests(itemId, variants) {
  return mediaSourceIdsForVariants(itemId, variants);
}

export function selectedPlaybackVideoForTests(video, itemId, requestUrl) {
  return selectedPlaybackVideo(video, itemId, requestUrl);
}

export function mediaSourceDisplayNameForTests(value, fallback, options = {}) {
  return mediaSourceDisplayName(value, fallback, options);
}

export function resetEmbyCachesForTests() {
  MOVIE_CACHE.clear();
  RESOLVE_VIDEO_CACHE.clear();
  RESOLVE_VIDEO_SESSIONS.clear();
  RESOLVE_VIDEO_GATE.reset();
  // Jina 的限流冷却期是模块级状态，测试之间必须清掉，否则前一个用例的
  // 429 会让后面的用例静默跳过 GetAV 页面抓取。
  jinaCooldownUntil = 0;
  clearResolverJsonMemory();
  RESOLVER_JSON_INFLIGHT.clear();
  PARTIAL_RESOLVE_CACHE.clear();
  RESOLVE_SUBTITLE_CACHE.clear();
  LIST_CACHE.clear();
  JAVDB_PUBLIC_SEARCH_PAGE_CACHE.clear();
  LIST_WINDOW_CACHE.clear();
  API_TOKEN_CACHE.clear();
  SHARED_API_TOKEN_CACHE.clear();
  JAVDB_AUTH_STATES.clear();
  JAVDB_AUTH_STATE_INFLIGHT.clear();
  JAVDB_DEVICE_REGISTRATIONS.clear();
  MOVIE_ID_TO_NUMBER_CACHE.clear();
  MEDIA_SEGMENT_BODY_CACHE.clear();
  MEDIA_SEGMENT_PREFIX_CACHE.clear();
  MEDIA_SEGMENT_RANGE_CACHE.clear();
  MEDIA_PARALLEL_RANGE_FAILURES.clear();
  MEDIA_UPSTREAM_SCHEDULER.reset();
  MEDIA_PARALLEL_RANGE_COORDINATOR.reset();
  REWRITTEN_HLS_CACHE.clear();
  rewrittenHlsCacheHits = 0;
  rewrittenHlsCacheMisses = 0;
  GETAV_HLS_PREFETCH_IN_FLIGHT.clear();
  GETAV_HLS_PREFETCH_RECENT.clear();
  GETAV_HLS_NEXT_SEGMENTS.clear();
  SUBTITLE_STREAM_TOKENS.clear();
  SUBTITLE_BODY_CACHE.clear();
  MEMORY_PLAYBACK_STATES.clear();
  MEMORY_PLAYBACK_STATE_WRITES.clear();
  MEMORY_LOGIN_PASSWORDS.clear();
  MEMORY_PLAYBACK_KEYS.clear();
  MEMORY_PLAYBACK_TOMBSTONES.clear();
  MEMORY_PLAY_SESSIONS.clear();
  MEMORY_LEGACY_ADOPT_GUARDS.clear();
}



