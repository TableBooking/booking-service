# Booking Service

Service NestJS/TypeScript triển khai phạm vi Người 4 theo tài liệu V2: 5 API, PostgreSQL riêng, transactional outbox/inbox và RabbitMQ. Operations quyết định trạng thái và phân bàn; Booking tiếp nhận yêu cầu và lưu read projection.

## Chạy local

Yêu cầu Node.js 22.19+ và Docker Compose v2. Các lệnh chạy từ thư mục này.

```powershell
npm ci
Copy-Item .env.example .env
# Điền DATABASE_URL bằng URI PostgreSQL Supabase (Direct/Session pooler 5432).
docker compose -f compose.dev.yaml up -d --wait rabbitmq
npm run build
npm run migrate
```

Lấy public key RSA từ Auth, lưu tại `keys/auth-public.pem` (hoặc sửa `JWT_PUBLIC_KEY_PATH` trong `.env`), rồi chạy:

```powershell
npm start
# Hoặc chế độ theo dõi thay đổi TypeScript:
npm run start:dev
```

Để thử độc lập khi chưa có Auth, chạy `npm run dev:token`, đặt `JWT_PUBLIC_KEY_PATH=./keys/dev-public.pem` trong `.env`, rồi khởi động service. Script tạo public key và in token CUSTOMER có hạn 2 giờ; private key chỉ tồn tại trong bộ nhớ của script. Mỗi lần chạy tạo một cặp khóa mới, cần restart service và dùng token mới. Tiện ích này chỉ dành cho môi trường phát triển; môi trường tích hợp dùng public key/token của Auth.

- HTTP: `http://localhost:3002` (Tracking dùng cổng `3004`).
- Liveness: `GET /health`; readiness: `GET /health/ready` kiểm tra schema/database.
- Database ứng dụng: PostgreSQL Supabase, schema mặc định `booking`. PostgreSQL dev `localhost:5544` chỉ dùng khi kiểm thử độc lập.
- RabbitMQ dev: `localhost:5684`; management: `http://localhost:15684`.
- Các cổng dev chỉ bind localhost; credentials mẫu nằm trong Compose và `.env.example`, phải thay khi triển khai thật.

Ví dụ PowerShell (gán `$token` bằng access token hợp lệ):

```powershell
$headers = @{
  Authorization = "Bearer $token"
  'Idempotency-Key' = [guid]::NewGuid().ToString()
}
$body = @{
  slotId = (Get-Date).AddDays(1).ToString('yyyy-MM-dd') + '-dinner'
  partySize = 4
  note = 'Gần cửa sổ'
} | ConvertTo-Json
$receipt = Invoke-RestMethod http://localhost:3002/api/bookings -Method Post `
  -Headers $headers -ContentType application/json -Body $body
