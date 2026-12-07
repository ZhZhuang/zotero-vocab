"""使用截图中的兼容接口测试模型；仅依赖 Python 标准库。"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request


URL = "https://maas-api.ai-yuanjing.com/openapi/compatible-mode/v1/chat/completions"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prompt", nargs="?", default="9.9和9.11谁大")
    parser.add_argument("--model", default="deepseek-r1")
    parser.add_argument("--no-stream", action="store_true", help="使用非流式响应")
    parser.add_argument("--timeout", type=float, default=180, help="网络读取超时秒数")
    args = parser.parse_args()
    token = os.environ.get("ACCESS_TOKEN", "").strip()
    if not token:
        parser.error("请先设置环境变量 ACCESS_TOKEN（不要将 Token 写入代码）。")
    if args.timeout <= 0:
        parser.error("--timeout 必须大于 0")

    payload = {"model": args.model, "stream": not args.no_stream,
               "messages": [{"role": "user", "content": args.prompt}]}
    request = urllib.request.Request(
        URL, data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Authorization": f"Bearer {token}",
                 "Content-Type": "application/json",
                 "Accept": "application/json" if args.no_stream else "text/event-stream"},
    )
    started = time.monotonic()
    received = False
    section = None

    def show(message):
        nonlocal received, section
        for key, label in (("reasoning_content", "思考过程"), ("content", "回答")):
            value = message.get(key)
            if value:
                if section != key:
                    print(f"\n【{label}】", flush=True)
                    section = key
                print(value, end="", flush=True)
                received = True

    def handle(data):
        event = json.loads(data)
        if event.get("error"):
            raise ValueError(str(event["error"]))
        for choice in event.get("choices", []):
            show(choice.get("delta") or choice.get("message") or {})

    try:
        with urllib.request.urlopen(request, timeout=args.timeout) as response:
            if args.no_stream:
                handle(response.read().decode("utf-8"))
            else:
                if "text/event-stream" not in response.headers.get("Content-Type", ""):
                    handle(response.read().decode("utf-8"))
                else:
                    lines = []
                    for raw in response:
                        line = raw.decode("utf-8").rstrip("\r\n")
                        if line.startswith("data:"):
                            lines.append(line[5:].lstrip(" "))
                        elif not line and lines:
                            data = "\n".join(lines)
                            lines = []
                            if data.strip() == "[DONE]":
                                break
                            handle(data)
                    if lines and "\n".join(lines).strip() != "[DONE]":
                        handle("\n".join(lines))
        if not received:
            raise ValueError("接口未返回回答或思考内容，请检查模型名称及接口响应。")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace").replace(token, "[REDACTED]")
        print(f"\n请求失败：HTTP {exc.code}\n{detail[:2000]}", file=sys.stderr)
        return 1
    except (urllib.error.URLError, OSError, ValueError) as exc:
        print(f"\n测试失败：{str(exc).replace(token, '[REDACTED]')}", file=sys.stderr)
        return 1
    print(f"\n\n测试完成，耗时 {time.monotonic() - started:.2f} 秒。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
