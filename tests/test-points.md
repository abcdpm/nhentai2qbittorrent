# 测试点清单（Test Points）

> 维护方式：新增需求 / 修 Bug 时先补本表，再写用例；用例与测试点编号一一对应。
> 用例实现：`server/test/run-tests.js`（`npm test`，无外网依赖）；前端交互以 Playwright 手工验证记录。

| 编号 | 来源（需求/Bug） | 类型 | 测试点描述 | 预期结果 | 用例位置 | 状态 |
|---|---|---|---|---|---|---|
| TP-001 | REQ-001 广告图库按 gid 聚合 | 正向 | `GET /api/ads/library` 返回 `gidGroups`（按本子聚合 sha1、lastSeen 倒序） | 每 gid 一张卡数据；`items` 保留兼容 | server/test/run-tests.js | 通过 |
| TP-002 | REQ-001 广告图库 | 边界 | 超过 `adFilterAdBackupDays`（默认 14 天）的 gid | 不进 `gidGroups`、本地 `data/ads/archive/<gid>/` 被删、AdLibrary 记录保留 | server/test/run-tests.js | 通过 |
| TP-003 | REQ-002 误判广告重下 | 正向 | `POST /api/ads/library/redownload { gid, sha1s }` | 只屏蔽勾选的 sha1、gid 入队 1 次、`lrrOldArcids` 双来源 | server/test/run-tests.js | 通过 |
| TP-004 | REQ-002 误判广告重下 | 兼容 | 旧参数 `{ sha1 }` | 仍可用（屏蔽该指纹 + 其命中 gid 重下） | server/test/run-tests.js | 通过 |
| TP-005 | REQ-002 误判广告重下 | 异常 | gid 仍被现有任务占用（skipped） | `queued=0/skipped=1`，`lrrOldArcids` 补到现有任务 | server/test/run-tests.js | 通过 |
| TP-006 | REQ-003 LRR 元数据继承 | 正向 | lrrReplace：删旧前抓 tags(含 favorite)+分类 → 新档回写 tags 合并 + 回加分类 → 才删旧 | 回写早于删除；动态搜索分类跳过 | server/test/run-tests.js | 通过 |
| TP-007 | REQ-003 LRR 元数据继承 | 异常 | 旧档 metadata 404 | 跳过继承，仍上传并删旧 | server/test/run-tests.js | 通过 |
| TP-008 | REQ-003 LRR 元数据继承 | 异常 | `PUT /metadata` 404（旧版 LRR）/ 分类 423 | 回退 `PUT tags?mode=add`；423 记 errors 不阻塞 | server/test/run-tests.js | 通过 |
| TP-009 | REQ-003 LRR 元数据继承 | 边界 | `lrrInheritMeta=false` 开关 | 不抓取/不回写，仍上传并删旧 | server/test/run-tests.js | 通过 |
| TP-010 | REQ-004 客户端 UI | 正向 | 图库：一个本子一整行、日期与「误判广告 重新下载」同行、全选按钮在其左侧 | DOM/布局符合（Playwright 验证） | Playwright 手工 | 通过 |
| TP-011 | REQ-004 客户端 UI | 正向 | 全选按钮点两下 = 全选 / 取消全选；复选框 hover 显示、勾选常显 | 状态与文案同步（Playwright 验证） | Playwright 手工 | 通过 |
| TP-012 | REQ-004 客户端 UI | 正向 | 点击缩略图放大（lightbox）：遮罩点击/Esc/✕ 关闭；点勾选框不触发 | 复用 blob URL；懒加载补载可放大（Playwright 验证） | Playwright 手工 | 通过 |
| TP-013 | REQ-005 健康检查 | 正向 | `GET /api/health` 公开（无 GPU Key/会话） | 200 `{ok,status,version,uptimeSec}`；其它 `/api/*` 仍 401 | server/test/run-tests.js | 通过 |
| TP-014 | REQ-006 规范落地 | 安全/环境 | `.env` 不入库/不入镜像；Dockerfile 过 dockerfile-check + hadolint；compose 无 version/无 :latest | 全部通过（见 tests/test-report.md） | scripts/run-tests.sh L1/L5 | 通过 |
| TP-015 | REQ-006 规范落地 | 安全 | `build-and-push.sh --dry-run` 不改 `.env`（sha256 比对） | 前后 sha256 一致 | 手工 + scripts/run-tests.sh | 通过 |

| TP-016 | REQ-007 误判广告日志 | 正向 | redownload 时追加 `data/ads/misjudge.jsonl`（gid / sha1s / items 上下文）；`GET /api/ads/library/misjudge-log` 可读；未鉴权 401 | 记录内容与字段完整，可读回 | server/test/run-tests.js | 通过 |
| TP-017 | REQ-008 清空记录 | 正向/异常 | `POST /api/ads/library/clear` → pages/lastSeen 清空、gidGroups 清空、**指纹保留**（hasSha1 仍 true）；幂等 cleared=0；GET→405 | 指纹仍在 items，仅命中记录被清 | server/test/run-tests.js | 通过 |
| TP-018 | REQ-009 图库 UI | 正向 | 每页 3 卡（1080p 无页面滚动）；日期+全选靠右；未勾选时「误判广告 重新下载」不占位；清空按钮在「补全预览图（重抓）」左侧 | 布局与按钮位置符合（Playwright 验证） | Playwright 手工 | 通过 |
| TP-019 | REQ-010 lightbox 切换 | 正向 | 放大后上一张/下一张（按钮 + ←/→ 键）、`N / M` 序号、首尾循环；单图不显示按钮 | 切换后 src 变化、序号正确（Playwright 验证） | Playwright 手工 | 通过 |

## 覆盖维度自检
- [x] 正向路径
- [x] 参数 / 边界（空值、极大值、非法类型）
- [x] 异常 / 鉴权（401/403/404/409/422/423）
- [x] 前后端联动（接口契约、状态码、字段）