Invoke-RestMethod "http://localhost:3002/api/bookings/$($receipt.bookingId)" -Headers $headers
```

Trả `202 / QUEUED` nghĩa là đã ghi nhận yêu cầu. Trước khi có event Operations, GET trả `state: null`, `version: 0`, chưa có `tableId`. Client polling GET để đọc trạng thái tiếp theo.

## API và xác thực

Snapshot 5 endpoint từ OpenAPI chung: [contracts/openapi.yaml](./contracts/openapi.yaml). Success response giữ đúng cấu trúc từng schema, chỉ danh sách dùng `{data, meta}`.

| API | Kết quả | Quyền |
| --- | --- | --- |
| `POST /api/bookings` | 202 `{bookingId, processingStatus:'QUEUED', createdAt}` | CUSTOMER/STAFF/MANAGER tự đặt cho JWT `sub` |
| `GET /api/bookings/mine?state=&page=1&limit=20` | 200 `{data,meta:{page,limit,total,totalPages}}` | Chỉ booking của chính tài khoản |
| `GET /api/bookings/:id` | 200 booking, `state`, `version`, `tableId?` | Owner hoặc STAFF/MANAGER |
| `POST /api/bookings/:id/cancellation-requests` | 202 `{commandId,bookingId,status:'PENDING'}` | Chỉ owner; body `{reason?:string}` |
| `GET /api/bookings/commands/:commandId` | 200 command PENDING/ACCEPTED/REJECTED | Chỉ owner, kể cả với STAFF/MANAGER |

- Verify RS256 tại service bằng public key local, bắt buộc `sub` UUID, `exp`, `iss=restaurant-auth`, `aud=restaurant-api`, và role hợp lệ. Tạo booking cần thêm claim `email` hợp lệ làm snapshot; không nhận `customerId` hay email từ body.
- Input create: `slotId` theo `YYYY-MM-DD-lunch|dinner`, `partySize` số nguyên 1–12, `note?`, `contactPhone?` tối đa 30 ký tự. Từ chối thuộc tính ngoài contract và các optional string có giá trị `null`.
- Kiểm tra ngày lịch thật và ngày không trước ngày hiện tại theo `Asia/Ho_Chi_Minh`. Operations xác nhận giờ bắt đầu, slot active, deadline và chỗ trống, kể cả slot cùng ngày.
- `Idempotency-Key` bắt buộc, dài 8–128 ký tự. Unique theo `(customerId,key)`, SHA-256 của payload chuẩn hóa, cùng payload trả lại nguyên receipt; khác payload trả `409 IDEMPOTENCY_CONFLICT`. Retry sau khi xử lý hoặc sau ngày đặt vẫn dùng receipt cũ.
- Query `state` nhận một trạng thái lifecycle; `page >= 1`, `1 <= limit <= 100` (giới hạn vận hành), mặc định 1/20. Sắp xếp `created_at DESC,id DESC` ổn định.
- Không có quyền đọc/hủy trả 404. Error envelope: `{code,message,correlationId,details?}`. Ưu tiên `X-Request-Id` UUID từ Gateway, sau đó `X-Correlation-Id`; tự tạo nếu thiếu hoặc sai, trả `X-Correlation-Id` và truyền vào event/log.
- Database tạm thời mất kết nối trả 503. Readiness vẫn 200 khi broker mất kết nối vì HTTP có thể ghi DB/outbox; trường `messaging` là `recovering`.

## Persistence và messaging

[migrations/](./migrations/) bám schema Booking V2. Migration 002 bổ sung unique partial index cho chính sách **mỗi booking chỉ một cancellation PENDING**. Các lần hủy lặp khi đang chờ trả cùng command, giữ nguyên reason đầu tiên. Command đã kết thúc thì có thể gửi yêu cầu mới để Operations đánh giá.

- Tạo booking: `booking_requests + outbox_events` cùng transaction. Concurrent insert dùng unique constraint và `ON CONFLICT`; không dựa vào kiểm tra trước insert.
- Tạo hủy: khóa request của owner, ghi `cancellation_commands + outbox_events` cùng transaction. Không sửa booking state tại HTTP handler.
- Relay: lấy mỗi lần một row bằng `FOR UPDATE SKIP LOCKED`, publish persistent/mandatory bằng confirm channel; chỉ đánh dấu `published_at` sau broker confirm và không bị returned/unroutable. Lỗi giữ pending, tăng attempts, retry theo interval; không loại event khỏi outbox sau số lần cố định. Sắp attempts trước giúp một event lỗi không giữ mãi các event khác.
- Mỗi lần publish giữ transaction/row lock qua lời gọi broker, có timeout. Đây là mô hình tối giản cho đồ án; tải lớn cần claim/lease ngoài transaction.
- Consumer: validate JSON Schema, `inbox + projection + command result` cùng transaction; ACK sau commit. Duplicate eventId bỏ qua, projection chỉ tăng `aggregate_version` ở điều kiện UPSERT trong PostgreSQL. State cũ vẫn có thể resolve command chưa kết thúc; command đã có kết quả không bị đổi bởi kết quả đến muộn.
- Consumer tự reconnect; retry qua queue TTL, mặc định 3 lần cách 5 giây, sau đó DLQ. Republish retry/DLQ cần confirm trước ACK message gốc. Khi replay DLQ phải giữ nguyên eventId trong JSON; thao tác replay do người vận hành thực hiện sau khi xử lý nguyên nhân.
- Không gọi đồng bộ Auth/Operations/Tracking/Notification và không truy cập database của service khác.

| Exchange | Loại | Công dụng |
| --- | --- | --- |
| `restaurant.events` | topic, durable | 4 domain event V1 |
| `restaurant.retry` | direct, durable | Retry theo routing key `booking.lifecycle.q` |
| `restaurant.dlx` | direct, durable | DLQ theo routing key `booking.lifecycle.q` |

Booking khai báo queue durable `booking.lifecycle.q` bind `booking.state-changed.v1` và `booking.cancellation-rejected.v1`, kèm `booking.lifecycle.q.retry` và `booking.lifecycle.q.dlq`. Retry queue dead-letter qua default exchange trở lại queue chính. Hạ tầng cần dùng thống nhất loại exchange và queue arguments này.

Booking phát `booking.requested.v1` và `booking.cancel-requested.v1`. **Operations/hạ tầng cần khai báo queue durable `operations.requests.q` và bind hai key này trước khi publish.** Nếu chưa có binding, mandatory return khiến event vẫn ở outbox và tự thử lại; không mất yêu cầu khi Operations chưa được cài đặt/chưa chạy. Booking không tự khai báo queue thuộc quyền quản lý của Operations, Tracking hay Notification.

JSON Schema gốc được chép nguyên vào [src/messaging/schemas/](./src/messaging/schemas/). Event envelope giữ `data.email`, `aggregateId`, `aggregateVersion` theo hợp đồng; producer lifecycle được kiểm tra là `operations-service`. Database lưu `contact_email`/`aggregate_version`, HTTP trả `version`. Fixture bàn giao cả bốn event: [test/fixtures/](./test/fixtures/).

## Broker dùng chung từ Infrastructure

Điền URI Supabase của sáu service và hai URI migrator của Tracking/Notification vào `infrastructure/generated/platform/settings.env` theo [ENVIRONMENT.md](../infrastructure/ENVIRONMENT.md), rồi chạy `npm run platform:up` trong [Infrastructure](../infrastructure/PLATFORM.md) để build web-client và sáu backend, chia sẻ public key Auth, chạy migration và dùng broker chung. Toàn bộ database ứng dụng dùng Supabase. Web ở `http://127.0.0.1:5174`, Gateway ở `http://127.0.0.1:8081`, email demo ở `http://127.0.0.1:8025`. Chỉ chạy `platform:smoke` trên môi trường Sandbox riêng. Không cần chạy Compose riêng bên dưới trong chế độ này.

