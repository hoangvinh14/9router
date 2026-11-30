---
phase: 4
title: "Nghiệm thu và hướng dẫn vận hành"
status: completed
dependencies: [1, 2, 3]
---

# Phase 04. Nghiệm thu và hướng dẫn vận hành

## Các bước

- [x] Nghiệm thu qua [kiểm thử ingress](../../tests/unit/session-affinity-ingress.test.js) với hai account cho mỗi provider, hai API key và upstream loopback. Kiểm tra đồng thời, bốn lượt xen kẽ, retry 502, failover 429, EOF thiếu terminal, hủy sau output, khôi phục account cũ, process mới mở cùng SQLite và dùng lại ghim, TTL và CAS. So sánh dữ liệu affinity trước và sau request Combo và Compact.
- [x] Ghi đường bật/tắt, TTL, failover và điều kiện một instance trong [kiến trúc định tuyến](../../docs/ARCHITECTURE.md).
- [x] Nghiệm thu production build và Chromium. Kiểm tra mặc định tắt, bật độc lập, lưu xen kẽ với Round Robin, lỗi lưu và restart server với cùng dữ liệu.
- [x] Chạy lại nhóm kiểm thử affinity và budget trên commit develop mới nhất. Ghi kết quả trong [plan](./plan.md).

## Rollback

Bỏ chọn từng provider để rollback riêng hoặc lưu danh sách rỗng để tắt toàn bộ. Request tiếp theo dùng routing thông thường. Số liệu loopback xác minh việc định tuyến và không cung cấp tỷ lệ cached tokens trên upstream thật.
