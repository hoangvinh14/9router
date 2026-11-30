---
phase: 2
title: "Lưu ghim và gán session trong SQLite"
status: completed
dependencies: [1]
---

# Phase 02. Lưu ghim và gán session trong SQLite

- **File phụ trách** — [Kho affinity](../../src/lib/db/repos/session-affinity-repo.js), [schema](../../src/lib/db/schema.js) và [kiểm thử ingress](../../tests/unit/session-affinity-ingress.test.js).

## Các bước

- [x] Lưu ghim trong scope `sessionAffinityPins` của SQLite `kv` bằng SHA-256 từ API key ID, provider ID và thread ID. Giá trị gồm connection ID, thế hệ và hạn dùng. Lưu con trỏ riêng mỗi provider trong `sessionAffinityCursors`. Dọn các ghim hết hạn theo lô tối đa 256 khi tạo ghim.
- [x] Dùng một giao dịch để đọc ghim hoặc gán account kế tiếp theo priority và ID từ pool đủ điều kiện. Tiến con trỏ cùng lúc với việc lưu ghim. Pool rỗng giữ nguyên trạng thái. Giao dịch kết thúc trước dispatch upstream.
- [x] Gia hạn 2 giờ khi dùng lại ghim. Khi đổi account hoặc tạo lại sau hết hạn, cấp thế hệ mới. Chốt failover bằng phép cập nhật có điều kiện trên thế hệ và hạn dùng, giữ con trỏ provider.
- [x] Dùng schema hiện hành để bảo toàn khả năng mở database đã đánh dấu budget qua startup audit.

## Xác minh và rollback

Test ingress kiểm tra hai request đồng thời, cách ly key và provider, process mới đọc và dùng lại ghim SQLite, gia hạn và hết hạn, cùng cập nhật đến muộn. Các fixture budget về app schema và backup qua lần lượt 24 và 16 test. Bỏ chọn provider để rollback routing của provider đó.