Repository [infrastructure](../infrastructure/README.md) đã có broker với toàn bộ queue, retry/DLQ và tài khoản riêng cho từng service. Chạy `npm run up` trong repository đó trước. Không cần chạy broker riêng của Booking khi dùng broker chung.

Nếu Booking chạy trên host, nạp cấu hình local `.env` và file kết nối được tạo bởi Infrastructure theo thứ tự này:

```powershell
node --env-file=.env --env-file=../infrastructure/generated/booking.host.env dist/main.js
```

Nếu Booking chạy bằng Docker, [compose.infrastructure.yaml](./compose.infrastructure.yaml) nối container với network chung và dùng tài khoản Booking:

```powershell
docker compose --env-file .env --env-file ../infrastructure/generated/booking.docker.env `
  -f compose.dev.yaml -f compose.app.yaml -f compose.infrastructure.yaml `
  up -d --build --wait migrate booking
```

Các lệnh trên chạy trong thư mục Booking sau khi chuẩn bị public key và URI Supabase theo hướng dẫn local. Khi image đã được build, có thể dùng `--no-build`. Chỉ khởi động `migrate`, `booking` khi dùng broker chung. Không commit/copy nội dung file kết nối vào source; mỗi service chỉ nhận file credentials của chính mình.

## Cấu hình

Xem [.env.example](./.env.example). Biến bắt buộc: `DATABASE_URL`, `RABBITMQ_URL`, `JWT_PUBLIC_KEY_PATH`. Key RSA tối thiểu 2048 bit. Các mặc định:

`DATABASE_URL` là URI PostgreSQL trong Supabase → Connect, dùng Direct hoặc Session pooler (5432). Runtime và migration dùng cùng cấu hình, tự bật TLS xác minh đầy đủ; từ chối Transaction pooler (6543) vì migration dùng session advisory lock. `DB_SCHEMA` mặc định `booking` trên Supabase; migration tạo schema và lịch sử riêng. Nếu tái sử dụng project riêng đã có bảng trong `public`, đặt `DB_SCHEMA=public`. `DB_SSL_CA_PATH` tùy chọn trỏ tới CA tải từ Database Settings; Compose mount file host này vào cả migration và runtime. URL-encode password, giữ URI/certificate ngoài Git. Đổi URI không tự sao chép dữ liệu local sang Supabase.

| Biến | Mặc định |
| --- | --- |
| `SERVICE` / `PORT` | `booking-service` / `3002` |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `restaurant-auth` / `restaurant-api` |
| `RESTAURANT_TIMEZONE` | `Asia/Ho_Chi_Minh` |
| `OUTBOX_INTERVAL_MS` / `OUTBOX_BATCH_SIZE` | `1000` / `10` |
| `RABBIT_RECONNECT_MS` | `2000` |
| `RABBIT_RETRY_DELAY_MS` / `RABBIT_MAX_RETRIES` | `5000` / `3` |
| `RABBIT_PUBLISH_TIMEOUT_MS` | `5000` |

