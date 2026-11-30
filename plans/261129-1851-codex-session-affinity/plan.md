---
title: "Session affinity cho nhiều provider"
description: "Chia account theo session, giữ ghim qua restart và chỉ đổi ghim khi failover thành công."
status: completed
priority: P1
branch: feat/codex-session-affinity
tags: [codex, routing, sqlite]
created: 2026-11-29
---

# Session affinity cho nhiều provider

## Mục tiêu và phạm vi

Với mỗi provider được bật, thread đủ điều kiện lấy account theo Round Robin khi tạo session, sau đó dùng lại account nếu còn đủ điều kiện. Ghim nằm trong SQLite và hết hạn sau 2 giờ không dùng. Khi router chuyển từ A sang B, ghim chỉ chuyển sang B sau thành công được xác nhận. Thiết kế giữ thẩm quyền của ACL, bộ lọc account, retry và failover hiện có.

Áp dụng cho luồng chat trực tiếp với API key 9Router đang hoạt động. Phase 01 xác minh theo bộ provider, client và endpoint, gồm thread ID tường minh và dấu hiệu upstream thành công. Mốc nghiệm thu đầu gồm ít nhất hai provider đã xác minh, gồm Codex CLI qua Responses và Claude Code qua Anthropic Messages. Compact tiếp tục dùng routing hiện hành và cần xác minh riêng để mở hỗ trợ. Combo, capacity adapter, luồng budget và thay đổi định dạng client nằm ngoài phạm vi. Một instance là điều kiện triển khai của SQLite. Nếu sau này cần nhiều replica dùng chung pool, Redis phải chia sẻ nguyên tử cả ghim lẫn con trỏ.

## Cài đặt kích hoạt

Trên dashboard, mở **Settings → Routing Strategy → Session Affinity** (`/dashboard/profile`). Mục này nằm ngay dưới phần **Round Robin** và **Sticky Limit**, trước **Combo Round Robin**. Mô tả đã chốt là “Keep each conversation on the same account while it’s available.” Danh sách **Enabled providers** mặc định chưa chọn provider nào. Session mới đủ điều kiện dùng Round Robin theo session kể cả khi Round Robin theo lượt gọi tắt. Bỏ chọn một provider đưa request mới của provider đó về chiến lược hiện có. [Cấu hình định tuyến chung](<../../src/app/(dashboard)/dashboard/profile/page.js>)

Dashboard đọc và lưu danh sách ID chuẩn hóa `sessionAffinityProviders` qua `GET/PATCH /api/settings`. Chỉ provider đã qua xác minh mới xuất hiện trong danh sách chọn. Settings lưu trong SQLite và áp dụng cho request mới sau khi lưu thành công. Khóa cấp cao nhất giữ cài đặt này độc lập với các lần ghi `providerStrategies`. [Settings API](../../src/app/api/settings/route.js) · [Settings repo](../../src/lib/db/repos/settingsRepo.js)

## Baseline và quyết định

- `feat/codex-session-affinity` bắt đầu từ `origin/develop` tại `6c8ba6b280916ed4d04ef867819c43214a31b810`, sau đó fast-forward lên `c30438a0db43566aee38761bded7d52913bdbd00` để gồm bản sửa budget Codex qua combo và subagent. Baseline có đường budget Codex qua `routeBudgetChat` và nhánh account successor mang bằng chứng. Đường affinity chỉ nhận ngữ cảnh được truyền tường minh từ nhánh ordinary trực tiếp. [Responses](../../src/app/api/v1/responses/route.js) · [Chat handler](../../src/sse/handlers/chat.js)
- Round Robin có con trỏ riêng theo provider. Tái sử dụng bộ lọc pool và đường ưu tiên account hiện có. Dùng thứ tự pool ổn định để chọn account tiếp theo. Điều kiện để chia đều theo vòng là pool khả dụng ổn định. Khi pool biến động, giữ thứ tự xác định trên các account còn đủ điều kiện. Phương án theo thời điểm dùng gần nhất cần chỉ số riêng theo session, vì bộ đếm hiện tại phục vụ luồng per-request. [Bộ chọn account](../../src/sse/services/auth.js)
- Với SSE, chỉ terminal thành công thật của upstream mới xác nhận B. Giữ giới hạn retry ở executor, dùng failover hiện tại trước khi trả response và giữ nguyên các cổng của budget. [Codex executor](../../open-sse/executors/codex.js) · [Xử lý SSE](../../open-sse/utils/stream.js)
- Khởi động DB đã đánh dấu budget xác minh schema hiện hành và bỏ qua migration thường. Dùng hai scope trong SQLite `kv` cho ghim và con trỏ để giữ khả năng mở DB hiện có. [Kiểm tra DB khi khởi động](../../src/lib/accounting/node-existing-audit.js)

