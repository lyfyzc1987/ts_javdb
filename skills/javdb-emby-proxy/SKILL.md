---
name: javdb-emby-proxy
description: 调试和调整 JavDB-to-Emby Cloudflare Worker 的播放源解析、双阶段首屏/播放预算、登录与播放状态、分类/演员/标签交互、媒体转发安全，以及相关验证方式。
---

# JavDB Emby Proxy 解析预算与客户端能力技能

## 适用场景

- 修改详情页或 `PlaybackInfo` 的播放源等待行为。
- 排查登录、播放进度、跨设备记录、收藏、排序、演员/标签点击等客户端能力。
- 调整媒体转发安全、MemoJav 短链、多线路解析和 CDN 备用线路保留行为。
- 排查“首屏只有一条线路/占位源，刷新后线路变多”或客户端播放超时。
- 调整 Cloudflare Worker/Pages 的解析预算部署参数。

## 核心模型

- 详情请求使用 `ITEM_DETAIL_RESOLVE_BUDGET_MS` 控制等待播放源解析的时间。
- 播放请求使用 `PLAYBACK_INFO_RESOLVE_BUDGET_MS` 单独控制等待时间。
- 源码默认值都是 `8000`；当前 Worker 和 Pages 配置分别为 `2000` 和 `8000`。
- 详情页允许在预算内尽早返回资源元数据；冷启动解析继续后台执行。
- 公共解析器返回的线路会通过 `onPartial` 尽快发布；未完成快照只作为临时结果，不写入长期缓存。
- `PlaybackInfo` 和 `/Videos/{id}/stream` 会在后续等待完整结果，客户端通常可在下次刷新或播放时看到全部线路。

## 客户端能力模型

- **记住登录的账号密码**：`EMBY_REAL_JAVDB_LOGIN=false/0` 时走本地信任登录；未配置 `EMBY_LOGIN_PASSWORD` 时，把每个用户名首次输入的密码存到 D1/KV（key `login-password:v1:u:<md5>`），同一用户名之后必须用同一密码。`EMBY_REAL_JAVDB_LOGIN=true` 时仍走真实 JavDB 会话校验。
- **播放进度条**：客户端通过 `/Sessions/Playing/Progress|Stopped` 或 `/Users/{uid}/PlayingItems/{id}` 上报 `PositionTicks`；详情/列表把 `UserData.PlaybackPositionTicks` 和 `PlayedPercentage` 回填给客户端，`Resume` 列表据此生成续播。
- **跨设备同步播放记录**：播放状态按用户名分桶（`playback-state-v1:<deploy>:u:<md5>`），token 只做映射；同一账号在手机/平板/网页都读写同一个桶，天然同步。
- **隐藏媒体信息（先详情再解析视频和字幕）**：详情请求用 `ITEM_DETAIL_RESOLVE_BUDGET_MS` 只等元数据，播放源和字幕用独立预算/后台继续；播放器看不到上游细节，只拿到本服务的 `MediaSources`。字幕来源含迅雷（`api-shoulei-ssl.xunlei.com/oracle/subtitle`）和 SubtitleCat。
- **分类排序**：`SortBy`/`SortOrder` 支持 `Name/SortName`、`PremiereDate/ProductionYear/ReleaseDate/Year`、`DateCreated/DateAdded/CreatedDate`；非默认排序会全量抓取后排序再分页，默认“最新上架”保持快速分页。
- **点击演员搜索**：详情里的演员 `Id` 是 `person:<演员名>`；客户端点演员后服务端凭前缀反查名字并回源搜索可播放作品。
- **点击标签搜索**：`GenreItems/TagItems/StudioIds/SeriesId` 的 `Id` 带 `genre:/tag:/studio:/series:` 前缀；点击后服务端还原名字并搜索，内置“中文字幕”标签直接浏览对应片库。
- **移除播放记录**：支持 `DELETE /Users/{uid}/PlayingItems/{id}`、`DELETE /Users/{uid}/PlayedItems/{id}`、`DELETE /Items/{id}/UserData`、`/Items/{id}/UserData` 回写 0 进度等路径；删除会写墓碑，避免旧数据在迁移/同步时又回来。
- **收藏功能**：`POST/PUT/DELETE /Users/{uid}/FavoriteItems/{id}` 和 `POST/PUT/DELETE /Items/{id}/FavoriteItems` 都会写 `record.favorite`；收藏列表走 `/Users/{uid}/FavoriteItems`，演员也支持收藏（`personItemDto` 带 UserData）。
- **上映时间/简介**：详情 DTO 返回 `PremiereDate`、`ProductionYear`、`ReleaseDate`、`Overview`、`Tagline`，数据来自 JavDB 的 `release_date` 与 `summary`。

## 修改流程

1. 先确认是“详情首屏太慢”还是“点播放后客户端超时”。前者调整 `ITEM_DETAIL_RESOLVE_BUDGET_MS`，后者关注 `PLAYBACK_INFO_RESOLVE_BUDGET_MS`。
2. 修改对应 `wrangler.jsonc` 与 `wrangler.worker.jsonc` 的 `[vars]`，并同步 README 环境变量表和部署说明。
3. 如果需要改默认值或调度语义，同步更新 `src/emby.js` 中的默认常量与注释；不要只改配置。
4. 调整完成后运行 `npm test`，至少覆盖详情预算到期、PlaybackInfo 预算到期和后台解析继续执行的行为。

## Emby 兼容层

