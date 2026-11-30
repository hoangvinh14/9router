---
title: Lap plan session affinity cho Codex
date: 2026-11-30
summary: Tao worktree tu origin/develop va kiem tra plan bon phase.
---

# Lap plan session affinity cho Codex

Branch `feat/codex-session-affinity` được tạo từ `origin/develop` tại `6c8ba6b2`. Baseline đã có budget Codex nên phiên bản affinity này chỉ áp dụng cho luồng Codex ordinary trực tiếp. Plan dùng SQLite và Round Robin theo session, TTL trượt 2 giờ và chốt failover từ terminal upstream đã xác nhận. Compact có cổng xác minh riêng.

Plan qua `ak plan validate`. Bước thực thi đầu tiên là probe thread ID bằng Codex CLI qua endpoint loopback.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
