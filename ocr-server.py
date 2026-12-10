# OCR 常驻服务: 开机由 start-console.bat 拉起(干净环境), HTTP 提供识别, 模型只加载一次
# POST http://127.0.0.1:8898/ocr  body=PNG字节  → 响应=识别文本
from http.server import BaseHTTPRequestHandler, HTTPServer
import ddddocr

OCR = None

def get_ocr():
    global OCR
    if OCR is None:
        OCR = ddddocr.DdddOcr(show_ad=False)
        try:
            OCR.set_ranges("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
        except Exception:
            pass
    return OCR

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _ok(self, text):
        data = text.encode('utf-8')
        self.send_response(200)
        self.send_header('content-type', 'text/plain; charset=utf-8')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        try:
            length = int(self.headers.get('content-length') or 0)
            img = self.rfile.read(length) if length else b''
            if not img:
                return self._ok('')
            self._ok(get_ocr().classification(img))
        except Exception as e:
            try: self._ok('')
            except Exception: pass
            print('ocr err:', e)

    def do_GET(self):
        try:
            get_ocr()  # 预热
            self._ok('ocr-ready')
        except Exception as e:
            self._ok('ocr-fail: ' + str(e)[:80])

HTTPServer(('127.0.0.1', 8898), H).serve_forever()
