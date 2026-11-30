---
phase: 1
title: "Xác minh thread ID và ranh giới route"
status: completed
dependencies: []
---

# Phase 01. Xác minh thread ID và ranh giới route

- **File phụ trách** — [Session manager](../../open-sse/utils/sessionManager.js), [unit test](../../tests/unit/session-manager.test.js) và đường nhận diện key ở [key access](../../src/sse/services/keyAccess.js). Phase 03 nối ngữ cảnh vào handler.

## Các bước

- [x] Lập ma trận hỗ trợ theo provider, client, endpoint và format upstream. Với mỗi đường, ghi nguồn thread ID, độ ổn định qua các lượt, nhận dạng từ request gốc, dấu hiệu thành công thật cho SSE/JSON và điều kiện failover tương ứng. Chỉ khai báo hỗ trợ sau khi có đủ bằng chứng. Nghiệm thu ít nhất hai provider.
- [x] Chạy Codex CLI 0.172.0 hoặc phiên bản mục tiêu với endpoint loopback, key thử nghiệm và hai thread có cùng prompt đầu. Ghi phiên bản, endpoint và kiểm tra `x-client-request-id` ổn định qua nhiều lượt trong từng thread nhưng khác nhau giữa hai thread. Chỉ giữ kết luận hoặc ID đã ánh xạ.
- [x] Kiểm tra Compact có gửi cùng thread ID và có tín hiệu thành công phù hợp hay không. Chỉ đưa Compact vào phạm vi khi đủ cả hai bằng chứng. Nếu Responses thiếu thread ID đáng tin cậy, trì hoãn hỗ trợ đường đó. [Responses ingress](../../src/app/api/v1/responses/route.js) · [Compact ingress](../../src/app/api/v1/responses/compact/route.js)
- [x] Kiểm tra Anthropic/Claude Code qua `/v1/messages` như ứng viên thứ hai. Đối chiếu `x-claude-code-session-id` hoặc session ID trong `metadata.user_id`, và xác minh `message_stop` upstream cho streaming trên đường ordinary. Nếu không qua xác minh, chọn provider kế tiếp có ngữ cảnh hội thoại rõ ràng và hoàn tất cùng ma trận trước khi nghiệm thu nhiều provider. [Messages ingress](../../src/app/api/v1/messages/route.js) · [Session manager](../../open-sse/utils/sessionManager.js)
- [x] Tách cách đọc thread ID đã kiểm chứng để dùng cho routing. Giới hạn độ dài theo quy tắc hiện có và đọc từ request gốc. Giữ resolver prompt cache hiện tại. Xác định `apiKeyId` từ record đang hoạt động, gồm cả key unrestricted, với cùng quy tắc lấy key của ACL. Tra ghim sau auth và ACL. Đầu vào dùng riêng cho cache, ID tự sinh, ID thiếu hoặc quá dài giữ routing cũ.
- [x] Kiểm thử hai thread cùng prompt, trường ID thiếu/quá dài, client khác và key unrestricted. Không lưu key thô, prompt, user-agent hoặc credential trong kho affinity.

## Ma trận đã xác minh

| Provider | Client và endpoint | Thread ID | Thành công upstream |
| --- | --- | --- | --- |
| Codex | Codex CLI 0.172.0, `/v1/responses` | `x-client-request-id` giữ qua các lượt trong probe loopback của báo cáo khảo sát | SSE `response.completed` có trạng thái `completed`. JSON response có trạng thái `completed` và mảng output. |
| Anthropic | Claude Code 2.1.332, `/v1/messages` | Probe loopback 3/3, hai lượt cùng thread ID và một thread khác, đối chiếu header `x-claude-code-session-id` và `metadata.user_id` | SSE `message_stop`. JSON message có content và stop reason. |
| Codex Compact | `/v1/responses/compact` | Cần xác minh riêng trên endpoint này | Chạy theo routing hiện có. |

Cả hai provider dùng tín hiệu failover của router hiện tại. [Nhận diện thread](../../src/sse/services/session-affinity.js) · [Nhận diện thành công](../../open-sse/utils/session-affinity-completion.js) · [Kiểm thử ingress](../../tests/unit/session-affinity-ingress.test.js)
