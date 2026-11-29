import sys
import json

def main():
    try:
        from curl_cffi import requests
    except ImportError:
        sys.stderr.write(json.dumps({"error": "curl_cffi not installed"}))
        sys.exit(1)

    try:
        payload = sys.stdin.read()
        if not payload:
            sys.exit(0)
        data = json.loads(payload)
        url = data.get("url")
        headers = data.get("headers", {})
        cookies_list = data.get("cookies", [])
        cookies = {}
        for c in cookies_list:
            if isinstance(c, dict) and c.get("name"):
                cookies[c["name"]] = c.get("value", "")

        # The same cookies are passed separately; sending both would list each one twice.
        headers = {k: v for k, v in headers.items() if k.lower() != "cookie"}
        timeout = int(data.get("timeout", 25))
        impersonate = data.get("impersonate", "chrome124")
        kwargs = {}
        proxy = data.get("proxy")
        if proxy:
            # Solverr re-signs HTTPS with its own CA, so trust that CA for this request.
            kwargs["proxy"] = proxy
            if data.get("ca_file"):
                kwargs["verify"] = data["ca_file"]
        # The caller vets every redirect hop (SSRF guard, per-host cookies), so none is followed here.
        resp = requests.get(url, headers=headers, cookies=cookies, impersonate=impersonate, timeout=timeout,
                            allow_redirects=False, **kwargs)
        set_cookies = []
        for k, v in resp.cookies.items():
            set_cookies.append({"name": k, "value": v})

        sys.stdout.write(json.dumps({
            "status": resp.status_code,
            "headers": dict(resp.headers),
            "cookies": set_cookies,
            "html": resp.text,
        }))
    except Exception as e:
        sys.stderr.write(json.dumps({"error": str(e)}))
        sys.exit(2)

if __name__ == "__main__":
    main()