## Các phase

| Phase | Nội dung | Phụ thuộc | Trạng thái |
| --- | --- | --- | --- |
| 01 | [Xác minh thread ID và ranh giới route](./phase-01-start.md) | Baseline develop | Completed |
| 02 | [Lưu ghim và gán session trong SQLite](./phase-02-sqlite-and-session-assignment.md) | 01 | Completed |
| 03 | [Cài đặt chung, định tuyến và chốt failover](./phase-03-codex-routing-and-failover.md) | 01, 02 | Completed |
| 04 | [Nghiệm thu và hướng dẫn vận hành](./phase-04-acceptance-and-rollout.md) | 01–03 | Completed |

## Tiêu chí nghiệm thu

- [x] Hai session cùng key và hai account khả dụng luân phiên khi gán lần đầu, sau đó giữ account qua ít nhất bốn lượt xen kẽ mỗi session. Hai request đầu đồng thời của cùng session dùng một ghim và chỉ tiến con trỏ một lần.
- [x] Cùng thread ID trên hai API key có ghim độc lập. Key không hợp lệ, thread không đủ căn cứ, cấu hình tắt và route ngoài phạm vi giữ hành vi hiện tại.
- [x] Trang Settings cho phép bật riêng từng provider được hỗ trợ. Bật hoặc tắt một provider có hiệu lực cho request mới và giữ qua reload/restart. Cập nhật xen kẽ giữ riêng lựa chọn provider và cấu hình Round Robin.
- [x] Hai provider chạy trọn luồng ghim qua ingress và upstream loopback. Cùng API key và thread ID qua hai provider dùng ghim, TTL và con trỏ độc lập. Provider chưa bật hoặc đường chưa xác minh có 0 thao tác trên kho affinity.
- [x] Process mới mở cùng volume SQLite tiếp tục dùng cùng account và thế hệ ghim. Dùng lại ghim gia hạn TTL. Ghim hết hạn được gán mới. Cập nhật từ lượt cũ không đè ghim đã đổi hoặc được tạo lại.
- [x] Retry cùng account thành công giữ A. Failover đến B rồi nhận terminal thành công giữ B sau khi A hồi phục. SSE lỗi, hủy hoặc EOF thiếu terminal không chốt B và không phát sinh lượt gửi mới sau output.
- [x] Hồi quy bảo toàn hành vi budget. Combo và Compact giữ nguyên kho affinity. Routing chỉ tra kho affinity từ nhánh ordinary trực tiếp đủ điều kiện.

## Handoff

Ma trận hỗ trợ ở [phase 01](./phase-01-start.md). Kết quả build, kiểm thử dashboard và cách rollback ở [phase 04](./phase-04-acceptance-and-rollout.md).

## Validation Log

### Lần 1

- Đối chiếu bốn phase với source của branch. Responses và Compact đi qua budget ingress. Bộ chọn credentials có bước lọc và ưu tiên account. Parser downstream có terminal tổng hợp nên phase 03 yêu cầu tín hiệu upstream thật. Schema, bootstrap và backup có đường kiểm tra riêng. Client probe và hành vi mới sẽ được kiểm chứng khi triển khai.
- Lần rà soát đầu so sánh vị trí trên trang provider với Settings. Lần 2 thay quyết định này để hỗ trợ cấu hình nhiều provider từ một nơi.
- Phase 03 đã chỉ rõ control, payload và lỗi khi lưu. Phase 04 đã bổ sung nghiệm thu dashboard, cập nhật cài đặt xen kẽ và hiệu lực trên request tiếp theo.

### Lần 2

Người dùng yêu cầu áp dụng cho nhiều provider và đặt cấu hình ở một nơi chung. Chọn mục **Routing Strategy** có sẵn trong **Settings**, với danh sách chọn riêng từng provider. Cập nhật index và các tiêu chí ở bốn phase. Tên branch và thư mục giữ nguyên để dùng tiếp worktree hiện có.


### Xác minh sau triển khai

- Trên `c30438a0`, 56 test Vitest qua, gồm hai ingress, concurrency, TTL, tái sử dụng ghim từ process mới, retry, failover, hủy SSE, Combo và Compact.
- 296 test budget qua trên baseline mới. Nhóm tích hợp gồm 117 test, có Codex OAuth qua combo và payload subagent.
- Production build với SQLite tạm qua bước đóng gói standalone và sinh 153 trang. Chromium trên build này kiểm tra lựa chọn mặc định, cập nhật Round Robin xen kẽ, lỗi lưu và restart dashboard dùng cùng SQLite.
- ESLint báo một lỗi và một cảnh báo có sẵn trong trang Settings. Chạy cùng lệnh trên file tại `HEAD` xác nhận cả hai đã có trên baseline.
