---
title: Nghiệm thu Session Affinity cho Codex và Anthropic
date: 2026-11-30
summary: "Hoàn tất định tuyến theo phiên, nghiệm thu Settings và cập nhật lên develop c30438a0."
---

# Nghiệm thu Session Affinity cho Codex và Anthropic

## Thay đổi

- Đặt Session Affinity trong Settings → Routing Strategy. Codex và Anthropic mặc định tắt và có thể bật riêng.
- Lưu ghim và con trỏ trong hai scope mới trong bảng SQLite `kv` hiện có. Dùng thế hệ ghim để chỉ cập nhật account sau terminal upstream thành công.

## Bằng chứng

- Nền develop c30438a0, production build standalone thành công, 56 test định tuyến và 296 test budget qua.
- Chromium xác nhận mặc định tắt, bật riêng từng provider, lưu xen kẽ Round Robin, phục hồi lựa chọn khi PATCH lỗi và giữ cấu hình qua restart.
- Một process mới mở cùng SQLite và dùng lại ghim. Kiểm tra loopback xác minh định tuyến. Tỷ lệ cached tokens trên upstream thật chưa được đo.
- ESLint ghi nhận một lỗi và một cảnh báo đã tồn tại ở trang Settings trên develop.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
