# SingBox

Karaoke và nghe nhạc YouTube điều khiển bằng điện thoại. TV tạo một phòng với mã 4 số, điện thoại quét QR để thêm bài vào hàng chờ.

## Cấu trúc

```
singbox-server/
  server.js
  package.json
  public/
    tv.html
    controller.html
```

## Chạy

```bash
npm install
npm start
```

Mở `http://<IP máy>:3000/tv.html` trên TV. Điện thoại quét QR hoặc mở `controller.html` và nhập mã. Máy, TV và điện thoại phải cùng mạng WiFi.

Đổi cổng bằng biến môi trường:

```bash
PORT=8080 npm start
```

## Lưu ý
- Phòng và hàng chờ lưu trong bộ nhớ, khi server khởi động lại sẽ mất.
