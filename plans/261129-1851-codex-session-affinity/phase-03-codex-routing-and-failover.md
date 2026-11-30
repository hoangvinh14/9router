---
phase: 3
title: "Cài đặt chung, định tuyến và chốt failover"
status: completed
dependencies: [1, 2]
---

# Phase 03. Cài đặt chung, định tuyến và chốt failover

- **File phụ trách** — [Settings page](<../../src/app/(dashboard)/dashboard/profile/page.js>), [Settings API](../../src/app/api/settings/route.js), [settings repo](../../src/lib/db/repos/settingsRepo.js), [chat handler](../../src/sse/handlers/chat.js), [chọn credentials](../../src/sse/services/auth.js), [chat core](../../open-sse/handlers/chatCore.js), [bộ quan sát terminal upstream](../../open-sse/utils/session-affinity-completion.js) và [non-streaming handler](../../open-sse/handlers/chatCore/nonStreamingHandler.js). Xem [kiểm thử ingress](../../tests/unit/session-affinity-ingress.test.js).

## Các bước

- [x] Thêm mục **Session Affinity** ở **Settings → Routing Strategy**, sau **Round Robin** và **Sticky Limit**, trước **Combo Round Robin**. Hiện danh sách chọn từng provider được hỗ trợ và giải thích TTL hai giờ. Đọc trạng thái bằng GET, cho lưu lựa chọn bằng PATCH, khóa control khi đang lưu hoặc chưa tải được settings và báo lỗi nếu lưu thất bại.
- [x] Dùng một danh mục hỗ trợ dùng chung cho UI, xác thực Settings API và eligibility của router, với ID provider chuẩn hóa và các đường đã xác minh ở phase 01. Lưu danh sách ID không trùng tại `sessionAffinityProviders` với mặc định `[]`. PATCH chỉ gửi trường này và trả 400 cho kiểu sai hoặc ID chưa hỗ trợ. Tái sử dụng giao dịch settings và guard của dashboard. Các lựa chọn vẫn hoạt động độc lập với `providerStrategies`.
- [x] Chỉ vào affinity nếu provider nằm trong danh sách đã bật và bộ provider/client/endpoint của request được hỗ trợ. Áp dụng cho request mới ngay sau khi lưu, kể cả khi Round Robin theo lượt gọi tắt. Truyền ngữ cảnh tường minh từ nhánh ordinary trực tiếp sau auth, ACL và kiểm tra combo/capacity adapter. Các nhánh ngoài phạm vi không truy cập kho ghim.
- [x] Tái sử dụng bộ lọc hiện có và cơ chế `preferredConnectionId` cho ghim còn khả dụng. Nếu A chỉ thiếu model theo cấu hình, B có thể phục vụ request đó và ghim cấp provider vẫn trỏ về A. Nếu A bị disable, bị cooldown hoặc lỗi đủ điều kiện failover, mang thế hệ của ghim A qua các lượt thử và tiếp tục dùng tập account bị loại của request.
- [x] Dùng retry transport/SSE sẵn có trước output, sau đó dùng đường quota/cooldown/failover đang có. Budget tiếp tục dùng đường account successor có bằng chứng riêng. Khi response streaming đã được trả, lỗi ở stream kết thúc lượt hiện tại mà không tạo lượt gửi mới. [Codex executor](../../open-sse/executors/codex.js)
- [x] Xác nhận thành công bằng tín hiệu upstream theo giao thức đã kiểm chứng, như `response.completed` cho Codex Responses hay `message_stop` cho Anthropic Messages. Báo trước khi terminal ra client. Với JSON, xác nhận sau khi parse và kiểm tra body. Với SSE được gom thành JSON, kiểm tra terminal upstream. HTTP 200 một mình, EOF, terminal tổng hợp, lỗi và hủy trước terminal không đủ điều kiện. Chốt B bằng CAS một lần, giữ B sau khi A hồi phục.
- [x] Nếu chỉ kho affinity lỗi, dùng đường ordinary cũ ở bước chọn hoặc trả nguyên kết quả upstream khi lỗi ghi sau dispatch. Giữ cơ chế chặn hiện có cho lỗi auth, DB hoặc accounting vốn chặn request. Không gửi lại vì lỗi ghi ghim. Log nhóm lỗi mà không in ID thread thô.

## Xác minh

Chạy `npm --prefix tests test -- unit/session-affinity-ingress.test.js unit/base-executor-retry.test.js unit/account-fallback-4xx.test.js unit/openai-responses-terminal-event.test.js unit/responses-abort-terminal.test.js unit/session-manager.test.js`. Kiểm tra retry 502 giữ account, failover khi 429, EOF thiếu terminal, hủy sau output, giữ account mới khi account cũ hồi phục và CAS từ thế hệ cũ. Chạy thêm `node tests/fixtures/budget/run-handlers.mjs` và `node tests/fixtures/budget/run-core.mjs` để kiểm tra các ranh giới budget.
