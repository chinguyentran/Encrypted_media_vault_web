# Hướng dẫn Deploy EMV Web Vault & Admin Control Plane lên Vercel

Thư mục `web/` tách biệt hoàn toàn với ứng dụng Desktop (`src/`), giúp bạn dễ quản lý và deploy lên **Vercel ($0/tháng)** mà không làm tăng dung lượng bộ cài Windows.

---

## Bước 1 — Tạo Postgres miễn phí (Supabase hoặc Neon)
1. Tạo project miễn phí tại [Supabase](https://supabase.com) hoặc [Neon](https://neon.tech).
2. Mở **SQL Editor**, dán toàn bộ nội dung tệp [db/schema.sql](./db/schema.sql) và bấm **Run** để tạo 6 bảng quản trị + `system_settings` (chính sách mặc định: `OPEN`).
3. Sao chép chuỗi kết nối `DATABASE_URL` từ mục **Transaction pooler (port `6543`, IPv4)** trên Supabase (`postgres://postgres.<ref>:<password>@<host>:6543/postgres?sslmode=require`).
   - Lưu ý: nếu mật khẩu database chứa ký tự đặc biệt như `@`, hãy **percent-encode** trong URL (ví dụ `@` → `%40`) trước khi dán vào biến môi trường Vercel. Tuyệt đối **không** commit mật khẩu thật vào Git.

## Bước 2 — Cấu hình Google Cloud OAuth 2.0
1. Vào **Google Cloud Console → APIs & Services → Credentials → Create OAuth Client ID (Web application)**.
2. Thêm **Authorized redirect URI**:
   ```
   https://<ten-project-cua-ban>.vercel.app/api/oauth/callback
   ```
3. Lưu lại `GOOGLE_CLIENT_ID` và `GOOGLE_CLIENT_SECRET`.

## Bước 3 — Deploy lên Vercel
1. Import repository `Encrypted_media_vault_web` vào [Vercel](https://vercel.com).
2. Ở mục **Root Directory**:
   - Nếu deploy từ repo riêng `Encrypted_media_vault_web`: giữ mặc định **`./`** (KHÔNG đổi thành `web`).
   - Chỉ đặt `web` nếu bạn import từ monorepo chung chứa cả Desktop App.
   - Vercel sẽ tự nhận [vercel.json](./vercel.json): `buildCommand = npm run build`, `outputDirectory = public`.
3. Khai báo toàn bộ biến môi trường theo mẫu [.env.example](./.env.example):
   - `DATABASE_URL`
   - `GOOGLE_CLIENT_ID`
   - `GOOGLE_CLIENT_SECRET`
   - `APP_BASE_URL` (VD: `https://emv-vault.vercel.app`)
   - `SESSION_SECRET` (chuỗi ngẫu nhiên 64 ký tự hex)
   - `ENTITLEMENT_PRIVATE_KEY_PEM` & `ENTITLEMENT_PUBLIC_KEY_PEM` (tùy chọn, dùng ký token offline cho Desktop App)
   - `SUPER_ADMIN_EMAIL` (email chủ sở hữu; người đầu tiên đăng nhập cũng tự được gán `SUPER_ADMIN`)
4. Bấm **Deploy**. Mở URL Vercel và đăng nhập bằng Google — tài khoản đầu tiên tự nhận quyền **`SUPER_ADMIN`**.

## Bước 4 — Kết nối Desktop App (tùy chọn)
Khi muốn Desktop App đồng bộ vai trò/quyền với Control Plane trên Vercel, đặt biến môi trường trên máy:
```powershell
$env:EMV_CONTROL_PLANE_URL = "https://<ten-project-cua-ban>.vercel.app"
```
(Và nếu dùng `Ed25519` offline verification, đặt thêm `EMV_ENTITLEMENT_PUBLIC_KEY_PEM`.)

> **Zero-Knowledge 100%:** Toàn bộ tệp video/ảnh và `emv_cloud_catalog.enc` được tải thẳng từ **Google Drive → Trình duyệt** và giải mã **AES-256-CTR** ngay trong RAM Service Worker. Máy chủ Vercel **không bao giờ** nhận video, `PIN 6 số` hay khóa `DEK`.