Migration là lệnh riêng `npm run migrate`, không tự chạy khi HTTP khởi động. Mỗi SQL file và checksum được ghi vào `schema_migrations`, có advisory lock chống chạy đồng thời. Không sửa migration đã áp dụng; tạo migration mới. Database và RabbitMQ dùng named volumes; dừng bằng `docker compose -f compose.dev.yaml stop` để giữ dữ liệu.

## Chạy toàn bộ bằng Docker

Sau khi cấu hình public key trong `.env`:

```powershell
docker compose -f compose.dev.yaml -f compose.app.yaml up -d --build --wait rabbitmq migrate booking
```

Container migration chạy trước container HTTP; image chạy bằng user `node`, public key mount read-only, healthcheck dùng `/health/ready`. Cấu hình Compose này chỉ dành cho chạy độc lập local. Người 1 tích hợp image/Dockerfile, biến môi trường, public key và route `/api/bookings/**` vào hạ tầng chung. Khi triển khai thật cần DB role có quyền tối thiểu, broker credentials/vhost riêng, HTTPS tại Gateway và tag image theo commit.

Nếu mạng yêu cầu CA riêng để tải npm packages, Dockerfile hỗ trợ BuildKit secret `npm_ca`: build image với `docker build --secret id=npm_ca,src=trusted-ca.pem -t restaurant-booking-service:dev .`, sau đó chạy Compose với `--no-build`. CA chỉ được mount trong bước cài dependencies, không đưa vào image runtime.

## Kiểm thử

```powershell
npm run build
npm run typecheck
npm run lint
npm test
docker compose -f compose.dev.yaml up -d --wait
npm run test:integration
```

Unit/contract tests kiểm tra hash, ngày/đổi ngày theo timezone, producer/consumer schema và fixture bàn giao. Integration tests dùng **PostgreSQL và RabbitMQ thật**, tạo schema PostgreSQL và vhost RabbitMQ tạm, cleanup sau test; không truncate bảng ứng dụng. Tài khoản test cần quyền tạo/xóa schema và quản lý vhost. Có thể đổi kết nối bằng `TEST_DATABASE_URL`, `TEST_RABBITMQ_URL`, `TEST_RABBITMQ_MANAGEMENT_URL` (HTTP management, cùng user/password với AMQP URL).

Các ca tích hợp gồm 5 response schema OpenAPI, pending reads, JWT/ownership, validation, pagination, idempotency đồng thời, rollback outbox, create/cancel sát nhau, duplicate/out-of-order, accepted/rejected cancellation, mandatory returns, confirmed persistent publish, retry/DLQ, lỗi database và ngắt/khôi phục TCP tới broker. Tests không dừng broker/container của dự án khác.

Đã kiểm tra Booking thật qua RabbitMQ dùng chung, với harness mô phỏng Operations phát kết quả để xác nhận projection/cancellation và backlog độc lập của Tracking/Notification. Chưa có E2E xuyên Auth/Gateway/Operations/Tracking/Notification thật; cần JWT public key của Auth và mã nguồn các service còn lại để kiểm tra toàn bộ lifecycle khi tích hợp.

## Đặt cọc

Migration 003 thêm `deposit_required` (false cho dữ liệu cũ). Booking mới lưu true và phát `depositRequired:true` trong `booking.requested.v1`. Response chi tiết/danh sách có `depositRequired`. Booking không tính hoặc tự xác nhận tiền: Payment tạo cọc/QR; Operations chỉ cho confirm sau PAID. Xem [quy trình liên service](../payment-service/docs/deposit-flow.md).

## Shared contracts (1.0.0)

Event validation và các kiểu event dùng `@tablebooking/contracts` từ https://github.com/TableBooking/shared-contracts. Gói được khóa tại `vendor/tablebooking-contracts-1.0.0.tgz` và package-lock.json để `npm ci`/Docker build độc lập, không cần source của service khác hoặc GitHub token trong image. Commit cả file vendor khi bàn giao.

Schema JSON còn trong repo là snapshot cũ; runtime event validator đã chuyển sang package. Sửa schema tại shared-contracts, chạy tests, phát hành phiên bản mới rồi nâng từng service theo kế hoạch consumer trước producer. Không sửa snapshot local để thay đổi wire contract. Quyền JWT/ownership, kiểm tra producer, state machine và outbox/inbox vẫn do service này xử lý.
