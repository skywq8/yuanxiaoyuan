# 验证码识别 sidecar v3: stdin 读 PNG, stdout 输出文本
# 策略: 原图 + 预处理(灰度/二值/放大) 双路识别, 优先采用"干净的4-6位字母数字"结果
# v31.5: 学校验证码若改 5/6 位, 退化为原始识别的问题已修 (4-6 位都算优先)
import sys, io, re
import ddddocr
from PIL import Image

RANGES = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"

def prep(data):
    img = Image.open(io.BytesIO(data)).convert('L')
    img = img.resize((img.width * 3, img.height * 3), Image.LANCZOS)
    img = img.point(lambda p: 255 if p > 150 else 0)
    out = io.BytesIO()
    img.save(out, 'PNG')
    return out.getvalue()

def main():
    data = sys.stdin.buffer.read()
    ocr = ddddocr.DdddOcr(show_ad=False)
    try:
        ocr.set_ranges(RANGES)
    except Exception:
        pass
    results = []
    try:
        results.append(ocr.classification(data))
    except Exception:
        pass
    try:
        results.append(ocr.classification(prep(data)))
    except Exception:
        pass
    for r in results:
        r = (r or '').strip()
        if re.fullmatch(r'[A-Za-z0-9]{4,6}', r):
            sys.stdout.write(r)
            return
    sys.stdout.write((results[0] if results else '').strip())

if __name__ == '__main__':
    main()