- 无插件接入：客户端只需把服务地址当普通 Emby 服务器，首次连接会依次命中 `/emby/System/Info/Public`、`/Users/AuthenticateByName`、`/Users/{uid}/Views`、`/Items`、`/Shows/{id}/Seasons` 等兼容路由。
- `handleEmby` 统一处理这些路由；客户端兼容判定在 `isEmbyClientRequest`，未匹配路由的兜底删除逻辑在 `handleFallbackDelete`。
- 改动兼容层时优先看 `src/emby.js` 的路由匹配段，不要在 Worker 入口散落新路由。

## 多线路解析

- 公共解析器响应体很大，`src/proxy.js` 用 `createResolverVariantParser` 边读边解析 JSON 数组，拿到首个变体就返回，不等整个响应结束。
- 多条线路合并时按“URL+variant+label”去重；URL 相同才视为重复，不同 CDN 的备用线路必须保留。
- 伪 HLS（data: 清单、图片外壳 TS、字体/图片资源）会在解析阶段被剔除或降级，不让客户端拿到假线路。
- CDN 备用线路：`MEDIA_HOSTS`/`MEDIA_SUFFIXES`/`EXTRA_MEDIA_HOSTS` 控制直链与代理可用的媒体主机；HLS 子资源（清单里动态发现的域名）由 `hlsChildHostAllowed` 单独放宽，但只限 `hls=1` + 明确 `kind` + `depth>=1` 的请求。

## MemoJav 零流量短链

- `GET /memo/<番号>` 默认 302 直连第一条真实播放源；`?source=<id>` 指定线路；`?json=1` 返回解析结果；`?refresh=1` 绕过缓存。
- 清单、密钥、分片都不经过 Worker；只有显式 `?proxy=1` 或浏览器预览页才走同源代理。
- `MEMOJAV_INCLUDE_PROXY_SOURCE=false` 可以不生成代理兜底源；默认开启时代理源名称保持“MemoJav 代理”，不伪装成 302 直连清晰度。
- HLS 变体展开后会补一条代理兜底源；302 直连线路的 UA 白名单在 `GETAV_DIRECT_USER_AGENTS`，不支持的 UA 会回退到同源代理。

## 媒体转发安全

- Range/206：`parseSingleByteRange`、`mediaRangeResponseMatchesRequest`、`mediaRangeValidator` 系列保证上游 206 的 Content-Range/ETag 与请求一致；`If-Range` 强校验后才允许继续复用。
- 512KB 小块策略：`MEDIA_PARALLEL_RANGE_CHUNK_BYTES = 512 * 1024`，只对“接近整段”的请求拆分，显式小 Range 直接透传；默认关闭，`MEDIA_PARALLEL_RANGE_ENABLED=true` 才启用。
- 域名白名单：直链源只认 `MEDIA_HOSTS`/`MEDIA_SUFFIXES`/`EXTRA_MEDIA_HOSTS`；拒绝 IP 字面量、localhost、内网/保留后缀、单标签主机名，防止开放代理。
- 上游连接有全局/主机两级限速（`MEDIA_UPSTREAM_CONNECTION_*`），并行 Range 失败会进入临时禁用窗口，避免把同一 CDN 打满。

## 回归与验收

- 详情预算到期时必须仍返回上映时间、简介、演员、标签、封面等资源详情。
- 后台解析完成后，PlaybackInfo 能拿到新的播放线路。
- 公共线路先返回时不允许丢失已有真实线路，也不能把未完成快照当作最终完整结果缓存。
- 使用 `npm test` 做全量回归；相关行为位于 `test/proxy.test.mjs` 的 detail/playback 预算用例。
- 登录：同一用户名换设备登录，密码必须一致；换实例后仍能校验（不能只靠进程内存）。
- 进度/记录：`Progress` 上报后详情 `UserData.PlaybackPositionTicks` 立即变化；`Resume` 列表能看到该条目；删除后不再出现在 Resume。
- 收藏：收藏/取消收藏后列表与详情 `IsFavorite` 一致。
- 排序：分类和演员/标签结果页按 `SortBy`/`SortOrder` 生效，默认顺序不受影响。
- 演员/标签：点击后返回对应可播放作品列表，不出现 404 或空结果。
- 媒体转发：上游 206 的 `Content-Range` 与客户端请求一致；非白名单域名返回 403；并行 Range 未启用时行为保持串行。
- MemoJav：默认 302 不产生媒体流量；`?proxy=1` 才走代理；302 目标 UA 不在白名单时回退代理。

## 部署注意事项

- 当前详情首屏预算压到 `2000` 是为了优先返回资源元数据，冷启动线路由 `PlaybackInfo` 补齐。
- 总请求截止线低于 Emby 客户端约 10 秒的 HTTP 超时；上调两个预算前，先核对客户端超时和总请求截止时间。
- 避免为等待“完整解析结果”盲目加大详情预算；这会让首屏重新撞上客户端超时。
- 登录密码和播放状态都依赖 D1/KV；只靠进程内存会在换实例后丢失或放行任意密码。
- `MEDIA_PARALLEL_RANGE_ENABLED` 默认关闭；开启前先确认目标 CDN 对并发连接的容忍度。
- `EXTRA_MEDIA_HOSTS` 只加确实验证过的 CDN 域名，不要为了临时播放放开整个后缀。
- MemoJav 302 短链的 UA 白名单要按真实播放器 UA 维护，避免把不支持的客户端也引导去直连。
