"""
Production entry point for visual-ml-service.

Serves the same Flask `app` with waitress (a production WSGI server) instead of
Flask's built-in development server. Local development can still use
`python app.py`.

Bind address: VISUAL_ML_HOST (default 127.0.0.1; set "::" on Railway so the
private network can reach it). Port 5002 (config.FLASK_PORT).
Threads: WAITRESS_THREADS (default 4).
"""
import os

from waitress import serve

from app import app
from config import FLASK_HOST, FLASK_PORT


def listen_address(host: str, port: int) -> str:
    """
    waitress 'listen' value (space-separated sockets).
    waitress sets IPV6_V6ONLY on IPv6 sockets, so "::" alone would not accept IPv4.
    Railway's private network may resolve service names to IPv6 or IPv4, so "::"
    listens on both "[::]:port" and "0.0.0.0:port". Other IPv6 hosts are bracketed.
    """
    if host == "::":
        return f"[::]:{port} 0.0.0.0:{port}"
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


if __name__ == "__main__":
    threads = int(os.environ.get("WAITRESS_THREADS", "4"))
    listen = listen_address(FLASK_HOST, FLASK_PORT)
    print(f"[server] visual-ml-service on {listen} (waitress, {threads} threads)", flush=True)
    serve(app, listen=listen, threads=threads)
